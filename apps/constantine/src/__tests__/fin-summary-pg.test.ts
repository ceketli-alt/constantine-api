/**
 * SPEC-FIN §4.3, §4.11 — rezervasyon satırına yansıtma kuralı (gerçek PG). Her satır: hareketler → beklenen 10 ödeme sütunu.
 * Yazmalar constantine_user + istek claim'i ile fin.* fonksiyonlarından; 0029 + 0030 kurulu. Dosya sonunda fin kaldırılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson, commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, cols, ledgerCols, movements,
  istDay, driftOf, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 yansıtma kuralı §4.3 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let today = '';

  beforeAll(async () => {
    installFin(true);
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    today = istDay(0);
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (FIN_PG_ENABLED) uninstallFin();
  });

  const nulls = { deposit_method: null, deposit_collector_id: null, deposit_date: null, payment_method: null,
    payment_collector_id: null, payment_date: null, remaining_method: null, remaining_collector: null };

  it('kapora + kalan: ilk kişi kapora yuvası, son kişi kalan yuvası; deposit_amount = S − son', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 200)).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'deposit', deposit_amount: 200,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today });
    expect((await collect(sql, fx.u.captain, b, 300, { method: 'transfer' })).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ payment_status: 'paid', deposit_amount: 200,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today,
      payment_method: 'transfer', payment_collector_id: fx.u.captain, payment_date: today,
      remaining_method: 'transfer', remaining_collector: fx.u.captain });
    expect(await driftOf(sql, b)).toBeNull();
  });

  it('tek seferde: paid, kapora yuvası boş, ödeme yuvası o satır', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.captain, b, 500, { method: 'card' })).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'paid', deposit_amount: 0,
      payment_method: 'card', payment_collector_id: fx.u.captain, payment_date: today });
  });

  it('deposit durumunda 3 kısmi (fiyat 500, 3×100 → deposit_amount 300, kalan 200); dördüncüyle ödendi (300 ilk kişiye, 200 son kişiye)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    for (let i = 0; i < 3; i++) {
      const o = await collect(sql, fx.u.crew, b, 100, { dup_ok: i > 0 });
      expect(o.ok, String((o as any).error?.message)).toBe(true);
    }
    const c3 = await cols(sql, b);
    expect(c3.payment_status).toBe('deposit');
    expect(c3.deposit_amount).toBe(300);
    expect(c3.deposit_collector_id).toBe(fx.u.crew);
    expect(c3.total_price - c3.deposit_amount).toBe(200);   // Manifest "kalan" = fiyat − kapora
    const l = await finCall(sql, fx.u.crew, 'ledger', b);
    expect(l.ok && l.r.summary.S).toBe(30000);
    expect(l.ok && l.r.summary.remaining).toBe(20000);
    expect((await collect(sql, fx.u.captain, b, 200)).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ payment_status: 'paid', deposit_amount: 300,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today,
      payment_method: 'cash', payment_collector_id: fx.u.captain, payment_date: today,
      remaining_method: 'cash', remaining_collector: fx.u.captain });
  });

  it('3 farklı kişi: ortadaki ilk kişinin payına düşer (deposit_amount = S − son); reconcile three_plus listeler', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, b, 100)).ok).toBe(true);
    expect((await collect(sql, fx.u.partner, b, 300)).ok).toBe(true);
    const c = await cols(sql, b);
    expect(c).toMatchObject({ payment_status: 'paid', deposit_amount: 200, deposit_collector_id: fx.u.crew,
      payment_collector_id: fx.u.partner, remaining_collector: fx.u.partner });
    const rec = await finCall(sql, fx.u.sa, 'reconcile', null);
    expect(rec.ok).toBe(true);
    expect((rec as any).r.three_plus.some((x: any) => x.booking_id === b && x.holders === 3)).toBe(true);
  });

  it('7 gün geriye tarihli giriş sırayı değiştirir (sıra business_date, created_at, id)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.captain, b, 100)).ok).toBe(true);
    const back = istDay(-3);
    expect((await collect(sql, fx.u.crew, b, 150, { date: undefined, business_date: back })).ok).toBe(true);
    const c = await cols(sql, b);
    expect(c).toMatchObject({ payment_status: 'deposit', deposit_amount: 250, deposit_collector_id: fx.u.crew, deposit_date: back });
  });

  it('ters kayıtla pending: bütün yuvalar boş, deposit_amount 0', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const o = await collect(sql, fx.u.crew, b, 200);
    expect(o.ok).toBe(true);
    const r = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'yanlış tutar', client_key: key() });
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'pending', deposit_amount: 0 });
  });

  it('TL ile EUR rezervasyonu: tutar rezervasyon para biriminde (amount_bc), 1 sent tolerans → paid', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35.5 });
    const o = await collect(sql, fx.u.captain, b, '3549.80', { currency: 'TRY' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    const m = (o as any).r.movement;
    expect([m.amount_minor, m.currency, m.amount_try_minor, m.amount_bc_minor]).toEqual([354980, 'TRY', 354980, 9999]);
    const c = await cols(sql, b);
    expect(c.payment_status).toBe('paid');
    expect(c.payment_collector_id).toBe(fx.u.captain);
    expect((o as any).r.summary.tol).toBe(1);
  });

  it('2 TL satırında 2 sent tolerans → paid; 3 sent eksikte deposit (deposit_amount EUR cinsinden S)', async () => {
    const ok = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35.5 });
    expect((await collect(sql, fx.u.captain, ok, '1775.00', { currency: 'TRY' })).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, ok, '1774.20', { currency: 'TRY' })).ok).toBe(true);
    expect((await cols(sql, ok)).payment_status).toBe('paid');
    const short = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35.5 });
    expect((await collect(sql, fx.u.captain, short, '1775.00', { currency: 'TRY' })).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, short, '1773.90', { currency: 'TRY' })).ok).toBe(true);
    const c = await cols(sql, short);
    expect(c.payment_status).toBe('deposit');
    expect(c.deposit_amount).toBe(99.97);
  });

  it('kalanı kapat (indirim): paid, fiyat değişmez, discount satırı P − S; indirim yuvaya seçilmez', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
    const r = await finCall(sql, fx.u.partner, 'close_remaining', { booking_id: b, reason: 'misafire indirim', client_key: key() });
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect((r as any).r.movement).toMatchObject({ kind: 'discount', amount_minor: 20000, method: null, cash_effect: false });
    const c = await cols(sql, b);
    expect(ledgerCols(c)).toEqual({ ...nulls, payment_status: 'paid', deposit_amount: 0,
      payment_method: 'cash', payment_collector_id: fx.u.captain, payment_date: today });
    expect(c.total_price).toBe(500);
    expectErr(await finCall(sql, fx.u.partner, 'close_remaining', { booking_id: b, reason: 'ikinci kez', client_key: key() }),
      'P0001', 'nothing_to_close', expect);
  });

  it('acente ve tersi: collection_skip_* agency yazılır / temizlenir; kalan yuvası agency_collected, tahsil eden boş', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    const a = await finCall(sql, fx.u.crew, 'mark_agency', { booking_id: b, note: 'acente ödedi', client_key: key() });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    expect((a as any).r.movement).toMatchObject({ kind: 'agency', amount_minor: 40000, method: 'agency', cash_effect: false, holder_profile_id: null });
    let c = await cols(sql, b);
    expect(ledgerCols(c)).toEqual({ payment_status: 'paid', deposit_amount: 100,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today,
      payment_method: 'agency_collected', payment_collector_id: null, payment_date: today,
      remaining_method: 'agency_collected', remaining_collector: null });
    expect([c.collection_skip_reason, c.collection_skipped_by]).toEqual(['agency', fx.u.crew]);
    const r = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (a as any).r.movement.id, reason: 'acente ödemedi', client_key: key() });
    expect(r.ok).toBe(true);
    c = await cols(sql, b);
    expect(c).toMatchObject({ payment_status: 'deposit', deposit_amount: 100, collection_skip_reason: null, collection_skipped_by: null });
  });

  it('acente, kaporasız fiyatsız: paid (tutar 0)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 0 });
    const a = await finCall(sql, fx.u.captain, 'mark_agency', { booking_id: b, client_key: key() });
    expect(a.ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'paid', deposit_amount: 0,
      payment_method: 'agency_collected', payment_date: today });
  });

  it('fiyat 0 + tayfa tahsilatı → deposit (S); tayfa fiyat giremez', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 0 });
    expectErr(await collect(sql, fx.u.crew, b, 100, { price: '500' }), '42501', 'crm_guard_fin_price', expect);
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'deposit', deposit_amount: 100, deposit_collector_id: fx.u.crew, total_price: 0 });
  });

  it('S1: kaptan ilk fiyatı tahsilatla birlikte girer; our_share 0 ise fiyata eşitlenir; TL karşılığı sunucuda', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 0, currency: 'EUR', rate: 36 });
    const o = await collect(sql, fx.u.captain, b, 100, { price: '250' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect(await cols(sql, b)).toMatchObject({ total_price: 250, our_share: 250, total_price_try: 9000, payment_status: 'deposit', deposit_amount: 100 });
    expectErr(await collect(sql, fx.u.captain, b, 10, { price: '300' }), 'P0001', 'price_already_set', expect);
  });

  it('taslak → onaylı (tahsilatla)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, status: 'draft' });
    expect((await collect(sql, fx.u.crew, b, 50)).ok).toBe(true);
    expect((await cols(sql, b)).status).toBe('confirmed');
  });

  it('fazla tahsilat: sınıf zorunlu; dört sınıf; yalnız price_update fiyatı değiştirir; tayfa fiyat üstü giremez', async () => {
    const mk = () => newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    const b0 = await mk();
    const o0 = await collect(sql, fx.u.captain, b0, 600);
    expectErr(o0, 'P0001', 'overpay_class_required', expect);
    expect(JSON.parse((o0 as any).error.detail)).toMatchObject({ remaining: 50000, amount_bc: 60000 });
    expectErr(await collect(sql, fx.u.crew, b0, 600, { overpay_class: 'tip' }), '42501', 'crm_guard_fin_overpay_crew', expect);
    for (const cls of ['tip', 'extra', 'to_refund'] as const) {
      const b = await mk();
      const o = await collect(sql, fx.u.captain, b, 600, { overpay_class: cls });
      expect(o.ok, cls).toBe(true);
      expect((o as any).r.movement).toMatchObject({ overpay_class: cls, overpay_minor: 10000 });
      expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', total_price: 500, our_share: 500 });
    }
    const bp = await mk();
    const op = await collect(sql, fx.u.partner, bp, 600, { overpay_class: 'price_update' });
    expect(op.ok).toBe(true);
    expect(await cols(sql, bp)).toMatchObject({ payment_status: 'paid', total_price: 600, our_share: 600, total_price_try: 600 });
    // our_share ≠ total_price → pay korunur
    const bs = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 400 });
    expect((await collect(sql, fx.u.captain, bs, 550, { overpay_class: 'price_update' })).ok).toBe(true);
    expect(await cols(sql, bs)).toMatchObject({ total_price: 550, our_share: 400 });
    // Hareketler toplamları: sınıf × para birimi (canlı satırlar)
    const mv = await finCall(sql, fx.u.sa, 'movements', { from: today, to: today });
    expect(mv.ok).toBe(true);
    const classes = new Set(((mv as any).r.totals.overpay as any[]).map((x) => x.class));
    for (const cls of ['tip', 'extra', 'to_refund', 'price_update']) expect(classes.has(cls), cls).toBe(true);
  });

  // Sürüm 3 (F1 inceleme bulguları): acente işareti ve sınıflandırılmış fazla tahsilat yuvaları bozmaz.
  const asSys = (q: string, params: unknown[] = []) => commitAs(sql, null, (tx) => tx.unsafe(q, params) as Promise<any[]>);

  it('S3-1 acente satırından sonra bahşiş: payment_method agency_collected kalır, acente tutarı kapora yuvasına girmez', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 400 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    expect((await finCall(sql, fx.u.crew, 'mark_agency', { booking_id: b, client_key: key() })).ok).toBe(true);
    const before = ledgerCols(await cols(sql, b));
    const t = await collect(sql, fx.u.captain, b, 20, { overpay_class: 'tip' });
    expect(t.ok, String((t as any).error?.message)).toBe(true);
    const c = await cols(sql, b);
    expect(ledgerCols(c)).toEqual(before);
    expect(ledgerCols(c)).toEqual({ payment_status: 'paid', deposit_amount: 100,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today,
      payment_method: 'agency_collected', payment_collector_id: null, payment_date: today,
      remaining_method: 'agency_collected', remaining_collector: null });
    expect(c.collection_skip_reason).toBe('agency');
    expect(await driftOf(sql, b)).toBeNull();
  });

  it('S3-1 önce acente, sonra fiyat artışı ve nakit: acente işareti kalır; kapora yuvası yalnız nakit satır', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    expect((await finCall(sql, fx.u.captain, 'mark_agency', { booking_id: b, client_key: key() })).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, b, 30, { overpay_class: 'tip' })).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'paid', deposit_amount: 0,
      payment_method: 'agency_collected', payment_date: today });
    await asSys(`update bookings set total_price = 600 where id = $1::uuid`, [b]);
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    expect(ledgerCols(await cols(sql, b))).toEqual({ payment_status: 'paid', deposit_amount: 100,
      deposit_method: 'cash', deposit_collector_id: fx.u.crew, deposit_date: today,
      payment_method: 'agency_collected', payment_collector_id: null, payment_date: today,
      remaining_method: 'agency_collected', remaining_collector: null });
  });

  it('S3-2 fazla tahsilat fiyata sayılmaz: 600 (100 bahşiş) + 50 bahşiş → tek yuva, deposit_amount 0, S = P', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    expect((await collect(sql, fx.u.captain, b, 600, { overpay_class: 'tip' })).ok).toBe(true);
    const t = await collect(sql, fx.u.partner, b, 50, { overpay_class: 'tip' });
    expect(t.ok, String((t as any).error?.message)).toBe(true);
    expect((t as any).r.movement).toMatchObject({ overpay_class: 'tip', overpay_minor: 5000 });
    expect(ledgerCols(await cols(sql, b))).toEqual({ ...nulls, payment_status: 'paid', deposit_amount: 0,
      payment_method: 'cash', payment_collector_id: fx.u.captain, payment_date: today });
    const l = await finCall(sql, fx.u.sa, 'ledger', b);
    expect((l as any).r.summary).toMatchObject({ S: 50000, P: 50000, remaining: 0, slot_count: 1 });
  });

  it('S3-2 iki kişi ödedikten sonra bahşiş: kalan yuvası ikinci kişide kalır (bahşiş yuvaya seçilmez)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    expect((await collect(sql, fx.u.partner, b, 400)).ok).toBe(true);
    const before = ledgerCols(await cols(sql, b));
    expect((await collect(sql, fx.u.captain, b, 20, { overpay_class: 'tip' })).ok).toBe(true);
    const c = ledgerCols(await cols(sql, b));
    expect(c).toEqual(before);
    expect(c).toMatchObject({ payment_status: 'paid', deposit_amount: 100, deposit_collector_id: fx.u.crew,
      payment_collector_id: fx.u.partner, remaining_collector: fx.u.partner });
  });

  it('S3-2 fiyat artışında eski bahşiş fiyata sayılmaz: 500 + 20 bahşiş, fiyat 600 → kalan 100', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    expect((await collect(sql, fx.u.captain, b, 500)).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, b, 20, { overpay_class: 'tip' })).ok).toBe(true);
    await asSys(`update bookings set total_price = 600 where id = $1::uuid`, [b]);
    const c = await cols(sql, b);
    expect(c).toMatchObject({ payment_status: 'deposit', deposit_amount: 500 });
    const l = await finCall(sql, fx.u.sa, 'ledger', b);
    expect((l as any).r.summary).toMatchObject({ S: 50000, remaining: 10000 });
    // 100 artık fiyatın üstünde değil: sınıf istenmez
    const o = await collect(sql, fx.u.crew, b, 100);
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect((o as any).r.movement).toMatchObject({ overpay_class: null, overpay_minor: 0 });
  });

  it('S3-2 fiyat düşünce deposit_amount fiyatı aşmaz (300 + 200 ödendi, fiyat 250)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, our_share: 500 });
    expect((await collect(sql, fx.u.crew, b, 300)).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, b, 200)).ok).toBe(true);
    await asSys(`update bookings set total_price = 250 where id = $1::uuid`, [b]);
    const c = await cols(sql, b);
    expect(c.payment_status).toBe('paid');
    expect(c.deposit_amount).toBeLessThanOrEqual(250);
    expect(c.deposit_amount).toBe(250);
  });

  it('S3-3 reconcile overpay_totals rezervasyon para biriminde: TL ile ödenen EUR bahşişi EUR kovasında', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35 });
    const o = await collect(sql, fx.u.captain, b, '3850', { currency: 'TRY', overpay_class: 'tip' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect((o as any).r.movement).toMatchObject({ currency: 'TRY', overpay_minor: 1000 });
    const rec = await finCall(sql, fx.u.sa, 'reconcile', null);
    expect(rec.ok).toBe(true);
    const want = suJson<any[]>(`select coalesce(jsonb_agg(jsonb_build_object('class', t.c, 'currency', t.cur, 'count', t.n, 'amount_minor', t.a)
        order by t.c, t.cur), '[]'::jsonb)
      from (select m.overpay_class c, bk.currency cur, count(*) n, sum(m.overpay_minor) a
              from fin.movement m join public.bookings bk on bk.id = m.booking_id
             where m.overpay_class is not null and m.kind <> 'reversal'
               and not exists (select 1 from fin.movement r where r.reverses_id = m.id) group by 1, 2) t`);
    expect((rec as any).r.overpay_totals).toEqual(want);
    expect(want.some((x) => x.class === 'tip' && x.currency === 'EUR' && x.amount_minor >= 1000)).toBe(true);
  });

  it('expected_summary tek hesap: apply sonrası drift yok; satırlar ledger çıktısında sıralı', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 300 });
    await collect(sql, fx.u.crew, b, 100);
    await collect(sql, fx.u.captain, b, 100);
    const l = await finCall(sql, fx.u.accountant, 'ledger', b);
    expect(l.ok).toBe(true);
    expect((l as any).r.rows.map((x: any) => x.holder_profile_id)).toEqual([fx.u.crew, fx.u.captain]);
    expect((l as any).r.drift).toEqual([]);
    expect((await movements(sql, b)).length).toBe(2);
    expect(suJson<number>(`select count(*) from fin.drift()`)).toBe(0);
  });
});
