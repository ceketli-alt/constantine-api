/**
 * SPEC-FIN §9, PARCA-F6 §4.4–4.8, §7.1 T-6 — FIN_PARTNERSHIP=on TEK BAŞINA (FIN_LEDGER kapalı) + OWNER_LAYER=on: gerçek
 * server.ts kablolaması (DB sahte). Rota listesi = status + 3 ortaklık ucu (ledger uçları yok); FN_RULES fin; status
 * partnership = 0037 kurulu mu; sahip olmayan POST → 403 owner_only + ret kaydı (DB'ye yazma gitmez); P0001 / bekçi
 * eşlemesi; settlement-snapshot / settlement-transfer tekneli işleyicide; açılış satırı; log'da kişisel veri yok.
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

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_PARTNERSHIP', 'FIN_CANCEL'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_PARTNERSHIP = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const appFetch = H.state.fetch!;
const { FN_RULES, fnAuthz } = await import('../fn-authz.js');
const { _resetDenied } = await import('../owner/denied.js');
const { _resetPartnershipReady } = await import('../settlement.js');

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
const BOAT = '11111111-1111-4111-8111-111111111111';
const P1 = '33333333-3333-4333-8333-333333333333';
const setBody = (o: Record<string, unknown> = {}) => ({ boat_id: BOAT, valid_from: '2026-07-01', absorb_to_profile_id: P1,
  partners: [{ profile_id: P1, pct: '100' }], ...o });

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = true; H.state.pinstalled = true;
  H.state.owner = { is_owner: false, configured: true };
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true }, [U.crew]: { role: 'crew', active: true } };
  _resetDenied();
  _resetPartnershipReady();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, path: string, sub: string | null, jwtRole: string, body?: unknown): Promise<Response> {
  const h: Record<string, string> = {};
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${path}`, { method, headers: h, body: b }));
}

describe('kablolama (FIN_PARTNERSHIP tek başına)', () => {
  it('fin rotaları = status + 3 ortaklık ucu (ledger yok); fnAuthz\'den sonra, yakalayıcıdan önce; FN_RULES fin → activeKnown', async () => {
    const routes = server.app.routes;
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const iFin = routes.findIndex((r) => r.path.startsWith('/functions/v1/fin/'));
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    expect(iFin).toBeGreaterThan(iGate);
    expect(iCatch).toBeGreaterThan(iFin);
    expect(routes.filter((r) => r.path.startsWith('/functions/v1/fin/')).map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /functions/v1/fin/partnership', 'GET /functions/v1/fin/partnership/combined', 'GET /functions/v1/fin/status',
      'POST /functions/v1/fin/partnership',
    ]);
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    expect((await req('GET', '/functions/v1/fin/ledger?booking_id=' + BOAT, U.sa, 'super_admin')).status).toBe(404);
    // hesaplaşma yolları aynı (yol + yöntem)
    expect(routes.filter((r) => r.path.startsWith('/functions/v1/settlement')).map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /functions/v1/settlement-snapshot', 'POST /functions/v1/settlement-transfer', 'DELETE /functions/v1/settlement-transfer/:id']);
  });

  it('açılışta tek satır: [fin] partnership=on (drift sorgusu yok)', () => {
    expect(bootLogs.filter((l) => l.startsWith('[fin]'))).toEqual(['[fin] partnership=on']);
  });
});

describe('status', () => {
  it('partnership = 0037 kurulu mu; ledger kapalı', async () => {
    const r = await req('GET', '/functions/v1/fin/status', U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: false, conflict: false, cancel: false, fx: false, partnership: true, kasa: false, cutover: null });
    const call = H.state.wrc.at(-1)!.trace.find((t) => /AS active/.test(String(t.text)))!;
    expect(String(call.text)).toContain("to_regclass('fin.partnership') IS NOT NULL AS pinstalled");
    H.state.pinstalled = false;
    expect(((await (await req('GET', '/functions/v1/fin/status', U.crew, 'crew')).json()) as any).partnership).toBe(false);
  });
});

describe('fin/partnership uçları', () => {
  it('girişsiz 401 (üç uç)', async () => {
    expect((await req('GET', '/functions/v1/fin/partnership', null, 'anon')).status).toBe(401);
    expect((await req('POST', '/functions/v1/fin/partnership', null, 'anon', setBody())).status).toBe(401);
    expect((await req('GET', `/functions/v1/fin/partnership/combined?partner_id=${P1}&start=2026-07-01&end=2026-07-31`, null, 'anon')).status).toBe(401);
  });

  it('GET liste: istek bağlamında fin.partnership_list(boat); bozuk boat_id 400; log satırı boat=<uuid>', async () => {
    H.state.finResult = { today: '2026-12-03', is_owner: false, boats: [], writable_boats: [] };
    const r = await req('GET', `/functions/v1/fin/partnership?boat_id=${BOAT.toUpperCase()}`, U.partner, 'partner');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(H.state.finResult);
    const w = H.state.wrc.at(-1)!;
    expect(w.ctx).toMatchObject({ userId: U.partner, role: 'partner' });
    const call = w.trace.find((t) => /fin\.partnership_list/.test(String(t.text)))!;
    expect(call.values).toEqual([BOAT]);
    expect(logs.find((l) => l.startsWith('[fin] partnership ok'))).toMatch(new RegExp(`^\\[fin\\] partnership ok boat=${BOAT} ms=\\d+$`));
    expect((await req('GET', '/functions/v1/fin/partnership?boat_id=x', U.partner, 'partner')).status).toBe(400);
    await req('GET', '/functions/v1/fin/partnership', U.partner, 'partner');
    expect(H.state.wrc.at(-1)!.trace.find((t) => /fin\.partnership_list/.test(String(t.text)))!.values).toEqual([null]);
  });

  it('POST sahip değil → 403 owner_only + ret kaydı, fin.partnership_set çağrılmaz; sahip yok → owner_not_configured', async () => {
    const r = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody());
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'owner_only', message: 'Ortaklık tablosunu yalnız sahip değiştirebilir.' });
    expect(H.state.denied.at(-1)?.slice(2, 5)).toEqual(['fn', 'fn:fin/partnership', 'owner_only']);
    expect(H.state.wrc.at(-1)!.trace.some((t) => /partnership_set/.test(String(t.unsafe)))).toBe(false);
    expect(logs).toContain('[fin] partnership reject code=owner_only status=403');
    H.state.owner = { is_owner: false, configured: false };
    const n = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody());
    expect(n.status).toBe(403);
    expect(await n.json()).toEqual({ error: 'forbidden', code: 'owner_not_configured' });
  });

  it('POST sahip: gövde ayrıştırılmış haliyle fin.partnership_set\'e (pct dize); hata eşlemesi', async () => {
    H.state.owner = { is_owner: true, configured: true };
    H.state.finResult = { ok: true, replaced: false, list: {} };
    const r = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody({ partners: [{ profile_id: P1, pct: 100 }] }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(H.state.finResult);
    const call = H.state.wrc.at(-1)!.trace.find((t) => /partnership_set/.test(String(t.unsafe)))!;
    expect(JSON.parse(String((call.params as unknown[])[0]))).toEqual({ boat_id: BOAT, valid_from: '2026-07-01', absorb_to_profile_id: P1,
      partners: [{ profile_id: P1, pct: '100' }] });
    H.state.finThrow = { code: 'P0001', message: 'partnership_sum', detail: '{"sum": "99.99"}' };
    const s = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody());
    expect(s.status).toBe(422);
    expect(await s.json()).toEqual({ error: 'unprocessable', code: 'partnership_sum', detail: { sum: '99.99' } });
    // DB bekçisi (sahip değil): 403 owner_only + ret kaydı kısıt adıyla
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_owner_fin_partnership', routine: 'exec_stmt_raise', message: 'Ortaklık tablosunu yalnız sahip değiştirebilir.' };
    const g = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody());
    expect(g.status).toBe(403);
    expect((await g.json() as any).code).toBe('owner_only');
    expect(H.state.denied.at(-1)?.slice(2, 5)).toEqual(['fn', 'fn:fin/partnership', 'crm_guard_owner_fin_partnership']);
    H.state.finThrow = { code: '23P01', constraint_name: 'partnership_no_overlap' };
    const o = await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody());
    expect(o.status).toBe(409);
    expect(await o.json()).toEqual({ error: 'conflict', code: 'partnership_overlap' });
    expect((await req('POST', '/functions/v1/fin/partnership', U.sa, 'super_admin', setBody({ valid_from: '2026-13-01' }))).status).toBe(400);
    expect(logs.join('\n')).not.toMatch(/x@test\.invalid/);
  });

  it('combined: girdi 400; sva yok 403', async () => {
    expect((await req('GET', `/functions/v1/fin/partnership/combined?partner_id=${P1}&start=2026-08-01&end=2026-07-01`, U.partner, 'partner')).status).toBe(400);
    const r = await req('GET', `/functions/v1/fin/partnership/combined?partner_id=${P1}&start=2026-07-01&end=2026-07-31`, U.partner, 'partner');
    expect(r.status).toBe(403);
  });
});

describe('hesaplaşma uçları tekneli işleyicide', () => {
  it('settlement-snapshot: 0037 kontrolü + tekneli erişim sorgusu; ?boat bozuk → 400', async () => {
    const r = await req('POST', `/functions/v1/settlement-snapshot?boat=${BOAT}`, U.partner, 'partner', { start: '2026-07-01', end: '2026-07-31' });
    expect(r.status).toBe(403);
    const texts = H.state.globalSql.map((q) => String(q.text));
    expect(texts.some((t) => /to_regclass\('fin\.partnership'\)/.test(t))).toBe(true);
    expect(texts.some((t) => /a\.boat_id = \$\?::uuid\) AS asg/.test(t))).toBe(true);
    const b = await req('POST', '/functions/v1/settlement-snapshot?boat=xyz', U.partner, 'partner', {});
    expect(b.status).toBe(400);
    expect(await b.json()).toEqual({ error: 'boat geçersiz', code: 'bad_request', field: 'boat' });
  });

  it('0037 kurulu değilse sabit yola düşer, hata satırı süreç başına bir kez', async () => {
    H.state.pinstalled = false;
    for (let i = 0; i < 2; i++) {
      const r = await req('POST', '/functions/v1/settlement-snapshot', U.partner, 'partner', {});
      expect(r.status).toBe(403);   // sabit yol: sva yok
    }
    expect(logs.filter((l) => l === '[fin] FIN_PARTNERSHIP=on ama 0037 uygulanmamış → sabit kod yolu')).toHaveLength(1);
    expect(H.state.globalSql.map((q) => String(q.text)).some((t) => /AS asg/.test(t))).toBe(false);
  });
});
