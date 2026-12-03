/**
 * SPEC-OWNER Sürüm 2 §11, §12 M-1 — 0024–0027 up×2 / down×2, `pg_dump -s` eşitliği, down korumaları, döküm gidiş-dönüşü.
 * Sürüm 10: KVKK 0028'e ayrıldı (açılışa dahil değil). Döngü 0024–0028; down sırası 0028 → 0027 → 0026 → 0025 → 0024
 * (0025 down, 0028 kuruluyken durur). 0028'siz kurulum ve 0028 up/down/up: owner-kvkk-split-pg.test.ts.
 *
 * Sürüm 10 düzeltmesi: CANLIYA-ALMA-SAHIP Adım 2 sorgusu migration'ın kendi audit.* satırlarını saymaz (yalnız public +
 * actor_kind='user'); eski sorgu UI yazması olmadan da ≥ 1 veriyordu.
 *
 * Migration'lar süper kullanıcıyla (canlıdaki gibi `sudo -u postgres psql`, set role yok). Dosya sonunda 0024–0028
 * UYGULANMIŞ ve crm_owner BOŞ bırakılır (diğer PG dosyaları buna güvenir). PG koşusu --no-file-parallelism.
 */
import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { MIG, openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, su, suJson, suDumpSchema, setOwner, clearOwner, commitAs } from './owner-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const UP = ['0024_owner_identity.sql', '0025_audit_core.sql', '0026_owner_guards.sql', '0027_owner_undo.sql', '0028_kvkk.sql'];
const DOWN = ['0028_kvkk.down.sql', '0027_owner_undo.down.sql', '0026_owner_guards.down.sql', '0025_audit_core.down.sql', '0024_owner_identity.down.sql'];

