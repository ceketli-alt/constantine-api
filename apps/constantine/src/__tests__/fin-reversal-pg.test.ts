/**
 * SPEC-FIN §4.6 ters kayıt kuralı + bekçi (gerçek PG). Alanların birebir kopyası; farklı tutar / para birimi / tahsil eden
 * ile elle INSERT (cy.fin_api kurulu, postgres olmayan) red; ters kaydın tersi red; aynı satırı iki kez ters kaydetme red;
 * fin.movement UPDATE/DELETE (postgres olmayan) red; doğrudan INSERT (cy.fin_api yok) red.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 ters kayıt ve bekçi (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const as = (uid: string | null, q: string, params: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const COPY = ['currency', 'rate', 'rate_source', 'booking_id', 'boat_id', 'holder_profile_id', 'method', 'cash_effect', 'account_id'] as const;

  it('ters kayıt aslının para ve bağlam alanlarını birebir kopyalar (TL ile EUR rezervasyonu; kur yeniden hesaplanmaz)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 35.1234 });
    const o = await collect(sql, fx.u.captain, b, '1000.55', { currency: 'TRY', method: 'card' });
    const m = (o as any).r.movement;
    const r = await finCall(sql, fx.u.partner, 'reverse', { movement_id: m.id, reason: 'kart iptal', client_key: key() });
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    const v = (r as any).r.movement;
    expect([v.kind, v.reverses_id, v.reason]).toEqual(['reversal', m.id, 'kart iptal']);
    expect([v.amount_minor, v.amount_try_minor, v.amount_bc_minor]).toEqual([-m.amount_minor, -m.amount_try_minor, -m.amount_bc_minor]);
    for (const k of COPY) expect(v[k], k).toEqual(m[k]);
    expect(v.created_by).toBe(fx.u.partner);
  });

  it('ters kaydın tersi red (reverse_instead); aynı satır iki kez ters kaydedilemez (already_reversed)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const o = await collect(sql, fx.u.captain, b, 50);
    const r = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'yanlış giriş', client_key: key() });
    expectErr(await finCall(sql, fx.u.partner, 'reverse', { movement_id: (r as any).r.movement.id, reason: 'tersin tersi', client_key: key() }),
      'P0001', 'reverse_instead', expect);
    expectErr(await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'ikinci kez', client_key: key() }),
      'P0001', 'already_reversed', expect);
  });

  it('bekçi: elle INSERT (cy.fin_api kurulu) birebir olmayan ters kayıt red; cy.fin_api yoksa her INSERT red', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const o = await collect(sql, fx.u.captain, b, 50);
    const m = (o as any).r.movement;
    const ins = (uid: string, api: boolean, over: Record<string, string>) => commitAs(sql, uid, async (tx: any) => {
      if (api) await tx`select set_config('cy.fin_api', '1', true)`;
      const v = { amount_minor: String(-m.amount_minor), amount_try_minor: String(-m.amount_try_minor), amount_bc_minor: String(-m.amount_bc_minor),
        currency: `'${m.currency}'`, holder: `'${m.holder_profile_id}'::uuid`, ...over };
      return tx.unsafe(`insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor,
          method, cash_effect, holder_profile_id, reverses_id, reason, business_date, created_by, client_key)
        values ('reversal', $1::uuid, ${v.amount_minor}, ${v.currency}, $2::numeric, 'booking', ${v.amount_try_minor}, ${v.amount_bc_minor},
          'cash', true, ${v.holder}, $3::uuid, 'elle', current_date, $4::uuid, gen_random_uuid())`, [b, String(m.rate), m.id, uid]);
    });
    await expect(ins(fx.u.partner, true, { amount_minor: '-1', amount_bc_minor: '-1', amount_try_minor: '-1' }))
      .rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_reversal' });
    await expect(ins(fx.u.partner, true, { currency: `'EUR'` })).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_reversal' });
    await expect(ins(fx.u.partner, true, { holder: `'${fx.u.crew}'::uuid` })).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_reversal' });
    await expect(ins(fx.u.partner, false, {})).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_direct' });
  });

  it('hareket değişmez ve silinmez (postgres olmayan; yönetici dahil); TRUNCATE red', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const o = await collect(sql, fx.u.captain, b, 50);
    const id = (o as any).r.movement.id;
    await expect(as(fx.u.sa, `update fin.movement set amount_minor = 1 where id = $1::uuid`, [id])).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_immutable' });
    await expect(as(fx.u.sa, `delete from fin.movement where id = $1::uuid`, [id])).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_immutable' });
    await expect(as(null, `delete from fin.movement where id = $1::uuid`, [id])).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_fin_immutable' });
    await expect(as(null, `truncate fin.movement`)).rejects.toMatchObject({ code: '42501' });
    // rezervasyon silinemez (FK restrict) → para hareketi yetim kalmaz
    await expect(as(fx.u.sa, `delete from bookings where id = $1::uuid`, [b])).rejects.toMatchObject({ code: '23503' });
  });
});
