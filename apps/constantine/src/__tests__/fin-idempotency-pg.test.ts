/**
 * SPEC-FIN §4.10 — tekrar (gerçek PG): aynı client_key aynı içerik → replay (ilk satır); farklı içerik → client_key_mismatch;
 * 10 dk içinde aynı tutar → possible_duplicate (gövdede önceki satır), dup_ok ile geçer; 11. dakikada uyarı yok
 * (created_at süper kullanıcıyla geri alınarak); ters kaydedilmiş satır uyarı üretmez.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, movements, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 tekrar ve mükerrer uyarısı §4.10 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  it('aynı client_key + aynı içerik → replay (yeni satır yok); farklı içerik → client_key_mismatch', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const k = key();
    const a = await collect(sql, fx.u.crew, b, 100, { client_key: k });
    const r = await collect(sql, fx.u.crew, b, 100, { client_key: k });
    expect(r.ok).toBe(true);
    expect((r as any).r.replay).toBe(true);
    expect((r as any).r.movement.id).toBe((a as any).r.movement.id);
    expect((await movements(sql, b)).length).toBe(1);
    expectErr(await collect(sql, fx.u.crew, b, 101, { client_key: k }), '42501', 'crm_guard_fin_client_key', expect);
    expectErr(await collect(sql, fx.u.captain, b, 100, { client_key: k }), '42501', 'crm_guard_fin_client_key', expect);
    const b2 = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expectErr(await collect(sql, fx.u.crew, b2, 100, { client_key: k }), '42501', 'crm_guard_fin_client_key', expect);
  });

  it('ters kayıt / acente / kapat için de aynı anahtar replay', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const o = await collect(sql, fx.u.crew, b, 100);
    const k = key();
    const r1 = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'yanlış', client_key: k });
    const r2 = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (o as any).r.movement.id, reason: 'yanlış', client_key: k });
    expect((r2 as any).r.replay).toBe(true);
    expect((r2 as any).r.movement.id).toBe((r1 as any).r.movement.id);
    const ka = key();
    await finCall(sql, fx.u.crew, 'mark_agency', { booking_id: b, client_key: ka });
    expect(((await finCall(sql, fx.u.crew, 'mark_agency', { booking_id: b, client_key: ka })) as any).r.replay).toBe(true);
  });

  it('10 dk içinde aynı tutar → possible_duplicate (detail: önceki satır), dup_ok ile geçer; 11. dakikada uyarı yok', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const a = await collect(sql, fx.u.crew, b, 100);
    const d = await collect(sql, fx.u.crew, b, 100);
    expectErr(d, 'P0001', 'possible_duplicate', expect);
    expect(JSON.parse((d as any).error.detail).movement_id).toBe((a as any).r.movement.id);
    // başka kişi, başka tutar ya da başka para birimi uyarı üretmez
    expect((await collect(sql, fx.u.captain, b, 100)).ok).toBe(true);
    expect((await collect(sql, fx.u.crew, b, 99)).ok).toBe(true);
    expect((await collect(sql, fx.u.crew, b, 100, { dup_ok: true })).ok).toBe(true);
    const b2 = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const x = await collect(sql, fx.u.crew, b2, 70);
    su(['-c', `update fin.movement set created_at = now() - interval '11 minutes' where booking_id = '${b2}'`]);
    expect((await collect(sql, fx.u.crew, b2, 70)).ok).toBe(true);
    // ters kaydedilmiş satır uyarı üretmez
    const b3 = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const y = await collect(sql, fx.u.crew, b3, 40);
    await finCall(sql, fx.u.partner, 'reverse', { movement_id: (y as any).r.movement.id, reason: 'yanlış', client_key: key() });
    expect((await collect(sql, fx.u.crew, b3, 40)).ok).toBe(true);
    expect(x.ok).toBe(true);
  });
});
