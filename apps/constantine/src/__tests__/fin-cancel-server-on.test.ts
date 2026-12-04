/**
 * SPEC-FIN F4, PARCA-F4 §5, §7.2 — FIN_LEDGER=on + FIN_CANCEL=on (OWNER_LAYER=on): gerçek server.ts kablolaması (DB sahte).
 *   iptal uçları defter uçlarıyla, fnAuthz'den sonra, yakalayıcıdan önce; FN_RULES fin → activeKnown; ports aynı;
 *   açılışta tek satır [fin] cancel=on; fin/status metni cinstalled içerir (0034 yoksa cancel:false); girişsiz 401;
 *   girdi doğrulama 400; DB hata eşlemesi (403 self_approve + ret kaydı, 409 request_stale, 409 booking_conflict);
 *   takvim işi yalnız COMMIT'ten SONRA ve gövdede `calendar` (hata → 200 + ok:false; işlem hata verirse çağrılmaz);
 *   fin/movements kind=refund|forfeit kabul.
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
process.env.FIN_CANCEL = 'on';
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

describe('kablolama', () => {
  it('iptal uçları defter uçlarıyla; fnAuthz\'den sonra, yakalayıcıdan önce; FN_RULES fin; ports aynı', async () => {
    const routes = server.app.routes;
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const fin = routes.filter((r) => r.path.startsWith('/functions/v1/fin/'));
    const iFin = routes.findIndex((r) => r.path.startsWith('/functions/v1/fin/'));
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    expect(iFin).toBeGreaterThan(iGate);
    expect(iCatch).toBeGreaterThan(iFin);
    const cancel = fin.map((r) => `${r.method} ${r.path}`).filter((x) => /cancel|requests|change-request/.test(x)).sort();
    expect(cancel).toEqual([
      'GET /functions/v1/fin/cancel/report', 'GET /functions/v1/fin/cancel/state', 'GET /functions/v1/fin/requests',
      'POST /functions/v1/fin/cancel', 'POST /functions/v1/fin/cancel/:id/revert', 'POST /functions/v1/fin/change-request',
      'POST /functions/v1/fin/requests/:id/approve', 'POST /functions/v1/fin/requests/:id/reject',
      'POST /functions/v1/fin/requests/:id/withdraw',
    ]);
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    const ports = (await (await req('GET', '/functions/v1/', null, 'anon')).json() as any).ports as string[];
    expect(ports).not.toContain('fin');
  });

  it('açılışta tek satır [fin] cancel=on (0034 kontrolü)', () => {
    expect(bootSql.some((t) => /to_regclass\('fin\.cancel_request'\) IS NOT NULL AS ok/.test(t))).toBe(true);
    expect(bootLogs.filter((l) => l === '[fin] cancel=on')).toHaveLength(1);
  });

  it('fin/status: metin cinstalled içerir; cancel = 0034 kurulu mu', async () => {
    const j = (await (await req('GET', `${P}/status`, U.crew, 'crew')).json()) as any;
    expect(j).toMatchObject({ ledger: true, cancel: true, conflict: false, partnership: false });
    const st = String(H.state.wrc.at(-1)!.trace.find((t) => /AS active/.test(String(t.unsafe ?? t.text)))!.unsafe);
    expect(st).toBe("SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed, to_regclass('fin.cancel_request') IS NOT NULL AS cinstalled");
    H.state.cinstalled = false;
    expect(((await (await req('GET', `${P}/status`, U.crew, 'crew')).json()) as any).cancel).toBe(false);
  });

  it('girişsiz 401 (her uç)', async () => {
    for (const [m, p] of [['POST', `${P}/cancel`], ['GET', `${P}/requests`], ['GET', `${P}/cancel/state?target_id=${B}`],
      ['GET', `${P}/cancel/report`], ['POST', `${P}/requests/${R}/approve`], ['POST', `${P}/cancel/${R}/revert`],
      ['POST', `${P}/change-request`]] as const) {
      expect((await req(m, p, null, 'anon', m === 'POST' ? {} : undefined)).status, p).toBe(401);
    }
  });
});

describe('istekler', () => {
  it('POST cancel: istek bağlamında fin.cancel_open(ayrıştırılmış gövde); requested → takvim çağrılmaz', async () => {
    H.state.finResult = { ok: true, mode: 'requested', request: { id: R }, booking_id: B };
    const r = await req('POST', `${P}/cancel`, U.crew, 'crew', cancelBody({ refund_type: 'partial', refund_amount: '40.5', note: ' not ' }));
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.calendar).toBeUndefined();
    const f = lastFinCall();
    expect(f.text).toBe('SELECT fin.cancel_open($1::text::jsonb) AS r');
    expect(f.ctx.userId).toBe(U.crew);
    expect(f.arg).toEqual({ target_kind: 'booking', target_id: B, reason_code: 'guest', client_key: K, approve_now: false,
      note: 'not', refund_type: 'partial', refund_amount: '40.5' });
    expect(calls).toEqual([]);
    expect(logs.some((l) => l.startsWith(`[fin] cancel ok booking=${B} ms=`))).toBe(true);
  });

  it('iptal edildi → takvim bir kez, COMMIT\'ten SONRA; gövdede calendar; takvim hatası → 200 + ok:false', async () => {
    H.state.finResult = { ok: true, mode: 'cancelled', request: { id: R }, booking_id: B, calendar_booking: B };
    const r = await req('POST', `${P}/cancel`, U.captain, 'captain', cancelBody());
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).calendar).toEqual({ ok: true, event_removed: true });
    expect(calls).toEqual([`${B}|after`]);
    expect(logs).toContain('[fin] cancel calendar ok');
    calendarImpl = async () => { throw new Error('Calendar delete failed: 500'); };
    const r2 = await req('POST', `${P}/requests/${R}/approve`, U.partner, 'partner', {});
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any).calendar).toEqual({ ok: false, error_code: 'google_500' });
    expect(logs).toContain('[fin] cancel calendar fail code=google_500');
    calendarImpl = async () => ({ skipped: 'boat_not_connected' });
    const r3 = await req('POST', `${P}/cancel/${R}/revert`, U.partner, 'partner', { reason: 'yanlış iptal', client_key: K });
    expect(((await r3.json()) as any).calendar).toEqual({ ok: true, skipped: 'boat_not_connected' });
    expect(lastFinCall().arg).toEqual({ id: R, reason: 'yanlış iptal', client_key: K });
  });

  it('işlem hata verirse takvim çağrılmaz; 409 booking_conflict (Geri al) mesajla', async () => {
    H.state.finThrow = { code: '23P01', constraint_name: 'crm_guard_fin_conflict', routine: 'exec_stmt_raise',
      message: 'Çakışma: 10:00–12:00 dolu', detail: '{"nearest":"2026-12-14T13:00"}' };
    const r = await req('POST', `${P}/cancel/${R}/revert`, U.partner, 'partner', { reason: 'yanlış iptal', client_key: K });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'conflict', code: 'booking_conflict', message: 'Çakışma: 10:00–12:00 dolu', detail: { nearest: '2026-12-14T13:00' } });
    expect(calls).toEqual([]);
  });

  it('kendi talebi → 403 forbidden + mesaj + ret kaydı; bayat → 409 request_stale (detail); bad_refund → 422', async () => {
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_self_approve', routine: 'exec_stmt_raise', message: 'Kendi talebini onaylayamazsın.' };
    const r = await req('POST', `${P}/requests/${R}/approve`, U.partner, 'partner', {});
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden', message: 'Kendi talebini onaylayamazsın.' });
    expect(H.state.denied.length).toBe(1);
    expect(JSON.stringify(H.state.denied[0])).toContain('crm_guard_fin_self_approve');
    H.state.finThrow = { code: 'P0001', message: 'request_stale', detail: '{"reason":"money_changed"}' };
    const s = await req('POST', `${P}/requests/${R}/approve`, U.partner, 'partner', {});
    expect([s.status, await s.json()]).toEqual([409, { error: 'conflict', code: 'request_stale', detail: { reason: 'money_changed' } }]);
    H.state.finThrow = { code: 'P0001', message: 'bad_refund', detail: '{"s_cash_minor":0}' };
    const b = await req('POST', `${P}/cancel`, U.crew, 'crew', cancelBody({ refund_type: 'full' }));
    expect(b.status).toBe(422);
  });

  it('girdi doğrulama 400 (field)', async () => {
    const cases: Array<[string, string, unknown, string]> = [
      ['POST', `${P}/cancel`, cancelBody({ refund_type: 'partial' }), 'refund_amount'],
      ['POST', `${P}/cancel`, cancelBody({ reason_code: 'other' }), 'note'],
      ['POST', `${P}/cancel`, cancelBody({ target_id: 'x' }), 'target_id'],
      ['POST', `${P}/requests/${R}/reject`, { note: 'kısa' }, 'note'],
      ['POST', `${P}/requests/x/approve`, {}, 'id'],
      ['POST', `${P}/cancel/${R}/revert`, { reason: 'abc', client_key: K }, 'reason'],
      ['POST', `${P}/change-request`, { booking_id: B, changes: {}, client_key: K }, 'changes'],
      ['GET', `${P}/requests?limit=0`, undefined, 'limit'],
      ['GET', `${P}/cancel/report?from=2026-01-01&to=2027-06-01`, undefined, 'to'],
      ['GET', `${P}/cancel/state?target_id=x`, undefined, 'target_id'],
    ];
    for (const [m, p, body, field] of cases) {
      const r = await req(m, p, U.sa, 'super_admin', body);
      expect([r.status, ((await r.json()) as any).field], p).toEqual([400, field]);
    }
    expect(H.state.wrc.filter((w) => w.trace.some((t) => /fin\.(cancel|request|change)/.test(String(t.unsafe ?? ''))))).toHaveLength(0);
  });

  it('GET uçları sessiz (başarı log satırı yok); requests / state / report doğru fonksiyona', async () => {
    H.state.finResult = { rows: [], next_cursor: null, pending_count: 2 };
    expect((await req('GET', `${P}/requests?status=pending&mine=1`, U.crew, 'crew')).status).toBe(200);
    expect(lastFinCall()).toMatchObject({ text: 'SELECT fin.requests_list($1::text::jsonb) AS r', arg: { status: 'pending', mine: true } });
    await req('GET', `${P}/cancel/state?target_id=${B}&refund_amount=10`, U.crew, 'crew');
    expect(lastFinCall()).toMatchObject({ text: 'SELECT fin.cancel_state($1::text::jsonb) AS r', arg: { target_kind: 'booking', target_id: B, refund_amount: '10' } });
    await req('GET', `${P}/cancel/report?from=2026-12-01&to=2026-12-31`, U.partner, 'partner');
    expect(lastFinCall()).toMatchObject({ text: 'SELECT fin.cancel_report($1::text::jsonb) AS r', arg: { from: '2026-12-01', to: '2026-12-31' } });
    expect(logs.filter((l) => / ok /.test(l))).toEqual([]);
  });

  it('change-request ve withdraw/reject doğru gövdeyle', async () => {
    await req('POST', `${P}/change-request`, U.captain, 'captain', { booking_id: B, changes: { total_price: 650, exchange_rate: '35.5' }, client_key: K });
    expect(lastFinCall().arg).toEqual({ booking_id: B, changes: { total_price: '650', exchange_rate: '35.5' }, client_key: K });
    await req('POST', `${P}/requests/${R}/withdraw`, U.captain, 'captain');
    expect(lastFinCall().arg).toEqual({ id: R, action: 'withdraw' });
    await req('POST', `${P}/requests/${R}/reject`, U.partner, 'partner', { note: ' tur yapılacak ' });
    expect(lastFinCall().arg).toEqual({ id: R, action: 'reject', note: 'tur yapılacak' });
  });

  it('hesaplaşma yükleyicisi: 0034 kontrolü + iadesiz kapora sorgusu; girdide forfeits', async () => {
    const { loadSettlementInput, _resetCancelReady } = await import('../settlement.js');
    _resetCancelReady();
    const inp = await loadSettlementInput(B, '2026-12-01', '2026-12-31');
    expect(inp.forfeits).toEqual([]);
    expect(H.state.globalSql.some((q) => /to_regclass\('fin\.cancel_request'\)/.test(String(q.text)))).toBe(true);
    H.state.cinstalled = false;
    _resetCancelReady();
    const inp2 = await loadSettlementInput(B, '2026-12-01', '2026-12-31');
    expect('forfeits' in inp2).toBe(false);
    expect(logs.filter((l) => l === '[fin] FIN_CANCEL=on ama 0034 uygulanmamış → iadesiz kapora okunmaz')).toHaveLength(1);
    await loadSettlementInput(B, '2026-12-01', '2026-12-31');
    expect(logs.filter((l) => l === '[fin] FIN_CANCEL=on ama 0034 uygulanmamış → iadesiz kapora okunmaz')).toHaveLength(1);
  });

  it('fin/movements kind=refund|forfeit kabul (FIN_CANCEL açık)', async () => {
    H.state.finResult = { rows: [], totals: {}, next_cursor: null };
    for (const k of ['refund', 'forfeit']) {
      expect((await req('GET', `${P}/movements?kind=${k}`, U.sa, 'super_admin')).status, k).toBe(200);
    }
    expect((await req('GET', `${P}/movements?kind=gift`, U.sa, 'super_admin')).status).toBe(400);
  });
});
