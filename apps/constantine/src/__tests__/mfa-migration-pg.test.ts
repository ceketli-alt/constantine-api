/**
 * SPEC-2FA §3, §4.2, §11.5, §10 T-PG-01 + T-OPS-01 — gerçek PG (ATILABİLİR küme). VARSAYILAN: ATLANIR.
 *
 *   RLS_TESTDB_DIR=/root/2fa-work/pg RLS_TESTDB_PORT=55442 src/__tests__/rls-testdb-setup.sh
 *   RLS_TEST_DATABASE_URL="$(RLS_TESTDB_DIR=/root/2fa-work/pg RLS_TESTDB_PORT=55442 src/__tests__/rls-testdb-setup.sh url)" \
 *     npx vitest run --no-file-parallelism mfa-migration-pg mfa-e2e-pg
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PG_ENABLED, PG_URL, MIG, openPg } from './docs-pg-helpers.js';
import { encryptSecret, decryptSecret } from '../mfa/crypto.js';
import { hotp } from '../mfa/totp.js';
import { rewrap } from '../mfa/rewrap.js';

const UP = path.join(MIG, '0022_auth_mfa.sql');
const DOWN = path.join(MIG, '0022_auth_mfa.down.sql');
const BREAKGLASS = path.join(MIG, 'ops', 'mfa-breakglass.sql');

function psqlRun(args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-d', PG_URL, ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const ok = (args: string[]) => { const r = psqlRun(args); if (r.status !== 0) throw new Error(`psql: ${r.err}`); return r.out; };
const forceDown = () => ok(['-q', '-c', "set mfa.force_down = 'yes'", '-f', DOWN]);

describe.skipIf(!PG_ENABLED)('0022 migration + bakım (gerçek PG)', () => {
  let sql: postgres.Sql;
  const users: string[] = [];

  beforeAll(async () => {
    sql = await openPg(3);
  });
  afterAll(async () => {
    if (sql) {
      if (users.length) {
        await sql`delete from public.profiles where id = any(${users}::uuid[])`.catch(() => {});
        await sql`delete from auth.users where id = any(${users}::uuid[])`.catch(() => {});
      }
      await sql.end();
    }
    forceDown();
  });

  const schemaExists = async () => (await sql`select to_regnamespace('mfa') is not null as e`)[0]!.e as boolean;
  const mkUser = async (tag: string) => {
    const id = randomUUID();
    await sql`insert into auth.users (id, email) values (${id}::uuid, ${`mfa-mig-${tag}-${id.slice(0, 8)}@test.invalid`})`;
    users.push(id);
    return id;
  };

  it('T-PG-01: force-down → up → iddialar → etkin satırda down hata → force-down → no-op → up', async () => {
    forceDown();                                               // döküm mfa şemasını içerebilir
    expect(await schemaExists()).toBe(false);
    ok(['-q', '-f', UP]);
    expect(await schemaExists()).toBe(true);
    const [a] = await sql`
      select has_schema_privilege('crm_rest', 'mfa', 'USAGE') as rest_usage,
             has_schema_privilege('anon', 'mfa', 'USAGE') as anon_usage,
             has_schema_privilege('authenticated', 'mfa', 'USAGE') as auth_usage,
             (select nspowner::regrole::text from pg_namespace where nspname = 'mfa') as owner,
             (select count(*)::int from pg_tables where schemaname = 'mfa') as tables,
             (select count(*)::int from information_schema.role_table_grants where table_schema = 'mfa' and grantee in ('crm_rest','anon','authenticated','service_role','PUBLIC')) as grants`;
    expect(a).toEqual({ rest_usage: false, anon_usage: false, auth_usage: false, owner: 'constantine_user', tables: 5, grants: 0 });

    // crm_rest (REST rolü) mfa tablolarına erişemez; şemasız ad public'te çözülmez
    const denied = await sql.begin(async (tx) => {
      await tx`set local role crm_rest`;
      await tx`select 1 from mfa.factors limit 1`;
    }).then(() => 'okudu', (e: any) => e.code);
    expect(denied).toBe('42501');
    const unresolved = await sql`select to_regclass('factors') as t, to_regclass('public.recovery_codes') as r`;
    expect(unresolved[0]).toEqual({ t: null, r: null });

    // tekrar up → şema var hatası (yanlışlıkla iki kez uygulanamaz)
    expect(psqlRun(['-q', '-f', UP]).status).not.toBe(0);
    // set role yapılmadan (süper kullanıcı) uygulanırsa: bu küme URL'si constantine_user, iddia ayrıca kodda

    // etkin satır varken down durur
    const uid = await mkUser('down');
    await sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${uid}::uuid, 1, ${randomBytes(48)})`;
    const d = psqlRun(['-q', '-f', DOWN]);
    expect(d.status).not.toBe(0);
    expect(d.err).toMatch(/0022 down: etkin 2FA kaydı var/);
    expect(await schemaExists()).toBe(true);

    forceDown();
    expect(await schemaExists()).toBe(false);
    expect(psqlRun(['-q', '-f', DOWN]).status).toBe(0);    // no-op (şema yok, iç içe IF)
    ok(['-q', '-f', UP]);
    expect(await schemaExists()).toBe(true);
  });

  it('kısıtlar: secret_ct 48 bayt, failed_count 0..20, gen ≥ 1, action listesi, cascade', async () => {
    const uid = await mkUser('ck');
    const bad = async (q: () => Promise<unknown>) => { try { await q(); return 'geçti'; } catch (e: any) { return e.code; } };
    expect(await bad(() => sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${uid}::uuid, 1, ${randomBytes(47)})`)).toBe('23514');
    expect(await bad(() => sql`insert into mfa.factors (user_id, key_id, secret_ct, failed_count) values (${uid}::uuid, 1, ${randomBytes(48)}, 21)`)).toBe('23514');
    expect(await bad(() => sql`insert into mfa.session_floor (user_id, gen) values (${uid}::uuid, 0)`)).toBe('23514');
    expect(await bad(() => sql`insert into mfa.admin_actions (actor_id, target_id, action) values (${uid}::uuid, ${uid}::uuid, 'x')`)).toBe('23514');
    expect(await bad(() => sql`insert into mfa.pending_factors (user_id, key_id, secret_ct, replaces, confirm_attempts) values (${uid}::uuid, 1, ${randomBytes(48)}, false, 6)`)).toBe('23514');
    await sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${uid}::uuid, 1, ${randomBytes(48)})`;
    await sql`delete from public.profiles where id = ${uid}::uuid`;
    await sql`delete from auth.users where id = ${uid}::uuid`;
    expect((await sql`select count(*)::int as n from mfa.factors where user_id = ${uid}::uuid`)[0]!.n).toBe(0);
  });

  it('T-OPS-01: rewrap --dry-run sayar, değiştirmez; gerçek koşuda eski key_id 0, sırlar aynı kodu üretir', async () => {
    const k1 = randomBytes(32);
    const k2 = randomBytes(32);
    const seeded: Array<{ uid: string; secret: Buffer }> = [];
    for (const t of ['rw1', 'rw2']) {
      const uid = await mkUser(t);
      const secret = randomBytes(20);
      seeded.push({ uid, secret });
      await sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${uid}::uuid, 1, ${encryptSecret(k1, 1, uid, secret)})`;
    }
    const pend = await mkUser('rwp');
    const ps = randomBytes(20);
    await sql`insert into mfa.pending_factors (user_id, key_id, secret_ct, replaces) values (${pend}::uuid, 1, ${encryptSecret(k1, 1, pend, ps)}, false)`;
    const orphan = await mkUser('rwo');   // anahtarı dosyada olmayan id 7
    await sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${orphan}::uuid, 7, ${randomBytes(48)})`;

    const ring = { keys: new Map([[1, k1], [2, k2]]), activeId: 2 };
    const dry = await rewrap(sql, ring, true);
    expect(dry).toEqual([
      { table: 'mfa.factors', candidates: 3, rewrapped: 2, skipped_race: 0, missing_key: 1, decrypt_failed: 0 },
      { table: 'mfa.pending_factors', candidates: 1, rewrapped: 1, skipped_race: 0, missing_key: 0, decrypt_failed: 0 },
    ]);
    expect((await sql`select count(*)::int as n from mfa.factors where key_id = 1`)[0]!.n).toBe(2);

    const real = await rewrap(sql, ring, false);
    expect(real.map((r) => r.rewrapped)).toEqual([2, 1]);
    expect((await sql`select count(*)::int as n from mfa.factors where key_id = 1`)[0]!.n).toBe(0);
    expect((await sql`select count(*)::int as n from mfa.pending_factors where key_id = 1`)[0]!.n).toBe(0);
    for (const s of seeded) {
      const [r] = await sql`select key_id, secret_ct from mfa.factors where user_id = ${s.uid}::uuid`;
      expect(r!.key_id).toBe(2);
      const back = decryptSecret(k2, 2, s.uid, r!.secret_ct);
      expect(hotp(back, 123456)).toBe(hotp(s.secret, 123456));
    }
    await sql`delete from mfa.factors where user_id = ${orphan}::uuid`;
  });

  it('T-OPS-01: mfa-breakglass.sql — factors/pending/recovery silinir, gen arttı, admin_actions + admin_mfa_reset {breakglass:true}', async () => {
    const uid = await mkUser('bg');
    await sql`insert into mfa.factors (user_id, key_id, secret_ct) values (${uid}::uuid, 1, ${randomBytes(48)})`;
    await sql`insert into mfa.pending_factors (user_id, key_id, secret_ct, replaces) values (${uid}::uuid, 1, ${randomBytes(48)}, true)`;
    await sql`insert into mfa.recovery_codes (user_id, code_hash) values (${uid}::uuid, ${randomBytes(32)}), (${uid}::uuid, ${randomBytes(32)})`;
    await sql`insert into mfa.session_floor (user_id, gen) values (${uid}::uuid, 3)`;
    const out = ok(['-A', '-F', '|', '-v', `uid=${uid}`, '-f', BREAKGLASS]);
    expect(out).toContain('factors|pending|recovery_codes|gen|admin_actions|events');
    expect(out).toContain('1|1|2|4|1|1');
    const [r] = await sql`
      select (select count(*)::int from mfa.factors where user_id = ${uid}::uuid) as f,
             (select count(*)::int from mfa.pending_factors where user_id = ${uid}::uuid) as p,
             (select count(*)::int from mfa.recovery_codes where user_id = ${uid}::uuid) as r,
             (select gen from mfa.session_floor where user_id = ${uid}::uuid) as gen,
             (select actor_id::text || ':' || action from mfa.admin_actions where target_id = ${uid}::uuid) as act,
             (select metadata from public.activity_events where target_id = ${uid}::uuid and event_type = 'admin_mfa_reset') as meta`;
    expect(r).toEqual({ f: 0, p: 0, r: 0, gen: 4, act: '00000000-0000-0000-0000-000000000000:mfa_reset', meta: { breakglass: true } });
    // olmayan kullanıcı ve uid'siz çağrı: hata, değişiklik yok
    expect(psqlRun(['-q', '-v', `uid=${randomUUID()}`, '-f', BREAKGLASS]).status).not.toBe(0);
    expect(psqlRun(['-q', '-f', BREAKGLASS]).status).not.toBe(0);
    await sql`delete from public.activity_events where target_id = ${uid}::uuid`;
  });
});
