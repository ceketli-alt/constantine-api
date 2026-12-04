/**
 * SPEC-FIN §2.3, §4.9; PARCA-1 §4, §6.1 — FIN_LEDGER=on (+ OWNER_LAYER=on): gerçek server.ts kablolaması (DB sahte).
 *   fin rotaları fnAuthz'den sonra, /functions/v1/:fn yakalayıcısından önce; FN_RULES fin → activeKnown; girişsiz 401;
 *   status (her girişli aktif kullanıcı; 0029 yoksa ledger=false); rpc/record_collection ve skip_collection agency 409
 *   fin_ledger_active, follow_up / undo geçer; girdi doğrulama 400; istek bağlamı + X-Client-Batch; DB hata eşlemesi ve
 *   crm_guard_fin_* ret kaydı; adopt / reconcile JWT ön kontrolü; Hareketler CSV; açılışta drift satırı; log'da kişisel veri yok.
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
const { FN_RULES, fnAuthz } = await import('../fn-authz.js');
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
const U = {
  sa: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1',
  crew: '00000000-0000-4000-8000-0000000000c2', pasif: '00000000-0000-4000-8000-0000000000c3',
};
const B = '11111111-1111-4111-8111-111111111111';
const K = '22222222-2222-4222-8222-222222222222';

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = true; H.state.movementsPages = [];
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true },
    [U.crew]: { role: 'crew', active: true }, [U.pasif]: { role: 'crew', active: false } };
  _resetDenied();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); delete process.env.RLS_FN_CHECKS; });

async function req(method: string, path: string, sub: string | null, jwtRole: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { ...headers };
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${path}`, { method, headers: h, body: b }));
}
const collectBody = (over: Record<string, unknown> = {}) => ({ booking_id: B, amount: '150.50', method: 'cash', client_key: K, ...over });

describe('kablolama', () => {
  it('fin rotaları fnAuthz\'den sonra, yakalayıcıdan önce; FN_RULES fin → activeKnown; ports listesinde fin yok', async () => {
    const routes = server.app.routes;
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const iFin = routes.findIndex((r) => r.path.startsWith('/functions/v1/fin/'));
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    expect(iFin).toBeGreaterThan(iGate);
    expect(iCatch).toBeGreaterThan(iFin);
    expect(routes.filter((r) => r.path.startsWith('/functions/v1/fin/')).map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /functions/v1/fin/ledger', 'GET /functions/v1/fin/movements', 'GET /functions/v1/fin/reconcile', 'GET /functions/v1/fin/status',
      'POST /functions/v1/fin/adopt', 'POST /functions/v1/fin/agency', 'POST /functions/v1/fin/close', 'POST /functions/v1/fin/collect',
      'POST /functions/v1/fin/reverse',
    ]);
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    const ports = (await (await req('GET', '/functions/v1/', null, 'anon')).json() as any).ports as string[];
    expect(ports).not.toContain('fin');
  });

  it('açılışta drift satırı (bir kez, kişisel veri yok)', () => {
    expect(bootLogs.filter((l) => l.startsWith('[fin] drift='))).toEqual(['[fin] drift=0']);
  });
});

describe('status', () => {
  it('girişsiz 401; aktif her rol 200 (yalnız yönetici değil); pasif 403; 0029 yoksa ledger=false', async () => {
    expect((await req('GET', '/functions/v1/fin/status', null, 'anon')).status).toBe(401);
    for (const [u, role] of [[U.sa, 'super_admin'], [U.crew, 'crew'], [U.partner, 'partner']] as const) {
      const r = await req('GET', '/functions/v1/fin/status', u, role);
      expect(r.status, role).toBe(200);
      expect(await r.json()).toEqual({ ledger: true, conflict: false, cancel: false, fx: false, partnership: false, kasa: false, cutover: null });
    }
    expect((await req('GET', '/functions/v1/fin/status', U.pasif, 'crew')).status).toBe(403);
    // F3 kapalı (FIN_CONFLICT yok): sorgu metni F1'deki ile aynı (conflict_installed sütunu yok); conflict uçları yok
    const stText = H.state.wrc.map((w) => w.trace.map((t) => String(t.text ?? '')).join('\n')).join('\n');
    expect(stText).toContain('AS installed');
    expect(stText).not.toContain('conflict_installed');
    const cc = await req('POST', '/functions/v1/fin/conflict/check', U.sa, 'super_admin', {});
    expect([cc.status, ((await cc.json()) as any).error]).toEqual([404, 'function_not_found']);
    H.state.installed = false;
    expect(((await (await req('GET', '/functions/v1/fin/status', U.sa, 'super_admin')).json()) as any).ledger).toBe(false);
  });
});

describe('RPC kesici', () => {
  it('record_collection ve skip_collection agency 409 fin_ledger_active (DB\'ye gitmez); follow_up ve undo geçer', async () => {
    for (const [fn, body] of [['record_collection', { p_booking_id: B, p_mode: 'full', p_amount: 1, p_method: 'cash' }],
      ['skip_collection', { p_booking_id: B, p_reason: 'agency', p_note: null }]] as const) {
      H.state.wrc.length = 0;
      const r = await req('POST', `/rest/v1/rpc/${fn}`, U.crew, 'crew', body);
      expect(r.status, fn).toBe(409);
      expect(await r.json()).toEqual({ message: 'Tahsilatlar artık hareket kaydında. Sayfayı yenileyin.', code: 'fin_ledger_active' });
      expect(H.state.wrc, fn).toHaveLength(0);
    }
    expect(logs).toContain('[fin] rpc blocked fn=record_collection');
    for (const [fn, body] of [['skip_collection', { p_booking_id: B, p_reason: 'follow_up' }], ['undo_skip_collection', { p_booking_id: B }]] as const) {
      expect((await req('POST', `/rest/v1/rpc/${fn}`, U.crew, 'crew', body)).status, fn).toBe(200);
    }
  });
});

describe('uçlar', () => {
  it('girişsiz 401 (her uç)', async () => {
    for (const [m, p] of [['GET', '/functions/v1/fin/ledger?booking_id=' + B], ['POST', '/functions/v1/fin/collect'], ['POST', '/functions/v1/fin/reverse'],
      ['POST', '/functions/v1/fin/agency'], ['POST', '/functions/v1/fin/close'], ['POST', '/functions/v1/fin/adopt'],
      ['GET', '/functions/v1/fin/movements'], ['GET', '/functions/v1/fin/reconcile']] as const) {
      expect((await req(m, p, null, 'anon', m === 'POST' ? collectBody() : undefined)).status, p).toBe(401);
    }
  });

  it('collect: istek bağlamında fin.collect, tutar DİZE olarak; X-Client-Batch; log satırında kişisel veri yok', async () => {
    H.state.finResult = { ok: true, movement: { id: K, booking_id: B }, summary: { S: 15050 }, migrated: 0 };
    const r = await req('POST', '/functions/v1/fin/collect', U.crew, 'crew', collectBody({ amount: 150.5, date: '2026-12-01' }),
      { 'X-Client-Batch': '00000000-0000-4000-8000-00000000cb01' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(H.state.finResult);
    const w = H.state.wrc.at(-1)!;
    expect(w.ctx).toMatchObject({ userId: U.crew, role: 'crew', clientBatch: '00000000-0000-4000-8000-00000000cb01' });
    const call = w.trace.find((t) => /fin\.collect/.test(String(t.unsafe)))!;
    expect(JSON.parse(String((call.params as unknown[])[0]))).toEqual({
      booking_id: B, amount: '150.5', method: 'cash', client_key: K, dup_ok: false, business_date: '2026-12-01' });
    const line = logs.find((l) => l.startsWith('[fin] collect ok'))!;
    expect(line).toMatch(new RegExp(`^\\[fin\\] collect ok booking=${B} ms=\\d+$`));
  });

  it('girdi doğrulama 400 bad_request + field', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['/collect', collectBody({ amount: '1.234' }), 'amount'], ['/collect', collectBody({ amount: 0 }), 'amount'],
      ['/collect', collectBody({ amount: '-5' }), 'amount'], ['/collect', collectBody({ currency: 'GBP' }), 'currency'],
      ['/collect', collectBody({ method: 'agency' }), 'method'], ['/collect', collectBody({ date: '2026-13-01' }), 'date'],
      ['/collect', collectBody({ client_key: 'x' }), 'client_key'], ['/collect', collectBody({ booking_id: 'x' }), 'booking_id'],
      ['/collect', collectBody({ price: '1e3' }), 'price'], ['/collect', collectBody({ overpay_class: 'gift' }), 'overpay_class'],
      ['/reverse', { movement_id: K, reason: 'kısa', client_key: K }, 'reason'], ['/close', { booking_id: B, reason: '', client_key: K }, 'reason'],
      ['/agency', { booking_id: B, client_key: 'nope' }, 'client_key'],
    ];
    for (const [p, body, field] of cases) {
      const r = await req('POST', `/functions/v1/fin${p}`, U.sa, 'super_admin', body);
      expect(r.status, `${p} ${field}`).toBe(400);
      expect(await r.json(), `${p} ${field}`).toEqual({ error: 'bad_request', code: 'bad_request', field });
    }
    expect((await req('GET', '/functions/v1/fin/ledger?booking_id=x', U.sa, 'super_admin')).status).toBe(400);
    expect((await req('GET', '/functions/v1/fin/movements?from=2026-01-01&to=2027-06-01', U.sa, 'super_admin')).status).toBe(400);
    expect((await req('GET', '/functions/v1/fin/movements?kind=gift', U.sa, 'super_admin')).status).toBe(400);
    expect(H.state.wrc).toHaveLength(0);
  });

  it('DB bekçisi → 403 + Türkçe mesaj + ret kaydı (crm_guard_fin_*); P0001 kodu → 409/422 + detail', async () => {
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_holder', routine: 'exec_stmt_raise', message: 'Tahsil eden olarak yalnız kendini yazabilirsin.' };
    const r = await req('POST', '/functions/v1/fin/collect', U.crew, 'crew', collectBody({ holder_id: U.sa }));
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden', message: 'Tahsil eden olarak yalnız kendini yazabilirsin.' });
    expect(H.state.denied.at(-1)?.slice(2, 5)).toEqual(['fn', 'fn:fin/collect', 'crm_guard_fin_holder']);
    H.state.finThrow = { code: 'P0001', message: 'possible_duplicate', detail: '{"movement_id":"m1","created_at":"2026-12-02T10:00:00Z"}' };
    const d = await req('POST', '/functions/v1/fin/collect', U.crew, 'crew', collectBody());
    expect(d.status).toBe(409);
    expect(await d.json()).toEqual({ error: 'conflict', code: 'possible_duplicate', detail: { movement_id: 'm1', created_at: '2026-12-02T10:00:00Z' } });
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_reconcile', routine: 'exec_stmt_raise', message: 'Bu rezervasyonun ödeme alanları kayıttan farklı; yönetici bağlamalı.' };
    const rr = await req('POST', '/functions/v1/fin/reverse', U.partner, 'partner', { movement_id: K, reason: 'yanlış giriş', client_key: K });
    expect(rr.status).toBe(409);
    expect((await rr.json() as any).code).toBe('reconcile_required');
    H.state.finThrow = { code: 'XX000', message: 'relation "fin.movement" does not exist' };
    const e = await req('GET', '/functions/v1/fin/ledger?booking_id=' + B, U.sa, 'super_admin');
    expect(e.status).toBe(503);
    expect(await e.json()).toEqual({ error: 'unavailable', code: 'fin_unavailable' });
    expect(logs.join('\n')).not.toMatch(/relation|x@test\.invalid/);
  });

  it('adopt / reconcile: JWT rolü SA değilse ön kontrolde 403 (DB\'ye gitmez); SA geçer', async () => {
    for (const [m, p, body] of [['POST', '/functions/v1/fin/adopt', { booking_id: B, reason: 'eski akış yazdı' }], ['GET', '/functions/v1/fin/reconcile', undefined]] as const) {
      H.state.wrc.length = 0;
      expect((await req(m, p, U.partner, 'partner', body)).status, p).toBe(403);
      expect(H.state.wrc).toHaveLength(0);
      expect((await req(m, p, U.sa, 'super_admin', body)).status, p).toBe(200);
    }
  });

  it('movements JSON ve CSV (UTF-8 BOM, ; ayırıcı, ondalık virgül; sayfaları birleştirir)', async () => {
    H.state.finResult = { rows: [], totals: {}, next_cursor: null };
    const j = await req('GET', '/functions/v1/fin/movements?from=2026-12-01&to=2026-12-31&limit=50', U.partner, 'partner');
    expect(j.status).toBe(200);
    const call = H.state.wrc.at(-1)!.trace.find((t) => /fin\.movements/.test(String(t.text)))!;
    expect(JSON.parse(String((call.values as unknown[])[0]))).toEqual({ from: '2026-12-01', to: '2026-12-31', limit: 50 });
    H.state.movementsPages = [
      { rows: [{ id: 'm1', kind: 'collection', amount_minor: 150050, currency: 'TRY', amount_try_minor: 150050, amount_bc_minor: 150050,
        business_date: '2026-12-01', method: 'cash', holder_name: 'FX Kaptan', guest_name: '=HYPERLINK("x")', reversed_by: null }], next_cursor: '2026-12-01|2026-12-01T10:00:00.000000Z|' + K },
      { rows: [{ id: 'm2', kind: 'reversal', amount_minor: -150050, currency: 'TRY', business_date: '2026-12-02', reason: 'yanlış; tutar' }], next_cursor: null },
    ];
    const c = await req('GET', '/functions/v1/fin/movements?from=2026-12-01&to=2026-12-31&format=csv', U.sa, 'super_admin');
    expect(c.status).toBe(200);
    expect(c.headers.get('content-type')).toContain('text/csv');
    expect(c.headers.get('content-disposition')).toContain('hareketler-2026-12-01-2026-12-31.csv');
    const bytes = new Uint8Array(await c.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);   // UTF-8 BOM (Excel TR)
    const lines = new TextDecoder().decode(bytes).split('\r\n');
    expect(lines[0]!.split(';')[0]).toBe('İşlem tarihi');
    expect(lines[1]).toContain(';Tahsilat;1500,50;TRY;1500,50;');
    expect(lines[1]).toContain(`;"'=HYPERLINK(""x"")";`);   // formül enjeksiyonu: metin hücresi tırnakla başlar
    expect(lines[2]).toContain(';Ters kayıt;-1500,50;');
    expect(lines[2]).toContain('"yanlış; tutar"');
  });
});
