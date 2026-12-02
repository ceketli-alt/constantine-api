/**
 * SPEC-FIN §4.5, §4.11 — fiyat / kur / para birimi değişikliği (gerçek PG, 0030 açık).
 *   S=500, fiyat 500→650 → deposit; S=480, fiyat 500→480 → paid; aynı para birimli kur değişikliği geçer ve S aynı;
 *   TL hareketli EUR rezervasyonda kur değişikliği crm_guard_fin_rate; hareket varken para birimi crm_guard_fin_currency
 *   (yönetici dahil); bütün hareketler ters kaydedilince para birimi serbest; tekne değişikliği serbest.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, cols, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 fiyat/kur/para birimi §4.5 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const as = (uid: string | null, q: string, params: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const S = async (b: string) => ((await finCall(sql, fx.u.sa, 'ledger', b)) as any).r.summary.S as number;

  it('fiyat artışı: S = 500, fiyat 500 → 650 → deposit, deposit_amount = S; kalan 150 geri döner', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.captain, b, 500)).ok).toBe(true);
    expect((await cols(sql, b)).payment_status).toBe('paid');
    await as(fx.u.partner, `update bookings set total_price = 650, total_price_try = 650 where id = $1::uuid`, [b]);
    const c = await cols(sql, b);
    expect(c).toMatchObject({ payment_status: 'deposit', deposit_amount: 500, deposit_collector_id: fx.u.captain, payment_collector_id: null });
    expect(c.total_price - c.deposit_amount).toBe(150);
  });

  it('fiyat azalışı: S = 480, fiyat 500 → 480 → paid', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.captain, b, 480)).ok).toBe(true);
    expect((await cols(sql, b)).payment_status).toBe('deposit');
    await as(fx.u.captain, `update bookings set total_price = 480 where id = $1::uuid`, [b]);
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', deposit_amount: 0, payment_collector_id: fx.u.captain });
  });

  it('claim\'siz (eşitleme) fiyat değişikliği de özeti yeniler', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 300 });
    expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
    await as(null, `update bookings set total_price = 400 where id = $1::uuid`, [b]);
    expect((await cols(sql, b)).payment_status).toBe('deposit');
  });

  it('kur değişikliği (bütün hareketler rezervasyon para biriminde) geçer, S değişmez', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35 });
    expect((await collect(sql, fx.u.captain, b, 40, { currency: 'EUR' })).ok).toBe(true);
    const s0 = await S(b);
    await as(fx.u.partner, `update bookings set exchange_rate = 36, total_price_try = 3600 where id = $1::uuid`, [b]);
    expect(await S(b)).toBe(s0);
    expect((await cols(sql, b)).deposit_amount).toBe(40);
  });

  it('TL hareketli EUR rezervasyonda kur değişikliği red (crm_guard_fin_rate); ters kaydedilince serbest', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35 });
    const o = await collect(sql, fx.u.captain, b, 700, { currency: 'TRY' });
    expect(o.ok).toBe(true);
    await expect(as(fx.u.sa, `update bookings set exchange_rate = 36 where id = $1::uuid`, [b]))
      .rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_rate' });
    expect((await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'kur yanlış', client_key: key() })).ok).toBe(true);
    await as(fx.u.sa, `update bookings set exchange_rate = 36 where id = $1::uuid`, [b]);
  });

  it('hareket varken para birimi değişikliği red (yönetici dahil); bütün hareketler ters kaydedilince serbest', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const o = await collect(sql, fx.u.captain, b, 50);
    for (const uid of [fx.u.sa, fx.u.partner]) {
      await expect(as(uid, `update bookings set currency = 'EUR', exchange_rate = 35 where id = $1::uuid`, [b]))
        .rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_currency' });
    }
    expect((await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'yanlış para', client_key: key() })).ok).toBe(true);
    await as(fx.u.sa, `update bookings set currency = 'EUR', exchange_rate = 35 where id = $1::uuid`, [b]);
  });

  it('tekne değişikliği serbest; Hareketler süzgeci rezervasyonun güncel teknesini gösterir', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    expect((await collect(sql, fx.u.captain, b, 50)).ok).toBe(true);
    await as(fx.u.sa, `update bookings set boat_id = $2::uuid where id = $1::uuid`, [b, fx.constantine]);
    const mv = await finCall(sql, fx.u.sa, 'movements', { boat_id: fx.constantine });
    expect((mv as any).r.rows.some((r: any) => r.booking_id === b && r.boat_id === fx.constantine)).toBe(true);
  });
});
