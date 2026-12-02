/**
 * SPEC-DOCS §12.8 bakım betiği GERÇEK PG'de (T-J-01, T-J-02, T-J-03/04 DB'li kısım, T-J-05, T-J-07). VARSAYILAN: ATLANIR.
 *
 * Kullanım (ATILABİLİR küme; canlı DB asla):
 *   src/__tests__/rls-testdb-setup.sh
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run docs-maint-pg
 *   src/__tests__/rls-testdb-setup.sh stop
 *
 * 0021 test başında force_down + up ile kurulur, sonda force_down ile kaldırılır (OPS-13). Disk, ayna ve
 * anahtarlık geçici dizinde. Betik gerçek bağlantıyla (defaultConnect) ve gerçek rsync ile koşar.
 * Zaman göreli: satırlar `now() - interval`, dosya mtime'ları `Date.now() - ms`.
 * Fikstür: rls-testdb-setup.sh'in sentetik tekne/kişileri; belge kimlikleri rastgele UUID.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runMaint } from '../docs/maint.js';
import { storeEncrypted, writeCanaryFile } from '../docs/blobstore.js';
import type { Keyring } from '../docs/keyring.js';

const URL_ = process.env.RLS_TEST_DATABASE_URL ?? '';
function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const hasPsql = spawnSync('psql', ['--version'], { encoding: 'utf8' }).status === 0;
const hasRsync = spawnSync('rsync', ['--version'], { encoding: 'utf8' }).status === 0;
const enabled = !!URL_ && !looksLive(URL_) && hasPsql && hasRsync;

const MIG = path.resolve(__dirname, '../../../../migrations/constantine');
function psql(args: string[]) {
  const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', URL_, ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
}
const forceDown = () => psql(['-c', "set docs.force_down = 'yes'", '-f', path.join(MIG, '0021_docs_store.down.sql')]);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const UID = process.getuid?.() ?? 0;

describe.skipIf(!enabled)('bakım betiği gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let root = '';
  let mirror = '';
  let keyDir = '';
  let keyring: Keyring;
  let env: Record<string, string>;
  let alpha = '';
  let captain = '';
  const parents = { e: '', b: '', eGone: '', eRecreated: '', eRestored: '' };
  const D: Record<string, { id: string; key: string; parentId: string; name: string }> = {};
  const extra = { orphanOld: '', orphanYoung: '', mirrorPrunable: '', mirrorKeep: '', mirrorNoRow8: '', mirrorNoRow6: '', purgedLeft: '' };
  const outAll: string[] = [];

  const run = async (argv: string[], over: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runMaint(argv, {
      env: { ...env, ...over }, expectedUid: UID, out: (l) => out.push(l), err: (l) => err.push(l),
    });
    outAll.push(...out, ...err);
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  interface Seed {
    pk: 'expense' | 'breakdown'; parentId: string; created: string;
    deleted?: { at: string; reason: 'user' | 'admin' | 'parent_gone'; byUploader?: boolean };
    purged?: string; byteSize?: number; boat?: string | null; creator?: string | null; fileAgeMs?: number;
  }
  /** Belge: diskte gerçekten şifreli dosya + satır. created/deleted/purged: `now() - interval`. */
  const seed = async (name: string, s: Seed) => {
    const id = randomUUID();
    const uploader = randomUUID();
    const deleter = s.deleted ? (s.deleted.reason === 'parent_gone' ? null : s.deleted.byUploader === false ? randomUUID() : uploader) : null;
    const display = `gizli-${name}.pdf`;
    const obj = await storeEncrypted(root, keyring, id, 'application/pdf', Buffer.from(`%PDF-1.4 ${name}`));
    await sql`insert into docs.documents (id, parent_kind, parent_id, kind, boat_id, parent_creator, mime, byte_size, display_name,
        storage_key, key_id, wrapped_dek, content_mac, sanitizer, uploaded_by, created_at, deleted_at, deleted_by, delete_reason, purged_at)
      values (${id}::uuid, ${s.pk}, ${s.parentId}::uuid, ${s.pk === 'expense' ? 'receipt' : 'photo'},
        ${s.boat === undefined ? alpha : s.boat}::uuid, ${s.creator === undefined ? captain : s.creator}::uuid,
        'application/pdf', ${s.byteSize ?? 20}, ${display}, ${obj.storageKey}, ${obj.keyId},
        ${s.purged ? null : obj.wrappedDek}, ${obj.contentMac}, 'pdf-lint-v2', ${uploader}::uuid,
        now() - ${s.created}::interval, now() - ${s.deleted?.at ?? null}::interval,
        ${deleter}::uuid, ${s.deleted?.reason ?? null}, now() - ${s.purged ?? null}::interval)`;
    D[name] = { id, key: obj.storageKey, parentId: s.parentId, name: display };
    const t = (Date.now() - (s.fileAgeMs ?? 2 * DAY)) / 1000;
    await utimes(path.join(root, 'objects', obj.storageKey), t, t);
    return D[name]!;
  };

  const row = async (name: string) => (await sql`select deleted_at is not null as del, delete_reason as r, deleted_by::text as by,
      purged_at is not null as purged, wrapped_dek is null as nodek from docs.documents where id = ${D[name]!.id}::uuid`)[0]!;
  const fileOf = (name: string) => path.join(root, 'objects', D[name]!.key);
  const mirrorOf = (name: string) => path.join(mirror, D[name]!.key);

  async function snapshot() {
    const rows = await sql`select id::text, deleted_at, deleted_by::text, delete_reason, purged_at, encode(wrapped_dek, 'hex') as w
      from docs.documents order by id`;
    const acc = await sql`select count(*)::int as n, max(at) as m from docs.access_log`;
    const tree = async (b: string): Promise<string[]> => {
      const out: string[] = [];
      const walk = async (d: string, rel: string) => {
        for (const e of await readdir(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) await walk(p, `${rel}${e.name}/`);
          else out.push(`${rel}${e.name}:${Math.round((await stat(p)).mtimeMs)}`);
        }
      };
      await walk(b, '');
      return out.sort();
    };
    return JSON.stringify({ rows, acc, root: await tree(root), mirror: await tree(mirror) });
  }

  beforeAll(async () => {
    forceDown();
    psql(['-f', path.join(MIG, '0021_docs_store.sql')]);
    sql = postgres(URL_, { max: 2, prepare: false, onnotice: () => {} });
    const [g] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
    if (g!.sid === '7642740904576617368' && g!.db === 'constantine') throw new Error('canlı DB; test durdu');
    alpha = (await sql`select id::text as id from public.boats where name = 'FX-ALPHA'`)[0]!.id;
    captain = (await sql`select id::text as id from public.profiles where email like 'fx-captain@%'`)[0]!.id;

    root = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-mpg-')));
    await chmod(root, 0o700);
    await mkdir(path.join(root, 'objects'), { mode: 0o700 });
    await mkdir(path.join(root, 'tmp'), { mode: 0o700 });
    mirror = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-mpgm-')));
    keyDir = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-mpgk-')));
    const k1 = randomBytes(32);
    await writeFile(path.join(keyDir, 'keyring'), `1:${k1.toString('base64')}\n`, { mode: 0o600 });
    await chmod(path.join(keyDir, 'keyring'), 0o600);
    keyring = { keys: new Map([[1, k1]]), activeId: 1 };
    await writeCanaryFile(root, 1, k1);
    env = {
      DOCS_DIR: root, DOCS_KEYRING_FILE: path.join(keyDir, 'keyring'), DOCS_KEK_ID: '1', DOCS_MIRROR_DIR: mirror, DATABASE_URL: URL_,
    };

    const exp = async (id?: string) => (await sql`insert into public.expenses (id, date, category, amount, boat_id, status, created_by)
      values (${id ?? randomUUID()}::uuid, current_date, 'yakit', 10, ${alpha}::uuid, 'pending', ${captain}::uuid) returning id::text as id`)[0]!.id;
    parents.e = await exp();
    parents.b = (await sql`insert into public.breakdowns (boat_id, title, reported_by) values (${alpha}::uuid, 'fx bakim', ${captain}::uuid) returning id::text as id`)[0]!.id;
    // Silinme izi olup aynı id ile yeniden yaratılmış gider (SEC-2) ve geri alınmış gider.
    parents.eRecreated = await exp();
    await sql`delete from public.expenses where id = ${parents.eRecreated}::uuid`;
    await exp(parents.eRecreated);
    parents.eRestored = await exp();
    await sql`delete from public.expenses where id = ${parents.eRestored}::uuid`;
    const [dr] = await sql`select id from public.deleted_records where table_name = 'expenses' and record_id = ${parents.eRestored}::uuid and restored_at is null`;
    await sql`select public.restore_deleted_record(${dr!.id})`;
    parents.eGone = randomUUID();
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from public.expenses where id = any(${[parents.e, parents.eRecreated, parents.eRestored].filter(Boolean)}::uuid[])`.catch(() => {});
      await sql`delete from public.breakdowns where id = ${parents.b || null}::uuid`.catch(() => {});
      await sql.end();
    }
    forceDown();
    for (const d of [root, mirror, keyDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it('tohum', async () => {
    // T-J-01 saklama kuralı (§10.3)
    await seed('adminE31', { pk: 'expense', parentId: parents.e, created: '40 days', deleted: { at: '31 days', reason: 'admin' } });
    await seed('adminB29', { pk: 'breakdown', parentId: parents.b, created: '40 days', deleted: { at: '29 days', reason: 'admin' } });
    await seed('userE31', { pk: 'expense', parentId: parents.e, created: '40 days', deleted: { at: '31 days', reason: 'user' } });
    await seed('userE400', { pk: 'expense', parentId: parents.e, created: '410 days', deleted: { at: '400 days', reason: 'user' } });
    await seed('goneE400', { pk: 'expense', parentId: parents.eGone, created: '410 days', deleted: { at: '400 days', reason: 'parent_gone' } });
    await seed('goneB31', { pk: 'breakdown', parentId: randomUUID(), created: '40 days', deleted: { at: '31 days', reason: 'parent_gone' } });
    await seed('userB31', { pk: 'breakdown', parentId: parents.b, created: '40 days', deleted: { at: '31 days', reason: 'user' } });
    await seed('userBquick', { pk: 'breakdown', parentId: parents.b, created: '2 days', deleted: { at: '47 hours', reason: 'user' } });
    await seed('userBlate', { pk: 'breakdown', parentId: parents.b, created: '3 days', deleted: { at: '1 day', reason: 'user' } });
    await seed('otherBquick', { pk: 'breakdown', parentId: parents.b, created: '2 days', deleted: { at: '47 hours', reason: 'user', byUploader: false } });
    // T-J-02 üst kaydı gitmiş
    await seed('liveE', { pk: 'expense', parentId: parents.e, created: '5 days' });
    await seed('liveB', { pk: 'breakdown', parentId: parents.b, created: '5 days' });
    await seed('liveEnoParent', { pk: 'expense', parentId: parents.eGone, created: '2 days' });
    await seed('liveBnoParent', { pk: 'breakdown', parentId: randomUUID(), created: '2 days' });
    await seed('liveEnoParentYoung', { pk: 'expense', parentId: randomUUID(), created: '1 hour', fileAgeMs: HOUR });
    await seed('liveErecreated', { pk: 'expense', parentId: parents.eRecreated, created: '2 days' });
    await seed('liveErestored', { pk: 'expense', parentId: parents.eRestored, created: '2 days' });
    await seed('liveChanged', { pk: 'expense', parentId: parents.e, created: '2 days', boat: randomUUID() });
    // T-J-03 / T-J-04 dosyalar
    const putKey = async (base: string, ageMs: number, key?: string) => {
      const hex = randomBytes(16).toString('hex');
      const k = key ?? `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.cyd`;
      const p = path.join(base, k);
      await mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
      await writeFile(p, 'x', { mode: 0o600 });
      const t = (Date.now() - ageMs) / 1000;
      await utimes(p, t, t);
      return k;
    };
    extra.orphanOld = await putKey(path.join(root, 'objects'), 2 * DAY);
    extra.orphanYoung = await putKey(path.join(root, 'objects'), 2 * HOUR);
    const pl = await seed('purgedLeft', { pk: 'breakdown', parentId: parents.b, created: '20 days', deleted: { at: '19 days', reason: 'admin' }, purged: '2 days', fileAgeMs: 20 * DAY });
    extra.purgedLeft = pl.key;
    const p15 = await seed('purged15', { pk: 'breakdown', parentId: parents.b, created: '20 days', deleted: { at: '19 days', reason: 'admin' }, purged: '15 days' });
    const p13 = await seed('purged13', { pk: 'breakdown', parentId: parents.b, created: '20 days', deleted: { at: '19 days', reason: 'admin' }, purged: '13 days' });
    await rm(path.join(root, 'objects', p15.key));
    await rm(path.join(root, 'objects', p13.key));
    extra.mirrorPrunable = await putKey(mirror, 20 * DAY, p15.key);
    extra.mirrorKeep = await putKey(mirror, 20 * DAY, p13.key);
    extra.mirrorNoRow8 = await putKey(mirror, 8 * DAY);
    extra.mirrorNoRow6 = await putKey(mirror, 6 * DAY);
    const tmpOld = path.join(root, 'tmp', 'yarim.part');
    await writeFile(tmpOld, 'x');
    const t = (Date.now() - 2 * HOUR) / 1000;
    await utimes(tmpOld, t, t);
    // access_log saklama (S11)
    await sql`insert into docs.access_log (at, action) values (now() - interval '366 days', 'list'), (now() - interval '364 days', 'list')`;
    expect((await sql`select count(*)::int as n from docs.documents`)[0]!.n).toBe(Object.keys(D).length);
  });

  it('T-J-05 --dry-run (bayrak yok): hiçbir şey değişmez; yapılacakları sayar; salt okuma oturumu', async () => {
    const before = await snapshot();
    const r = await run(['--dry-run']);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(await snapshot()).toBe(before);
    expect(r.out).toContain('1 tmp: 1 ara girdi silinecek');
    expect(r.out).toContain('2 parent_gone: 3 belge işaretlenecek');
    expect(r.out).toContain('3 purge: 4 belge kripto-silinecek');
    expect(r.out).toContain('7 access_log: 1 satır silinecek');
    expect(existsSync(path.join(root, 'LAST_MAINT'))).toBe(false);
  });

  it('parametresiz + DOCS_STORE yok → 0, hiçbir şey değişmez (T-J-06 a, gerçek DB yanında)', async () => {
    const before = await snapshot();
    const r = await run([]);
    expect(r).toEqual({ code: 0, out: '', err: '' });
    expect(await snapshot()).toBe(before);
  });

  it('gece işi: T-J-01/02/03/04 + LAST_MAINT ok', async () => {
    const r = await run([], { DOCS_STORE: 'on' });
    expect(r.err).toBe('');
    expect(r.code).toBe(0);

    // T-J-01 (MAT-1, SEC-5)
    for (const n of ['adminE31', 'goneB31', 'userB31', 'userBquick']) {
      expect(await row(n), n).toMatchObject({ purged: true, nodek: true });
      expect(existsSync(fileOf(n)), n).toBe(false);
    }
    for (const n of ['adminB29', 'userE31', 'userE400', 'goneE400', 'userBlate', 'otherBquick']) {
      expect(await row(n), n).toMatchObject({ purged: false, nodek: false });
      expect(existsSync(fileOf(n)), n).toBe(true);
    }
    const plog = await sql`select document_id::text as d, reason, user_id from docs.access_log where action = 'purge' order by document_id`;
    expect(plog.map((x) => x.d).sort()).toEqual(['adminE31', 'goneB31', 'userB31', 'userBquick'].map((n) => D[n]!.id).sort());
    expect(plog.every((x) => x.reason === 'retention' && x.user_id === null)).toBe(true);

    // T-J-02 (SEC-2): yok, silinme izi + yeniden yaratılmış → parent_gone; genç, canlı ve geri alınmış üst kayıt → dokunulmaz
    for (const n of ['liveEnoParent', 'liveBnoParent', 'liveErecreated']) expect(await row(n), n).toMatchObject({ del: true, r: 'parent_gone', by: null, purged: false });
    for (const n of ['liveE', 'liveB', 'liveEnoParentYoung', 'liveErestored', 'liveChanged']) expect(await row(n), n).toMatchObject({ del: false });
    const glog = await sql`select count(*)::int as n from docs.access_log where action = 'delete' and reason = 'parent_gone'`;
    expect(glog[0]!.n).toBe(3);

    // T-J-03
    expect(existsSync(path.join(root, 'objects', extra.orphanOld))).toBe(false);
    expect(existsSync(path.join(root, 'objects', extra.orphanYoung))).toBe(true);
    expect(existsSync(path.join(root, 'objects', extra.purgedLeft))).toBe(false);
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);

    // T-J-04 (OPS-16): ayna = purge edilmemiş satırların dosyaları; satırsız genç dosya yok; budama
    const live = await sql`select storage_key from docs.documents where purged_at is null`;
    for (const x of live) expect(existsSync(path.join(mirror, x.storage_key as string)), String(x.storage_key)).toBe(true);
    expect(existsSync(mirrorOf('adminE31'))).toBe(false);
    expect(existsSync(path.join(mirror, extra.orphanYoung))).toBe(false);
    expect(existsSync(path.join(mirror, extra.mirrorPrunable))).toBe(false);
    expect(existsSync(path.join(mirror, extra.mirrorKeep))).toBe(true);
    expect(existsSync(path.join(mirror, extra.mirrorNoRow8))).toBe(false);
    expect(existsSync(path.join(mirror, extra.mirrorNoRow6))).toBe(true);
    expect((await readFile(mirrorOf('liveE'))).equals(await readFile(fileOf('liveE')))).toBe(true);

    // S11
    expect((await sql`select count(*)::int as n from docs.access_log where action = 'list'`)[0]!.n).toBe(1);

    // LAST_MAINT
    const lm = JSON.parse(await readFile(path.join(root, 'LAST_MAINT'), 'utf8'));
    const liveRows = await sql`select count(*)::int as n, sum(byte_size)::int as b from docs.documents where deleted_at is null`;
    expect(lm).toMatchObject({
      ok: true, errors: 0, count: liveRows[0]!.n, bytes: liveRows[0]!.b, parent_gone: 3, parent_changed: 1, purged: 4, stray: 2,
    });
    expect(lm.mirror_bytes).toBeGreaterThan(0);
    expect(typeof lm.free_mb).toBe('number');
    expect(Date.now() - Date.parse(lm.at)).toBeLessThan(10 * 60_000);
    expect((await stat(path.join(root, 'LAST_MAINT'))).mode & 0o777).toBe(0o644);
    expect(existsSync(path.join(root, 'maint.lock'))).toBe(false);
  });

  it('ikinci gece: eşgüçlü (yeni purge/parent_gone/kopya yok)', async () => {
    const r = await run([], { DOCS_STORE: 'on' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('2 parent_gone: 0 belge işaretlendi');
    expect(r.out).toContain('3 purge: 0 belge kripto-silindi');
    expect(r.out).toContain('5 mirror: 0 kopya, 0 budama');
  });

  it('bütünlük: bozuk dosya → integrity_error ALARM, ok=false, çıkış 1', async () => {
    const p = fileOf('liveB');
    const orig = await readFile(p);
    const bad = Buffer.from(orig);
    bad[bad.length - 1]! ^= 0x80;
    await writeFile(p, bad);
    try {
      const r = await run([], { DOCS_STORE: 'on' });
      expect(r.code).toBe(1);
      expect(r.err).toMatch(new RegExp(`\\[docs\\] integrity_error \\{[^}]*"doc":"${D.liveB!.id}"`));
      expect(JSON.parse(await readFile(path.join(root, 'LAST_MAINT'), 'utf8'))).toMatchObject({ ok: false });
    } finally {
      await writeFile(p, orig);
    }
  });

  it('canlı satırın dosyası yok → ALARM missing (aynadan kopyası durur), çıkış 1; purge\'lü satır için alarm yok', async () => {
    const p = fileOf('liveE');
    const orig = await readFile(p);
    await rm(p);
    try {
      const r = await run([], { DOCS_STORE: 'on' });
      expect(r.code).toBe(1);
      expect(r.err).toContain('ALARM missing: 1 canlı satırın dosyası yok');
      expect(existsSync(mirrorOf('liveE'))).toBe(true);
    } finally {
      await writeFile(p, orig, { mode: 0o600 });
    }
    expect(existsSync(fileOf('adminE31'))).toBe(false);
    expect((await run([], { DOCS_STORE: 'on' })).code).toBe(0);
  });

  it('T-J-07: canlı + parent_gone ≥ %70 tavan → total_warn; çöp > DOCS_MAX_TRASH_MB → trash_warn; ok=false (çıkış 0)', async () => {
    await sql`update docs.documents set byte_size = 1048576 where id = ${D.liveEnoParent!.id}::uuid`;   // parent_gone
    await sql`update docs.documents set byte_size = 2097152 where id = ${D.userE400!.id}::uuid`;       // çöp
    const r = await run([], { DOCS_STORE: 'on', DOCS_MAX_TOTAL_MB: '1', DOCS_MAX_TRASH_MB: '1' });
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/\[docs\] total_warn /);
    expect(r.err).toMatch(/\[docs\] trash_warn /);
    const lm = JSON.parse(await readFile(path.join(root, 'LAST_MAINT'), 'utf8'));
    expect(lm).toMatchObject({ ok: false, errors: 0 });
    expect(lm.trash).toBeGreaterThan(1048576);
    expect(lm.user_trash_max).toBe(2097152);
    const ok = await run([], { DOCS_STORE: 'on' });
    expect(JSON.parse(await readFile(path.join(root, 'LAST_MAINT'), 'utf8'))).toMatchObject({ ok: true });
    expect(ok.code).toBe(0);
  });

  it('T-J-07 --purge-user: listeler (değiştirmez), --yes ile delete_reason=admin + kripto-silme; başkasınınki kalır', async () => {
    const user = (await sql`select deleted_by::text as u from docs.documents where id = ${D.userE31!.id}::uuid`)[0]!.u as string;
    await sql`update docs.documents set deleted_by = ${user}::uuid where id = ${D.userBlate!.id}::uuid`;
    const before = await snapshot();
    const l = await run(['--purge-user', user]);
    expect(l.code).toBe(0);
    expect(await snapshot()).toBe(before);
    expect(l.out).toContain(`${user}: 2 belge`);
    expect(l.out).toContain(D.userE31!.id);
    expect(l.out).toContain(D.userBlate!.id);

    const y = await run(['--purge-user', user, '--yes']);
    expect(y.code).toBe(0);
    expect(y.out).toContain('2 belge kripto-silindi');
    for (const n of ['userE31', 'userBlate']) {
      expect(await row(n), n).toMatchObject({ r: 'admin', purged: true, nodek: true });
      expect(existsSync(fileOf(n))).toBe(false);
    }
    expect(await row('userE400')).toMatchObject({ purged: false });
    const pl = await sql`select count(*)::int as n from docs.access_log where action = 'purge' and reason = 'purge_user'`;
    expect(pl[0]!.n).toBe(2);
    expect((await run(['--purge-user', user, '--yes'])).out).toContain('0 belge kripto-silindi');
  });

  it('Sürüm 3 REG-3: 0021 down/up sonrası boş tablo + küçük depo → gece işi hiçbir dosyayı ve ayna kopyasını silmez; ALARM orphan_guard', async () => {
    const list = async (b: string): Promise<string[]> => {
      const out: string[] = [];
      const walk = async (d: string, rel: string) => {
        for (const e of await readdir(d, { withFileTypes: true })) {
          if (e.isDirectory()) await walk(path.join(d, e.name), `${rel}${e.name}/`);
          else out.push(`${rel}${e.name}`);
        }
      };
      await walk(b, '');
      return out.sort();
    };
    // Küçük depo: 10–15 dosya (eski max(20, yarı) korumasının altında); fazlası test dizininden kaldırılır.
    for (const k of (await list(path.join(root, 'objects'))).slice(15)) await rm(path.join(root, 'objects', k));
    for (const k of (await list(mirror)).slice(15)) await rm(path.join(mirror, k));
    const objs = await list(path.join(root, 'objects'));
    const mir = await list(mirror);
    for (const n of [objs.length, mir.length]) { expect(n).toBeGreaterThanOrEqual(10); expect(n).toBeLessThanOrEqual(15); }
    const old = (Date.now() - 30 * DAY) / 1000;             // hepsi adım 4 / 5b yaş eşiğinin üstünde
    for (const k of objs) await utimes(path.join(root, 'objects', k), old, old);
    for (const k of mir) await utimes(path.join(mirror, k), old, old);
    forceDown();
    psql(['-f', path.join(MIG, '0021_docs_store.sql')]);
    expect((await sql`select count(*)::int as n from docs.documents`)[0]!.n).toBe(0);
    const r = await run([], { DOCS_STORE: 'on' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('ALARM orphan_guard');
    expect(r.out).toContain('4 orphans: 0 dosya silindi');
    expect(await list(path.join(root, 'objects'))).toEqual(objs);
    expect(await list(mirror)).toEqual(mir);
  });

  it('§11: betik çıktısında display_name ve parent_id geçmez', () => {
    const all = outAll.join('\n');
    for (const d of Object.values(D)) {
      expect(all).not.toContain(d.name);
      expect(all).not.toContain(d.parentId);
    }
  });
});
