/**
 * SPEC-OWNER gerçek PG testlerinin ortak yardımcıları. Test dosyası DEĞİL.
 *
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh; RLS_TESTDB_DIR=/root/owner-work/pg RLS_TESTDB_PORT=55492).
 * Uygulama bağlantıları süper kullanıcı OLMAYAN constantine_user ile (openPg); süper kullanıcı (kümenin kendi unix
 * soketi, postgres) yalnız kurulum, sahip satırı (ops/owner-set.sql) ve geçmiş okuması için. Kişiler sentetik
 * (fx-*@example.invalid + bu dosyanın eklediği @test.invalid); gerçek ad / e-posta yok.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type postgres from 'postgres';
import { MIG, PG_ENABLED } from './docs-pg-helpers.js';
import { runInRlsSavepoint } from '../rls.js';

const DIR = process.env.RLS_TESTDB_DIR ?? '';
const PORT = process.env.RLS_TESTDB_PORT ?? '';
/** Süper kullanıcı erişimi: kümenin soket dizini + portu biliniyorsa. */
export const SU_ENABLED = PG_ENABLED && !!DIR && !!PORT;
export const OWNER_PG_ENABLED = SU_ENABLED;
export const OPS = path.join(MIG, 'ops');

function suArgs(): string[] {
  return ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', path.join(DIR, 'run'), '-p', PORT, '-U', 'postgres', '-d', 'constantine_rlstest'];
}

/** psql süper kullanıcı; hata → throw (stderr ile). */
export function su(args: string[], allowFail = false): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('/usr/lib/postgresql/16/bin/psql', [...suArgs(), ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 120_000, maxBuffer: 256 << 20,
  });
  if (r.status !== 0 && !allowFail) throw new Error(`su psql: ${r.stderr}`);
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

/** Süper kullanıcıyla tek değer (JSON) okur: sorgu tek sütun tek satır json döndürmeli. */
export function suJson<T = any>(query: string): T {
  const r = su(['-At', '-c', query]);
  const out = r.stdout.trim();
  return (out === '' ? null : JSON.parse(out)) as T;
}

export function suDumpSchema(): string {
  const r = spawnSync('/usr/lib/postgresql/16/bin/pg_dump', ['-s', '-h', path.join(DIR, 'run'), '-p', PORT, '-U', 'postgres', 'constantine_rlstest'], {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 128 << 20,
  });
  if (r.status !== 0) throw new Error(`pg_dump: ${r.stderr}`);
  return r.stdout.split('\n').filter((l) => !/^\\(un)?restrict /.test(l)).join('\n');
}

export function setOwner(uid: string): void { su(['-v', `uid=${uid}`, '-f', path.join(OPS, 'owner-set.sql')]); }
export function clearOwner(): void { su(['-f', path.join(OPS, 'owner-clear.sql')]); }

export type Tag = 'sa' | 'partner' | 'accountant' | 'captain' | 'crew' | 'mixed' | 'inactive' | 'member';

export interface OwnerFx {
  u: Record<Tag, string>;
  /** Bu dosyanın eklediği kişiler: sahip dışı ikinci ve üçüncü SA, pasif ortak. */
  sa2: string; sa3: string; pasifPartner: string;
  alpha: string; beta: string; constantine: string;
  extra: string[];
}

/** fx kişileri + ek kişiler (sistem bağlamında, claim'siz). */
export async function loadOwnerFx(sql: postgres.Sql, suffix: string): Promise<OwnerFx> {
  const u = {} as Record<Tag, string>;
  for (const r of await sql`select p.id::text as id, split_part(split_part(p.email, '@', 1), '-', 2) as tag
                             from public.profiles p where p.email like 'fx-%@example.invalid'`) {
    (u as any)[r.tag] = r.id;
  }
  if (!u.sa || !u.partner) throw new Error('fikstür yok: rls-testdb-setup.sh reset');
  const sa2 = randomUUID(), sa3 = randomUUID(), pp = randomUUID();
  await sql`insert into auth.users(id, email) values (${sa2}::uuid, ${`own-sa2-${suffix}@test.invalid`}),
            (${sa3}::uuid, ${`own-sa3-${suffix}@test.invalid`}), (${pp}::uuid, ${`own-pp-${suffix}@test.invalid`})`;
  await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Test Yonetici 2' where id = ${sa2}::uuid`;
  await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Test Yonetici 3' where id = ${sa3}::uuid`;
  await sql`update public.profiles set role = 'partner', active = false, settlement_view_access = true, full_name = 'Test Pasif Ortak' where id = ${pp}::uuid`;
  const boats = await sql`select id::text as id, name from boats where name in ('FX-ALPHA','FX-BETA','FX-CONSTANTINE')`;
  const b = (n: string) => boats.find((x: any) => x.name === n)!.id as string;
  return { u, sa2, sa3, pasifPartner: pp, alpha: b('FX-ALPHA'), beta: b('FX-BETA'), constantine: b('FX-CONSTANTINE'), extra: [sa2, sa3, pp] };
}

export type Out = { ok: true; rows: any[] } | { ok: false; error: any };

/** Claim'li (ve isteğe bağlı crm_rest) savepoint: hata dış transaction'ı bozmaz. */
export async function asClaim(tx: any, uid: string | null, text: string, params: unknown[] = [], opts: { crmRest?: boolean; role?: string } = {}): Promise<Out> {
  const run = async (sp: any) => {
    if (uid !== null) await sp`select set_config('request.jwt.claim.sub', ${uid}, true)`;
    else await sp`select set_config('request.jwt.claim.sub', '', true)`;
    await sp`select set_config('request.jwt.claim.role', ${opts.role ?? 'authenticated'}, true)`;
    return Array.from(await sp.unsafe(text, params));
  };
  if (opts.crmRest) {
    const r = await runInRlsSavepoint(tx, 10_000, run);
    return r.ok ? { ok: true, rows: r.value as any[] } : { ok: false, error: r.error };
  }
  try {
    let rows: any[] = [];
    await tx.savepoint(async (sp: any) => { rows = await run(sp); });
    return { ok: true, rows };
  } catch (e) {
    return { ok: false, error: e };
  }
}

const ROLLBACK = Symbol('rb');
/** fn'i tek transaction'da çalıştırır ve geri alır. */
export async function inTx(sql: postgres.Sql, fn: (tx: any) => Promise<void>): Promise<void> {
  try {
    await sql.begin(async (tx: any) => { await fn(tx); throw ROLLBACK; });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
}

/** Kalıcı (commit'li) claim'li işlem. */
export async function commitAs<T = any[]>(sql: postgres.Sql, uid: string | null, fn: (tx: any) => Promise<T>, role = 'authenticated'): Promise<T> {
  return sql.begin(async (tx: any) => {
    if (uid) {
      await tx`select set_config('request.jwt.claim.sub', ${uid}, true)`;
      await tx`select set_config('request.jwt.claim.role', ${role}, true)`;
    }
    return fn(tx);
  }) as Promise<T>;
}

export function expectGuard(o: Out, constraint: string, expectFn: (v: unknown, m?: string) => any): void {
  expectFn(o.ok, `beklenen ret ${constraint}, gelen başarı`).toBe(false);
  const e = (o as any).error;
  expectFn(e?.code, String(e?.message)).toBe('42501');
  expectFn(e?.constraint_name, String(e?.message)).toBe(constraint);
}
