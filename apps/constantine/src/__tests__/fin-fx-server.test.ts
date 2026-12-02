/**
 * PARCA-F5 §5, §8.1 (fin-fx-server) — FIN_LEDGER=on + FIN_FX=on (+ OWNER_LAYER=on): gerçek server.ts kablolaması (DB sahte).
 *   F5 rotaları kayıtlı (yakalayıcıdan önce); girişsiz 401, girdi 400, yönetici dışı refresh 403, 2 dk içinde 429;
 *   collect → fin.collect_fx, reverse → fin.reverse_fx, ledger → fin.ledger_fx, movements → fin.movements_fx (+ yeni türler);
 *   status fx:true (+1 ayrı sorgu; 0036 yoksa false); approve_agency_request RPC'de cy.fin_fx_agency GUC'u; açılış satırı;
 *   refresh dış isteği yalnız Accept + User-Agent ile; log'da kişisel veri yok.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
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
process.env.FIN_FX = 'on';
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

describe('kablolama (FIN_FX açık)', () => {
  it('F5 rotaları kayıtlı, yakalayıcıdan önce', () => {
    const routes = server.app.routes;
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    const fin = routes.filter((r) => r.path.startsWith(`${P}/`));
    expect(fin.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      `GET ${P}/currencies`, `GET ${P}/escrow`, `GET ${P}/fx`, `GET ${P}/fx/latest`, `GET ${P}/ledger`, `GET ${P}/movements`,
      `GET ${P}/reconcile`, `GET ${P}/settings`, `GET ${P}/status`,
      `POST ${P}/adopt`, `POST ${P}/agency`, `POST ${P}/close`, `POST ${P}/collect`, `POST ${P}/collect/quote`, `POST ${P}/currencies`,
      `POST ${P}/escrow/payout`, `POST ${P}/fx/refresh`, `POST ${P}/reverse`, `POST ${P}/settings`,
    ]);
    for (const r of fin) expect(routes.indexOf(r)).toBeLessThan(iCatch);
  });

  it('açılış: [fin] fx=on', () => {
    expect(bootLogs).toContain('[fin] fx=on');
  });
});

describe('status', () => {
  it('fx:true (+1 ayrı sorgu, ilk dört metin aynı); 0036 yoksa false', async () => {
    const r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: true, conflict: false, cancel: false, fx: true, partnership: false, kasa: false, cutover: null });
    const q = H.state.wrc.at(-1)!.trace.map((t) => String(t.text ?? '')).filter((t) => /to_regclass/.test(t));
    expect(q).toHaveLength(2);
    expect(q[0]).toContain("to_regclass('fin.currency') IS NOT NULL AS fx_installed");
    expect(q[1]).toContain("to_regclass('fin.movement') IS NOT NULL AS installed");
    expect(q[1]).not.toContain('fin.currency');
    H.state.fxInstalled = false;
    expect((await (await req('GET', `${P}/status`, U.crew, 'crew')).json() as any).fx).toBe(false);
  });
});

describe('defter uçları F5 fonksiyonlarına', () => {
  it('collect → fin.collect_fx (herhangi bir 3 harfli kod, F5 alanları); reverse → reverse_fx; ledger → ledger_fx; movements → movements_fx', async () => {
    const body = { booking_id: B, amount: '100', currency: 'GBP', method: 'cash', client_key: K, tip: { amount: '5', currency: 'EUR' },
      change: { amount: '10', currency: 'TRY' }, card_fee: { apply: false }, manual_rates: { GBP: '66.5' }, expect: { rate: '66.5' } };
    expect((await req('POST', `${P}/collect`, U.crew, 'crew', body)).status).toBe(200);
    const c = H.state.wrc.at(-1)!.trace.find((t) => /fin\.collect_fx/.test(String(t.unsafe)))!;
    expect(String(c.unsafe)).toBe('SELECT fin.collect_fx($1::text::jsonb) AS r');
    expect(JSON.parse((c.params as string[])[0]!)).toEqual({ booking_id: B, amount: '100', currency: 'GBP', method: 'cash', client_key: K, dup_ok: false,
      tip: { amount: '5', currency: 'EUR' }, change: { amount: '10', currency: 'TRY' }, card_fee: { apply: false }, manual_rates: { GBP: '66.5' },
      expect: { rate: '66.5' } });
    expect((await req('POST', `${P}/collect`, U.crew, 'crew', { ...body, currency: 'gbp' })).status).toBe(400);
    expect((await req('POST', `${P}/reverse`, U.partner, 'partner', { movement_id: K, reason: 'yanlış giriş', client_key: B })).status).toBe(200);
    expect(sqlOf().some((t) => t.includes('fin.reverse_fx('))).toBe(true);
    expect((await req('GET', `${P}/ledger?booking_id=${B}`, U.crew, 'crew')).status).toBe(200);
    expect(sqlOf().some((t) => t.includes('fin.ledger_fx('))).toBe(true);
    expect((await req('GET', `${P}/movements?kind=tip`, U.sa, 'super_admin')).status).toBe(200);
    expect(sqlOf().some((t) => t.includes('fin.movements_fx('))).toBe(true);
    expect((await req('GET', `${P}/movements?kind=nope`, U.sa, 'super_admin')).status).toBe(400);
  });

  it('CSV: kur sütunları eklenir', async () => {
    H.state.movementsPages = [{ rows: [{ kind: 'tip', amount_minor: 500, currency: 'EUR', rate: '55.1053', rate_source: 'tcmb_cash_buy', exchange_rate: 54,
      fx_diff_try_minor: null }], next_cursor: null }];
    const r = await req('GET', `${P}/movements?format=csv`, U.sa, 'super_admin');
    const text = await r.text();
    expect(text.split('\r\n')[0]).toContain('Kur;Kur kaynağı;Rezervasyon kuru;Kur farkı (TL);Kart farkı %');
    expect(text.split('\r\n')[1]).toContain('Bahşiş (emanet)');
    expect(text.split('\r\n')[1]).toContain('55,1053;TCMB efektif alış;54;;');
  });
});

describe('F5 uçları', () => {
  it('girişsiz 401; girdi 400; DB fonksiyon adları', async () => {
    for (const [m, p, b] of [['GET', '/fx?currency=EUR'], ['GET', '/fx/latest'], ['POST', '/fx/refresh', {}], ['POST', '/collect/quote', {}],
      ['GET', '/currencies'], ['POST', '/currencies', { code: 'CHF' }], ['GET', '/settings'], ['POST', '/settings', { fx_margin_pct: '1' }],
      ['GET', '/escrow'], ['POST', '/escrow/payout', {}]] as const) {
      expect((await req(m, `${P}${p}`, null, 'anon', b)).status, `${m} ${p}`).toBe(401);
    }
    expect((await req('GET', `${P}/fx?currency=eur`, U.crew, 'crew')).status).toBe(400);
    expect((await req('GET', `${P}/fx?currency=EUR&channel=atm`, U.crew, 'crew')).status).toBe(400);
    expect((await req('GET', `${P}/fx?currency=EUR&direction=x`, U.crew, 'crew')).status).toBe(400);
    expect((await req('POST', `${P}/currencies`, U.sa, 'super_admin', { code: 'chf' })).status).toBe(400);
    expect((await req('POST', `${P}/settings`, U.sa, 'super_admin', { fx_margin_pct: '1.234' })).status).toBe(400);
    expect((await req('POST', `${P}/settings`, U.sa, 'super_admin', { other: 1 })).status).toBe(400);
    expect((await req('POST', `${P}/settings`, U.sa, 'super_admin', {})).status).toBe(400);
    expect((await req('GET', `${P}/escrow?boat_id=x`, U.crew, 'crew')).status).toBe(400);
    expect((await req('POST', `${P}/escrow/payout`, U.sa, 'super_admin', { boat_id: B, holder_id: K, currency: 'TRY', amount: '10', note: 'x', client_key: K })).status).toBe(400);
    H.state.wrc.length = 0;
    expect((await req('GET', `${P}/fx?currency=EUR&date=2026-12-01&channel=cash&direction=in`, U.crew, 'crew')).status).toBe(200);
    expect((await req('GET', `${P}/fx/latest`, U.crew, 'crew')).status).toBe(200);
    expect((await req('POST', `${P}/collect/quote`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash' })).status).toBe(200);
    expect((await req('GET', `${P}/currencies`, U.crew, 'crew')).status).toBe(200);
    expect((await req('POST', `${P}/currencies`, U.sa, 'super_admin', { code: 'CHF' })).status).toBe(200);
    expect((await req('GET', `${P}/settings`, U.crew, 'crew')).status).toBe(200);
    expect((await req('POST', `${P}/settings`, U.sa, 'super_admin', { fx_margin_pct: 1.5, card_fee_individual_channels: [B] })).status).toBe(200);
    expect((await req('GET', `${P}/escrow?boat_id=${B}`, U.crew, 'crew')).status).toBe(200);
    expect((await req('POST', `${P}/escrow/payout`, U.sa, 'super_admin', { boat_id: B, holder_id: K, currency: 'TRY', amount: '10', note: 'dağıtıldı', client_key: K })).status).toBe(200);
    const fns = sqlOf().filter((t) => /fin\.\w+\(/.test(t)).map((t) => /fin\.(\w+)\(/.exec(t)![1]);
    expect(fns).toEqual(['fx_quote', 'fx_latest', 'collect_quote', 'currencies', 'currency_set', 'settings', 'settings_set', 'escrow', 'tip_payout']);
    const q = H.state.wrc.flatMap((w) => w.trace).find((t) => /fin\.fx_quote/.test(String(t.unsafe)))!;
    expect(JSON.parse((q.params as string[])[0]!)).toEqual({ currency: 'EUR', date: '2026-12-01', channel: 'cash', direction: 'in' });
    const s = H.state.wrc.flatMap((w) => w.trace).find((t) => /fin\.settings_set/.test(String(t.unsafe)))!;
    expect(JSON.parse((s.params as string[])[0]!)).toEqual({ fx_margin_pct: '1.5', card_fee_individual_channels: [B] });
  });

  it('DB hataları: rate_unavailable 422, rate_changed 409 (detay), crm_guard_fin_manual_rate 403 + ret kaydı, escrow_insufficient 422', async () => {
    H.state.finThrow = { code: 'P0001', message: 'rate_unavailable', detail: '{"needs_manual":["EUR"]}' };
    let r = await req('POST', `${P}/collect`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash', client_key: K, currency: 'TRY' });
    expect(r.status).toBe(422);
    expect(await r.json()).toEqual({ error: 'unprocessable', code: 'rate_unavailable', detail: { needs_manual: ['EUR'] } });
    H.state.finThrow = { code: 'P0001', message: 'rate_changed', detail: '{"legs":[]}' };
    r = await req('POST', `${P}/collect`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash', client_key: K });
    expect(r.status).toBe(409);
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_manual_rate', message: 'Kuru elle yalnız yönetici, ortak ya da kaptan girebilir.', routine: 'exec_stmt_raise' };
    r = await req('POST', `${P}/collect`, U.crew, 'crew', { booking_id: B, amount: '10', method: 'cash', client_key: K, manual_rates: { EUR: '50' } });
    expect(r.status).toBe(403);
    expect(H.state.denied.length).toBe(1);
    H.state.finThrow = { code: 'P0001', message: 'escrow_insufficient', detail: '{"balance_minor":100}' };
    r = await req('POST', `${P}/escrow/payout`, U.sa, 'super_admin', { boat_id: B, holder_id: K, currency: 'TRY', amount: '10', note: 'dağıtıldı', client_key: K });
    expect(r.status).toBe(422);
  });

  it('fx/refresh: yönetici değil 403 (dış istek yok); 2 dk içinde 429; başarı: yalnız Accept + User-Agent, sonra fin.fx_ingest', async () => {
    const xml = fs.readFileSync(path.join(__dirname, 'fixtures', 'tcmb', 'today-2026-12-02.xml'), 'utf8');
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(xml, { status: 200 }) as any);
    expect((await req('POST', `${P}/fx/refresh`, U.partner, 'partner', {})).status).toBe(403);
    H.state.fxRefresh = { admin: false, recent: false };
    expect((await req('POST', `${P}/fx/refresh`, U.sa, 'super_admin', {})).status).toBe(403);
    H.state.fxRefresh = { admin: true, recent: true };
    const tooSoon = await req('POST', `${P}/fx/refresh`, U.sa, 'super_admin', {});
    expect(tooSoon.status).toBe(429);
    expect(await tooSoon.json()).toEqual({ error: 'too_many_requests', code: 'too_soon' });
    expect(f).not.toHaveBeenCalled();
    H.state.fxRefresh = { admin: true, recent: false };
    // sahte Response'un url'si boş → host kontrolü TCMB_URL'e düşer
    H.state.finResult = { ok: true, inserted: 22, changed: 0 };
    const r = await req('POST', `${P}/fx/refresh`, U.sa, 'super_admin', {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, bulletin_date: '2026-12-02', inserted: 22, changed: 0 });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]! as [string, any];
    expect(url).toBe('https://www.tcmb.gov.tr/kurlar/today.xml');
    expect(init.headers).toEqual({ Accept: 'application/xml', 'User-Agent': 'Mozilla/5.0' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const ing = H.state.wrc.at(-1)!.trace.find((t) => /fin\.fx_ingest/.test(String(t.unsafe)))!;
    const payload = JSON.parse((ing.params as string[])[0]!);
    expect(payload).toMatchObject({ ok: true, trigger: 'manual', bulletin_date: '2026-12-02', bulletin_no: '2026/227' });
    expect(payload.rows).toHaveLength(22);
    expect(logs.some((l) => l === '[fin] fx fetch ok trigger=manual bulletin=2026-12-02 inserted=22 changed=0')).toBe(true);
    for (const l of logs) expect(l).not.toMatch(/@|example|Bearer/);
  });
});

describe('S4-1 acente onayı (PARCA-F5 §3.3)', () => {
  const rpc = (fn: string, body: Record<string, unknown>) => req('POST', `/rest/v1/rpc/${fn}`, U.partner, 'partner', body);
  it('approve_agency_request → RPC\'den önce set_config(cy.fin_fx_agency, EUR); başka RPC → GUC yok', async () => {
    await rpc('approve_agency_request', { p_request_id: K, p_total_price: 700, p_channel_id: null, p_user_id: U.partner });
    const t = H.state.wrc.at(-1)!.trace;
    const iSet = t.findIndex((x) => String(x.text ?? '').includes("set_config('cy.fin_fx_agency', 'EUR', true)"));
    const iRpc = t.findIndex((x) => String(x.unsafe ?? '').includes('public."approve_agency_request"'));
    expect(iSet).toBeGreaterThanOrEqual(0);
    expect(iRpc).toBeGreaterThan(iSet);
    await rpc('approve_booking', { p_id: K });
    expect(JSON.stringify(H.state.wrc.at(-1)!.trace)).not.toContain('cy.fin_fx_agency');
  });
});
