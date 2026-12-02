/**
 * SPEC-FIN §2.1 (Sürüm 2), §4.11 — public.bookings'e bağlı fin tetikleyicileri crm_rest rolünde (P7 gölge oynatma; W5 sonrası
 * gerçek yazma) "permission denied for schema fin" vermez: tetikleyici fonksiyonları security definer (sahibi constantine_user).
 * runInRlsSavepoint ile crm_rest altında bookings PATCH (not, fiyat → resync) ve INSERT; ortak / kaptan / tayfa için.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { asClaim, inTx } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, collect, type FinFx } from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 crm_rest gölge oynatma: fin yetki hatası yok (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallFin(); });

  const noFinPerm = (o: any) => expect(String(o.error?.message ?? '')).not.toMatch(/permission denied for (schema|table|function) .*fin|schema fin/);

  for (const t of ['partner', 'captain', 'crew'] as const) {
    it(`${t}: hareketli rezervasyonda PATCH (not ve fiyat) ve yeni rezervasyon INSERT'i`, async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
      expect((await collect(sql, fx.u.captain, b, 100)).ok).toBe(true);
      await inTx(sql, async (tx) => {
        const n = await asClaim(tx, fx.u[t], `update bookings set notes = 'crm_rest not' where id = $1::uuid`, [b], { crmRest: true });
        noFinPerm(n);
        const p = await asClaim(tx, fx.u[t], `update bookings set total_price = 600 where id = $1::uuid`, [b], { crmRest: true });
        noFinPerm(p);
        if (t !== 'crew') {
          expect(n.ok, String((n as any).error?.message)).toBe(true);
          expect(p.ok, String((p as any).error?.message)).toBe(true);
        }
        const i = await asClaim(tx, fx.u[t], `insert into bookings(id, boat_id, date, guest_name, total_price, status)
          values ($1::uuid, $2::uuid, current_date + 40, 'FX FIN rest', 100, 'confirmed')`, [randomUUID(), fx.alpha], { crmRest: true });
        noFinPerm(i);
        if (t === 'partner') expect(i.ok, String((i as any).error?.message)).toBe(true);
      });
    });
  }
});
