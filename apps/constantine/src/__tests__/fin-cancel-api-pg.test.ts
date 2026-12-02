/**
 * SPEC-FIN F4 uçtan uca (PARCA-F4 §7.3): gerçek server.ts (FIN_LEDGER=on, FIN_CANCEL=on, FIN_CONFLICT=on, OWNER_LAYER=on,
 * RLS_MODE=shadow) + atılabilir PG (0029/0030 + 0032/0033 + 0034/0035). Takvim sahte (_setCalendarOps; dış istek yok).
 *   iptal / onay / Geri al uçları; REST PATCH status=cancelled ve paralı DELETE → 400 + Türkçe mesaj (sahip ret kaydı);
 *   talep listesi görünürlüğü; rapor yetkisi; hesaplaşmada iadesiz kapora; fin/status cancel. Dosya sonunda fin kaldırılır.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL, openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, newBooking, collect, istDay, type FinFx } from './fin-pg-helpers.js';
import { installConflict, uninstallConflict, insertAs, clearBuffers } from './fin-conflict-helpers.js';
import { installCancel, uninstallCancel, farDay, openCancel, okR } from './fin-cancel-helpers.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_PARTNERSHIP', 'RLS_SHADOW_SAMPLE'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!FIN_PG_ENABLED)('F4 uçtan uca (server.ts + PG, FIN_CANCEL=on, RLS_MODE=shadow)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let appSqlEnd: () => Promise<void>;
  let setOps: (o: any) => void;
  let fx: FinFx;
  const logs: string[] = [];
  const cal: string[] = [];
  /** CONSTANTINE'e açılan rezervasyonlar: afterAll'da (fin kaldırıldıktan sonra) silinir — altın testler o teknede başka satır görmemeli. */
  const constantineRows: string[] = [];
  let calFail = false;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const call = async (method: string, path: string, uid: string | null, role: string, body?: unknown) => {
    const h: Record<string, string> = {};
    if (uid) h.Authorization = `Bearer ${await tok(uid, role)}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, body: ct.includes('json') ? await r.json() as any : await r.text() };
  };
  const F = '/functions/v1/fin';
  const denied = (c: string) => suJson<number>(`select count(*) from audit.denied_attempt where constraint_name = '${c}'`) ?? 0;
  const paid = async (n: number, boat?: string) => {
    const b = await newBooking(sql, { boat: boat ?? fx.alpha, price: 1000, our_share: 800, date: farDay(n) });
    const c = await collect(sql, boat === fx.constantine ? fx.u.partner : fx.u.captain, b, 1000);
    expect(c.ok, String((c as any).error?.message)).toBe(true);
    return b;
  };

  beforeAll(async () => {
    if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) uninstallCancel(true);
    uninstallConflict();
    installCancel(true);
    installConflict(true);
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_LEDGER = 'on';
    process.env.FIN_CANCEL = 'on';
    process.env.FIN_CONFLICT = 'on';
    process.env.OWNER_LAYER = 'on';
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '1';
    const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    vi.spyOn(console, 'error').mockImplementation(cap);
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    appSqlEnd = () => dbm.sql.end({ timeout: 5 });
    const calm = await import('../owner/calendar.js');
    setOps = calm._setCalendarOps;
    setOps({
      deleteEvent: async () => {},
      upsertBooking: async (id: string) => {
        cal.push(id);
        if (calFail) throw new Error('Calendar delete failed: 503');
        return { event_removed: true };
      },
    });
    sql = await openPg(3);
    fx = await loadFinFx(sql);
    clearBuffers();
  });

  afterAll(async () => {
    try {
      setOps?.(null);
      await sql?.end({ timeout: 5 });
      await appSqlEnd?.();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
      if (FIN_PG_ENABLED) {
        uninstallConflict();
        uninstallCancel(true);
        if (constantineRows.length) su(['-c', `delete from public.bookings where id in (${constantineRows.map((x) => `'${x}'`).join(',')})`]);
      }
    }
  });

  it('1: parasız iptal (kaptan) → 200 cancelled; takvim COMMIT\'ten sonra bir kez; takvim hatası → 200 + calendar.ok:false', async () => {
    const st = await call('GET', `${F}/status`, fx.u.crew, 'crew');
    expect([st.status, st.body.cancel, st.body.ledger, st.body.conflict]).toEqual([200, true, true, true]);
    const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(901) });
    cal.length = 0;
    const r = await call('POST', `${F}/cancel`, fx.u.captain, 'captain', { target_id: b, reason_code: 'weather', client_key: randomUUID() });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ mode: 'cancelled', calendar: { ok: true, event_removed: true } });
    expect(cal).toEqual([b]);
    expect((await sql`select status::text s from bookings where id = ${b}::uuid`)[0]!.s).toBe('cancelled');
    calFail = true;
    try {
      const b2 = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(901) });
      const r2 = await call('POST', `${F}/cancel`, fx.u.partner, 'partner', { target_id: b2, reason_code: 'guest', client_key: randomUUID() });
      expect(r2.status).toBe(200);
      expect(r2.body.calendar).toEqual({ ok: false, error_code: 'google_503' });
    } finally { calFail = false; }
  });

  it('2: paralı talep → ortak onayı 200 + summary; kendi talebi 403 + mesaj + ret kaydı; bayat 409', async () => {
    const b = await paid(902);
    const q = await call('POST', `${F}/cancel`, fx.u.crew, 'crew', { target_id: b, reason_code: 'guest', refund_type: 'partial', refund_amount: '250', client_key: randomUUID() });
    expect([q.status, q.body.mode]).toEqual([200, 'requested']);
    expect(q.body.calendar).toBeUndefined();
    const a = await call('POST', `${F}/requests/${q.body.request.id}/approve`, fx.u.partner, 'partner', {});
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.summary).toMatchObject({ S: 75000, payment_status: 'deposit' });
    expect(a.body.calendar).toMatchObject({ ok: true });
    const b2 = await paid(903);
    const own = await call('POST', `${F}/cancel`, fx.u.partner, 'partner', { target_id: b2, reason_code: 'guest', refund_type: 'none', client_key: randomUUID() });
    const before = denied('crm_guard_fin_self_approve');
    const s = await call('POST', `${F}/requests/${own.body.request.id}/approve`, fx.u.partner, 'partner', {});
    expect(s.status).toBe(403);
    expect(s.body).toEqual({ error: 'forbidden', code: 'forbidden', message: 'Kendi talebini onaylayamazsın.' });
    expect(denied('crm_guard_fin_self_approve')).toBe(before + 1);
    expect((await collect(sql, fx.u.captain, b2, 10, { overpay_class: 'tip' })).ok).toBe(true);
    const st = await call('POST', `${F}/requests/${own.body.request.id}/approve`, fx.u.sa, 'super_admin', {});
    expect([st.status, st.body.code, st.body.detail]).toEqual([409, 'request_stale', { reason: 'money_changed' }]);
  });

  it('3: REST PATCH status=cancelled → 400 rest_error + Türkçe mesaj; sahip ret kaydı crm_guard_fin_cancel', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(904) });
    const before = denied('crm_guard_fin_cancel');
    const p = await call('PATCH', `/rest/v1/bookings?id=eq.${b}`, fx.u.partner, 'partner', { status: 'cancelled' });
    expect([p.status, p.body.code, p.body.message]).toEqual([400, 'rest_error', "Rezervasyon yalnız 'İptal et' düğmesiyle iptal edilir."]);
    expect(denied('crm_guard_fin_cancel')).toBeGreaterThan(before);
    expect((await sql`select status::text s from bookings where id = ${b}::uuid`)[0]!.s).toBe('confirmed');
    const ok = await call('PATCH', `/rest/v1/bookings?id=eq.${b}`, fx.u.captain, 'captain', { notes: 'F4 not' });
    expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
  });

  it('4: REST DELETE (SA, paralı) → 400 + "Parası olan rezervasyon silinemez…"', async () => {
    const b = await paid(905);
    const d = await call('DELETE', `/rest/v1/bookings?id=eq.${b}`, fx.u.sa, 'super_admin');
    expect([d.status, d.body.code]).toEqual([400, 'rest_error']);
    expect(d.body.message).toBe('Parası olan rezervasyon silinemez; önce iptal edin.');
  });

  it('5: Geri al çakışmada → 409 booking_conflict + Çakışma mesajı; iptal kalır', async () => {
    const D = farDay(906);
    const x = await newBooking(sql, { boat: fx.alpha, price: 1000, date: D });
    const q = okR(await openCancel(sql, fx.u.captain, x));
    okR(await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }) as any);
    cal.length = 0;
    const r = await call('POST', `${F}/cancel/${q.request.id}/revert`, fx.u.partner, 'partner', { reason: 'yanlışlıkla iptal', client_key: randomUUID() });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('booking_conflict');
    expect(r.body.message).toMatch(/^Çakışma: /);
    expect(cal).toEqual([]);
    expect((await sql`select status::text s from bookings where id = ${x}::uuid`)[0]!.s).toBe('cancelled');
  });

  it('6: talep listesi görünürlüğü ve pending_count; rapor tayfa → 403', async () => {
    const b = await newBooking(sql, { boat: fx.beta, price: 1000, date: farDay(907) });
    const q = await call('POST', `${F}/cancel`, fx.u.mixed, 'captain', { target_id: b, reason_code: 'guest', client_key: randomUUID() });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const sa = await call('GET', `${F}/requests?status=all&target_id=${b}`, fx.u.sa, 'super_admin');
    expect(sa.body.rows.length).toBe(1);
    const crew = await call('GET', `${F}/requests?status=all&target_id=${b}`, fx.u.crew, 'crew');
    expect([crew.status, crew.body.rows]).toEqual([200, []]);
    const a = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(907) });
    okR(await openCancel(sql, fx.u.crew, a));
    const p = await call('GET', `${F}/requests?status=pending`, fx.u.partner, 'partner');
    expect(p.body.pending_count).toBeGreaterThanOrEqual(1);
    expect(p.body.rows.some((x: any) => x.target_id === a && x.can_approve)).toBe(true);
    const own = await call('GET', `${F}/requests?status=pending&mine=1`, fx.u.crew, 'crew');
    expect(own.body.rows.some((x: any) => x.target_id === a && x.can_withdraw && !x.can_approve)).toBe(true);
    const rep = await call('GET', `${F}/cancel/report?from=${istDay(0)}&to=${istDay(30)}`, fx.u.crew, 'crew');
    expect([rep.status, rep.body.code]).toEqual([403, 'forbidden']);
    const rp = await call('GET', `${F}/cancel/report?from=${istDay(0)}&to=${istDay(30)}`, fx.u.partner, 'partner');
    expect(rp.status).toBe(200);
  });

  it('7: hesaplaşma: iadesiz kaporalı iptal sonrası summary.forfeit_try; iptal yokken forfeit anahtarı yok', async () => {
    const D = farDay(908);
    const empty = await call('POST', '/functions/v1/settlement-snapshot', fx.u.partner, 'partner', { start: D, end: D });
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(empty.body.summary.forfeit_try).toBeUndefined();
    expect(empty.body.forfeits).toBeUndefined();
    const b = await newBooking(sql, { boat: fx.constantine, price: 1000, our_share: 800, date: D });
    constantineRows.push(b);
    expect((await collect(sql, fx.u.partner, b, 1000)).ok).toBe(true);
    okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'partial', refund_amount: '400', approve_now: true }));
    const r = await call('POST', '/functions/v1/settlement-snapshot', fx.u.partner, 'partner', { start: D, end: D });
    expect(r.status).toBe(200);
    expect(r.body.summary).toMatchObject({ forfeit_try: 480, forfeit_count: 1, net_profit_try: 480, gross_revenue_try: 0 });
    expect(r.body.forfeits).toEqual([{ booking_id: b, date: D, holder_id: fx.u.partner, amount_try: 480, ratio: 0.8 }]);
    const sum = r.body.partners.reduce((s: number, p: any) => s + p.balance_try, 0);
    expect(Math.round(sum * 100) / 100).toBe(0);
    // 43: Geri alınmış iptalin kaporası yok; milat öncesi tur (2026-11-20) yükleyiciye girmez
    const b2 = await newBooking(sql, { boat: fx.constantine, price: 1000, our_share: 1000, date: D });
    constantineRows.push(b2);
    expect((await collect(sql, fx.u.partner, b2, 500)).ok).toBe(true);
    const q2 = okR(await openCancel(sql, fx.u.sa, b2, { refund_type: 'none', approve_now: true }));
    const rv = await call('POST', `${F}/cancel/${q2.request.id}/revert`, fx.u.sa, 'super_admin', { reason: 'yanlışlıkla iptal', client_key: randomUUID() });
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    const r2 = await call('POST', '/functions/v1/settlement-snapshot', fx.u.partner, 'partner', { start: D, end: D });
    expect(r2.body.summary.forfeit_count).toBe(1);
    const old = await newBooking(sql, { boat: fx.constantine, price: 1000, our_share: 1000, date: '2026-11-20' });
    constantineRows.push(old);
    expect((await collect(sql, fx.u.partner, old, 500)).ok).toBe(true);
    okR(await openCancel(sql, fx.u.sa, old, { refund_type: 'none', approve_now: true }));
    const r3 = await call('POST', '/functions/v1/settlement-snapshot', fx.u.partner, 'partner', { start: '2026-11-20', end: '2026-11-20' });
    expect(r3.status).toBe(200);
    expect(r3.body.forfeits).toBeUndefined();
    expect(r3.body.summary.forfeit_try).toBeUndefined();
  });

  it('8: fin/status cancel=false olur (0034 kaldırılınca); iptal uçları 503 değil bekçili', async () => {
    uninstallConflict();
    uninstallCancel(false);
    const st = await call('GET', `${F}/status`, fx.u.crew, 'crew');
    expect([st.status, st.body.cancel, st.body.ledger]).toEqual([200, false, true]);
    expect(logs.join('\n')).not.toMatch(/FX FIN/);
  });
});
