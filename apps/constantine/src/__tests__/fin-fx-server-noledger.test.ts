/**
 * PARCA-F5 §5.1, §8.1 — FIN_FX=on ama FIN_LEDGER kapalı: dilim kapalı sayılır (tek console.error satırı), hiçbir fin rotası
 * yok (FIN_* başka açık değil), cron finFx false, acente onayında GUC yok.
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
  'FIN_PARTNERSHIP', 'FIN_FX'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_FX = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
const origErr = console.error;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
console.error = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
console.error = origErr;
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
  H.state.fxInstalled = true; H.state.fxRefresh = { admin: true, recent: false };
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
const sqlOf = () => H.state.wrc.flatMap((w) => w.trace).map((t) => String(t.unsafe ?? t.text ?? ''));

describe('FIN_FX=on + FIN_LEDGER yok', () => {
  it('tek hata satırı; hiçbir fin rotası yok (404); acente onayında GUC yok', async () => {
    expect(bootLogs.filter((l) => l.startsWith('[fin] FIN_FX'))).toEqual(['[fin] FIN_FX=on ama FIN_LEDGER kapalı → FIN_FX kapalı sayıldı']);
    expect(server.app.routes.some((r) => r.path.startsWith(`${P}/`))).toBe(false);
    for (const p of ['/fx?currency=EUR', '/currencies', '/status']) {
      expect((await req('GET', `${P}${p}`, U.sa, 'super_admin')).status, p).toBe(404);
    }
    await req('POST', '/rest/v1/rpc/approve_agency_request', U.partner, 'partner', { p_request_id: K, p_total_price: 700, p_channel_id: null, p_user_id: U.partner });
    expect(JSON.stringify(H.state.wrc.at(-1)?.trace ?? [])).not.toContain('cy.fin_fx_agency');
  });
});
