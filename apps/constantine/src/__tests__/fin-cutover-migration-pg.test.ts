/**
 * PARCA-F8 §9.3 T-MG (fin-cutover-migration-pg) — 0040 migration'ı (gerçek PG, atılabilir küme).
 *   1 up×2 / down×2 her adımda pg_dump -s eşit; _guard_broken() null; tracked_table değişmez; değişen F6 fonksiyonları down'da
 *     '0037' ile yeniden işaretli.
 *   2 canlı biçimli satır (absorb dolu) kısıtı geçer; settlement_rule_absorb iki boş / iki dolu reddi.
 *   3 0040 down boş-absorb satırı varken DURUR (mesaj).
 *   4 0034 / 0037 / 0038 down 0040 kuruluyken DURUR.
 *   5 crm_rest ile bookings PATCH ve expenses PATCH → "permission denied for schema fin" yok (F8 tetikleyici bağlamıyor).
 *   (T-MG-6 rls-testdb-setup.sh reset elle doğrulandı: PARCA-F8 §15.)
 * Dosya sonunda bütün katmanlar KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg, MIG } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema, asClaim, inTx } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installCutover, uninstallCutover, newExpense, finCall, key } from './fin-pg-helpers.js';
import { setupCutover, teardownCutover, cBooking, CONSTANTINE, type CutoverFx } from './fin-cutover-fixture.js';

const f = (n: string) => path.join(MIG, n);
const up40 = () => su(['-f', f('0040_fin_cutover.sql')]);
const down40 = (allowFail = false) => su(['-f', f('0040_fin_cutover.down.sql')], allowFail);
const tracked = () => suJson<number>('select count(*) from audit.tracked_table');
const broken = () => suJson<string | null>('select to_json(audit._guard_broken())');

describe.skipIf(!FIN_PG_ENABLED)('F8 migration 0040 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: CutoverFx;

  beforeAll(async () => {
    sql = await openPg(4);
    fx = await setupCutover(sql, { cut: false });
    uninstallCutover();
  }, 240_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownCutover(fx);
  }, 240_000);

  it('T-MG-1: up×2 / down×2 pg_dump -s eşit; bekçi sağlam; tracked aynı; F6 fonksiyonları 0037 etiketine döner', () => {
    const s0 = suDumpSchema(); const t0 = tracked();
    up40(); const s1 = suDumpSchema();
    up40(); expect(suDumpSchema()).toBe(s1);
    expect(broken()).toBeNull();
    expect(tracked()).toBe(t0);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0040'`)).toBeGreaterThanOrEqual(20);
    down40(); expect(suDumpSchema()).toBe(s0);
    down40(); expect(suDumpSchema()).toBe(s0);
    expect(broken()).toBeNull();
    expect(suJson<string[]>(`select json_agg(added_by order by name) from audit.guarded_object
      where name in ('fin._pship_violation(uuid)', 'fin.partnership_set(jsonb)')`)).toEqual(['0037', '0037']);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0040'`)).toBe(0);
  });

  it('T-MG-2/3: canlı biçimli satır geçer; iki boş / iki dolu reddi; boş-absorb satırı varken 0040 down DURUR', async () => {
    up40();
    expect(suJson<number>(`select count(*) from fin.settlement_rule where absorb_to_profile_id is not null and legacy_absorb_to is null`)).toBeGreaterThan(0);
    const both = su(['-c', `update fin.settlement_rule set legacy_absorb_to = absorb_to_profile_id where boat_id = '${CONSTANTINE}'`], true);
    expect(both.stderr).toMatch(/settlement_rule_absorb/);
    const none = su(['-c', `update fin.settlement_rule set absorb_to_profile_id = null where boat_id = '${CONSTANTINE}'`], true);
    expect(none.stderr).toMatch(/settlement_rule_absorb/);
    const ap = await finCall(sql, fx.sa, 'settlement_cutover_set', { cutover: '2026-12-01', action: 'apply', boat_id: CONSTANTINE });
    expect(ap.ok).toBe(true);
    const d = down40(true);
    expect(d.status).not.toBe(0);
    expect(d.stderr).toMatch(/0040 down: geçiş kuralı var/);
    expect(suJson<boolean>(`select to_json(to_regprocedure('fin._settlement_lines(uuid,date,date)') is not null)`)).toBe(true);
  });

  it('T-MG-4: 0034 / 0037 / 0038 down 0040 kuruluyken DURUR', () => {
    for (const [file, label] of [['0034_fin_cancel.down.sql', '0034'], ['0037_fin_partnership.down.sql', '0037'], ['0038_fin_kasa.down.sql', '0038']]) {
      const r = su(['-v', 'fin_drop_ok=1', '-f', f(file!)], true);
      expect(r.status, file).not.toBe(0);
      expect(r.stderr, file).toMatch(new RegExp(`${label} down: F8 \\(0040\\) kurulu; önce 0040 down`));
    }
    expect(broken()).toBeNull();
  });

  it('T-MG-5: crm_rest ile bookings PATCH ve expenses PATCH → fin şema yetki hatası yok', async () => {
    const noFinPerm = (o: any) => expect(String(o.error?.message ?? '')).not.toMatch(/permission denied for (schema|table|function) .*fin|schema fin/);
    const b = await cBooking(sql, fx, { price: 500 });
    expect((await finCall(sql, fx.KC, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key() })).ok).toBe(true);
    for (const uid of [fx.sa, fx.B, fx.KC, fx.TC]) {
      await inTx(sql, async (tx) => {
        const cid = await newExpense(sql, { boat: CONSTANTINE, amount: 10, created_by: uid, description: 'FX F8' });
        fx.expenses.push(cid);
        noFinPerm(await asClaim(tx, uid, `update public.expenses set description = 'FX F8' where id = $1::uuid`, [cid], { crmRest: true }));
        noFinPerm(await asClaim(tx, uid, `update public.bookings set notes = 'crm_rest not' where id = $1::uuid`, [b], { crmRest: true }));
      });
    }
    void randomUUID;
  });
});