function up(): void { for (const m of UP) su(['-f', f(m)]); }
function down(): void {
  for (const m of DOWN) {
    su(m.startsWith('0025') ? ['-v', 'audit_drop_ok=1', '-f', f(m)] : m.startsWith('0028') ? ['-v', 'kvkk_drop_ok=1', '-f', f(m)] : ['-f', f(m)]);
  }
}

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER M-1 migration (gerçek PG, süper kullanıcı)', () => {
  afterAll(() => {
    if (!OWNER_PG_ENABLED) return;
    clearOwner();
    up();
  });

  it('up×2 / down×2: down sonrası şemada sahip katmanından iz yok; tekrar up → ilk up ile birebir', () => {
    clearOwner();
    up();
    const a = suDumpSchema();
    down(); down();
    const b = suDumpSchema();
    for (const needle of ['crm_audit', 'crm_owner', 'audit.', 'zz_audit_', 'app_is_owner', 'cy.undoing', 'crm_guard_owner_restore', 'kvkk']) {
      expect(b.includes(needle), needle).toBe(false);
    }
    expect(suJson(`select count(*) from pg_roles where rolname = 'crm_audit'`)).toBe(0);
    expect(suJson(`select count(*) from pg_event_trigger`)).toBe(0);
    up(); up();
    const c = suDumpSchema();
    expect(c).toBe(a);
    down();
    expect(suDumpSchema()).toBe(b);
    up();
  });

  it('down korumaları: dolu crm_owner\'da 0024 down durur; dolu audit.change\'de 0025 down durur; sıra (0028 → 0027 → 0026 → 0025)', () => {
    const sa = suJson<string>(`select to_json(id) from public.profiles where email = 'fx-sa@example.invalid'`);
    setOwner(sa);
    try {
      // Sürüm 10: 0028 kuruluyken 0025 down durur (0027 / 0026 down'dan önce de, sonra da)
      const r28 = su(['-v', 'audit_drop_ok=1', '-f', f('0025_audit_core.down.sql')], true);
      expect(r28.status).not.toBe(0);
      expect(r28.stderr).toContain('önce 0028 down');
      su(['-f', f('0028_kvkk.down.sql')]);
      su(['-f', f('0027_owner_undo.down.sql')]);
      su(['-f', f('0026_owner_guards.down.sql')]);
      const r25 = su(['-f', f('0025_audit_core.down.sql')], true);
      // fikstürsüz bir yazma bile olmadıysa dolu sayılmaz; olduysa durmalı
      const n = suJson<number>(`select count(*) from audit.change where table_schema <> 'audit'`);
      if (n > 0) {
        expect(r25.status).not.toBe(0);
        expect(r25.stderr).toContain('audit.change dolu');
      }
      const r24 = su(['-f', f('0024_owner_identity.down.sql')], true);
      expect(r24.status).not.toBe(0);
      expect(r24.stderr).toMatch(/crm_owner dolu|önce 0025 down/);
      // 0026 down'dan önce 0025 down → durur
      su(['-f', f('0026_owner_guards.sql')]);
      const r = su(['-v', 'audit_drop_ok=1', '-f', f('0025_audit_core.down.sql')], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('önce 0027 ve 0026 down');
    } finally {
      clearOwner();
      up();
    }
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('Sürüm 6 (S5-DOWN-LOG-1) → Sürüm 10: audit.kvkk_redaction doluyken 0028 down durur; kvkk_drop_ok=1 ister; 0025 down 0028 varken durur', () => {
    try {
      su(['-c', `insert into audit.kvkk_redaction(table_name, record_id, ref, archive_included, change_rows, change_values, archive_rows, detail)
                 values ('leads', '00000000-0000-4000-8000-00000000d0d0', 'TEST-DOWN', false, 0, 0, 0, '{}')`]);
      const r = su(['-f', f('0028_kvkk.down.sql')], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('kvkk_redaction');
      expect(r.stderr).toContain('kvkk_drop_ok=1');
      expect(suJson<number>(`select count(*) from audit.kvkk_redaction where ref = 'TEST-DOWN'`)).toBe(1);
      // 0025 down (0027 / 0026 düşmüş olsa da) 0028 varken durur: önce 0028 down
      su(['-f', f('0027_owner_undo.down.sql')]);
      su(['-f', f('0026_owner_guards.down.sql')]);
      const r25 = su(['-v', 'audit_drop_ok=1', '-f', f('0025_audit_core.down.sql')], true);
      expect(r25.status).not.toBe(0);
      expect(r25.stderr).toContain('önce 0028 down');
      const ok = su(['-v', 'kvkk_drop_ok=1', '-f', f('0028_kvkk.down.sql')], true);
      expect(ok.status, ok.stderr).toBe(0);
      expect(suJson(`select to_json(to_regclass('audit.kvkk_redaction')::text)`)).toBeNull();
      expect(suJson(`select to_json(to_regnamespace('audit')::text)`)).toBe('audit');   // 0025 yerinde
      // KVKK sütun grant'leri geri alındı (sütun düzeyi ACL'de crm_audit kalmadı)
      expect(suJson<number>(`select count(*) from pg_attribute a where a.attacl::text like '%crm_audit=%'`)).toBe(0);
      expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    } finally {
      up();
    }
    expect(suJson<number>(`select count(*) from information_schema.column_privileges where grantee = 'crm_audit' and privilege_type = 'SELECT'
      and (table_name, column_name) in (('deals', 'lead_id'), ('campaign_targets', 'lead_id'), ('email_messages', 'thread_id'),
        ('booking_extras', 'booking_id'), ('agency_requests', 'converted_booking_id'), ('activity_events', 'target_id'))`)).toBe(6);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('önkoşul: 0025, 0024 yokken durur; 0026 ve 0028, 0025 yokken durur', () => {
    down();
    try {
      const r = su(['-f', f('0025_audit_core.sql')], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('önkoşul yok (0024)');
      su(['-f', f('0024_owner_identity.sql')]);
      const r2 = su(['-f', f('0026_owner_guards.sql')], true);
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toContain('önkoşul yok (0024/0025)');
      // Sürüm 10: 0028, 0025 yokken durur
      const r3 = su(['-f', f('0028_kvkk.sql')], true);
      expect(r3.status).not.toBe(0);
      expect(r3.stderr).toContain('önkoşul yok (0025)');
    } finally {
      up();
    }
  });

  it('Sürüm 10 düzeltmesi: Adım 2 sorgusu migration satırlarıyla geçmez, yalnız kullanıcı (UI) yazmasıyla geçer', async () => {
    // CANLIYA-ALMA-SAHIP-v8 (düzeltilmiş) Adım 2; eski sorgu: table_schema / actor_kind süzgeci yoktu
    const ESKI = `select to_json(count(*)) from audit.change where tx_time > now() - interval '5 minutes'`;
    const YENI = `select to_json(count(*)) from audit.change where table_schema = 'public' and actor_kind = 'user' and tx_time > now() - interval '5 minutes'`;
    clearOwner();
    down();
    const sql = await openPg(2);
    const t = randomUUID();
    const t0 = randomUUID();
    try {
      su(['-f', f('0024_owner_identity.sql')]);
      su(['-f', f('0025_audit_core.sql')]);
      expect(suJson<number>(ESKI)).toBeGreaterThan(0);   // eski sorgu UI yazması olmadan da geçiyordu (guarded_object satırları)
      expect(suJson<number>(YENI)).toBe(0);
      // sistem yazması (claim'siz) da saymaz
      su(['-c', `insert into public.tasks(id, title, boat_id) select '${t0}', 'Adim2-sistem', id from public.boats where name = 'FX-ALPHA'`]);
      expect(suJson<number>(`select to_json(count(*)) from audit.change where row_key = '${t0}' and actor_kind = 'system'`)).toBe(1);
      expect(suJson<number>(YENI)).toBe(0);
      const sa = suJson<string>(`select to_json(id) from public.profiles where email = 'fx-sa@example.invalid'`);
      const boat = suJson<string>(`select to_json(id) from public.boats where name = 'FX-ALPHA'`);
      await commitAs(sql, sa, (tx) => tx.unsafe(`insert into tasks(id, title, boat_id) values ($1::uuid, 'Adim2', $2::uuid)`, [t, boat]) as Promise<any[]>);
      expect(suJson<number>(YENI)).toBe(1);
    } finally {
      await sql`delete from tasks where id in (${t}::uuid, ${t0}::uuid)`;
      await sql.end({ timeout: 5 });
      up();
    }
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('R11 döküm gidiş-dönüşü: 0024–0028 sonrası şema yeni boş DB\'ye (crm_audit rolü var) ON_ERROR_STOP ile yüklenir', () => {
    const dump = suDumpSchema();
    const db = 'owner_roundtrip_' + process.pid;
    su(['-c', `drop database if exists ${db}`]);
    su(['-c', `create database ${db} owner constantine_user template template0 encoding 'UTF8'`]);
    try {
      const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', path.join(process.env.RLS_TESTDB_DIR!, 'run'), '-p', process.env.RLS_TESTDB_PORT!, '-U', 'postgres', '-d', db];
      spawnSync('/usr/lib/postgresql/16/bin/psql', [...args, '-c', 'alter schema public owner to constantine_user'], { encoding: 'utf8' });
      const r = spawnSync('/usr/lib/postgresql/16/bin/psql', args, { input: dump, encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=error' }, maxBuffer: 128 << 20 });
      expect(r.status, r.stderr).toBe(0);
      const q = spawnSync('/usr/lib/postgresql/16/bin/psql', [...args, '-At', '-c', `select count(*) from pg_trigger where tgname = 'zz_audit_change'`], { encoding: 'utf8' });
      expect(Number(q.stdout.trim())).toBe(suJson<number>(`select count(*) from pg_trigger where tgname = 'zz_audit_change'`));
    } finally {
      su(['-c', `drop database if exists ${db}`]);
    }
  });
});
