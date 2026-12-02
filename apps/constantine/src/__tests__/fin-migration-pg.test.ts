/**
 * SPEC-FIN §2.4, §4.7, §4.11 — 0029 / 0030 migration'ları (gerçek PG, süper kullanıcı; canlıdaki `sudo -u postgres psql` gibi).
 *   up×2 / down×2 ve pg_dump -s eşitliği; 0029 sonrası public şeması (tetikleyiciler dahil) birebir aynı (davranış değişmez);
 *   0030 bookings'e iki tetikleyici bağlar, down kaldırır; audit._guard_broken() NULL; fin.movement doluyken 0029 down
 *   fin_drop_ok ister; 0030 kuruluyken 0029 down durur; denetim kaydı (tracked_table 48 → 49, undoable = false).
 * Dosya sonunda fin KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, collect } from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const DIR = process.env.RLS_TESTDB_DIR ?? '';
const PORT = process.env.RLS_TESTDB_PORT ?? '';

function dumpPublic(): string {
  const r = spawnSync('/usr/lib/postgresql/16/bin/pg_dump', ['-s', '-n', 'public', '-h', path.join(DIR, 'run'), '-p', PORT, '-U', 'postgres', 'constantine_rlstest'], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 128 << 20,
  });
  if (r.status !== 0) throw new Error(`pg_dump: ${r.stderr}`);
  // pg_dump'ın sıralaması fin nesneleri de bağımlılık grafiğinde olduğu için kayabilir: nesne bloklarını sıralı karşılaştır.
  const body = r.stdout.split('\n').filter((l) => !/^\\(un)?restrict /.test(l) && !/^SET default_(tablespace|table_access_method)/.test(l)).join('\n');
  return body.split(/\n--\n-- Name: /).map((x) => x.trim()).sort().join('\n\n');
}

describe.skipIf(!FIN_PG_ENABLED)('F1 migration 0029 / 0030 (gerçek PG)', () => {
  beforeAll(() => {
    if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
    uninstallFin();   // önceki koşudan kalmış olabilir
  });
  afterAll(() => { if (FIN_PG_ENABLED) uninstallFin(); });

  it('0029: public şeması birebir aynı (bookings\'e tetikleyici yok); up×2 / down×2 ve pg_dump -s eşitliği', () => {
    const pub0 = dumpPublic();
    const all0 = suDumpSchema();
    const tracked0 = suJson<number>('select count(*) from audit.tracked_table');
    su(['-f', f('0029_fin_ledger.sql')]);
    expect(dumpPublic()).toBe(pub0);
    expect(suJson<number>(`select count(*) from pg_trigger where tgrelid = 'public.bookings'::regclass and tgname like 'fin_%'`)).toBe(0);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0 + 1);
    expect(suJson<any>(`select to_json(t) from audit.tracked_table t where table_schema = 'fin'`)).toMatchObject({ table_name: 'movement', ops: 'IUD', undoable: false, enabled: true });
    const a = suDumpSchema();
    su(['-f', f('0029_fin_ledger.sql')]);
    expect(suDumpSchema()).toBe(a);
    su(['-f', f('0029_fin_ledger.down.sql')]);
    su(['-f', f('0029_fin_ledger.down.sql')]);
    expect(suDumpSchema()).toBe(all0);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0029'`)).toBe(0);
    su(['-f', f('0029_fin_ledger.sql')]);
    expect(suDumpSchema()).toBe(a);
  });

  it('0030: up×2 / down×2; iki tetikleyici + korunan nesneler; down sonrası 0029 hali birebir', () => {
    const a = suDumpSchema();
    su(['-f', f('0030_fin_ledger_on.sql')]);
    su(['-f', f('0030_fin_ledger_on.sql')]);
    expect(suJson<string[]>(`select json_agg(tgname order by tgname) from pg_trigger where tgrelid = 'public.bookings'::regclass and tgname like 'fin_%'`))
      .toEqual(['fin_ledger_guard', 'fin_ledger_resync']);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0030'`)).toBe(4);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    const on = suDumpSchema();
    // bekçi ve özet fonksiyonları security definer, search_path sabit
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace
      and (not prosecdef or not (proconfig @> array['search_path=pg_catalog, pg_temp']))`)).toBe(0);
    su(['-f', f('0030_fin_ledger_on.down.sql')]);
    su(['-f', f('0030_fin_ledger_on.down.sql')]);
    expect(suDumpSchema()).toBe(a);
    su(['-f', f('0030_fin_ledger_on.sql')]);
    expect(suDumpSchema()).toBe(on);
  });

  it('down korumaları: 0030 kuruluyken 0029 down durur; fin.movement doluyken fin_drop_ok ister', async () => {
    const r1 = su(['-f', f('0029_fin_ledger.down.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('önce 0030 down');
    const sql = await openPg(2);
    try {
      const fx = await loadFinFx(sql);
      const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
      expect((await collect(sql, fx.u.crew, b, 10)).ok).toBe(true);
    } finally { await sql.end({ timeout: 5 }); }
    su(['-f', f('0030_fin_ledger_on.down.sql')]);
    const r2 = su(['-f', f('0029_fin_ledger.down.sql')], true);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain('fin_drop_ok=1');
    expect(suJson<number>('select count(*) from fin.movement')).toBeGreaterThan(0);
    const r3 = su(['-v', 'fin_drop_ok=1', '-f', f('0029_fin_ledger.down.sql')], true);
    expect(r3.status, r3.stderr).toBe(0);
    expect(suJson(`select to_json(to_regnamespace('fin')::text)`)).toBeNull();
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    // geçmiş satırları kalır
    expect(suJson<number>(`select count(*) from audit.change where table_schema = 'fin'`)).toBeGreaterThan(0);
  });

  it('önkoşul: 0029 olmadan 0030 durur', () => {
    const r = su(['-f', f('0030_fin_ledger_on.sql')], true);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('önce 0029');
  });

  it('A-1 (SPEC-FIN): 0029 ile izlenen tablo 49; fin.movement tetikleyicileri tracked_table.ops ile birebir ve korunuyor', () => {
    installFin(false);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(49);
    const tg = suJson<number>(`select tgtype from pg_trigger where tgrelid = 'fin.movement'::regclass and tgname = 'zz_audit_change'`);
    expect(`${tg & 4 ? 'I' : ''}${tg & 16 ? 'U' : ''}${tg & 8 ? 'D' : ''}`).toBe('IUD');
    expect(tg & 2).toBe(0);
    expect(suJson<number>(`select count(*) from pg_trigger where tgrelid = 'fin.movement'::regclass and tgname = 'zz_audit_truncate'`)).toBe(1);
    expect(suJson<number>(`select count(*) from audit.guarded_object where schema_name = 'fin' and kind = 'trigger'`)).toBe(3);
    expect(suJson<number>(`select count(*) from pg_trigger where tgname = 'zz_audit_change'`)).toBe(49);
  });
});
