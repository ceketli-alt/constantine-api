/**
 * SPEC-FIN §2.7 "Yeniden açma", §4.4 "Yeniden bağlama", §4.12 (gerçek PG).
 *   Hareketli rezervasyon; 0030 kapalıyken (down) eski RPC ile ödeme sütunu değişir → 0030 up → collect / reverse 409
 *   reconcile_required → adopt (yalnız SA, gerekçe) → drift boş → collect geçer. deposit farkı, paid farkı, acente farkı;
 *   pending farkında adopt red (reverse_instead). reconcile drift'i ve hareketsiz değişiklikleri listeler.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { commitAs, su } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, ledgerOn, ledgerOff, loadFinFx, newBooking, finCall, collect, cols, movements,
  driftOf, expectErr, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 yeniden açma ve fin/adopt (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const rpc = (uid: string, q: string, params: unknown[]) => commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);

  it('kapalı pencerede eski akış "kalan alındı" → 0030 up → collect/reverse 409 reconcile_required → adopt → drift boş → collect geçer', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const first = await collect(sql, fx.u.crew, b, 100);
    expect(first.ok).toBe(true);
    ledgerOff();
    try {
      await rpc(fx.u.captain, `select public.record_collection($1::uuid, 'remaining', 0, 'transfer')`, [b]);
    } finally { ledgerOn(); }
    expect(await driftOf(sql, b)).not.toBeNull();
    const rec = await finCall(sql, fx.u.sa, 'reconcile', null);
    expect((rec as any).r.drift.some((d: any) => d.booking_id === b)).toBe(true);
    expectErr(await collect(sql, fx.u.crew, b, 10), '42501', 'crm_guard_fin_reconcile', expect);
    expectErr(await finCall(sql, fx.u.partner, 'reverse', { movement_id: (first as any).r.movement.id, reason: 'deneme', client_key: key() }),
      '42501', 'crm_guard_fin_reconcile', expect);
    expectErr(await finCall(sql, fx.u.partner, 'adopt', { booking_id: b, reason: 'eski akış yazdı, bağla' }), '42501', 'crm_guard_fin_role', expect);
    const a = await finCall(sql, fx.u.sa, 'adopt', { booking_id: b, reason: 'eski akış yazdı, bağla' });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    expect((a as any).r.movements[0]).toMatchObject({ kind: 'legacy_adjust', amount_minor: 40000, method: 'transfer', holder_profile_id: fx.u.captain, derived: true });
    expect(await driftOf(sql, b)).toBeNull();
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'paid', deposit_amount: 100, deposit_collector_id: fx.u.crew, payment_collector_id: fx.u.captain });
    expect((await collect(sql, fx.u.captain, b, 10, { overpay_class: 'tip' })).ok).toBe(true);
    expectErr(await finCall(sql, fx.u.sa, 'adopt', { booking_id: b, reason: 'ikinci kez bağla' }), 'P0001', 'no_drift', expect);
  });

  it('deposit farkı (eski akış ikinci kaporayı üstüne yazdı): legacy_adjust = deposit_amount − S', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    ledgerOff();
    try { await rpc(fx.u.captain, `select public.record_collection($1::uuid, 'deposit', 250, 'cash')`, [b]); } finally { ledgerOn(); }
    const a = await finCall(sql, fx.u.sa, 'adopt', { booking_id: b, reason: 'ikinci kapora eski akışta' });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    expect((a as any).r.movements[0]).toMatchObject({ kind: 'legacy_adjust', amount_minor: 15000 });
    expect(await cols(sql, b)).toMatchObject({ payment_status: 'deposit', deposit_amount: 250 });
    expect(await driftOf(sql, b)).toBeNull();
  });

  it('acente farkı: agency satırı; pending farkı (sütunlar boşaltılmış, S > 0) adopt reddeder', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    ledgerOff();
    try { await rpc(fx.u.crew, `select public.skip_collection($1::uuid, 'agency', null)`, [b]); } finally { ledgerOn(); }
    const a = await finCall(sql, fx.u.sa, 'adopt', { booking_id: b, reason: 'acente eski akışta' });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    expect((a as any).r.movements[0]).toMatchObject({ kind: 'agency', amount_minor: 40000 });
    expect(await driftOf(sql, b)).toBeNull();

    const p = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, p, 100)).ok).toBe(true);
    ledgerOff();
    try {
      await commitAs(sql, fx.u.sa, (tx) => tx.unsafe(`update bookings set payment_status = 'pending', deposit_amount = 0, deposit_method = null,
        deposit_collector_id = null, deposit_date = null where id = $1::uuid`, [p]) as Promise<any[]>);
    } finally { ledgerOn(); }
    expectErr(await finCall(sql, fx.u.sa, 'adopt', { booking_id: p, reason: 'sütunlar boşaltılmış' }), 'P0001', 'reverse_instead', expect);
    expect((await movements(sql, p)).length).toBe(1);
  });

  it('reconcile: hareketsiz ama kayıt başladıktan sonra ödeme sütunu değişen rezervasyon psql halinde listelenir', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 300 });
    ledgerOff();
    try { await rpc(fx.u.captain, `select public.record_collection($1::uuid, 'deposit', 50, 'cash')`, [b]); } finally { ledgerOn(); }
    const out = su(['-At', '-f', `${process.cwd()}/../../migrations/constantine/ops/fin-reconcile.sql`]).stdout;
    expect(out).toContain(`untracked_row=${b}`);
    expect(out).toMatch(/drift=\d+/);
    // uygulama rolü audit.change'i okuyamaz → API halinde untracked_changes null (tam liste psql'de)
    const rec = await finCall(sql, fx.u.sa, 'reconcile', null);
    expect((rec as any).r.untracked_changes).toBeNull();
  });
});
