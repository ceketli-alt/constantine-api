/**
 * SPEC-OWNER Sürüm 10 §24 — KVKK komutu 0025'ten 0028'e ayrıldı (açılışa dahil değil).
 *
 *   K10-1  0024–0027, 0028 OLMADAN boş şemaya temiz kurulur (×2): trg_deleted_records_guard 0016 gövdesi (md5), hiçbir
 *          KVKK fonksiyonu / tablosu / indeksi / crm_audit sütun grant'i / korunan nesne satırı yok; forbid_mutation
 *          deliksiz; pii_redacted_cols var ve boş; ops KVKK betikleri açık mesajla durur; sahip geri alması (U ve D) çalışır.
 *   K10-2  0028 up → down → up: down sonrası `pg_dump -s` ve guarded_object 0028'siz kurulumla birebir, drg gövdesi 0016;
 *          ikinci up ilk up ile birebir. 0028 up iki kez çalıştırılabilir.
 *   K10-3  0028 ile "[silindi]" yapılmış değer 0028 geri alınınca da geri yazılmaz (pii_redacted_cols 0025'te kalır).
 *   K10-4  (Sürüm 10 düzeltmesi) 0028 kuruluyken 0025 (ve 0024–0027) yeniden çalıştırılırsa forbid_mutation'ın KVKK gövdesi
 *          ve korunan nesne satırı ('0028') yerinde kalır; şema birebir; KVKK silmesi çalışır (rollback'li).
 *
 * Migration'lar süper kullanıcıyla. Dosya sonunda 0024–0028 UYGULANMIŞ ve crm_owner BOŞ (diğer PG dosyaları buna güvenir).
 * PG koşusu --no-file-parallelism. Kişiler sentetik (@test.invalid).
 */
import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import type postgres from 'postgres';
import { MIG, PG_URL, openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, OPS, su, suJson, suDumpSchema, setOwner, clearOwner, commitAs } from './owner-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const CORE_UP = ['0024_owner_identity.sql', '0025_audit_core.sql', '0026_owner_guards.sql', '0027_owner_undo.sql'];
const ALL_DOWN = ['0028_kvkk.down.sql', '0027_owner_undo.down.sql', '0026_owner_guards.down.sql', '0025_audit_core.down.sql', '0024_owner_identity.down.sql'];
/** 0016'daki gövdenin md5'i (canlıyla aynı; CANLIYA-ALMA-SAHIP §0). */
const DRG_0016_MD5 = '1899d93b74104c1ff22e5d6883d6ae83';
const KVKK_FN_RE = `(kvkk|_only_redacted)`;

function coreUp(): void { for (const m of CORE_UP) su(['-f', f(m)]); }
function up28(): void { su(['-f', f('0028_kvkk.sql')]); }
function down28(): void { su(['-v', 'kvkk_drop_ok=1', '-f', f('0028_kvkk.down.sql')]); }
function allDown(): void {
  for (const m of ALL_DOWN) {
    su(m.startsWith('0025') ? ['-v', 'audit_drop_ok=1', '-f', f(m)] : m.startsWith('0028') ? ['-v', 'kvkk_drop_ok=1', '-f', f(m)] : ['-f', f(m)]);
  }
}
const drgMd5 = () => suJson<string>(`select to_json(md5(prosrc)) from pg_proc where oid = 'public.trg_deleted_records_guard()'::regprocedure`);
const strip = (g: any[]) => g.map(({ o: _o, r: _r, ...x }) => x);
const guards = () => suJson<any[]>(`select coalesce(json_agg(json_build_object('k', kind, 's', schema_name, 'n', name, 'fp', fingerprint,
  'by', added_by, 'o', obj_oid, 'r', rel_oid) order by kind, schema_name, name), '[]') from audit.guarded_object`);

