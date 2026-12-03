/**
 * PARCA-F5 §8.3 (fin-fx-movements-pg) — Hareketler (gerçek PG).
 *   V-1 movements_fx.totals.by_kind = movements.totals.by_kind (aynı süzgeç; ortak ve yönetici); satırlar ve sayfalama aynı.
 *   V-2 bahşiş tahsilat toplamına girmez; kur farkı toplamı satırların toplamı.
 *   V-3 ortak başka teknenin satırını görmez (F1 kuralı korunur); tür süzgeci yeni türlerle.
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, loadFinFx, newBooking, finCall, key, istDay, ingestBulletin, type FinFx, type FinOut,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F5 Hareketler (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message)).toBe(true); return (o as any).r; };
  const strip = (r: any) => ({ ...r, rows: (r.rows as any[]).map((x) => { const { fx_diff_try_minor: _a, exchange_rate: _b, ...rest } = x; return rest; }),
    totals: { ...r.totals, fx: undefined } });

  beforeAll(async () => {
    installFx();
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    await ingestBulletin(sql, { date: istDay(-1) });
    const a = await newBooking(sql, { boat: fx.alpha, price: 500, currency: 'EUR', rate: 54 });
    ok(await finCall(sql, fx.u.sa, 'collect_fx', { booking_id: a, amount: '10000', currency: 'TRY', method: 'cash', client_key: key(), tip: { amount: '100' } }));
    ok(await finCall(sql, fx.u.sa, 'collect_fx', { booking_id: a, amount: '200', method: 'card', client_key: key() }));
    const c = await newBooking(sql, { boat: fx.constantine, price: 10000 });
    ok(await finCall(sql, fx.u.sa, 'collect_fx', { booking_id: c, amount: '100', currency: 'EUR', method: 'cash', client_key: key(), tip: { amount: '5', currency: 'EUR' } }));
    const beta = await newBooking(sql, { boat: fx.beta, price: 10000 });
    ok(await finCall(sql, fx.u.sa, 'collect_fx', { booking_id: beta, amount: '100', currency: 'USD', method: 'transfer', client_key: key() }));
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    uninstallFx();
  }, 120_000);

  it('V-1: movements_fx = movements (satırlar, sayfa, by_kind) + yalnız ek alanlar; ortak ve yönetici', async () => {
    for (const uid of [fx.u.sa, fx.u.partner]) {
      for (const q of [{}, { boat_id: fx.alpha }, { kind: 'collection' }, { limit: 2 }]) {
        const f1 = ok(await finCall(sql, uid, 'movements', q));
        const f5 = ok(await finCall(sql, uid, 'movements_fx', q));
        expect(strip(f5)).toEqual({ ...f1, totals: { ...f1.totals, fx: undefined } });
        expect(f5.totals.by_kind).toEqual(f1.totals.by_kind);
      }
    }
  });

  it('V-2: bahşiş tahsilat toplamına girmez; kur farkı toplamı satırların toplamı', async () => {
    const r = ok(await finCall(sql, fx.u.sa, 'movements_fx', {}));
    const coll = (r.totals.by_kind as any[]).filter((x) => x.kind === 'collection');
    const tipRows = (r.rows as any[]).filter((x) => x.kind === 'tip');
    expect(tipRows.length).toBe(2);
    expect(coll.reduce((a, x) => a + Number(x.count), 0)).toBe((r.rows as any[]).filter((x) => x.kind === 'collection').length);
    expect(r.totals.fx.tip).toEqual([{ currency: 'EUR', count: 1, amount_minor: 500 }, { currency: 'TRY', count: 1, amount_minor: 10000 }]);
    const sum = (r.rows as any[]).reduce((a, x) => a + (x.fx_diff_try_minor ?? 0), 0);
    expect(r.totals.fx.fx_diff_try_minor).toBe(sum);
    expect(sum).toBe(33616 + 22878 + 0 + 0 + (r.rows as any[]).find((x) => x.currency === 'USD').fx_diff_try_minor);
    expect((r.rows as any[]).filter((x) => x.kind === 'tip').every((x) => x.fx_diff_try_minor === null)).toBe(true);
  });

  it('V-3: ortak başka teknenin satırını görmez; yeni tür süzgeci', async () => {
    const r = ok(await finCall(sql, fx.u.partner, 'movements_fx', {}));
    expect((r.rows as any[]).some((x) => x.boat_id === fx.beta)).toBe(false);
    expect((r.rows as any[]).some((x) => x.boat_id === fx.alpha)).toBe(true);
    const t = ok(await finCall(sql, fx.u.sa, 'movements_fx', { kind: 'tip' }));
    expect((t.rows as any[]).every((x) => x.kind === 'tip')).toBe(true);
    expect(t.totals.fx.tip).toHaveLength(2);
    const denied = await finCall(sql, fx.u.partner, 'movements_fx', { boat_id: fx.beta });
    expect((denied as any).error?.constraint_name).toBe('crm_guard_fin_role');
  });
});
