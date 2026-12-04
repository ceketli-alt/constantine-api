/**
 * PARCA-F8 §9.3 T-SNAP + KF-S4 (gerçek PG) — geçiş anlık görüntüsü (fin.cutover_snapshot).
 * Hareketsiz eski sütunlu kayıtlar (claim'siz; kümede başka testlerin rezervasyonlarıyla karışmasın diye tur tarihleri koşu başına
 * rastgele UZAK bir yılda, geçiş = o yılın 1 Mart'ı; kapora / ödeme günleri gerçek tarih: milat öncesi → hesapsız, sonrası → 0039):
 *   r1 paid (kapora 1.000 KC 2026-11-20 nakit + kalan A 2026-12-10, fiyat 3.000), r2 deposit (kapora 500 A 2026-12-02),
 *   r3 pending, r4 paid ama tur geçişten önce, r5 cancelled + kapora, r6 paid fiyat 0.
 *   Kuru → candidates 3 (r1, r2, r6), skipped {cancelled 1, no_price 1}, rows {legacy_deposit 2, legacy_paid 1}, totals TRY 350.000;
 *   uygula → 2 rezervasyon, drift yok, r1 kaporası hesapsız, r1 kalan A emaneti (0039), r2 kaporası A emaneti; ikinci uygula →
 *   candidates 1 (r6), written 0; drift varken 409 reconcile_required ve hiçbir satır yazılmaz; yönetici değil → crm_guard_fin_role.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, finCall, accountOf, key, type FinOut } from './fin-pg-helpers.js';
import { setupCutover, teardownCutover, cBooking, okR, CONSTANTINE, type CutoverFx } from './fin-cutover-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F8 geçiş anlık görüntüsü (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: CutoverFx;
  const Y = 2200 + Math.floor(Math.random() * 700);
  const C = `${Y}-03-01`;
  const d = (md: string) => `${Y}-${md}`;
  const err = (o: FinOut) => ({ code: (o as any).error?.code, message: (o as any).error?.message, constraint: (o as any).error?.constraint_name, detail: (o as any).error?.detail });
  const snap = (uid: string, dry: boolean) => finCall(sql, uid, 'cutover_snapshot', { cutover: C, dry_run: dry, client_key: key() });
  const mv = (b: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('kind', kind, 'amount', amount_minor, 'bdate', business_date::text,
      'holder', holder_profile_id, 'account', account_id) order by kind), '[]') from fin.movement where booking_id = '${b}'`);
  const r: Record<string, string> = {};

  beforeAll(async () => {
    sql = await openPg(4);
    fx = await setupCutover(sql);
    r.r1 = await cBooking(sql, fx, { price: 3000, date: d('03-10'), payment_status: 'paid', deposit_amount: 1000, deposit_method: 'cash',
      deposit_collector_id: fx.KC, deposit_date: '2026-11-20', payment_method: 'cash', remaining_method: 'cash', remaining_collector: fx.A,
      payment_date: '2026-12-10' });
    r.r2 = await cBooking(sql, fx, { price: 2000, date: d('03-12'), payment_status: 'deposit', deposit_amount: 500, deposit_method: 'cash',
      deposit_collector_id: fx.A, deposit_date: '2026-12-02' });
    r.r3 = await cBooking(sql, fx, { price: 1000, date: d('03-15') });
    r.r4 = await cBooking(sql, fx, { price: 800, date: d('02-28'), payment_status: 'paid', payment_method: 'cash', payment_collector_id: fx.A,
      payment_date: '2026-12-02' });
    r.r5 = await cBooking(sql, fx, { price: 900, date: d('03-20'), status: 'cancelled', payment_status: 'deposit', deposit_amount: 300,
      deposit_method: 'cash', deposit_collector_id: fx.A, deposit_date: '2026-12-02' });
    r.r6 = await cBooking(sql, fx, { price: 0, date: d('03-22'), payment_status: 'paid', payment_method: 'cash', payment_collector_id: fx.A,
      payment_date: '2026-12-02' });
  }, 240_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownCutover(fx);
  }, 240_000);

  it('kuru → sayılar ve toplamlar; hiçbir satır yazılmaz', async () => {
    const x = okR(await snap(fx.sa, true));
    expect(x).toEqual({ dry_run: true, cutover: C, candidates: 3, written_bookings: 0, rows: { legacy_deposit: 2, legacy_paid: 1, agency: 0 },
      totals: [{ currency: 'TRY', amount_minor: 350000 }], skipped: { cancelled: 1, no_price: 1 } });
    for (const b of Object.values(r)) expect(mv(b)).toEqual([]);
  });

  it('yönetici değil → crm_guard_fin_role (kuru da)', async () => {
    expect(err(await snap(fx.p, true)).constraint).toBe('crm_guard_fin_role');
    expect(err(await snap(fx.k, false)).constraint).toBe('crm_guard_fin_role');
  });

  it('uygula → 2 rezervasyon; satırlar F1 kuralıyla; 0039 damgası milattan sonraki satırı hesaba bağlar; KF-S4 mutabakat temiz', async () => {
    const x = okR(await snap(fx.sa, false));
    expect(x).toMatchObject({ dry_run: false, candidates: 3, written_bookings: 2 });
    const escA = accountOf({ owner_kind: 'escrow', boat: CONSTANTINE, holder: fx.A, kind: 'cash' });
    expect(mv(r.r1!)).toEqual([
      { kind: 'legacy_deposit', amount: 100000, bdate: '2026-11-20', holder: fx.KC, account: null },
      { kind: 'legacy_paid', amount: 200000, bdate: '2026-12-10', holder: fx.A, account: escA },
    ]);
    expect(mv(r.r2!)).toEqual([{ kind: 'legacy_deposit', amount: 50000, bdate: '2026-12-02', holder: fx.A, account: escA }]);
    for (const b of [r.r3!, r.r4!, r.r5!, r.r6!]) expect(mv(b)).toEqual([]);
    const rec = okR(await finCall(sql, fx.sa, 'reconcile', null));
    expect(rec.drift).toEqual([]);
    expect(suJson<number>('select to_json(fin.kasa_drift())')).toBe(0);
    // ikinci uygula: aday yalnız fiyatsız r6, yazılan 0
    const y = okR(await snap(fx.sa, false));
    expect(y).toMatchObject({ candidates: 1, written_bookings: 0, skipped: { cancelled: 1, no_price: 1 }, rows: { legacy_deposit: 0, legacy_paid: 0 } });
  });

  it('drift varken (kapora sütunu hareketle çelişir) → 409 reconcile_required, sayılar gövdede; hiçbir satır yazılmaz', async () => {
    su(['-c', `update public.bookings set deposit_amount = 700 where id = '${r.r2}'`]);
    try {
      const before = suJson<number>('select to_json(count(*)) from fin.movement');
      const e = err(await snap(fx.sa, true));
      expect(e.message).toBe('reconcile_required');
      expect(JSON.parse(e.detail)).toMatchObject({ drift: 1, kasa_drift: 0 });
      expect(err(await snap(fx.sa, false)).message).toBe('reconcile_required');
      expect(suJson<number>('select to_json(count(*)) from fin.movement')).toBe(before);
    } finally {
      su(['-c', `update public.bookings set deposit_amount = 500 where id = '${r.r2}'`]);
    }
    expect(okR(await finCall(sql, fx.sa, 'reconcile', null)).drift).toEqual([]);
  });

  it('girdi: cutover tarihi zorunlu ve geçerli; dry_run yalnız boolean', async () => {
    expect(err(await finCall(sql, fx.sa, 'cutover_snapshot', { dry_run: true })).message).toBe('bad_request');
    expect(err(await finCall(sql, fx.sa, 'cutover_snapshot', { cutover: '2026-02-30' })).message).toBe('bad_request');
    expect(err(await finCall(sql, fx.sa, 'cutover_snapshot', { cutover: C, dry_run: 'no' })).message).toBe('bad_request');
  });
});
