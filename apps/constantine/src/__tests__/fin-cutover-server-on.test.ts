/**
 * PARCA-F8 §9.1 (fin-cutover-server-on) — bütün FIN_* + FIN_CUTOVER_DATE=2026-12-01 (+ OWNER_LAYER): gerçek server.ts
 * kablolaması, sahte DB. Her uç girişsiz 401, girdi 400, doğru fin.* fonksiyonu ve parametre JSON'u (geçiş tarihi API'den);
 * yönetici uçları yönetici dışına DB'ye gitmeden 403; sahip ucu sahip değilse 403 owner_only + ret kaydı; status.cutover
 * hazırsa tarih, değilse null; açılış logu; P0004 dışarı sızarsa 503.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = await vi.hoisted(async () => (await import('./fin-server-mock.js')).createFinServerMock());

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.state.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>();
  return {
    ...real,
    sql: H.globalSql,
    withRequestContext: async (ctx: any, fn: (tx: unknown) => Promise<unknown>, opts?: any) => {
      const trace: Record<string, unknown>[] = [];
      H.state.wrc.push({ ctx, trace });
      const tx = H.fakeTx(ctx, trace);
      await real.applyRequestContext(tx, ctx, opts);
      return fn(tx);
    },
  };
});
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_CONFLICT',
  'FIN_PARTNERSHIP', 'FIN_FX', 'FIN_CANCEL', 'FIN_KASA', 'FIN_CUTOVER_DATE'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_LEDGER = 'on';
process.env.FIN_FX = 'on';
process.env.FIN_CANCEL = 'on';
process.env.FIN_CONFLICT = 'on';
process.env.FIN_PARTNERSHIP = 'on';
process.env.FIN_KASA = 'on';
process.env.FIN_CUTOVER_DATE = '2026-12-01';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const appFetch = H.state.fetch!;
const { _resetDenied } = await import('../owner/denied.js');

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const tok = (sub: string, role: string) =>
  new SignJWT({ sub, email: 'x@test.invalid', role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
const U = { sa: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1', crew: '00000000-0000-4000-8000-0000000000c2' };
const B = '11111111-1111-4111-8111-111111111111';
const K = '22222222-2222-4222-8222-222222222222';
const P = '/functions/v1/fin';

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = true; H.state.movementsPages = [];
  H.state.fxInstalled = true; H.state.kasaInstalled = true; H.state.kasaOn = true;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true }, [U.crew]: { role: 'crew', active: true } };
  _resetDenied();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, p: string, sub: string | null, jwtRole: string, body?: unknown): Promise<Response> {
  const h: Record<string, string> = {};
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${p}`, { method, headers: h, body: b }));
}
const allTrace = () => H.state.wrc.flatMap((w) => w.trace);
const sqlOf = () => allTrace().map((t) => String(t.unsafe ?? t.text ?? ''));

const { _resetCutoverReady } = await import('../fin/cutover.js');
const unsafeCalls = () => allTrace().filter((t) => t.unsafe && /fin\./.test(String(t.unsafe))).map((t) => ({ sql: String(t.unsafe), arg: JSON.parse(String((t.params as unknown[])?.[0] ?? 'null')) }));

describe('FIN_CUTOVER_DATE açık: kablolama', () => {
  it('rotalar kayıtlı; açılış logu [fin] cutover=2026-12-01', () => {
    const all = server.app.routes.map((r) => `${r.method} ${r.path}`);
    for (const r of ['GET /functions/v1/fin/settlement/cutover', 'POST /functions/v1/fin/settlement/cutover', 'POST /functions/v1/fin/cutover-snapshot',
      'GET /functions/v1/fin/collections', 'GET /functions/v1/fin/expense/payers', 'GET /functions/v1/fin/cash-in', 'POST /functions/v1/fin/reminders/run']) {
      expect(all, r).toContain(r);
    }
    expect(bootLogs).toContain('[fin] cutover=2026-12-01');
  });

  it('girişsiz 401', async () => {
    for (const [m, p] of [['GET', '/settlement/cutover'], ['POST', '/settlement/cutover'], ['POST', '/cutover-snapshot'],
      ['GET', '/collections'], ['GET', '/expense/payers'], ['GET', '/cash-in'], ['POST', '/reminders/run']] as const) {
      expect((await req(m, `${P}${p}`, null, 'anon', m === 'POST' ? {} : undefined)).status, p).toBe(401);
    }
  });

  it('status.cutover: hazırsa tarih; 0040 yoksa null', async () => {
    _resetCutoverReady();
    H.state.cutoverInstalled = false;
    let r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(((await r.json()) as any).cutover).toBeNull();
    H.state.cutoverInstalled = true;
    r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: true, conflict: true, cancel: true, fx: true, partnership: true, kasa: true, cutover: '2026-12-01' });
    // geçiş tarihi milattan önce → null
    _resetCutoverReady();
    H.state.kasaMilat = '2027-01-01';
    r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(((await r.json()) as any).cutover).toBeNull();
    H.state.kasaMilat = '2026-12-01';
    _resetCutoverReady();
  });

  it('GET fin/settlement/cutover → fin.settlement_cutover_state; yanıtta cutover', async () => {
    H.state.finResult = { is_owner: false, boats: [] };
    const r = await req('GET', `${P}/settlement/cutover?boat_id=${B}`, U.partner, 'partner');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ is_owner: false, cutover: '2026-12-01', boats: [] });
    expect(unsafeCalls()).toEqual([{ sql: 'SELECT fin.settlement_cutover_state($1::text::jsonb) AS r', arg: { boat_id: B, cutover: '2026-12-01' } }]);
    expect((await req('GET', `${P}/settlement/cutover?boat_id=x`, U.partner, 'partner')).status).toBe(400);
  });

  it('POST fin/settlement/cutover: sahip değil → 403 owner_only + ret kaydı (DB fonksiyonu çağrılmaz)', async () => {
    H.state.owner = { is_owner: false, configured: true };
    const r = await req('POST', `${P}/settlement/cutover`, U.sa, 'super_admin', { action: 'apply' });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe('owner_only');
    expect(unsafeCalls()).toEqual([]);
    expect(H.state.denied.length).toBe(1);
  });

  it('POST fin/settlement/cutover: sahip → fin.settlement_cutover_set; geçiş tarihi API\'den (istemcinin değeri yok sayılır)', async () => {
    H.state.owner = { is_owner: true, configured: true };
    H.state.finResult = { cutover: '2026-12-01', action: 'apply', dry_run: true, boats: [] };
    const r = await req('POST', `${P}/settlement/cutover`, U.sa, 'super_admin', { action: 'apply', dry_run: true, boat_id: B, cutover: '2025-01-01' });
    expect(r.status).toBe(200);
    expect(unsafeCalls()).toEqual([{ sql: 'SELECT fin.settlement_cutover_set($1::text::jsonb) AS r',
      arg: { action: 'apply', boat_id: B, dry_run: true, cutover: '2026-12-01' } }]);
    for (const bad of [{}, { action: 'x' }, { action: 'apply', dry_run: 'yes' }, { action: 'revert', boat_id: 'nope' }]) {
      const x = await req('POST', `${P}/settlement/cutover`, U.sa, 'super_admin', bad);
      expect(x.status, JSON.stringify(bad)).toBe(400);
    }
    H.state.owner = { is_owner: false, configured: true };
  });

  it('POST fin/cutover-snapshot: yönetici dışı DB\'ye gitmeden 403; yönetici → fin.cutover_snapshot (kuru varsayılan)', async () => {
    const before = H.state.wrc.length;
    expect((await req('POST', `${P}/cutover-snapshot`, U.partner, 'partner', {})).status).toBe(403);
    expect(H.state.wrc.length).toBe(before);
    const r = await req('POST', `${P}/cutover-snapshot`, U.sa, 'super_admin', {});
    expect(r.status).toBe(200);
    expect(unsafeCalls()).toEqual([{ sql: 'SELECT fin.cutover_snapshot($1::text::jsonb) AS r', arg: { dry_run: true, cutover: '2026-12-01' } }]);
    expect((await req('POST', `${P}/cutover-snapshot`, U.sa, 'super_admin', { dry_run: 'no' })).status).toBe(400);
  });

  it('reconcile_required → 409 gövdede sayılar; P0004 sızarsa 503', async () => {
    H.state.finThrow = { code: 'P0001', message: 'reconcile_required', detail: '{"drift":1,"untracked":0,"kasa_drift":0}' };
    let r = await req('POST', `${P}/cutover-snapshot`, U.sa, 'super_admin', { dry_run: false });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'conflict', code: 'reconcile_required', detail: { drift: 1, untracked: 0, kasa_drift: 0 } });
    H.state.finThrow = { code: 'P0004', message: 'cutover_dry_run' };
    r = await req('POST', `${P}/settlement/cutover`, U.sa, 'super_admin', { action: 'apply' });
    expect([403, 503]).toContain(r.status);
    H.state.owner = { is_owner: true, configured: true };
    r = await req('POST', `${P}/settlement/cutover`, U.sa, 'super_admin', { action: 'apply' });
    expect(r.status).toBe(503);
    H.state.owner = { is_owner: false, configured: true };
  });

  it('POST fin/reminders/run: yönetici dışı 403; yönetici → fin.reminders_run', async () => {
    expect((await req('POST', `${P}/reminders/run`, U.crew, 'crew', {})).status).toBe(403);
    const r = await req('POST', `${P}/reminders/run`, U.sa, 'super_admin', { dry_run: false });
    expect(r.status).toBe(200);
    expect(unsafeCalls()).toEqual([{ sql: 'SELECT fin.reminders_run($1::text::jsonb) AS r', arg: { dry_run: false, cutover: '2026-12-01' } }]);
  });

  it('GET fin/collections: from yoksa geçiş günü; from < geçiş → 422 before_cutover (DB\'ye gitmeden); biçim 400', async () => {
    let r = await req('GET', `${P}/collections?to=2026-12-31&boat_id=${B}`, U.partner, 'partner');
    expect(r.status).toBe(200);
    expect(unsafeCalls()).toEqual([{ sql: 'SELECT fin.collection_rows($1::text::jsonb) AS r',
      arg: { from: '2026-12-01', to: '2026-12-31', boat_id: B, cutover: '2026-12-01' } }]);
    const before = H.state.wrc.length;
    r = await req('GET', `${P}/collections?from=2026-11-30&to=2026-12-31`, U.partner, 'partner');
    expect(r.status).toBe(422);
    expect(((await r.json()) as any).code).toBe('before_cutover');
    expect(H.state.wrc.length).toBe(before);
    expect((await req('GET', `${P}/collections?from=2026-12-1`, U.partner, 'partner')).status).toBe(400);
    expect((await req('GET', `${P}/collections?boat_id=zz`, U.partner, 'partner')).status).toBe(400);
  });

  it('GET fin/expense/payers ve fin/cash-in → doğru fonksiyon', async () => {
    await req('GET', `${P}/expense/payers?from=2026-12-01&to=2026-12-31&boat_id=${B}`, U.crew, 'crew');
    await req('GET', `${P}/cash-in?from=2026-11-01&to=2026-12-31`, U.partner, 'partner');
    expect(unsafeCalls()).toEqual([
      { sql: 'SELECT fin.expense_payers($1::text::jsonb) AS r', arg: { from: '2026-12-01', to: '2026-12-31', boat_id: B, cutover: '2026-12-01' } },
      { sql: 'SELECT fin.cash_in($1::text::jsonb) AS r', arg: { from: '2026-11-01', to: '2026-12-31', cutover: '2026-12-01' } },
    ]);
  });

  it('POST fin/partnership (sahip): partnership_set\'ten sonra aynı işlemde settlement_cutover_set apply; yanıtta cutover', async () => {
    H.state.owner = { is_owner: true, configured: true };
    H.state.finResult = { ok: true };
    const r = await req('POST', `${P}/partnership`, U.sa, 'super_admin', { boat_id: B, valid_from: '2027-01-01', absorb_to_profile_id: K,
      partners: [{ profile_id: K, pct: '100' }] });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).cutover).toEqual({ ok: true });
    const calls = unsafeCalls();
    expect(calls.map((x) => x.sql)).toEqual(['SELECT fin.partnership_set($1::text::jsonb) AS r', 'SELECT fin.settlement_cutover_set($1::text::jsonb) AS r']);
    expect(calls[1]!.arg).toEqual({ boat_id: B, action: 'apply', cutover: '2026-12-01' });
    expect(new Set(H.state.wrc.slice(-1).map((w) => w.trace.length)).size).toBe(1);
    H.state.owner = { is_owner: false, configured: true };
  });
});
