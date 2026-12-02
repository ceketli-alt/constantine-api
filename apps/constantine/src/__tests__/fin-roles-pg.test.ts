/**
 * SPEC-FIN §4.8, §4.11 — rol matrisi (gerçek PG; otorite DB). SA / ortak / muhasebeci / kaptan / tayfa / pasif / başka tekne
 * × {collect, tahsil eden seçimi, fiyat, fazla tutar, geçmiş tarih (8 gün), agency, close, reverse, adopt, ledger, movements}.
 * Fikstür: ALPHA'da partner, accountant, captain, crew, inactive (crew, pasif); "mixed" profili kaptan, BETA'da ortak.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, istDay, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 yetki §4.8 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const mk = (price = 500) => newBooking(sql, { boat: fx.alpha, price });

  it('tahsilat ekle: SA, ortak, kaptan, tayfa ✓; muhasebeci, başka tekne (mixed), pasif ✗', async () => {
    for (const t of ['sa', 'partner', 'captain', 'crew'] as const) {
      const o = await collect(sql, fx.u[t], await mk(), 10);
      expect(o.ok, `${t}: ${String((o as any).error?.message)}`).toBe(true);
    }
    expectErr(await collect(sql, fx.u.accountant, await mk(), 10), '42501', 'crm_guard_fin_role', expect);
    expectErr(await collect(sql, fx.u.mixed, await mk(), 10), '42501', 'crm_guard_fin_role', expect);
    expectErr(await collect(sql, fx.u.inactive, await mk(), 10), '42501', 'crm_guard_fin_auth', expect);
    expectErr(await collect(sql, fx.u.member, await mk(), 10), '42501', 'crm_guard_fin_auth', expect);
    expectErr(await collect(sql, null as any, await mk(), 10), '42501', 'crm_guard_fin_auth', expect);
  });

  it('iptal / onay bekleyen / reddedilmiş rezervasyona tahsilat yok (booking_inactive)', async () => {
    for (const o of [{ status: 'cancelled' }, { approval: 'pending' }, { approval: 'rejected' }]) {
      const b = await newBooking(sql, { boat: fx.alpha, price: 100, ...o });
      expectErr(await collect(sql, fx.u.sa, b, 10), '42501', 'crm_guard_fin_inactive', expect);
    }
  });

  it('tahsil edeni başkası seçmek: SA ve ortak ✓; kaptan/tayfa ✗ (kendisi serbest); kişi aktif + teknede ataması ya da SA olmalı', async () => {
    const ok1 = await collect(sql, fx.u.sa, await mk(), 10, { holder_id: fx.u.crew });
    expect((ok1 as any).r.movement.holder_profile_id).toBe(fx.u.crew);
    const ok2 = await collect(sql, fx.u.partner, await mk(), 10, { holder_id: fx.u.sa });
    expect(ok2.ok).toBe(true);
    expect((await collect(sql, fx.u.crew, await mk(), 10, { holder_id: fx.u.crew })).ok).toBe(true);
    expectErr(await collect(sql, fx.u.captain, await mk(), 10, { holder_id: fx.u.crew }), '42501', 'crm_guard_fin_holder', expect);
    expectErr(await collect(sql, fx.u.crew, await mk(), 10, { holder_id: fx.u.captain }), '42501', 'crm_guard_fin_holder', expect);
    expectErr(await collect(sql, fx.u.partner, await mk(), 10, { holder_id: fx.u.inactive }), 'P0001', 'bad_holder', expect);
    expectErr(await collect(sql, fx.u.partner, await mk(), 10, { holder_id: fx.u.mixed }), 'P0001', 'bad_holder', expect);
    expectErr(await collect(sql, fx.u.sa, await mk(), 10, { holder_id: fx.u.member }), 'P0001', 'bad_holder', expect);
  });

  it('fiyatsız rezervasyona ilk fiyat: SA, ortak, kaptan ✓; tayfa ✗', async () => {
    for (const t of ['sa', 'partner', 'captain'] as const) {
      expect((await collect(sql, fx.u[t], await mk(0), 10, { price: '100' })).ok, t).toBe(true);
    }
    expectErr(await collect(sql, fx.u.crew, await mk(0), 10, { price: '100' }), '42501', 'crm_guard_fin_price', expect);
  });

  it('fiyatın üstünde tutar: SA, ortak, kaptan ✓; tayfa ✗', async () => {
    for (const t of ['sa', 'partner', 'captain'] as const) {
      expect((await collect(sql, fx.u[t], await mk(100), 150, { overpay_class: 'tip' })).ok, t).toBe(true);
    }
    expectErr(await collect(sql, fx.u.crew, await mk(100), 150, { overpay_class: 'tip' }), '42501', 'crm_guard_fin_overpay_crew', expect);
  });

  it('geçmiş tarih: SA serbest (30 gün); ortak/kaptan/tayfa 7 gün ✓, 8 gün ✗; ileri tarih herkese ✗', async () => {
    expect((await collect(sql, fx.u.sa, await mk(), 10, { business_date: istDay(-30) })).ok).toBe(true);
    for (const t of ['partner', 'captain', 'crew'] as const) {
      expect((await collect(sql, fx.u[t], await mk(), 10, { business_date: istDay(-7) })).ok, t).toBe(true);
      expectErr(await collect(sql, fx.u[t], await mk(), 10, { business_date: istDay(-8) }), '42501', 'crm_guard_fin_date', expect);
    }
    expectErr(await collect(sql, fx.u.sa, await mk(), 10, { business_date: istDay(1) }), '42501', 'crm_guard_fin_date', expect);
  });

  it('acente tahsil etti: SA, ortak, kaptan, tayfa ✓; muhasebeci ✗', async () => {
    for (const t of ['sa', 'partner', 'captain', 'crew'] as const) {
      expect((await finCall(sql, fx.u[t], 'mark_agency', { booking_id: await mk(), client_key: key() })).ok, t).toBe(true);
    }
    expectErr(await finCall(sql, fx.u.accountant, 'mark_agency', { booking_id: await mk(), client_key: key() }), '42501', 'crm_guard_fin_role', expect);
  });

  it('kalanı kapat ve ters kayıt: SA ve ortak ✓; kaptan, tayfa, muhasebeci ✗', async () => {
    for (const t of ['sa', 'partner'] as const) {
      const b = await mk();
      const o = await collect(sql, fx.u.captain, b, 100);
      expect((await finCall(sql, fx.u[t], 'reverse', { movement_id: (o as any).r.movement.id, reason: 'deneme ters', client_key: key() })).ok, t).toBe(true);
      await collect(sql, fx.u.captain, b, 100, { dup_ok: true });
      expect((await finCall(sql, fx.u[t], 'close_remaining', { booking_id: b, reason: 'indirim ver', client_key: key() })).ok, t).toBe(true);
    }
    for (const t of ['captain', 'crew', 'accountant'] as const) {
      const b = await mk();
      const o = await collect(sql, fx.u.captain, b, 100);
      expectErr(await finCall(sql, fx.u[t], 'reverse', { movement_id: (o as any).r.movement.id, reason: 'deneme ters', client_key: key() }), '42501', 'crm_guard_fin_role', expect);
      expectErr(await finCall(sql, fx.u[t], 'close_remaining', { booking_id: b, reason: 'indirim ver', client_key: key() }), '42501', 'crm_guard_fin_role', expect);
    }
  });

  it('adopt ve reconcile yalnız SA', async () => {
    for (const t of ['partner', 'captain', 'crew', 'accountant'] as const) {
      expectErr(await finCall(sql, fx.u[t], 'adopt', { booking_id: await mk(), reason: 'bağlama denemesi' }), '42501', 'crm_guard_fin_role', expect);
      expectErr(await finCall(sql, fx.u[t], 'reconcile', null), '42501', 'crm_guard_fin_role', expect);
    }
    expectErr(await finCall(sql, fx.u.sa, 'adopt', { booking_id: await mk(), reason: 'bağlama denemesi' }), 'P0001', 'no_drift', expect);
    expect((await finCall(sql, fx.u.sa, 'reconcile', null)).ok).toBe(true);
  });

  it('rezervasyonun hareketlerini görme: SA, ortak, muhasebeci, kaptan, tayfa ✓; başka tekne ✗', async () => {
    const b = await mk();
    await collect(sql, fx.u.crew, b, 10);
    for (const t of ['sa', 'partner', 'accountant', 'captain', 'crew'] as const) {
      const l = await finCall(sql, fx.u[t], 'ledger', b);
      expect(l.ok, t).toBe(true);
      expect((l as any).r.rows.length).toBe(1);
    }
    expectErr(await finCall(sql, fx.u.mixed, 'ledger', b), '42501', 'crm_guard_fin_role', expect);
  });

  it('Hareketler kapsamı: SA tümü; ortak ve muhasebeci kendi tekneleri; kaptan/tayfa ✗; başka tekne süzgeci ✗', async () => {
    const bBeta = await newBooking(sql, { boat: fx.beta, price: 100 });
    expect((await collect(sql, fx.u.mixed, bBeta, 10)).ok).toBe(true);     // mixed: BETA ortağı
    const bAlpha = await mk();
    await collect(sql, fx.u.crew, bAlpha, 10);
    const ids = (o: any) => new Set((o.r.rows as any[]).map((r) => r.booking_id));
    const sa = await finCall(sql, fx.u.sa, 'movements', {});
    expect(ids(sa).has(bBeta) && ids(sa).has(bAlpha)).toBe(true);
    const acc = await finCall(sql, fx.u.accountant, 'movements', {});
    expect(ids(acc).has(bAlpha)).toBe(true);
    expect(ids(acc).has(bBeta)).toBe(false);
    const mixed = await finCall(sql, fx.u.mixed, 'movements', {});
    expect(ids(mixed).has(bBeta)).toBe(true);
    expect(ids(mixed).has(bAlpha)).toBe(false);
    for (const t of ['captain', 'crew'] as const) expectErr(await finCall(sql, fx.u[t], 'movements', {}), '42501', 'crm_guard_fin_role', expect);
    expectErr(await finCall(sql, fx.u.accountant, 'movements', { boat_id: fx.beta }), '42501', 'crm_guard_fin_role', expect);
    // sayfalama: limit 1 → next_cursor, ikinci sayfa farklı satır
    const p1 = await finCall(sql, fx.u.sa, 'movements', { limit: 1 });
    const c1 = (p1 as any).r.next_cursor;
    expect(typeof c1).toBe('string');
    const p2 = await finCall(sql, fx.u.sa, 'movements', { limit: 1, cursor: c1 });
    expect((p2 as any).r.rows[0].id).not.toBe((p1 as any).r.rows[0].id);
  });
});
