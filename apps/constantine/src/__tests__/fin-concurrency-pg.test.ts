/**
 * SPEC-FIN §4.10 — eşzamanlılık (gerçek PG, iki ayrı bağlantı). İki fin.collect aynı eski kaporalı rezervasyona aynı anda:
 * tek legacy_deposit, S = kapora + iki tutar; collect + reverse aynı anda: son özet hareket toplamıyla aynı (drift yok);
 * kilit bekleme süresi aşılınca 55P03 (API 409 busy).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, finCall, collect, cols, movements, driftOf, key, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 eşzamanlılık §4.10 (gerçek PG)', () => {
  let a: postgres.Sql;
  let b: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); a = await openPg(2); b = await openPg(2); fx = await loadFinFx(a); });
  afterAll(async () => { await a?.end({ timeout: 5 }); await b?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  it('iki collect aynı anda (eski kaporalı): tek legacy_deposit, S = kapora + iki tutar', async () => {
    const id = await newBooking(a, { boat: fx.alpha, price: 1000, payment_status: 'deposit', deposit_amount: 200, deposit_method: 'cash', deposit_collector_id: fx.u.captain });
    const [r1, r2] = await Promise.all([collect(a, fx.u.crew, id, 100), collect(b, fx.u.captain, id, 150)]);
    expect(r1.ok, String((r1 as any).error?.message)).toBe(true);
    expect(r2.ok, String((r2 as any).error?.message)).toBe(true);
    const m = await movements(a, id);
    expect(m.filter((x) => x.kind === 'legacy_deposit').length).toBe(1);
    expect(m.length).toBe(3);
    const c = await cols(a, id);
    expect(c.deposit_amount).toBe(450);
    expect(await driftOf(a, id)).toBeNull();
  });

  it('collect + reverse aynı anda: son özet hareket toplamıyla aynı', async () => {
    const id = await newBooking(a, { boat: fx.alpha, price: 500 });
    const first = await collect(a, fx.u.crew, id, 200);
    const [c1, r1] = await Promise.all([
      collect(a, fx.u.captain, id, 300),
      finCall(b, fx.u.partner, 'reverse', { movement_id: (first as any).r.movement.id, reason: 'eşzamanlı ters', client_key: key() }),
    ]);
    expect(c1.ok && r1.ok).toBe(true);
    expect(await driftOf(a, id)).toBeNull();
    const c = await cols(a, id);
    expect(c).toMatchObject({ payment_status: 'deposit', deposit_amount: 300, deposit_collector_id: fx.u.captain });
  });

  it('kilit bekleme süresi (5 sn) aşılınca 55P03', async () => {
    const id = await newBooking(a, { boat: fx.alpha, price: 500 });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const locker = a.begin(async (tx: any) => {
      await tx`select 1 from bookings where id = ${id}::uuid for update`;
      await held;
    });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    const o = await collect(b, fx.u.crew, id, 10);
    release();
    await locker;
    expect(o.ok).toBe(false);
    expect((o as any).error.code).toBe('55P03');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4500);
  }, 20_000);
});
