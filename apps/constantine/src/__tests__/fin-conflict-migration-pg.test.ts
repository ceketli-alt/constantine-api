/**
 * SPEC-FIN F3, PARCA-F3 §7.3 — 0032 / 0033 migration'ları (gerçek PG, süper kullanıcı).
 *   0032: public şeması birebir aynı (davranış değişmez), tracked_table +3, up×2 / down×2 ve pg_dump -s eşitliği;
 *   0033: bookings'e tek tetikleyici, up×2 / down×2; down korumaları (0033 kuruluyken 0032 down, dolu tablo, 0029 down);
 *   F1 ile birlikte iki kurulum sırası. Dosya sonunda F3 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx } from './fin-pg-helpers.js';
import { uninstallConflict, setBuffer } from './fin-conflict-helpers.js';

const f = (n: string) => path.join(MIG, n);
const DIR = process.env.RLS_TESTDB_DIR ?? '';
const PORT = process.env.RLS_TESTDB_PORT ?? '';

function dumpPublic(): string {
  const r = spawnSync('/usr/lib/postgresql/16/bin/pg_dump', ['-s', '-n', 'public', '-h', path.join(DIR, 'run'), '-p', PORT, '-U', 'postgres', 'constantine_rlstest'], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 128 << 20,
  });
  if (r.status !== 0) throw new Error(`pg_dump: ${r.stderr}`);
  const body = r.stdout.split('\n').filter((l) => !/^\\(un)?restrict /.test(l) && !/^SET default_(tablespace|table_access_method)/.test(l)).join('\n');
  return body.split(/\n--\n-- Name: /).map((x) => x.trim()).sort().join('\n\n');
}

const finTriggers = () => suJson<string[] | null>(`select json_agg(tgname order by tgname) from pg_trigger
  where tgrelid = 'public.bookings'::regclass and tgname like 'fin_%'`) ?? [];

describe.skipIf(!FIN_PG_ENABLED)('F3 migration 0032 / 0033 (gerçek PG)', () => {
  beforeAll(() => {
    if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
    uninstallConflict();   // önceki koşudan kalmış olabilir
    uninstallFin();
  });
  afterAll(() => { if (FIN_PG_ENABLED) { uninstallConflict(); uninstallFin(); } });

  it('0032: public şeması birebir aynı; tracked_table +3; up×2 / down×2 ve pg_dump -s eşitliği; şema boşsa düşer', () => {
    const pub0 = dumpPublic();
    const all0 = suDumpSchema();
    const tracked0 = suJson<number>('select count(*) from audit.tracked_table');
    su(['-f', f('0032_fin_conflict.sql')]);
    expect(dumpPublic()).toBe(pub0);
    expect(finTriggers()).toEqual([]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0 + 3);
    expect(suJson<any[]>(`select json_agg(json_build_object('t', table_name, 'ops', ops, 'u', undoable, 'e', enabled) order by table_name)
      from audit.tracked_table where table_schema = 'fin'`)).toEqual([
      { t: 'booking_conflict', ops: 'IUD', u: false, e: true },
      { t: 'conflict_override', ops: 'IUD', u: false, e: true },
      { t: 'conflict_setting', ops: 'IUD', u: true, e: true },
    ]);
    // bütün fonksiyonlar security definer, search_path sabit; public'e kapalı
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace
      and (not prosecdef or not (proconfig @> array['search_path=pg_catalog, pg_temp']))`)).toBe(0);
    expect(suJson<number>(`select count(*) from pg_proc p where pronamespace = 'fin'::regnamespace
      and has_function_privilege('public', p.oid, 'execute')`)).toBe(0);
    const a = suDumpSchema();
    su(['-f', f('0032_fin_conflict.sql')]);
    expect(suDumpSchema()).toBe(a);
    su(['-f', f('0032_fin_conflict.down.sql')]);
    su(['-f', f('0032_fin_conflict.down.sql')]);
    expect(suDumpSchema()).toBe(all0);
    expect(suJson(`select to_json(to_regnamespace('fin')::text)`)).toBeNull();
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0032' or schema_name = 'fin'`)).toBe(0);
    su(['-f', f('0032_fin_conflict.sql')]);
    expect(suDumpSchema()).toBe(a);
  });

  it('0033: bookings\'e tek tetikleyici (BEFORE, UPDATE OF listesi); up×2 / down×2; korunan nesneler', () => {
    const a = suDumpSchema();
    su(['-f', f('0033_fin_conflict_on.sql')]);
    su(['-f', f('0033_fin_conflict_on.sql')]);
    expect(finTriggers()).toEqual(['fin_bookings_conflict_guard']);
    const def = suJson<string>(`select to_json(pg_get_triggerdef(oid)) from pg_trigger where tgname = 'fin_bookings_conflict_guard'`);
    expect(def).toContain('BEFORE INSERT OR UPDATE OF boat_id, date, start_time, duration_hours, status, approval_status ON public.bookings FOR EACH ROW');
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0033'`)).toBe(2);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    // BEFORE sırası ada göre: crm_guard_rls → fin_bookings_conflict_guard (→ fin_ledger_guard F1 açıkken)
    expect(suJson<string[]>(`select json_agg(tgname order by tgname) from pg_trigger where tgrelid = 'public.bookings'::regclass
      and not tgisinternal and (tgtype & 2) = 2 and (tgtype & 4) = 4`)).toEqual(['crm_guard_rls', 'fin_bookings_conflict_guard']);
    const on = suDumpSchema();
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    expect(suDumpSchema()).toBe(a);
    expect(finTriggers()).toEqual([]);
    su(['-f', f('0033_fin_conflict_on.sql')]);
    expect(suDumpSchema()).toBe(on);
  });

  it('down korumaları: 0033 kuruluyken 0032 down durur; tablo doluyken fin_drop_ok ister; 0032 kuruluyken 0029 down durur', async () => {
    const r1 = su(['-f', f('0032_fin_conflict.down.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('önce 0033 down');
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    const sql = await openPg(2);
    try {
      const fx = await loadFinFx(sql);
      await setBuffer(sql, fx.u.sa, fx.alpha, null, 20);
    } finally { await sql.end({ timeout: 5 }); }
    const r2 = su(['-f', f('0032_fin_conflict.down.sql')], true);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain('fin_drop_ok=1');
    // 0029 kurulu değilken bile 0029 down F3 varken durur (şema cascade ile F3 tablolarını silmesin)
    const r3 = su(['-f', f('0029_fin_ledger.down.sql')], true);
    expect(r3.status).not.toBe(0);
    expect(r3.stderr).toContain('önce 0033 / 0032 down');
    expect(suJson<number>('select count(*) from fin.conflict_setting')).toBe(1);
    const r4 = su(['-v', 'fin_drop_ok=1', '-f', f('0032_fin_conflict.down.sql')], true);
    expect(r4.status, r4.stderr).toBe(0);
    expect(suJson(`select to_json(to_regnamespace('fin')::text)`)).toBeNull();
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>(`select count(*) from audit.change where table_schema = 'fin' and table_name = 'conflict_setting'`)).toBeGreaterThan(0);
  });

  it('önkoşul: 0032 olmadan 0033 durur', () => {
    const r = su(['-f', f('0033_fin_conflict_on.sql')], true);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('önce 0032');
  });

  it('F1 ile birlikte: 0029 → 0030 → 0032 → 0033 ve ters sırada kaldırma → döküm başlangıçla eşit', () => {
    const all0 = suDumpSchema();
    installFin(true);
    const f1 = suDumpSchema();
    su(['-f', f('0032_fin_conflict.sql')]);
    su(['-f', f('0033_fin_conflict_on.sql')]);
    expect(finTriggers()).toEqual(['fin_bookings_conflict_guard', 'fin_ledger_guard', 'fin_ledger_resync']);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    // 0029 yeniden çalıştırılınca (iki kez çalıştırılabilir) F3 fonksiyonlarının damgası değişse de downlar temiz kalır
    su(['-f', f('0029_fin_ledger.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    su(['-f', f('0032_fin_conflict.down.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>(`select count(*) from pg_class where relnamespace = 'fin'::regnamespace and relname like '%conflict%'`)).toBe(0);
    expect(suDumpSchema()).toBe(f1);
    uninstallFin();
    expect(suDumpSchema()).toBe(all0);
  });

  it('F1 ile birlikte: 0032 → 0029 → 0030 → 0033 (şema paylaşımı); kaldırma 0033 → 0032 → 0030 → 0029', () => {
    const all0 = suDumpSchema();
    su(['-f', f('0032_fin_conflict.sql')]);
    installFin(true);
    su(['-f', f('0033_fin_conflict_on.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace and proname = 'collect'`)).toBe(1);
    su(['-f', f('0033_fin_conflict_on.down.sql')]);
    su(['-f', f('0032_fin_conflict.down.sql')]);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace and proname = 'collect'`)).toBe(1);
    uninstallFin();
    expect(suDumpSchema()).toBe(all0);
  });
});
