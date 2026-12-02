/**
 * PARCA-F5 §1 kural 1, §8.1 (fin-fx-server, kapalı) — FIN_LEDGER=on, FIN_FX TANIMSIZ (+ OWNER_LAYER=on): birebir bugün.
 *   F5 rotaları yok (404 function_not_found); collect/reverse/ledger/movements F1 fonksiyonlarını aynı metinle çağırır;
 *   status'ta ek sorgu yok, fx:false; approve_agency_request'te cy.fin_fx_agency yok; açılışta fx satırı yok; cron opsiyonsuz-eşdeğer.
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

const ROUTES_F5 = [['GET', '/fx?currency=EUR'], ['GET', '/fx/latest'], ['POST', '/fx/refresh'], ['POST', '/collect/quote'], ['GET', '/currencies'],
  ['POST', '/currencies'], ['GET', '/settings'], ['POST', '/settings'], ['GET', '/escrow'], ['POST', '/escrow/payout']] as const;

describe('FIN_FX kapalı → birebir bugün', () => {
  it('F5 rotaları yok (404 function_not_found); açılışta fx satırı yok', async () => {
    for (const [m, p] of ROUTES_F5) {
      const r = await req(m, `${P}${p}`, U.sa, 'super_admin', m === 'POST' ? {} : undefined);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(((await r.json()) as any).error).toBe('function_not_found');
    }
    expect(bootLogs.some((l) => l.includes('[fin] fx'))).toBe(false);
    expect(H.state.globalSql.some((q) => /fin\.currency/.test(String(q.text)))).toBe(false);
  });

  it('status: tek sorgu (F1 metni), fx:false', async () => {
    const r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: true, conflict: false, cancel: false, fx: false, partnership: false, kasa: false, cutover: null });
    const q = H.state.wrc.at(-1)!.trace.map((t) => String(t.text ?? '')).filter((t) => /to_regclass/.test(t));
    expect(q).toHaveLength(1);
    expect(q[0]).not.toContain('fin.currency');
  });

  it('collect/reverse/ledger/movements F1 fonksiyonları; F5 alanları ve 3 kod dışı para birimi 400', async () => {
    expect((await req('POST', `${P}/collect`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash', client_key: K })).status).toBe(200);
    expect(sqlOf().filter((t) => /fin\.collect/.test(t))).toEqual(['SELECT fin.collect($1::text::jsonb) AS r']);
    expect((await req('POST', `${P}/collect`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash', client_key: K, currency: 'GBP' })).status).toBe(400);
    H.state.wrc.length = 0;
    await req('POST', `${P}/reverse`, U.partner, 'partner', { movement_id: K, reason: 'yanlış giriş', client_key: B });
    await req('GET', `${P}/ledger?booking_id=${B}`, U.crew, 'crew');
    await req('GET', `${P}/movements`, U.sa, 'super_admin');
    const all = sqlOf().filter((t) => /fin\.\w+\(/.test(t));
    expect(all.some((t) => /_fx\(/.test(t))).toBe(false);
    expect(all.some((t) => t.includes('fin.reverse('))).toBe(true);
    expect(all.some((t) => t.includes('fin.ledger('))).toBe(true);
    expect(all.some((t) => t.includes('fin.movements('))).toBe(true);
    expect((await req('GET', `${P}/movements?kind=tip`, U.sa, 'super_admin')).status).toBe(400);
  });

  it('approve_agency_request → cy.fin_fx_agency yok', async () => {
    await req('POST', '/rest/v1/rpc/approve_agency_request', U.partner, 'partner', { p_request_id: K, p_total_price: 700, p_channel_id: null, p_user_id: U.partner });
    expect(JSON.stringify(H.state.wrc.at(-1)!.trace)).not.toContain('cy.fin_fx_agency');
  });
});
