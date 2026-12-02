/**
 * SPEC-FIN F4, PARCA-F4 §1 altın kural 1 — FIN_CANCEL TANIMSIZ, FIN_LEDGER + FIN_CONFLICT + FIN_PARTNERSHIP açık
 * (OWNER_LAYER=on): iptal uçları yok (404 function_not_found), açılışta 0034 sorgusu ve log yok, fin/status metni F3+F6
 * dalıyla birebir (unsafe değil), hesaplaşma yükleyicisinde fin sorgusu yok ve forfeits anahtarı yok, movements kind=refund 400.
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
      const out = await fn(tx);
      trace.push({ committed: true });
      return out;
    },
  };
});
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_PARTNERSHIP'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_LEDGER = 'on';
process.env.FIN_CONFLICT = 'on';
process.env.FIN_PARTNERSHIP = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const bootSql = H.state.globalSql.map((q) => String(q.text));
const appFetch = H.state.fetch!;
const { FN_RULES, fnAuthz } = await import('../fn-authz.js');
const { _resetDenied } = await import('../owner/denied.js');
const { _setCalendarOps } = await import('../owner/calendar.js');

afterAll(() => {
  _setCalendarOps(null);
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const tok = (sub: string, role: string) =>
  new SignJWT({ sub, email: 'x@test.invalid', role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
const U = {
  sa: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1',
  crew: '00000000-0000-4000-8000-0000000000c2', captain: '00000000-0000-4000-8000-0000000000c4',
};
const B = '11111111-1111-4111-8111-111111111111';
const R = '44444444-4444-4444-8444-444444444444';
const K = '55555555-5555-4555-8555-555555555555';
const P = '/functions/v1/fin';

let logs: string[] = [];
const calls: string[] = [];
let calendarImpl: (id: string) => Promise<{ skipped?: string; event_removed?: boolean }> = async () => ({ event_removed: true });
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = true; H.state.cinstalled = true;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true },
    [U.crew]: { role: 'crew', active: true }, [U.captain]: { role: 'captain', active: true } };
  _resetDenied();
  calls.length = 0;
  calendarImpl = async () => ({ event_removed: true });
  _setCalendarOps({
    deleteEvent: async () => {},
    upsertBooking: async (id: string) => {
      // COMMIT'ten sonra mı: son istek bağlamının izinde committed işareti olmalı
      calls.push(`${id}|${H.state.wrc.at(-1)?.trace.some((t) => t.committed) ? 'after' : 'before'}`);
      return calendarImpl(id);
    },
  });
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
const lastFinCall = () => {
  const w = H.state.wrc.at(-1)!;
  const t = w.trace.find((x) => /fin\.(cancel|request|change)/.test(String(x.unsafe ?? x.text ?? '')))!;
  return { ctx: w.ctx, text: String(t.unsafe ?? t.text), arg: t.params ? JSON.parse(String((t.params as unknown[])[0])) : undefined };
};
const cancelBody = (o: Record<string, unknown> = {}) => ({ target_id: B, reason_code: 'guest', client_key: K, ...o });

describe('FIN_CANCEL kapalı (ledger + conflict + partnership açık)', () => {
  it('iptal uçları yok: 404 function_not_found; rota listesinde yok', async () => {
    expect(server.app.routes.filter((r) => /fin\/(cancel|requests|change-request)/.test(r.path))).toEqual([]);
    for (const [m, p] of [['POST', `${P}/cancel`], ['GET', `${P}/requests`], ['POST', `${P}/requests/${R}/approve`],
      ['POST', `${P}/cancel/${R}/revert`], ['POST', `${P}/change-request`], ['GET', `${P}/cancel/report`]] as const) {
      const r = await req(m, p, U.sa, 'super_admin', m === 'POST' ? cancelBody() : undefined);
      expect([r.status, ((await r.json()) as any).error], p).toEqual([404, 'function_not_found']);
    }
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    expect(fnAuthz).toBeTypeOf('function');
  });

  it('açılışta 0034 sorgusu ve cancel log satırı yok', () => {
    expect(bootSql.some((t) => /fin\.cancel_request/.test(t))).toBe(false);
    expect(bootLogs.filter((l) => l.startsWith('[fin]'))).toEqual(['[fin] drift=0', '[fin] partnership=on']);
  });

  it('fin/status: F3+F6 dalının metni (tag), cancel:false', async () => {
    const j = (await (await req('GET', `${P}/status`, U.crew, 'crew')).json()) as any;
    expect(j).toEqual({ ledger: true, conflict: true, cancel: false, fx: false, partnership: true, kasa: false, cutover: null });
    const t = H.state.wrc.at(-1)!.trace.find((x) => /AS active/.test(String(x.text ?? x.unsafe ?? '')))!;
    expect(t.unsafe).toBeUndefined();
    expect(String(t.text)).not.toContain('cinstalled');
    expect(String(t.text)).toContain('AS pinstalled');
  });

  it('hesaplaşma yükleyicisi: fin sorgusu yok, forfeits anahtarı yok', async () => {
    const { loadSettlementInput } = await import('../settlement.js');
    const inp = await loadSettlementInput(B, '2026-12-01', '2026-12-31');
    expect('forfeits' in inp).toBe(false);
    expect(H.state.globalSql.some((q) => /fin\./.test(String(q.text)))).toBe(false);
  });

  it('fin/movements kind=refund / forfeit → 400 (bugünkü 7 tür)', async () => {
    for (const k of ['refund', 'forfeit']) {
      const r = await req('GET', `${P}/movements?kind=${k}`, U.sa, 'super_admin');
      expect([r.status, ((await r.json()) as any).field], k).toEqual([400, 'kind']);
    }
    expect(calls).toEqual([]);
    expect(lastFinCall).toBeTypeOf('function');
  });
});
