/**
 * PARCA-F6 §7.1 T-6 (ikinci durum) — FIN_LEDGER=on + FIN_PARTNERSHIP=on (+ OWNER_LAYER=on): rota listesi = F1 uçları
 * (fin-server-on.test.ts:101 listesi) ∪ ortaklık uçları; status iki dilimi de açık gösterir; açılışta drift + partnership.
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
process.env.FIN_LEDGER = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const appFetch = H.state.fetch!;
const { FN_RULES } = await import('../fn-authz.js');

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

beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0;
  H.state.installed = true; H.state.pinstalled = true;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true }, [U.crew]: { role: 'crew', active: true } };
});

async function req(method: string, path: string, sub: string | null, jwtRole: string): Promise<Response> {
  const h: Record<string, string> = {};
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  return appFetch(new Request(`http://api.test${path}`, { method, headers: h }));
}

describe('FIN_LEDGER + FIN_PARTNERSHIP', () => {
  it('rota listesi birleşim; FN_RULES fin; açılışta drift ve partnership satırları', () => {
    expect(server.app.routes.filter((r) => r.path.startsWith('/functions/v1/fin/')).map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /functions/v1/fin/ledger', 'GET /functions/v1/fin/movements', 'GET /functions/v1/fin/partnership',
      'GET /functions/v1/fin/partnership/combined', 'GET /functions/v1/fin/reconcile', 'GET /functions/v1/fin/status',
      'POST /functions/v1/fin/adopt', 'POST /functions/v1/fin/agency', 'POST /functions/v1/fin/close', 'POST /functions/v1/fin/collect',
      'POST /functions/v1/fin/partnership', 'POST /functions/v1/fin/reverse',
    ]);
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    expect(bootLogs.filter((l) => l.startsWith('[fin]')).sort()).toEqual(['[fin] drift=0', '[fin] partnership=on']);
  });

  it('status: ledger ve partnership kurulum durumuna göre', async () => {
    expect(await (await req('GET', '/functions/v1/fin/status', U.partner, 'partner')).json())
      .toEqual({ ledger: true, conflict: false, cancel: false, fx: false, partnership: true, kasa: false, cutover: null });
    H.state.installed = false;
    expect(await (await req('GET', '/functions/v1/fin/status', U.partner, 'partner')).json())
      .toEqual({ ledger: false, conflict: false, cancel: false, fx: false, partnership: true, kasa: false, cutover: null });
  });
});
