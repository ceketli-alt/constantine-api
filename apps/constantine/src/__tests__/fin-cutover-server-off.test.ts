/**
 * PARCA-F8 §1 kural 1, §9.1 (fin-cutover-server-off) — bütün diğer FIN_* açık (FIN_KASA dahil), FIN_CUTOVER_DATE TANIMSIZ:
 * geçiş rotaları yok (404 function_not_found); fin/status.cutover = null ve geçiş ek sorgusu YOK; açılışta geçiş satırı ve
 * sorgusu yok; settlement-snapshot F6 işleyicisinde (yeni yol sorgusu yok).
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

export const CUTOVER_ROUTES = [
  'GET /functions/v1/fin/settlement/cutover', 'POST /functions/v1/fin/settlement/cutover', 'POST /functions/v1/fin/cutover-snapshot',
  'GET /functions/v1/fin/collections', 'GET /functions/v1/fin/expense/payers', 'GET /functions/v1/fin/cash-in',
  'POST /functions/v1/fin/reminders/run',
];

describe('FIN_CUTOVER_DATE kapalı: birebir bugün', () => {
  it('geçiş rotaları yok → 404 function_not_found', async () => {
    const all = server.app.routes.map((r) => `${r.method} ${r.path}`);
    for (const r of CUTOVER_ROUTES) expect(all, r).not.toContain(r);
    for (const [m, p] of [['GET', '/settlement/cutover'], ['POST', '/settlement/cutover'], ['POST', '/cutover-snapshot'],
      ['GET', '/collections'], ['GET', '/expense/payers'], ['GET', '/cash-in'], ['POST', '/reminders/run']] as const) {
      const r = await req(m, `${P}${p}`, U.sa, 'super_admin', m === 'POST' ? {} : undefined);
      expect(r.status, p).toBe(404);
      expect(((await r.json()) as any).error).toBe('function_not_found');
    }
  });
  it('status: cutover null ve geçiş ek sorgusu YOK', async () => {
    const r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: true, conflict: true, cancel: true, fx: true, partnership: true, kasa: true, cutover: null });
    expect(H.state.globalSql.some((q) => /_settlement_lines|_kasa_milat/.test(String(q.text)))).toBe(false);
    expect(sqlOf().some((t) => /_settlement_lines|cutover/.test(t))).toBe(false);
  });
  it('açılışta geçiş satırı ve sorgusu yok', () => {
    expect(bootLogs.some((l) => /\[fin\] (cutover|reminders)|FIN_CUTOVER_DATE/.test(l))).toBe(false);
    expect(H.state.globalSql.some((q) => /_settlement_lines/.test(String(q.text)))).toBe(false);
  });
  it('settlement-snapshot F6 işleyicisinde: yeni yol sorgusu yok, compare yok sayılır', async () => {
    H.state.users[U.partner] = { role: 'partner', active: true };
    await req('POST', `/functions/v1/settlement-snapshot?boat=${B}&compare=1`, U.partner, 'partner', { start: '2026-12-01', end: '2026-12-31' });
    expect(H.state.globalSql.some((q) => /_settlement_lines|_kasa_milat/.test(String(q.text)))).toBe(false);
    expect(server.app.routes.filter((r) => r.method === 'POST' && r.path === '/functions/v1/settlement-snapshot')).toHaveLength(1);
  });
});
