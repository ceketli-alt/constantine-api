/**
 * /docs/v1 gerçek PG testlerinin ortak yardımcıları (SPEC-DOCS §12.3, §12.4). Test dosyası DEĞİL
 * (vitest bunu toplamaz); `docs-*-pg.test.ts` dosyaları import eder.
 *
 * Yalnız ATILABİLİR küme (src/__tests__/rls-testdb-setup.sh, 127.0.0.1:55440). Canlı DB'ye benzeyen
 * URL ve canlı kümenin system_identifier'ı reddedilir. Fikstür kişileri betiğin sentetik
 * `fx-*@example.invalid` kişileri + bu dosyanın eklediği `@test.invalid` kişileri; kişisel veri yok.
 *
 * Paralellik: 0021'i düşürüp kuran birden çok PG dosyası aynı kümeyi paylaşır → PG koşusu
 * `--no-file-parallelism` ile yapılır (README).
 */
import postgres from 'postgres';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { storeEncrypted } from '../docs/blobstore.js';
import type { Keyring } from '../docs/keyring.js';
import type { DocKind, DocMime, ParentKind } from '../docs/types.js';

export const PG_URL = process.env.RLS_TEST_DATABASE_URL ?? '';
const LIVE_SYSID = '7642740904576617368';

function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const hasPsql = spawnSync('psql', ['--version'], { encoding: 'utf8' }).status === 0;
export const PG_ENABLED = !!PG_URL && !looksLive(PG_URL) && hasPsql;

export const MIG = path.resolve(__dirname, '../../../../migrations/constantine');

export function psql(args: string[]): void {
  const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', PG_URL, ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
}
/** OPS-13: şema dökümden gelmiş olabilir → önce zorla düşür. */
export const forceDown = () => psql(['-c', "set docs.force_down = 'yes'", '-f', path.join(MIG, '0021_docs_store.down.sql')]);
export const migrateUp = () => psql(['-f', path.join(MIG, '0021_docs_store.sql')]);

export async function openPg(max = 6): Promise<postgres.Sql> {
  const sql = postgres(PG_URL, { max, prepare: false, onnotice: () => {} });
  const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db, current_user::text as u`;
  if (r!.sid === LIVE_SYSID || r!.db === 'constantine') {
    await sql.end();
    throw new Error('RLS_TEST_DATABASE_URL canlı kümeye işaret ediyor; testler çalıştırılmadı');
  }
  if (r!.u !== 'constantine_user') { await sql.end(); throw new Error('bağlantı rolü constantine_user olmalı'); }
  return sql;
}

/** Betiğin kişileri + bu testlerin eklediği iki uç durum. */
export type Tag = 'sa' | 'partner' | 'accountant' | 'captain' | 'crew' | 'mixed' | 'inactive' | 'member' | 'noassign' | 'noprofile';
export const TAGS: readonly Tag[] = ['sa', 'partner', 'accountant', 'captain', 'crew', 'mixed', 'inactive', 'member', 'noassign', 'noprofile'];

export interface PgFx {
  u: Record<Tag, { id: string; role: string }>;
  boat: { alpha: string; beta: string; constantine: string };
  /** Bu dosyanın eklediği auth.users (afterAll'da silinir). */
  extraUsers: string[];
}

/**
 * fx-* kişilerini okur; `noassign` (aktif kaptan, atamasız; @test.invalid) ekler; `noprofile` =
 * auth.users/profiles'ta olmayan rastgele uuid (app_active_uid() null).
 */
export async function loadPgFx(sql: postgres.Sql, suffix: string): Promise<PgFx> {
  const u = {} as PgFx['u'];
  for (const r of await sql`select p.id::text as id, p.role::text as role, split_part(split_part(p.email, '@', 1), '-', 2) as tag
                            from public.profiles p where p.email like 'fx-%@example.invalid'`) {
    (u as any)[r.tag] = { id: r.id, role: r.role };
  }
  const noassign = randomUUID();
  await sql`insert into auth.users(id, email) values (${noassign}::uuid, ${`noassign-${suffix}@test.invalid`})`;
  await sql`update public.profiles set role = 'captain', active = true, full_name = 'Test Atamasiz' where id = ${noassign}::uuid`;
  u.noassign = { id: noassign, role: 'captain' };
  u.noprofile = { id: randomUUID(), role: 'crew' };
  const b = async (name: string) => (await sql`select id::text as id from public.boats where name = ${name}`)[0]!.id as string;
  return { u, boat: { alpha: await b('FX-ALPHA'), beta: await b('FX-BETA'), constantine: await b('FX-CONSTANTINE') }, extraUsers: [noassign] };
}

export async function dropExtraUsers(sql: postgres.Sql, fx: PgFx): Promise<void> {
  if (!fx.extraUsers.length) return;
  await sql`delete from public.boat_assignments where user_id = any(${fx.extraUsers}::uuid[])`;
  await sql`delete from public.profiles where id = any(${fx.extraUsers}::uuid[])`;
  await sql`delete from auth.users where id = any(${fx.extraUsers}::uuid[])`;
}

/** Üst kayıtlar constantine_user (BYPASSRLS) ile; guard tetikleri crm_rest dışında çalışmaz. */
export async function mkExpense(sql: postgres.Sql, o: { boat: string; by: string; status: 'pending' | 'approved'; category?: string; id?: string }): Promise<string> {
  const id = o.id ?? randomUUID();
  await sql`insert into public.expenses (id, date, category, amount, boat_id, status, created_by)
            values (${id}::uuid, current_date, ${o.category ?? 'yakit'}, 10, ${o.boat}::uuid, ${o.status}::public.expense_status, ${o.by}::uuid)`;
  return id;
}
export async function mkBreakdown(sql: postgres.Sql, o: { boat: string; by: string; id?: string }): Promise<string> {
  const id = o.id ?? randomUUID();
  await sql`insert into public.breakdowns (id, boat_id, title, reported_by) values (${id}::uuid, ${o.boat}::uuid, 'test ariza', ${o.by}::uuid)`;
  return id;
}

/**
 * Doğrudan (API'siz) belge satırı + gerçek şifreli dosya: matris hücresinde "başkasının / kendi
 * yüklediği belge"yi kurmak için. Parmak izi verilen üst kayıt değerleridir.
 */
export async function seedDoc(sql: postgres.Sql, root: string, keyring: Keyring, o: {
  pk: ParentKind; parentId: string; kind: DocKind; boat: string | null; creator: string | null; by: string;
  mime?: DocMime; bytes?: Uint8Array;
}): Promise<string> {
  const id = randomUUID();
  const mime = o.mime ?? 'application/pdf';
  const bytes = o.bytes ?? Buffer.from(`%PDF-1.7 seed ${id}`);
  const obj = await storeEncrypted(root, keyring, id, mime, bytes);
  await sql.unsafe(
    `insert into docs.documents (id, parent_kind, parent_id, kind, boat_id, parent_creator, mime, byte_size, display_name,
       storage_key, key_id, wrapped_dek, content_mac, sanitizer, uploaded_by)
     values ($1::uuid, $2, $3::uuid, $4, $5::uuid, $6::uuid, $7, $8, 'seed.pdf', $9, $10, $11, $12, 'pdf-lint-v2', $13::uuid)`,
    [id, o.pk, o.parentId, o.kind, o.boat, o.creator, mime, bytes.byteLength, obj.storageKey, obj.keyId, obj.wrappedDek, obj.contentMac, o.by],
  );
  return id;
}
