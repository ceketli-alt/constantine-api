/**
 * SPEC-DOCS §12.4 T-MG-01 / T-MG-02: migration 0021 gerçek PG'de. VARSAYILAN: ATLANIR.
 *
 * Kullanım (ATILABİLİR küme; canlı DB asla):
 *   src/__tests__/rls-testdb-setup.sh
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run docs-migration-pg
 *   src/__tests__/rls-testdb-setup.sh stop
 *
 * Dosyalar üretimdeki gibi `psql -v ON_ERROR_STOP=1 -f` ile uygulanır (constantine_user olarak).
 * OPS-13: test kümesi canlı şemayı pg_dump'tan aldığı için docs şeması zaten olabilir → ilk adım
 * force_down. Akış: force_down → down (şema yokken, ikinci kez) → up → (canlı satırla down durur,
 * force ile geçer) → up → down → up → down → down. Test sonunda docs şeması YOKTUR.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const URL_ = process.env.RLS_TEST_DATABASE_URL ?? '';
function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const hasPsql = spawnSync('psql', ['--version'], { encoding: 'utf8' }).status === 0;
const enabled = !!URL_ && !looksLive(URL_) && hasPsql;

const MIG = path.resolve(__dirname, '../../../../migrations/constantine');
const UP = path.join(MIG, '0021_docs_store.sql');
const DOWN = path.join(MIG, '0021_docs_store.down.sql');

function psql(args: string[]) {
  const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', URL_, ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const up = () => psql(['-f', UP]);
const down = (force = false) => psql([...(force ? ['-c', "set docs.force_down = 'yes'"] : []), '-f', DOWN]);

describe.skipIf(!enabled)('0021 migration gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  const schemaExists = async () => (await sql`select to_regnamespace('docs') is not null as e`)[0]!.e as boolean;
  /** public şemasındaki nesnelerin adları (pg_dump -n public farkının katalog karşılığı). */
  const publicSnapshot = async () => (await sql`
    select coalesce(string_agg(x, E'\n' order by x), '') as s from (
      select 'rel:' || relname || ':' || relkind::text || ':' || coalesce(relacl::text, '') as x from pg_class where relnamespace = 'public'::regnamespace
      union all select 'fn:' || proname || '(' || pg_get_function_identity_arguments(oid) || '):' || coalesce(proacl::text, '') from pg_proc where pronamespace = 'public'::regnamespace
      union all select 'type:' || typname from pg_type where typnamespace = 'public'::regnamespace
      union all select 'pol:' || c.relname || '.' || polname from pg_policy p join pg_class c on c.oid = p.polrelid where c.relnamespace = 'public'::regnamespace
      union all select 'trg:' || c.relname || '.' || tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace
      union all select 'ns:' || nspname || ':' || coalesce(nspacl::text, '') from pg_namespace where nspname = 'public'
    ) s`)[0]!.s as string;
  const insertLive = () => sql`
    insert into docs.documents(id, parent_kind, parent_id, kind, mime, byte_size, display_name, storage_key, key_id,
                               wrapped_dek, content_mac, sanitizer, uploaded_by)
    values (gen_random_uuid(), 'expense', gen_random_uuid(), 'receipt', 'application/pdf', 10, 'a.pdf',
            'ab/cd/' || md5(random()::text) || '.cyd', 1, decode(repeat('00', 60), 'hex'), decode(repeat('00', 32), 'hex'),
            'pdf-lint-v2', gen_random_uuid())`;

  beforeAll(async () => {
    sql = postgres(URL_, { max: 1, prepare: false, onnotice: () => {} });
    const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db, current_user::text as u`;
    if (r!.sid === '7642740904576617368' && r!.db === 'constantine') {
      await sql.end();
      throw new Error('RLS_TEST_DATABASE_URL canlı constantine DB\'sine işaret ediyor; testler çalıştırılmadı');
    }
    expect(r!.u).toBe('constantine_user');
  });
  afterAll(async () => {
    if (sql) {
      down(true);
      await sql.end({ timeout: 5 });
    }
  });

  it('T-MG-01a force_down (şema dökümden gelmiş olabilir) → down ikinci kez, şema yokken hatasız', async () => {
    const a = down(true);
    expect(a.code, a.err).toBe(0);
    expect(await schemaExists()).toBe(false);
    const b = down();
    expect(b.code, b.err).toBe(0);
    expect(b.err).toBe('');
  });

  it('T-MG-02 up temiz; crm_rest USAGE yok; public şeması değişmedi; crm_rest docs okuyamaz (42501)', async () => {
    const before = await publicSnapshot();
    const r = up();
    expect(r.code, r.err).toBe(0);
    expect(await schemaExists()).toBe(true);
    expect(await publicSnapshot()).toBe(before);
    const [p] = await sql`select has_schema_privilege('crm_rest', 'docs', 'USAGE') as u,
                                  (select count(*)::int from docs.documents) as n,
                                  (select count(*)::int from docs.access_log) as a,
                                  (select nspowner::regrole::text from pg_namespace where nspname = 'docs') as owner`;
    expect(p).toEqual({ u: false, n: 0, a: 0, owner: 'constantine_user' });
    for (const role of ['crm_rest', 'anon', 'authenticated']) {
      const [q] = await sql`select has_schema_privilege(${role}, 'docs', 'USAGE') as u,
                                   has_table_privilege(${role}, 'docs.documents', 'SELECT') as s`;
      expect(q, role).toEqual({ u: false, s: false });
    }
    await expect(sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE crm_rest');
      await tx`select * from docs.documents`;
    })).rejects.toMatchObject({ code: '42501' });
  });

  it('§4.1 kısıtları (geri alınan transaction içinde)', async () => {
    const RB = Symbol('rb');
    const codeOf = async (q: (tx: any) => Promise<unknown>) => {
      try {
        await sql.begin(async (tx) => { await q(tx); throw RB; });
        return 'ok';
      } catch (e: any) { return e === RB ? 'ok' : e.code; }
    };
    const base = (o: Record<string, unknown> = {}) => ({
      id: crypto.randomUUID(), parent_kind: 'expense', parent_id: crypto.randomUUID(), kind: 'receipt', mime: 'application/pdf',
      byte_size: 10, display_name: 'a.pdf', storage_key: `ab/cd/${'a'.repeat(32)}.cyd`, key_id: 1,
      wrapped_dek: Buffer.alloc(60), content_mac: Buffer.alloc(32), sanitizer: 'pdf-lint-v2', uploaded_by: crypto.randomUUID(), ...o,
    });
    const ins = (o?: Record<string, unknown>) => (tx: any) => tx`insert into docs.documents ${tx(base(o))}`;
    expect(await codeOf(ins())).toBe('ok');
    expect(await codeOf(ins({ parent_kind: 'staff' }))).toBe('23514');
    expect(await codeOf(ins({ kind: 'photo' }))).toBe('23514');                         // expense + photo
    expect(await codeOf(ins({ parent_kind: 'breakdown', kind: 'receipt' }))).toBe('23514');
    expect(await codeOf(ins({ mime: 'text/html' }))).toBe('23514');
    expect(await codeOf(ins({ byte_size: 15728641 }))).toBe('23514');
    expect(await codeOf(ins({ display_name: 'a/b.pdf' }))).toBe('23514');
    expect(await codeOf(ins({ display_name: 'a\\b.pdf' }))).toBe('23514');
    expect(await codeOf(ins({ display_name: 'a\u0001b.pdf' }))).toBe('23514');
    expect(await codeOf(ins({ display_name: 'ş'.repeat(120) }))).toBe('ok');
    expect(await codeOf(ins({ display_name: 'ş'.repeat(121) }))).toBe('23514');
    expect(await codeOf(ins({ storage_key: '../x.cyd' }))).toBe('23514');
    expect(await codeOf(ins({ wrapped_dek: Buffer.alloc(59) }))).toBe('23514');
    expect(await codeOf(ins({ wrapped_dek: null }))).toBe('23514');                     // purge_ck
    expect(await codeOf(ins({ content_mac: Buffer.alloc(31) }))).toBe('23514');
    expect(await codeOf(ins({ key_id: 0 }))).toBe('23514');
    expect(await codeOf(ins({ sanitizer: 'Bad Name' }))).toBe('23514');
    expect(await codeOf(ins({ deleted_at: new Date() }))).toBe('23514');                // reason_ck
    expect(await codeOf(ins({ deleted_at: new Date(), delete_reason: 'user' }))).toBe('ok');
    expect(await codeOf(ins({ deleted_by: crypto.randomUUID() }))).toBe('23514');       // by_ck
    expect(await codeOf(ins({ wrapped_dek: null, purged_at: new Date() }))).toBe('23514'); // deleted_ck
    expect(await codeOf(ins({ wrapped_dek: null, purged_at: new Date(), deleted_at: new Date(), delete_reason: 'admin' }))).toBe('ok');
    expect(await codeOf(async (tx) => { await ins()(tx); await ins()(tx); })).toBe('23505');  // storage_key unique
    expect(await codeOf((tx) => tx`insert into docs.access_log(action, reason) values ('download', 'ok')`)).toBe('ok');
    expect(await codeOf((tx) => tx`insert into docs.access_log(action) values ('view')`)).toBe('23514');
    expect(await codeOf((tx) => tx`insert into docs.access_log(action, reason) values ('deny', 'Has Space')`)).toBe('23514');
  });

  it('T-MG-01b canlı satır varken down durur (şema kalır); docs.force_down=yes ile geçer', async () => {
    await insertLive();
    const r = down();
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('0021 down: docs.documents canlı satır içeriyor');
    expect(await schemaExists()).toBe(true);
    expect((await sql`select count(*)::int as n from docs.documents`)[0]!.n).toBe(1);
    // purge edilmiş satır "canlı" sayılmaz
    await sql`update docs.documents set wrapped_dek = null, purged_at = now(), deleted_at = now(), delete_reason = 'admin'`;
    const r2 = down();
    expect(r2.code, r2.err).toBe(0);
    expect(await schemaExists()).toBe(false);
    expect(up().code).toBe(0);
    await insertLive();
    const f = down(true);
    expect(f.code, f.err).toBe(0);
    expect(await schemaExists()).toBe(false);
  });

  it('T-MG-01c up → down → up → down (iki tur) ve son down tekrar', async () => {
    const snap0 = await publicSnapshot();
    for (let i = 0; i < 2; i++) {
      const u = up();
      expect(u.code, `up ${i}: ${u.err}`).toBe(0);
      expect(await schemaExists()).toBe(true);
      const d = down();
      expect(d.code, `down ${i}: ${d.err}`).toBe(0);
      expect(await schemaExists()).toBe(false);
    }
    const again = down();
    expect(again.code, again.err).toBe(0);
    expect(await publicSnapshot()).toBe(snap0);
  });

  it('up iki kez üst üste → ikinci hata verir ve hiçbir şey değiştirmez (tek transaction)', async () => {
    expect(up().code).toBe(0);
    await insertLive();
    const u2 = up();
    expect(u2.code).not.toBe(0);
    expect((await sql`select count(*)::int as n from docs.documents`)[0]!.n).toBe(1);
    expect(down(true).code).toBe(0);
    expect(await schemaExists()).toBe(false);
  });
});
