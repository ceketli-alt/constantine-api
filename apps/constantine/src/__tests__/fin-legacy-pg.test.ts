/**
 * SPEC-FIN §4.4, §4.11 — eski kayıtların tembel taşınması (gerçek PG). İlk hareket girilirken, kilitten sonra, aynı işlemde
 * eski durumun anlık görüntüsü türetilmiş satırlar (derived, deterministik client_key) olarak yazılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, cols, movements, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 tembel taşıma §4.4 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const kinds = async (b: string) => (await movements(sql, b)).map((m) => [m.kind, Number(m.amount_minor), m.method, m.holder_profile_id, m.derived]);

  it('eski deposit → legacy_deposit (tutar, yöntem, tahsil eden, tarih); S = kapora + yeni', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, payment_status: 'deposit', deposit_amount: 150,
      deposit_method: 'transfer', deposit_collector_id: fx.u.captain, deposit_date: '2026-11-20' });
    const o = await collect(sql, fx.u.crew, b, 100);
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect((o as any).r.migrated).toBe(1);
    expect(await kinds(b)).toEqual([['legacy_deposit', 15000, 'transfer', fx.u.captain, true], ['collection', 10000, 'cash', fx.u.crew, false]]);
    const m = await movements(sql, b);
    expect(m[0].business_date instanceof Date ? m[0].business_date.toISOString().slice(0, 10) : String(m[0].business_date)).toContain('2026-11-2');
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'deposit', deposit_amount: 250, deposit_collector_id: fx.u.captain, deposit_method: 'transfer' });
  });

  it('eski paid kaporasız → legacy_paid = P; yeni tahsilat fazla sınıflandırma ister; durum paid kalır; bahşiş yuvaları değiştirmez (Sürüm 3)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, payment_status: 'paid', payment_method: 'cash',
      payment_collector_id: fx.u.captain, payment_date: '2026-11-25' });
    expectErr(await collect(sql, fx.u.partner, b, 50), 'P0001', 'overpay_class_required', expect);
    expect(await movements(sql, b)).toEqual([]);  // işlem geri alındı: taşıma da yazılmadı
    expectErr(await collect(sql, fx.u.crew, b, 50, { overpay_class: 'tip' }), '42501', 'crm_guard_fin_overpay_crew', expect);
    const o = await collect(sql, fx.u.partner, b, 50, { overpay_class: 'tip' });
    expect(o.ok).toBe(true);
    expect(await kinds(b)).toEqual([['legacy_paid', 50000, 'cash', fx.u.captain, true], ['collection', 5000, 'cash', fx.u.partner, false]]);
    // Sürüm 3: yalnız bahşişten oluşan satır fiyata sayılmaz ve yuvaya seçilmez; eski kişi ödeme yuvasında kalır.
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', deposit_amount: 0, deposit_collector_id: null,
      payment_collector_id: fx.u.captain, remaining_collector: null, total_price: 500 });
  });

  it('eski paid kaporasız + fiyat güncellemesi: kalan yuvası yeni satıra geçer, eski kişi kapora yuvasında', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, payment_status: 'paid', payment_method: 'cash',
      payment_collector_id: fx.u.captain, payment_date: '2026-11-25' });
    const o = await collect(sql, fx.u.partner, b, 50, { overpay_class: 'price_update' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', deposit_amount: 500, deposit_collector_id: fx.u.captain,
      payment_collector_id: fx.u.partner, remaining_collector: fx.u.partner, total_price: 550 });
  });

  it('eski paid kaporalı → legacy_deposit + legacy_paid (max(0, P − kapora), kalan tahsil eden/yöntem önce)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, payment_status: 'paid', deposit_amount: 200, deposit_method: 'cash',
      deposit_collector_id: fx.u.crew, deposit_date: '2026-11-20', payment_method: 'cash', payment_collector_id: fx.u.partner,
      payment_date: '2026-11-25', remaining_method: 'transfer', remaining_collector: fx.u.captain });
    const a = await finCall(sql, fx.u.captain, 'collect', { booking_id: b, amount: '10', method: 'cash', client_key: key(), overpay_class: 'extra' });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    expect((a as any).r.migrated).toBe(2);
    const k = await kinds(b);
    expect(k.slice(0, 2)).toEqual([['legacy_deposit', 20000, 'cash', fx.u.crew, true], ['legacy_paid', 30000, 'transfer', fx.u.captain, true]]);
  });

  it('agency_collected → agency (nakit değil, tahsil eden yok); kaporalıda legacy_deposit + agency', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500, payment_status: 'paid', deposit_amount: 100, deposit_method: 'cash',
      deposit_collector_id: fx.u.crew, payment_method: 'agency_collected', payment_date: '2026-11-25', collection_skip_reason: 'agency' });
    const o = await collect(sql, fx.u.partner, b, 20, { overpay_class: 'tip' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    const m = await movements(sql, b);
    expect(m.slice(0, 2).map((x) => [x.kind, Number(x.amount_minor), x.method, x.cash_effect, x.holder_profile_id]))
      .toEqual([['legacy_deposit', 10000, 'cash', true, fx.u.crew], ['agency', 40000, 'agency', false, null]]);
    expect((await cols(sql, b)).payment_status).toBe('paid');
  });

  it('we_collected_cash → cash; bilinmeyen yöntem → other + holder_note', async () => {
    const b1 = await newBooking(sql, { boat: fx.alpha, price: 300, payment_status: 'paid', payment_method: 'we_collected_cash', payment_collector_id: fx.u.captain });
    expect((await collect(sql, fx.u.captain, b1, 5, { overpay_class: 'tip' })).ok).toBe(true);
    expect((await movements(sql, b1))[0]).toMatchObject({ kind: 'legacy_paid', method: 'cash', holder_note: null });
    const b2 = await newBooking(sql, { boat: fx.alpha, price: 300, payment_status: 'paid', payment_method: 'cek', payment_collector_id: fx.u.captain });
    expect((await collect(sql, fx.u.captain, b2, 5, { overpay_class: 'tip' })).ok).toBe(true);
    expect((await movements(sql, b2))[0]).toMatchObject({ kind: 'legacy_paid', method: 'other', holder_note: 'eski yöntem: cek' });
  });

  it('fiyat 0 + eski paid: fiyatsız istek 409 legacy_paid_without_price; fiyatlı istekte legacy_paid = fiyat − kapora, yeni tutar fiyat üstü', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 0, payment_status: 'paid', deposit_amount: 100, deposit_method: 'cash',
      deposit_collector_id: fx.u.crew, payment_method: 'cash', payment_collector_id: fx.u.captain });
    expectErr(await collect(sql, fx.u.crew, b, 50), '42501', 'crm_guard_fin_legacy_no_price', expect);
    expectErr(await collect(sql, fx.u.captain, b, 50, { price: '400' }), 'P0001', 'overpay_class_required', expect);
    const o = await collect(sql, fx.u.captain, b, 50, { price: '400', overpay_class: 'tip' });
    expect(o.ok, String((o as any).error?.message)).toBe(true);
    expect((await kinds(b)).slice(0, 2)).toEqual([['legacy_deposit', 10000, 'cash', fx.u.crew, true], ['legacy_paid', 30000, 'cash', fx.u.captain, true]]);
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', total_price: 400 });
  });

  it('eski "kapora ≥ fiyat ama deposit" kayıt: hareket girilince paid', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 300, payment_status: 'deposit', deposit_amount: 300, deposit_method: 'cash', deposit_collector_id: fx.u.crew });
    expect((await collect(sql, fx.u.captain, b, 10, { overpay_class: 'tip' })).ok).toBe(true);
    expect((await cols(sql, b)).payment_status).toBe('paid');
  });

  it('eski paid rezervasyona acente işareti: already_paid; türetilmiş satırlar iki kez yazılmaz (client_key + kısmi unique)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 300, payment_status: 'paid', payment_method: 'cash', payment_collector_id: fx.u.captain });
    expectErr(await finCall(sql, fx.u.crew, 'mark_agency', { booking_id: b, client_key: key() }), 'P0001', 'already_paid', expect);
    expect((await collect(sql, fx.u.captain, b, 5, { overpay_class: 'tip' })).ok).toBe(true);
    expect((await collect(sql, fx.u.captain, b, 6, { overpay_class: 'tip' })).ok).toBe(true);
    expect((await movements(sql, b)).filter((m) => m.derived).length).toBe(1);
  });
});
