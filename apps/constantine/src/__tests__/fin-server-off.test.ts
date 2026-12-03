/**
 * SPEC-FIN §2.2, §2.3; PARCA-1 §1 madde 1, §6.1 — FIN_* tanımsız (canlıya alma öncesi ve 4003'teki ikinci süreç):
 * gerçek server.ts. /functions/v1/fin/* kayıtlı değil (404 function_not_found, enforce'ta da), FN_RULES'ta fin yok,
 * GET /functions/v1/ ports listesi bugünkü, record_collection / skip_collection kesiciye girmez, açılışta fin sorgusu yok.
 * Tanınmayan FIN_LEDGER değeri süreci başlatmaz. (DB sahte.)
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

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const server = await import('../server.js');
const appFetch = H.state.fetch!;
const { FN_RULES } = await import('../fn-authz.js');
const bootSql = H.state.globalSql.map((q) => String(q.text));

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const tok = (sub: string, role: string) =>
  new SignJWT({ sub, email: 'x@test.invalid', role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
const U = { sa: '00000000-0000-4000-8000-0000000000a1', crew: '00000000-0000-4000-8000-0000000000c2' };

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.crew]: { role: 'crew', active: true } };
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

const PORTS = [
  'email-send', 'email-inbound', 'email-webhook', 'reply-classify',
  'iys-check', 'agency-panel', 'enroll-leads',
  'cron-tick-warmup', 'cron-recompute-scores', 'cron-overdue', 'cron-recurring',
  'cron-daily-digest', 'cron-weekly-digest', 'daily-digest',
  'wp-send', 'wp-webhook',
  'gmail-oauth-callback', 'google-oauth-callback',
  'google-calendar-pull', 'google-calendar-push', 'google-calendar-import', 'google-calendar-backfill',
  'partner-calendar-sync', 'constantine-sync-provision', 'constantine-sync-run',
  'mail-metrics', 'mail-health', 'mail-events',
];

describe('FIN_* tanımsız: birebir bugün', () => {
  it('fin rotası yok; FN_RULES\'ta fin yok; açılışta fin sorgusu yok', () => {
    expect(server.app.routes.some((r) => r.path.startsWith('/functions/v1/fin'))).toBe(false);
    expect(FN_RULES.has('fin')).toBe(false);
    expect(bootSql.some((t) => /fin\./.test(t))).toBe(false);
  });

  it('/functions/v1/fin/* → 404 function_not_found (girişli/girişsiz, her yöntem; RLS_FN_CHECKS=enforce\'ta da)', async () => {
    for (const fnc of ['off', 'enforce']) {
      process.env.RLS_FN_CHECKS = fnc;
      try {
        for (const [m, p, who] of [['GET', '/functions/v1/fin/status', U.sa], ['GET', '/functions/v1/fin/status', null],
          ['POST', '/functions/v1/fin/collect', U.crew], ['GET', '/functions/v1/fin/movements', U.sa]] as const) {
          const r = await req(m, p, who, who === U.sa ? 'super_admin' : 'crew', m === 'POST' ? {} : undefined);
          expect(r.status, `${fnc} ${m} ${p}`).toBe(404);
          expect((await r.json() as any).error).toBe('function_not_found');
        }
      } finally { delete process.env.RLS_FN_CHECKS; }
    }
    expect(H.state.wrc).toHaveLength(0);
  });

  it('GET /functions/v1/ gövdesi bugünkü (fin yok)', async () => {
    const r = await req('GET', '/functions/v1/', null, 'anon');
    expect(await r.json()).toEqual({ ports: PORTS });
  });

  it('rpc/record_collection ve skip_collection agency kesiciye girmez (DB\'ye gider, bugünkü gibi)', async () => {
    for (const [fn, body] of [['record_collection', { p_booking_id: U.sa, p_mode: 'deposit', p_amount: 10, p_method: 'cash' }],
      ['skip_collection', { p_booking_id: U.sa, p_reason: 'agency' }]] as const) {
      H.state.wrc.length = 0;
      const r = await req('POST', `/rest/v1/rpc/${fn}`, U.crew, 'crew', body);
      expect(r.status, fn).toBe(200);
      expect(H.state.wrc.at(-1)!.trace.some((t) => String(t.unsafe ?? '').includes(`public."${fn}"`)), fn).toBe(true);
    }
    expect(logs.some((l) => l.includes('[fin]'))).toBe(false);
  });
});

describe('F3 kapalı: acente onayında talep GUC\'u yok (PARCA-F3 §7.2)', () => {
  it('approve_agency_request işleminde cy.fin_conflict_request kurulmaz', async () => {
    H.state.wrc.length = 0;
    const r = await req('POST', '/rest/v1/rpc/approve_agency_request', U.sa, 'super_admin',
      { p_request_id: '33333333-3333-4333-8333-333333333333', p_total_price: 700, p_channel_id: null, p_user_id: U.sa });
    expect(r.status).toBe(200);
    const trace = H.state.wrc.at(-1)!.trace;
    expect(trace.some((t) => String(t.unsafe ?? '').includes('public."approve_agency_request"'))).toBe(true);
    expect(JSON.stringify(trace)).not.toContain('cy.fin_conflict_request');
  });
});

describe('tanınmayan FIN_LEDGER süreci başlatmaz', () => {
  it.each(['', 'ON', '1', 'true'])('%j', async (v) => {
    vi.resetModules();
    process.env.FIN_LEDGER = v;
    try {
      await expect(import('../server.js')).rejects.toThrow('[fin] FIN_LEDGER yalnız on|off olabilir');
    } finally { delete process.env.FIN_LEDGER; }
  });
});
