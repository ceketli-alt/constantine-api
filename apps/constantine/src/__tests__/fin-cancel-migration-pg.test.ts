/**
 * SPEC-FIN F4, PARCA-F4 §7.3 — 0034 / 0035 migration'ları (gerçek PG, süper kullanıcı).
 *   0034: public şeması birebir aynı (davranış değişmez), tracked_table +2 (undoable=false), _counted_kinds ∋ refund ∌ forfeit,
 *         up×2 / down×2 ve pg_dump -s eşitliği;
 *   0035: bookings / expenses / fin.movement'a birer tetikleyici, up×2 / down×2, BEFORE UPDATE ad sırası;
 *   down korumaları; tam yığın (F1 + F3 + F6 + F4) ve ters sırada kaldırma. Dosya sonunda F4, F3, F6 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, collect, uninstallPartnership } from './fin-pg-helpers.js';
import { uninstallConflict } from './fin-conflict-helpers.js';
import { uninstallCancel, openCancel, okR, farDay } from './fin-cancel-helpers.js';

const f = (n: string) => path.join(MIG, n);
const DIR = process.env.RLS_TESTDB_DIR ?? '';
const PORT = process.env.RLS_TESTDB_PORT ?? '';

function dump(schema: string): string {
  const r = spawnSync('/usr/lib/postgresql/16/bin/pg_dump', ['-s', '-n', schema, '-h', path.join(DIR, 'run'), '-p', PORT, '-U', 'postgres', 'constantine_rlstest'], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 128 << 20,
  });
  if (r.status !== 0) throw new Error(`pg_dump: ${r.stderr}`);
  const body = r.stdout.split('\n').filter((l) => !/^\\(un)?restrict /.test(l) && !/^SET default_(tablespace|table_access_method)/.test(l)).join('\n');
  return body.split(/\n--\n-- Name: /).map((x) => x.trim()).sort().join('\n\n');
}
const trig = (rel: string) => suJson<string[] | null>(`select json_agg(tgname order by tgname) from pg_trigger
  where tgrelid = '${rel}'::regclass and not tgisinternal`) ?? [];
const beforeUpdate = () => suJson<string[]>(`select json_agg(tgname order by tgname) from pg_trigger where tgrelid = 'public.bookings'::regclass
  and not tgisinternal and (tgtype & 2) = 2 and (tgtype & 16) = 16`);

function cleanAll(): void {
  if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) uninstallCancel(false);
  uninstallConflict();
  uninstallPartnership();
  uninstallFin();
}

describe.skipIf(!FIN_PG_ENABLED)('F4 migration 0034 / 0035 (gerçek PG)', () => {
  beforeAll(() => {
    if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
    cleanAll();
    installFin(true);
  });
  afterAll(() => { if (FIN_PG_ENABLED) cleanAll(); });

  it('önkoşul: 0034 olmadan 0035 durur', () => {
    const r1 = su(['-f', f('0035_fin_cancel_on.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('önce 0034');
  });

  it('0034: public birebir aynı; bookings/expenses tetikleyicileri aynı; tracked_table +2; _counted_kinds; up×2 / down×2 eşit', () => {
    const pub0 = dump('public');
    const fin0 = dump('fin');
    const all0 = suDumpSchema();
    const tb0 = trig('public.bookings'); const te0 = trig('public.expenses');
    const tracked0 = suJson<number>('select count(*) from audit.tracked_table');
    su(['-f', f('0034_fin_cancel.sql')]);
    expect(dump('public')).toBe(pub0);
    expect(trig('public.bookings')).toEqual(tb0);
    expect(trig('public.expenses')).toEqual(te0);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0 + 2);
    expect(suJson<any[]>(`select json_agg(json_build_object('t', table_name, 'ops', ops, 'u', undoable, 'e', enabled) order by table_name)
      from audit.tracked_table where table_schema = 'fin' and table_name like '%request'`)).toEqual([
      { t: 'cancel_request', ops: 'IUD', u: false, e: true },
      { t: 'change_request', ops: 'IUD', u: false, e: true },
    ]);
    const k = suJson<string[]>(`select to_json(fin._counted_kinds())`);
    expect(k).toContain('refund');
    expect(k).not.toContain('forfeit');
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<string>(`select to_json(added_by) from audit.guarded_object where name = 'fin._counted_kinds()'`)).toBe('0034');
    // 0029 fonksiyonlarına '0034' basılmaz (yalnız _counted_kinds)
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0034' and kind = 'function'
      and name in ('fin.collect(jsonb)', 'fin.reverse(jsonb)', 'fin.expected_summary(uuid)')`)).toBe(0);
    expect(trig('fin.movement')).toContain('fin_movement_cancel_guard');
    // bütün fin fonksiyonları security definer + sabit search_path; public'e kapalı
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace
      and (not prosecdef or not (proconfig @> array['search_path=pg_catalog, pg_temp']))`)).toBe(0);
    expect(suJson<number>(`select count(*) from pg_proc p where pronamespace = 'fin'::regnamespace
      and has_function_privilege('public', p.oid, 'execute')`)).toBe(0);
    const a = suDumpSchema();
    const finA = dump('fin');
    su(['-f', f('0034_fin_cancel.sql')]);
    expect(suDumpSchema()).toBe(a);
    expect(dump('fin')).toBe(finA);
    su(['-f', f('0034_fin_cancel.down.sql')]);
    su(['-f', f('0034_fin_cancel.down.sql')]);
    expect(dump('fin')).toBe(fin0);
    expect(dump('public')).toBe(pub0);
    expect(suDumpSchema()).toBe(all0);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0034'`)).toBe(0);
    expect(suJson<string>(`select to_json(added_by) from audit.guarded_object where name = 'fin._counted_kinds()'`)).toBe('0029');
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    su(['-f', f('0034_fin_cancel.sql')]);
    expect(suDumpSchema()).toBe(a);
  });

  it('0035: bookings +1 (BEFORE UPDATE OR DELETE), expenses +1, fin.movement +1; up×2 / down×2; BEFORE UPDATE ad sırası', () => {
    const a = suDumpSchema();
    const tb0 = trig('public.bookings'); const te0 = trig('public.expenses'); const tm0 = trig('fin.movement');
    su(['-f', f('0035_fin_cancel_on.sql')]);
    su(['-f', f('0035_fin_cancel_on.sql')]);
    expect(trig('public.bookings')).toEqual([...tb0, 'fin_bookings_cancel_guard'].sort());
    expect(trig('public.expenses')).toEqual([...te0, 'fin_expenses_cancel_guard'].sort());
    expect(trig('fin.movement')).toEqual([...tm0, 'fin_movement_cancelled_guard'].sort());
    const def = suJson<string>(`select to_json(pg_get_triggerdef(oid)) from pg_trigger where tgname = 'fin_bookings_cancel_guard'`);
    expect(def).toContain('BEFORE DELETE OR UPDATE ON public.bookings FOR EACH ROW');
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0035'`)).toBe(6);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(beforeUpdate()).toEqual(['crm_guard_rls', 'fin_bookings_cancel_guard', 'fin_ledger_guard']);
    const on = suDumpSchema();
    su(['-f', f('0035_fin_cancel_on.down.sql')]);
    su(['-f', f('0035_fin_cancel_on.down.sql')]);
    expect(suDumpSchema()).toBe(a);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0035'`)).toBe(0);
    su(['-f', f('0035_fin_cancel_on.sql')]);
    expect(suDumpSchema()).toBe(on);
  });

  it('down korumaları: 0035 kuruluyken 0034 down; talep satırı → fin_drop_ok; iade satırı → her zaman; 0029 down / yeniden çalıştırma', async () => {
    const r1 = su(['-f', f('0034_fin_cancel.down.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('önce 0035 down');
    const r0 = su(['-f', f('0029_fin_ledger.down.sql')], true);
    expect(r0.status).not.toBe(0);
    const sql = await openPg(2);
    try {
      const fx = await loadFinFx(sql);
      // parasız doğrudan iptal → talep satırı
      const b1 = await newBooking(sql, { boat: fx.alpha, price: 100, date: farDay(1) });
      okR(await openCancel(sql, fx.u.captain, b1));
      su(['-f', f('0035_fin_cancel_on.down.sql')]);
      const r2 = su(['-f', f('0034_fin_cancel.down.sql')], true);
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toContain('fin_drop_ok=1');
      su(['-f', f('0030_fin_ledger_on.down.sql')]);
      const r3 = su(['-f', f('0029_fin_ledger.down.sql')], true);
      expect(r3.status).not.toBe(0);
      expect(r3.stderr).toContain('önce 0035 / 0034 down');
      const r4 = su(['-f', f('0029_fin_ledger.sql')], true);
      expect(r4.status).not.toBe(0);
      expect(r4.stderr).toContain('F4 (0034) kurulu');
      su(['-f', f('0030_fin_ledger_on.sql')]);
      // iade satırı: SA anında onaylı tam iade
      const b2 = await newBooking(sql, { boat: fx.alpha, price: 100, date: farDay(2) });
      expect((await collect(sql, fx.u.captain, b2, 100)).ok).toBe(true);
      okR(await openCancel(sql, fx.u.sa, b2, { refund_type: 'full', approve_now: true }));
      expect(suJson<number>(`select count(*) from fin.movement where booking_id = '${b2}' and kind = 'refund'`)).toBe(1);
      const r5 = su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')], true);
      expect(r5.status).not.toBe(0);
      expect(r5.stderr).toContain('iade/iadesiz hareketi var');
      expect(suJson<number>(`select count(*) from fin.cancel_request`)).toBeGreaterThanOrEqual(2);
    } finally { await sql.end({ timeout: 5 }); }
    uninstallCancel(false);
    expect(suJson(`select to_json(to_regclass('fin.cancel_request')::text)`)).toBeNull();
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>(`select count(*) from audit.change where table_schema = 'fin' and table_name = 'cancel_request'`)).toBeGreaterThan(0);
  });

  it('tam yığın: 0029 → 0030 → 0032 → 0033 → 0037 → 0034 → 0035; ad sırası; ters sırada kaldırma → döküm başlangıçla eşit', () => {
    uninstallFin();
    const all0 = suDumpSchema();
    installFin(true);
    su(['-f', f('0032_fin_conflict.sql')]);
    su(['-f', f('0033_fin_conflict_on.sql')]);
    su(['-f', f('0037_fin_partnership.sql')]);
    su(['-f', f('0034_fin_cancel.sql')]);
    su(['-f', f('0035_fin_cancel_on.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(beforeUpdate()).toEqual(['crm_guard_rls', 'fin_bookings_cancel_guard', 'fin_bookings_conflict_guard', 'fin_ledger_guard']);
    su(['-f', f('0035_fin_cancel_on.down.sql')]);
    su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')]);
    su(['-v', 'fin_drop_ok=1', '-f', f('0037_fin_partnership.down.sql')]);
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    su(['-v', 'fin_drop_ok=1', '-f', f('0032_fin_conflict.down.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    uninstallFin();
    expect(suDumpSchema()).toBe(all0);
  });
});