/** KVKK'ya ait hiçbir nesne / grant / korunan nesne satırı yok. */
function expectNoKvkk(): void {
  expect(drgMd5()).toBe(DRG_0016_MD5);
  expect(suJson<string[]>(`select coalesce(json_agg(p.oid::regprocedure::text), '[]') from pg_proc p
     where p.pronamespace in ('audit'::regnamespace, 'public'::regnamespace) and p.proname ~ '${KVKK_FN_RE}'`)).toEqual([]);
  expect(suJson<number>(`select count(*) from pg_proc p where p.pronamespace in ('audit'::regnamespace, 'public'::regnamespace)
     and p.prosrc ~ 'kvkk_redacting'`)).toBe(0);   // forbid_mutation ve trg_deleted_records_guard deliksiz
  expect(suJson(`select to_json(to_regclass('audit.kvkk_redaction')::text)`)).toBeNull();
  expect(suJson(`select to_json(to_regclass('audit.change_kvkk_links')::text)`)).toBeNull();
  expect(suJson<number>(`select count(*) from pg_attribute a where a.attacl::text like '%crm_audit=%'`)).toBe(0);   // sütun grant'i yok
  expect(suJson<number>(`select count(*) from audit.guarded_object g
     where g.name ~ '(kvkk|_only_redacted|trg_deleted_records_guard)' or g.name = 'deleted_records.deleted_records_guard'`)).toBe(0);
  expect(suJson(`select to_json(added_by) from audit.guarded_object where kind = 'function' and name = 'audit.forbid_mutation()'`)).toBe('0025');
  expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
}

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 10: KVKK 0028 ayrımı (gerçek PG, süper kullanıcı)', () => {
  let coreDump = '';
  let coreGuards: any[] = [];

  afterAll(() => {
    if (!OWNER_PG_ENABLED) return;
    clearOwner();
    coreUp();
    up28();
  });

  it('K10-1 0024–0027 (0028 olmadan) temiz kurulur; drg 0016 gövdesi; KVKK izi yok; ops betikleri durur; geri alma çalışır', async () => {
    clearOwner();
    allDown();
    expect(drgMd5()).toBe(DRG_0016_MD5);   // 0028 down 0016 gövdesini aynen yazdı
    coreUp();
    const a = suDumpSchema();
    coreUp();   // iki kez çalıştırılabilir
    expect(suDumpSchema()).toBe(a);
    coreDump = a;
    coreGuards = guards();
    expectNoKvkk();
    expect(a.includes('kvkk_redact(')).toBe(false);
    // pii_redacted_cols 0025'te: var, hep boş
    expect(suJson<string>(`select to_json(format_type(atttypid, atttypmod)) from pg_attribute
       where attrelid = 'audit.change'::regclass and attname = 'pii_redacted_cols' and not attisdropped`)).toBe('text[]');
    expect(suJson<number>(`select count(*) from audit.change where pii_redacted_cols <> '{}'`)).toBe(0);
    // ops KVKK betikleri açık mesajla durur, hiçbir şey yazmaz
    const r1 = su(['-v', 'tablo=leads', '-v', `id=${randomUUID()}`, '-f', path.join(OPS, 'kvkk-redact.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('0028_kvkk.sql kurulu değil');
    const r2 = su(['-v', `olaylar=${randomUUID()}`, '-f', path.join(OPS, 'kvkk-canli-temizle.sql')], true);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain('0028_kvkk.sql kurulu değil');
    const ev = randomUUID();
    su(['-c', `insert into public.activity_events(id, user_id, event_type, category, points, metadata)
               select '${ev}', p.id, 'manual_note', 'standard', 0, '{"note":"K10"}' from public.profiles p where p.email = 'fx-sa@example.invalid'`]);
    try {
      const r3 = spawnSync('/usr/lib/postgresql/16/bin/psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', `olaylar=${ev}`,
        '-f', path.join(OPS, 'kvkk-canli-temizle.sql'), PG_URL], { encoding: 'utf8', timeout: 60_000 });
      expect(r3.status).not.toBe(0);
      expect(r3.stderr).toContain('0028_kvkk.sql kurulu değil');
      expect(suJson<number>(`select count(*) from public.activity_events where id = '${ev}'`)).toBe(1);   // silinmedi
    } finally {
      su(['-c', `delete from public.activity_events where id = '${ev}'`]);
    }

    // sahip geri alması 0028'siz çalışır (U ve D)
    const sql: postgres.Sql = await openPg(2);
    const owner = suJson<string>(`select to_json(id) from public.profiles where email = 'fx-sa@example.invalid'`);
    const sa2 = randomUUID();
    const t = randomUUID();
    const boat = suJson<string>(`select to_json(id) from public.boats where name = 'FX-ALPHA'`);
    try {
      await sql`insert into auth.users(id, email) values (${sa2}::uuid, ${`k10-sa2-${sa2.slice(0, 8)}@test.invalid`})`;
      await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Test K10' where id = ${sa2}::uuid`;
      setOwner(owner);
      const as = (uid: string, q: string, p: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, p) as Promise<any[]>);
      const undo = async (changeId: number) => {
        const p = (await as(owner, `select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ change_id: changeId })]))[0].r;
        expect(p.ok, JSON.stringify(p)).toBe(true);
        return (await as(owner, `select audit.undo_apply($1::text::jsonb, $2, false, false, 'test') as r`,
          [JSON.stringify({ change_id: changeId }), p.preview_token]))[0].r;
      };
      await as(sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'K10', $2::uuid)`, [t, boat]);
      await as(sa2, `update tasks set title = 'K10-yanlis' where id = $1::uuid`, [t]);
      const u = suJson<number>(`select to_json(max(id)) from audit.change where table_name = 'tasks' and row_key = '${t}' and op = 'U'`);
      const ru = await undo(u);
      expect(ru.ok, JSON.stringify(ru)).toBe(true);
      expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('K10');
      await as(sa2, `delete from tasks where id = $1::uuid`, [t]);
      const d = suJson<number>(`select to_json(max(id)) from audit.change where table_name = 'tasks' and row_key = '${t}' and op = 'D'`);
      const rd = await undo(d);
      expect(rd.ok, JSON.stringify(rd)).toBe(true);
      expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('K10');
    } finally {
      clearOwner();
      await sql`delete from tasks where id = ${t}::uuid`;
      await sql`delete from auth.users where id = ${sa2}::uuid`;
      await sql.end({ timeout: 5 });
    }
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('K10-2 0028 up → down → up: down 0028\'siz kurulumla birebir (pg_dump -s + guarded_object), drg 0016; ikinci up ilkiyle birebir', () => {
    expect(coreDump).not.toBe('');
    expect(suDumpSchema()).toBe(coreDump);
    up28();
    const b = suDumpSchema();
    const gb = guards();
    up28();   // iki kez çalıştırılabilir (tetikleyiciler yeniden kurulur: oid'ler yeni, karşılaştırma oid'siz)
    expect(suDumpSchema()).toBe(b);
    expect(strip(guards())).toEqual(strip(gb));
    // 0028 kurulu: KVKK nesneleri, delikli gövdeler, korunan nesneler
    expect(drgMd5()).not.toBe(DRG_0016_MD5);
    expect(suJson(`select to_json(to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)')::text)`)).not.toBeNull();
    expect(suJson(`select to_json(to_regclass('audit.change_kvkk_links')::text)`)).not.toBeNull();
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0028'`)).toBe(gb.length - coreGuards.length + 1);
    expect(suJson(`select to_json(added_by) from audit.guarded_object where kind = 'function' and name = 'audit.forbid_mutation()'`)).toBe('0028');
    expect(suJson<number>(`select count(*) from pg_proc p where p.oid = 'audit.kvkk_redact(text,uuid,boolean,boolean,text)'::regprocedure
      and (has_function_privilege('constantine_user', p.oid, 'execute') or has_function_privilege('crm_rest', p.oid, 'execute'))`)).toBe(0);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    // down: 0028'siz kurulumla birebir
    down28();
    expect(suDumpSchema()).toBe(coreDump);
    expect(guards()).toEqual(coreGuards);
    expectNoKvkk();
    down28();   // iki kez çalıştırılabilir
    expect(suDumpSchema()).toBe(coreDump);
    // yeniden up: ilk up ile birebir (korunan nesnelerin oid'leri yeni: karşılaştırma oid'siz)
    up28();
    expect(suDumpSchema()).toBe(b);
    expect(strip(guards())).toEqual(strip(gb));
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('K10-3 0028 ile "[silindi]" yapılmış değer 0028 geri alınınca da geri yazılmaz (pii_redacted_cols kalır)', async () => {
    expect(suJson(`select to_json(to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)')::text)`)).not.toBeNull();
    const sql: postgres.Sql = await openPg(2);
    const owner = suJson<string>(`select to_json(id) from public.profiles where email = 'fx-sa@example.invalid'`);
    const sa2 = randomUUID();
    const t = randomUUID();
    const boat = suJson<string>(`select to_json(id) from public.boats where name = 'FX-ALPHA'`);
    try {
      await sql`insert into auth.users(id, email) values (${sa2}::uuid, ${`k10-sa2-${sa2.slice(0, 8)}@test.invalid`})`;
      await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Test K10' where id = ${sa2}::uuid`;
      const as = (uid: string, q: string, p: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, p) as Promise<any[]>);
      await as(sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'K10 Ad Soyad', $2::uuid)`, [t, boat]);
      await as(sa2, `update tasks set title = 'K10-sonra' where id = $1::uuid`, [t]);
      const u = suJson<number>(`select to_json(max(id)) from audit.change where table_name = 'tasks' and row_key = '${t}' and op = 'U'`);
      // 0028'in dar deliği (postgres + audit.kvkk_redacting): eski değer "[silindi]"
      su(['-c', `begin; select set_config('audit.kvkk_redacting', '1', true);
                 update audit.change set old_values = old_values || '{"title":"[silindi]"}', pii_redacted_cols = '{title}' where id = ${u};
                 commit;`]);
      down28();
      expectNoKvkk();
      // 0028 yok: delik de yok
      expect(su(['-c', `begin; select set_config('audit.kvkk_redacting', '1', true);
                 update audit.change set new_values = new_values || '{"title":"[silindi]"}' where id = ${u}; rollback;`], true).status).not.toBe(0);
      expect(suJson<string[]>(`select to_json(pii_redacted_cols) from audit.change where id = ${u}`)).toEqual(['title']);
      setOwner(owner);
      const p = (await as(owner, `select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ change_id: u })]))[0].r;
      expect(p).toMatchObject({ ok: false, code: 'not_undoable', reason: 'pii_redacted' });
      expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('K10-sonra');
    } finally {
      clearOwner();
      await sql`delete from tasks where id = ${t}::uuid`;
      await sql`delete from auth.users where id = ${sa2}::uuid`;
      await sql.end({ timeout: 5 });
      up28();
    }
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
  });

  it('K10-4 0028 kuruluyken 0025 yeniden çalışırsa KVKK deliği ve korunan nesne satırı yerinde kalır; KVKK silmesi çalışır', () => {
    expect(suJson(`select to_json(to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)')::text)`)).not.toBeNull();
    const fm = () => suJson<any>(`select json_build_object('kvkk', p.prosrc ~ 'kvkk_redacting', 'by',
        (select added_by from audit.guarded_object where kind = 'function' and name = 'audit.forbid_mutation()'))
      from pg_proc p where p.oid = 'audit.forbid_mutation()'::regprocedure`);
    expect(fm()).toEqual({ kvkk: true, by: '0028' });
    // KVKK silmesi gerçekten çalışır (her şey rollback: kvkk_redaction'a kalıcı satır yazılmaz)
    const redactWorks = () => {
      const L = randomUUID();
      const dir = mkdtempSync(path.join(os.tmpdir(), 'k10-4-'));
      try {
        const file = path.join(dir, 'k.sql');
        writeFileSync(file, `begin;
          insert into public.leads(id, type, segment, company_name, source, primary_contact_name, notes)
            values ('${L}', 'other', 'other', 'K10-4', 'K10-4', 'Kisi K10-4', 'not 1');
          update public.leads set notes = 'not 2 Kisi K10-4' where id = '${L}';
          select audit.kvkk_redact('leads', '${L}', true, false, 'T-K10-4') is not null;
          select json_build_object('log', (select count(*) from audit.kvkk_redaction where ref = 'T-K10-4'),
            'red', (select count(*) from audit.change where table_name = 'leads' and row_key = '${L}' and pii_redacted_cols <> '{}'));
          rollback;
`);
        const r = su(['-At', '-f', file], true);
        expect(r.status, r.stderr).toBe(0);
        const out = r.stdout.trim().split('\n').filter((l) => l.startsWith('{'));
        expect(JSON.parse(out[out.length - 1]!)).toEqual({ log: 1, red: 2 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      expect(suJson<number>(`select count(*) from audit.kvkk_redaction where ref = 'T-K10-4'`)).toBe(0);
      expect(suJson<number>(`select count(*) from public.leads where id = '${L}'`)).toBe(0);
    };
    redactWorks();
    const dump = suDumpSchema();
    const g = strip(guards());
    su(['-f', f('0025_audit_core.sql')]);   // yalnız 0025 yeniden
    expect(fm()).toEqual({ kvkk: true, by: '0028' });
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    redactWorks();
    coreUp();   // 0024–0027 hepsi yeniden
    expect(fm()).toEqual({ kvkk: true, by: '0028' });
    expect(suDumpSchema()).toBe(dump);
    expect(strip(guards())).toEqual(g);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(drgMd5()).not.toBe(DRG_0016_MD5);
    redactWorks();
  });
});
