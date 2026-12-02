/**
 * SPEC-DOCS §12.8 bakım betiği — birim kısmı (DB'siz; tümü geçici dizinlerde).
 *   T-J-03 ara dosya + sahipsiz dosya, T-J-04 ayna (gerçek rsync; yoksa atlanır), T-J-05 dry-run fs,
 *   T-J-06 (a) bayrak kapalı → 0, DB yok (b) --init --key, T-J-07 uyarı eşikleri, §10.1 kilit, §10.2 adım 6/8.
 * PG kısmı (T-J-01/02/04/05/07 uçtan uca): docs-maint-pg.test.ts.
 * Kişisel veri yok: kimlikler rastgele UUID.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  acquireLock, checkIntegrity, defaultRsync, errTag, LockBusyError, MAINT, guardTrips, parseArgs, quotaWarnings, resolveMirror,
  runMaint, sweepOrphans, sweepScratch, syncMirror, writeLastMaint, type MaintDeps, type MaintSql, type RowIndex,
} from '../docs/maint.js';
import { storeEncrypted, writeCanaryFile } from '../docs/blobstore.js';
import { resetDocsFlagWarning } from '../docs/config.js';
import { kekFingerprint, verifyCanary } from '../docs/crypto.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const UID = process.getuid?.() ?? 0;
const hasRsync = spawnSync('rsync', ['--version'], { encoding: 'utf8' }).status === 0;

interface MFx { root: string; mirror: string; keyFile: string; k1: Buffer; k2: Buffer; env: Record<string, string>; dirs: string[] }

async function mkFx(): Promise<MFx> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-m-')));
  await chmod(root, 0o700);
  await mkdir(path.join(root, 'objects'), { mode: 0o700 });
  await mkdir(path.join(root, 'tmp'), { mode: 0o700 });
  const keyDir = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-mk-')));
  const mirror = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-mm-')));
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const keyFile = path.join(keyDir, 'keyring');
  await writeFile(keyFile, `1:${k1.toString('base64')}\n2:${k2.toString('base64')}\n`, { mode: 0o600 });
  await chmod(keyFile, 0o600);
  return {
    root, mirror, keyFile, k1, k2, dirs: [root, keyDir, mirror],
    env: { DOCS_DIR: root, DOCS_KEYRING_FILE: keyFile, DOCS_KEK_ID: '1', DOCS_MIRROR_DIR: mirror },
  };
}
const rmFx = async (fx: MFx) => { for (const d of fx.dirs) await rm(d, { recursive: true, force: true }); };

function cap() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, deps: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

/** objects/ (ya da ayna) altına sahte nesne yazar; mtime = şimdi − ageMs. */
async function putObj(base: string, ageMs: number, body = 'x'): Promise<string> {
  const hex = randomBytes(16).toString('hex');
  const key = `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.cyd`;
  return putKey(base, key, ageMs, body);
}
async function putKey(base: string, key: string, ageMs: number, body = 'x'): Promise<string> {
  const p = path.join(base, key);
  await mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, body, { mode: 0o600 });
  const t = (Date.now() - ageMs) / 1000;
  await utimes(p, t, t);
  return key;
}
async function aged(p: string, ageMs: number, body = 'x') {
  await writeFile(p, body);
  const t = (Date.now() - ageMs) / 1000;
  await utimes(p, t, t);
}

/** Her çağrıyı ECONNREFUSED ile reddeden sahte bağlantı (DB'siz uçtan uca adım yalıtımı). */
function deadSql(calls: string[]): MaintSql {
  const fail = () => Promise.reject(Object.assign(new Error('bağlanamadı /gizli/yol.pdf'), { code: 'ECONNREFUSED' }));
  const s: any = (strings: TemplateStringsArray) => { calls.push(strings.join('?').slice(0, 40)); return { then: (a: any, b: any) => fail().then(a, b) }; };
  s.begin = async () => { calls.push('begin'); return fail(); };
  s.end = async () => { calls.push('end'); };
  s.unsafe = fail;
  return s as MaintSql;
}

describe('§10.1 argümanlar', () => {
  it('kipler', () => {
    const u = randomUUID();
    expect(parseArgs([])).toEqual({ kind: 'nightly' });
    expect(parseArgs(['--dry-run'])).toEqual({ kind: 'dry' });
    expect(parseArgs(['--init', '--key', '1'])).toEqual({ kind: 'init', key: 1 });
    expect(parseArgs(['--key', '32767', '--init'])).toEqual({ kind: 'init', key: 32767 });
    expect(parseArgs(['--purge-user', u])).toEqual({ kind: 'purge-user', user: u, yes: false });
    expect(parseArgs(['--purge-user', u.toUpperCase(), '--yes'])).toEqual({ kind: 'purge-user', user: u, yes: true });
  });
  it.each([
    [['--init']], [['--init', '--key']], [['--init', '--key', '0']], [['--init', '--key', '32768']], [['--init', '--key', '01']],
    [['--init', '--key', '1x']], [['--key', '1']], [['--yes']], [['--dry-run', '--yes']], [['--purge-user']], [['--purge-user', 'abc']],
    [['--dry-run', '--init', '--key', '1']], [['--dry-run', '--purge-user', randomUUID()]], [['--dry-run', '--dry-run']],
    [['--delete']], [['--init', '--key', '1', '--yes']],
  ])('%j → hata, çıkış 2', async (argv) => {
    expect('error' in parseArgs(argv)).toBe(true);
    const c = cap();
    const connect = vi.fn();
    expect(await runMaint(argv, { env: { DOCS_STORE: 'on' }, connect, ...c.deps })).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(c.err.at(-1)).toMatch(/^kullanım:/);
  });
});

describe('T-J-06 (a) parametresiz + DOCS_STORE on değil → 0, DB yok, dosya sistemine dokunulmaz', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); resetDocsFlagWarning(); });
  afterEach(async () => { await rmFx(fx); vi.restoreAllMocks(); });

  it.each([[undefined], ['off'], [''], ['ON'], [' on'], ['yes']])('DOCS_STORE=%j', async (flag) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const old = path.join(fx.root, 'tmp', 'eski.part');
    await aged(old, 3 * HOUR);
    const c = cap();
    const connect = vi.fn();
    const env: Record<string, string | undefined> = { ...fx.env, DATABASE_URL: 'postgres://x@127.0.0.1:1/x', DOCS_STORE: flag };
    expect(await runMaint([], { env, connect, ...c.deps })).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(c.out).toEqual([]);
    expect(c.err).toEqual([]);
    expect(existsSync(old)).toBe(true);
    expect(await readdir(fx.root)).toEqual(expect.not.arrayContaining(['LAST_MAINT', 'maint.lock']));
    // Yalnız bilinmeyen değer tek uyarı (T-OFF-04 ile aynı satır); tanımsız/off sessiz.
    expect(warn).toHaveBeenCalledTimes(flag === undefined || flag === 'off' ? 0 : 1);
  });
});

describe('T-J-06 (b) / T-C-06 --init --key', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });
  const deps = (env: Record<string, string | undefined>, c: ReturnType<typeof cap>, connect = vi.fn()): MaintDeps =>
    ({ env, connect, expectedUid: UID, ...c.deps });

  it('DOCS_STORE yokken canary.1.cyd yazar, parmak izini basar, DB\'ye bağlanmaz; ikinci kez üzerine yazmaz', async () => {
    const c = cap();
    const connect = vi.fn();
    expect(await runMaint(['--init', '--key', '1'], deps(fx.env, c, connect))).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    const p = path.join(fx.root, 'canary.1.cyd');
    const buf = await readFile(p);
    expect(verifyCanary(1, fx.k1, buf)).toBe(true);
    expect((await stat(p)).mode & 0o777).toBe(0o600);
    expect(c.out.join('\n')).toContain(`parmak izi (sha256(KEK) ilk 8 hex): ${kekFingerprint(fx.k1)}`);
    expect(c.out.join('\n')).not.toContain(fx.k1.toString('base64'));

    const c2 = cap();
    expect(await runMaint(['--init', '--key', '1'], deps(fx.env, c2))).toBe(1);
    expect(c2.err.join('\n')).toContain('zaten var');
    expect((await readFile(p)).equals(buf)).toBe(true);
  });

  it('anahtar dönüşü: --key 2 aktif anahtarı değiştirmez; canary 2 yalnız kendi anahtarıyla çözülür', async () => {
    const c = cap();
    expect(await runMaint(['--init', '--key', '2'], deps(fx.env, c))).toBe(0);
    expect(c.out.join('\n')).toContain('DOCS_KEK_ID=1 (değişmedi)');
    const buf = await readFile(path.join(fx.root, 'canary.2.cyd'));
    expect(verifyCanary(2, fx.k2, buf)).toBe(true);
    expect(verifyCanary(2, fx.k1, buf)).toBe(false);
    expect(verifyCanary(1, fx.k2, buf)).toBe(false);
  });

  it('DOCS_KEK_ID tanımsızken de çalışır (kurulum sırası §13 adım 5)', async () => {
    const c = cap();
    const { DOCS_KEK_ID: _drop, ...env } = fx.env;
    expect(await runMaint(['--init', '--key', '1'], deps(env, c))).toBe(0);
    expect(c.out.join('\n')).toContain('DOCS_KEK_ID tanımsız');
  });

  it('anahtarlıkta olmayan id, geniş modlu anahtarlık, yanlış dizin izinleri → 1, canary yazılmaz', async () => {
    const c = cap();
    expect(await runMaint(['--init', '--key', '3'], deps(fx.env, c))).toBe(1);
    expect(c.err.join('\n')).toContain('anahtar 3 anahtarlıkta yok');

    await chmod(fx.keyFile, 0o644);
    expect(await runMaint(['--init', '--key', '1'], deps(fx.env, cap()))).toBe(1);
    await chmod(fx.keyFile, 0o600);

    await chmod(fx.root, 0o755);
    const c3 = cap();
    expect(await runMaint(['--init', '--key', '1'], deps(fx.env, c3))).toBe(1);
    expect(c3.err.join('\n')).toContain('DOCS_DIR mod 0700 değil (755)');
    await chmod(fx.root, 0o700);

    await rm(path.join(fx.root, 'tmp'), { recursive: true });
    const c4 = cap();
    expect(await runMaint(['--init', '--key', '1'], deps(fx.env, c4))).toBe(1);
    expect(c4.err.join('\n')).toContain('tmp/ yok');

    expect(existsSync(path.join(fx.root, 'canary.1.cyd'))).toBe(false);
    expect(existsSync(path.join(fx.root, 'canary.3.cyd'))).toBe(false);
  });

  it('yanlış sahip (expectedUid) ve yasak/göreli DOCS_DIR → 1', async () => {
    expect(await runMaint(['--init', '--key', '1'], { ...deps(fx.env, cap()), expectedUid: UID + 1 })).toBe(1);
    for (const dir of ['göreli/dizin', '/', '/var/www/storage/x']) {
      const c = cap();
      expect(await runMaint(['--init', '--key', '1'], deps({ ...fx.env, DOCS_DIR: dir }, c))).toBe(1);
    }
    expect(existsSync(path.join(fx.root, 'canary.1.cyd'))).toBe(false);
  });
});

describe('T-J-03 ara dosya ve sahipsiz dosya', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });

  it('tmp/ ve work/ içinde 1 saatten eski girdiler silinir; dry-run yalnız sayar', async () => {
    const tmp = path.join(fx.root, 'tmp');
    await aged(path.join(tmp, 'a.part'), HOUR + 5 * 60_000);
    await aged(path.join(tmp, 'b.part'), 10 * 60_000);
    // work/ yokken de çalışır
    expect(await sweepScratch(fx.root, { dry: true, nowMs: Date.now() })).toBe(1);
    await mkdir(path.join(fx.root, 'work', 'kum-1'), { recursive: true, mode: 0o700 });
    await aged(path.join(fx.root, 'work', 'kum-1', 'girdi'), 2 * HOUR);
    const t = (Date.now() - 2 * HOUR) / 1000;
    await utimes(path.join(fx.root, 'work', 'kum-1'), t, t);

    expect(await sweepScratch(fx.root, { dry: true, nowMs: Date.now() })).toBe(2);
    expect((await readdir(tmp)).sort()).toEqual(['a.part', 'b.part']);
    expect(await sweepScratch(fx.root, { dry: false, nowMs: Date.now() })).toBe(2);
    expect(await readdir(tmp)).toEqual(['b.part']);
    expect(await readdir(path.join(fx.root, 'work'))).toEqual([]);
  });

  it('satırsız ya da purge\'lü satırlı 24 saatten eski dosya silinir; genç, canlı, düzen dışı ve bağlantı kalır', async () => {
    const o = path.join(fx.root, 'objects');
    const live = await putObj(o, 3 * DAY);
    const noRowOld = await putObj(o, DAY + HOUR);
    const noRowYoung = await putObj(o, 23 * HOUR);
    const purgedOld = await putObj(o, 2 * DAY);
    const purgedYoung = await putObj(o, HOUR);
    await mkdir(path.join(o, 'zz'), { mode: 0o700 });
    await aged(path.join(o, 'zz', 'garip.cyd'), 9 * DAY);
    const outside = path.join(fx.mirror, 'disari');
    await aged(outside, 9 * DAY);
    const lhex = randomBytes(16).toString('hex');
    await mkdir(path.join(o, lhex.slice(0, 2), lhex.slice(2, 4)), { recursive: true });
    await symlink(outside, path.join(o, lhex.slice(0, 2), lhex.slice(2, 4), `${lhex}.cyd`));
    const rows: RowIndex = new Map([
      [live, { purged: false, prunable: false }],
      [purgedOld, { purged: true, prunable: false }],
      [purgedYoung, { purged: true, prunable: false }],
    ]);
    const exists = (k: string) => existsSync(path.join(o, k));

    expect(await sweepOrphans(fx.root, rows, { dry: true, nowMs: Date.now() })).toEqual({ removed: 2, guarded: false });
    expect([noRowOld, purgedOld].every(exists)).toBe(true);

    expect(await sweepOrphans(fx.root, rows, { dry: false, nowMs: Date.now() })).toEqual({ removed: 2, guarded: false });
    expect(exists(noRowOld)).toBe(false);
    expect(exists(purgedOld)).toBe(false);
    expect([live, noRowYoung, purgedYoung].every(exists)).toBe(true);
    expect(existsSync(path.join(o, 'zz', 'garip.cyd'))).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('ek koruma: satırsız aday ≥ dosyaların yarısı → satırsız dosya silinmez (guarded); purge\'lü satırın dosyası yine silinir', async () => {
    const o = path.join(fx.root, 'objects');
    const keys: string[] = [];
    for (let i = 0; i < 25; i++) keys.push(await putObj(o, 2 * DAY));
    const purged = await putObj(o, 2 * DAY);
    const r = await sweepOrphans(fx.root, new Map([[purged, { purged: true, prunable: false }]]), { dry: false, nowMs: Date.now() });
    expect(r).toEqual({ removed: 1, guarded: true });
    expect(keys.every((k) => existsSync(path.join(o, k)))).toBe(true);
    expect(existsSync(path.join(o, purged))).toBe(false);
  });

  it('Sürüm 3 REG-3: küçük depo (15 dosya) + boş satır özeti → hiçbiri silinmez (eski max(20, yarı) silerdi)', async () => {
    const o = path.join(fx.root, 'objects');
    const keys: string[] = [];
    for (let i = 0; i < 15; i++) keys.push(await putObj(o, 30 * DAY));
    expect(await sweepOrphans(fx.root, new Map(), { dry: false, nowMs: Date.now() })).toEqual({ removed: 0, guarded: true });
    expect(keys.every((k) => existsSync(path.join(o, k)))).toBe(true);
  });

  it('Sürüm 3 REG-3: boş satır özeti, adaylar azınlıkta (5 eski + 15 genç) → yine korunur', async () => {
    const o = path.join(fx.root, 'objects');
    const old: string[] = [];
    for (let i = 0; i < 5; i++) old.push(await putObj(o, 3 * DAY));
    for (let i = 0; i < 15; i++) await putObj(o, HOUR);
    expect(await sweepOrphans(fx.root, new Map(), { dry: false, nowMs: Date.now() })).toEqual({ removed: 0, guarded: true });
    expect(old.every((k) => existsSync(path.join(o, k)))).toBe(true);
  });

  it('Sürüm 3 REG-3: oran: 6 canlı + 5 sahipsiz silinir; 6 canlı + 6 sahipsiz korunur', async () => {
    const o = path.join(fx.root, 'objects');
    const live: string[] = [];
    for (let i = 0; i < 6; i++) live.push(await putObj(o, 3 * DAY));
    const rows: RowIndex = new Map(live.map((k) => [k, { purged: false, prunable: false }]));
    const orphans: string[] = [];
    for (let i = 0; i < 6; i++) orphans.push(await putObj(o, 3 * DAY));
    expect(guardTrips(5, 11, false)).toBe(false);
    expect(guardTrips(6, 12, false)).toBe(true);
    expect(guardTrips(0, 12, true)).toBe(false);
    expect(await sweepOrphans(fx.root, rows, { dry: true, nowMs: Date.now() })).toEqual({ removed: 0, guarded: true });
    await rm(path.join(o, orphans.pop()!));
    expect(await sweepOrphans(fx.root, rows, { dry: false, nowMs: Date.now() })).toEqual({ removed: 5, guarded: false });
    expect(live.every((k) => existsSync(path.join(o, k)))).toBe(true);
    expect(orphans.some((k) => existsSync(path.join(o, k)))).toBe(false);
  });
});

describe.skipIf(!hasRsync)('T-J-04 ayna (gerçek rsync)', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });

  it('liste DB\'den; --delete yok; satırsız genç dosya kopyalanmaz; purge+keep ve satırsız 8 günlük budanır', async () => {
    const o = path.join(fx.root, 'objects');
    const a = await putObj(o, 3 * DAY, 'AAAA');
    const b = await putObj(o, 2 * HOUR, 'BB');
    const deletedNotPurged = await putObj(o, 5 * DAY, 'DDD');
    const noRowYoung = await putObj(o, HOUR, 'yetim');
    const purgedRecent = await putObj(o, 9 * DAY, 'P');
    const liveMissing = 'ff/ee/ffee0000000000000000000000000000.cyd';
    // aynanın önceki hali
    const prunable = await putObj(fx.mirror, 30 * DAY, 'eski-purge');
    const keepPurged = await putKey(fx.mirror, purgedRecent, 9 * DAY, 'P');
    const noRow8 = await putObj(fx.mirror, 8 * DAY, 'sekiz');
    const noRow6 = await putObj(fx.mirror, 6 * DAY, 'alti');
    const rows: RowIndex = new Map([
      [a, { purged: false, prunable: false }],
      [b, { purged: false, prunable: false }],
      [deletedNotPurged, { purged: false, prunable: false }],
      [purgedRecent, { purged: true, prunable: false }],
      [prunable, { purged: true, prunable: true }],
      [liveMissing, { purged: false, prunable: false }],
    ]);
    const calls: string[][] = [];
    const rsync = async (args: string[]) => { calls.push(args); return defaultRsync(args); };

    const dry = await syncMirror(fx.root, fx.mirror, rows, { dry: true, nowMs: Date.now(), rsync });
    expect(dry).toMatchObject({ copied: 3, missing: 1, pruned: 2, guarded: false });
    expect(calls).toEqual([]);
    expect(existsSync(path.join(fx.mirror, prunable))).toBe(true);

    const r = await syncMirror(fx.root, fx.mirror, rows, { dry: false, nowMs: Date.now(), rsync });
    expect(r).toMatchObject({ copied: 3, missing: 1, pruned: 2, guarded: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 2)).toEqual(['-a', '--ignore-existing']);
    expect(calls[0]!.some((x) => x.startsWith('--delete'))).toBe(false);
    const m = (k: string) => path.join(fx.mirror, k);
    expect((await readFile(m(a))).toString()).toBe('AAAA');
    expect((await readFile(m(deletedNotPurged))).toString()).toBe('DDD');
    expect((await stat(m(a))).mode & 0o777).toBe(0o600);
    expect(Math.abs((await stat(m(a))).mtimeMs - (await stat(path.join(o, a))).mtimeMs)).toBeLessThan(1000);
    expect(existsSync(m(noRowYoung))).toBe(false);          // OPS-16: satırsız dosya aynaya gitmez
    expect(existsSync(m(prunable))).toBe(false);            // (a)
    expect(existsSync(m(noRow8))).toBe(false);              // (b)
    expect(existsSync(m(noRow6))).toBe(true);
    expect(existsSync(m(keepPurged))).toBe(true);
    expect(existsSync(path.join(fx.root, 'tmp')) && (await readdir(path.join(fx.root, 'tmp')))).toEqual([]);
    expect(r.bytes).toBe(4 + 2 + 3 + 1 + 4);

    // İkinci koşu: --ignore-existing; aynada değişen dosyanın üzerine yazılmaz; rsync çağrılmaz.
    await writeFile(m(a), 'DEGISTI');
    const r2 = await syncMirror(fx.root, fx.mirror, rows, { dry: false, nowMs: Date.now(), rsync });
    expect(r2).toMatchObject({ copied: 0, pruned: 0 });
    expect(calls).toHaveLength(1);
    expect((await readFile(m(a))).toString()).toBe('DEGISTI');
    // Satırı gitmiş (ama DB'de purge'lü olmayan) dosya: --delete olmadığı için kalır.
    await rm(path.join(o, b));
    const r3 = await syncMirror(fx.root, fx.mirror, new Map([...rows].filter(([k]) => k !== b)), { dry: false, nowMs: Date.now(), rsync });
    expect(r3.pruned).toBe(0);
    expect(existsSync(m(b))).toBe(true);
  });

  it('rsync hata kodu → hata; liste dosyası yine silinir', async () => {
    const o = path.join(fx.root, 'objects');
    const a = await putObj(o, DAY);
    await expect(syncMirror(fx.root, fx.mirror, new Map([[a, { purged: false, prunable: false }]]), { dry: false, nowMs: Date.now(), rsync: async () => 23 }))
      .rejects.toThrow('rsync çıkış 23');
    expect(await readdir(path.join(fx.root, 'tmp'))).toEqual([]);
  });

  it('ek koruma: aynada satırsız 7 günden eski aday ≥ yarı → budanmaz', async () => {
    const keys: string[] = [];
    for (let i = 0; i < 21; i++) keys.push(await putObj(fx.mirror, 30 * DAY));
    const r = await syncMirror(fx.root, fx.mirror, new Map(), { dry: false, nowMs: Date.now(), rsync: defaultRsync });
    expect(r).toMatchObject({ pruned: 0, guarded: true });
    expect(keys.every((k) => existsSync(path.join(fx.mirror, k)))).toBe(true);
  });

  it('Sürüm 3 REG-3: 15 dosyalık ayna + boş satır özeti → budanmaz (rsync -a eski mtime\'ı korusa da)', async () => {
    const keys: string[] = [];
    for (let i = 0; i < 15; i++) keys.push(await putObj(fx.mirror, 30 * DAY));
    const r = await syncMirror(fx.root, fx.mirror, new Map(), { dry: false, nowMs: Date.now(), rsync: defaultRsync });
    expect(r).toMatchObject({ pruned: 0, guarded: true, noRowSkipped: false });
    expect(keys.every((k) => existsSync(path.join(fx.mirror, k)))).toBe(true);
  });

  it('Sürüm 3 REG-3: adım 4 korumaya takıldıysa (skipNoRowPrune) satırsız budama atlanır; purge+keep budaması sürer', async () => {
    const o = path.join(fx.root, 'objects');
    const live: string[] = [];
    for (let i = 0; i < 4; i++) live.push(await putObj(o, 3 * DAY));
    const noRow = await putObj(fx.mirror, 30 * DAY, 'yetim');
    const prunable = await putObj(fx.mirror, 30 * DAY, 'eski-purge');
    const rows = new Map<string, { purged: boolean; prunable: boolean }>(live.map((k) => [k, { purged: false, prunable: false }]));
    rows.set(prunable, { purged: true, prunable: true });
    const r = await syncMirror(fx.root, fx.mirror, rows, { dry: false, nowMs: Date.now(), rsync: defaultRsync, skipNoRowPrune: true });
    expect(r).toMatchObject({ copied: 4, pruned: 1, guarded: false, noRowSkipped: true });
    expect(existsSync(path.join(fx.mirror, noRow))).toBe(true);
    expect(existsSync(path.join(fx.mirror, prunable))).toBe(false);
    const r2 = await syncMirror(fx.root, fx.mirror, rows, { dry: false, nowMs: Date.now(), rsync: defaultRsync });
    expect(r2).toMatchObject({ pruned: 1, guarded: false, noRowSkipped: false });
    expect(existsSync(path.join(fx.mirror, noRow))).toBe(false);
  });

  it('ayna dizini: göreli, yok, DOCS_DIR ile iç içe → hata', async () => {
    await expect(resolveMirror('ayna', fx.root)).rejects.toThrow('göreli');
    await expect(resolveMirror(path.join(fx.mirror, 'yok'), fx.root)).rejects.toThrow('yok');
    await expect(resolveMirror(path.join(fx.root, 'objects'), fx.root)).rejects.toThrow('yasak');
    await expect(resolveMirror(path.dirname(fx.root), fx.root)).rejects.toThrow('yasak');
    expect(await resolveMirror(fx.mirror, fx.root)).toBe(fx.mirror);
  });
});

describe('§10.2 adım 6 bütünlük', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });

  it('sağlam belge + canary geçer; tek bit, eksik canary, başka anahtarla canary → ALARM', async () => {
    const keyring = { keys: new Map([[1, fx.k1], [2, fx.k2]]), activeId: 1 };
    await writeCanaryFile(fx.root, 1, fx.k1);
    await writeCanaryFile(fx.root, 2, fx.k2);
    const id1 = randomUUID();
    const id2 = randomUUID();
    const s1 = await storeEncrypted(fx.root, keyring, id1, 'application/pdf', Buffer.from('%PDF-1.4 bir'));
    const s2 = await storeEncrypted(fx.root, keyring, id2, 'image/png', Buffer.from('iki'));
    const row = (id: string, mime: string, s: typeof s1) => ({ id, mime, storage_key: s.storageKey, key_id: s.keyId, wrapped_dek: s.wrappedDek, content_mac: s.contentMac });
    const sample = [row(id1, 'application/pdf', s1), row(id2, 'image/png', s2)];
    expect(await checkIntegrity(fx.root, keyring, sample)).toEqual({ checked: 2, badDocs: [], badCanaries: [] });

    const p2 = path.join(fx.root, 'objects', s2.storageKey);
    const b = await readFile(p2);
    b[b.length - 20]! ^= 0x01;
    await writeFile(p2, b);
    await rm(path.join(fx.root, 'canary.2.cyd'));
    expect(await checkIntegrity(fx.root, keyring, sample)).toEqual({ checked: 2, badDocs: [id2], badCanaries: [2] });

    await writeCanaryFile(fx.root, 2, fx.k1);   // yanlış anahtarla yazılmış canary
    expect((await checkIntegrity(fx.root, keyring, [])).badCanaries).toEqual([2]);
  });
});

describe('§10.2 adım 8 durum, kilit, hata etiketi', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });

  it('T-J-07 eşikleri: canlı + parent_gone ≥ %70 tavan → total; çöp > tavan → trash', () => {
    const MiB = 1024 * 1024;
    const cfg = { maxTotalMb: 100, maxTrashMb: 10 };
    expect(quotaWarnings({ liveB: 60 * MiB, goneB: 10 * MiB - 1, trashB: 10 * MiB }, cfg)).toEqual({ total: false, trash: false });
    expect(quotaWarnings({ liveB: 60 * MiB, goneB: 10 * MiB, trashB: 10 * MiB + 1 }, cfg)).toEqual({ total: true, trash: true });
    expect(quotaWarnings({ liveB: 0, goneB: 70 * MiB, trashB: 0 }, cfg).total).toBe(true);   // parent_gone tavana sayılır
    expect(quotaWarnings({ liveB: 0, goneB: 0, trashB: 999 * MiB }, cfg).total).toBe(false);  // çöp tavana sayılmaz
  });

  it('LAST_MAINT atomik, 0644, JSON; tmp/ artığı yok', async () => {
    const lm = { at: new Date().toISOString(), ok: true, errors: 0, count: 1, bytes: 2, trash: 0, user_trash_max: 0, parent_gone: 0, parent_changed: 0, purged: 0, stray: 0, mirror_bytes: 2, free_mb: 5 };
    await writeLastMaint(fx.root, lm);
    await writeLastMaint(fx.root, { ...lm, count: 3 });
    const p = path.join(fx.root, 'LAST_MAINT');
    expect(JSON.parse(await readFile(p, 'utf8'))).toEqual({ ...lm, count: 3 });
    expect((await stat(p)).mode & 0o777).toBe(0o644);
    expect(await readdir(path.join(fx.root, 'tmp'))).toEqual([]);
  });

  it('kilit: ikinci alan LockBusy; sahibi ölmüşse devralınır; bırakınca dosya gider', async () => {
    const l1 = await acquireLock(fx.root, () => true);
    await expect(acquireLock(fx.root, () => true)).rejects.toBeInstanceOf(LockBusyError);
    await l1.release();
    expect(existsSync(path.join(fx.root, 'maint.lock'))).toBe(false);
    await writeFile(path.join(fx.root, 'maint.lock'), '999999999\n');
    const l2 = await acquireLock(fx.root, () => false);
    expect((await readFile(path.join(fx.root, 'maint.lock'), 'utf8')).trim()).toBe(String(process.pid));
    await l2.release();
  });

  it('hata etiketi yalnız kod: SQL/dosya ayrıntısı sızmaz', () => {
    expect(errTag(Object.assign(new Error('violates check constraint: "gizli ad.pdf"'), { code: '23514', detail: 'Failing row contains (x)' }))).toBe('23514');
    expect(errTag(Object.assign(new Error("ENOENT: '/var/lib/x'"), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errTag(new TypeError('a/b/c gizli'))).toBe('TypeError');
    expect(errTag('düz metin')).toBe('Error');
  });
});

describe('uçtan uca DB\'siz: her adım ayrı try; dry-run hiçbir şey yazmaz (T-J-05 fs kısmı)', () => {
  let fx: MFx;
  beforeEach(async () => { fx = await mkFx(); });
  afterEach(async () => { await rmFx(fx); });

  it('gece işi DB yokken: fs adımları çalışır, DB adımları hata sayılır, LAST_MAINT ok=false yazılır, kilit bırakılır, çıkış 1', async () => {
    await aged(path.join(fx.root, 'tmp', 'eski.part'), 2 * HOUR);
    const c = cap();
    const calls: string[] = [];
    const connect = vi.fn((_u: string, _ro: boolean) => deadSql(calls));
    const code = await runMaint([], { env: { ...fx.env, DOCS_STORE: 'on', DATABASE_URL: 'postgres://x@127.0.0.1:1/x' }, connect, expectedUid: UID, ...c.deps });
    expect(code).toBe(1);
    expect(connect).toHaveBeenCalledTimes(1);           // tek bağlantı
    expect(connect.mock.calls[0]![1]).toBe(false);
    expect(calls.at(-1)).toBe('end');
    expect(await readdir(path.join(fx.root, 'tmp'))).toEqual([]);
    const lm = JSON.parse(await readFile(path.join(fx.root, 'LAST_MAINT'), 'utf8'));
    expect(lm).toMatchObject({ ok: false, count: null, purged: null, mirror_bytes: null });
    expect(lm.errors).toBeGreaterThanOrEqual(6);
    expect(typeof lm.free_mb).toBe('number');
    expect(Object.keys(lm).sort()).toEqual(['at', 'bytes', 'count', 'errors', 'free_mb', 'mirror_bytes', 'ok', 'parent_changed', 'parent_gone', 'purged', 'stray', 'trash', 'user_trash_max'].sort());
    expect(existsSync(path.join(fx.root, 'maint.lock'))).toBe(false);
    const errs = c.err.join('\n');
    for (const s of ['parent_gone', 'purge', 'orphans', 'mirror', 'integrity', 'access_log', 'status']) expect(errs).toContain(`HATA ${s}: ECONNREFUSED`);
    expect(errs).not.toContain('gizli');
  });

  it('kilit doluysa gece işi 1 ile çıkar, hiçbir adım çalışmaz', async () => {
    const l = await acquireLock(fx.root, () => true);
    const c = cap();
    const connect = vi.fn();
    expect(await runMaint([], { env: { ...fx.env, DOCS_STORE: 'on', DATABASE_URL: 'postgres://x@127.0.0.1:1/x' }, connect, isAlive: () => true, expectedUid: UID, ...c.deps })).toBe(1);
    expect(connect).not.toHaveBeenCalled();
    expect(c.err.join('\n')).toContain('kilit dolu');
    await l.release();
  });

  it('--dry-run (bayrak gerekmez): salt okuma bağlantı; tmp/ayna/LAST_MAINT/kilit değişmez', async () => {
    const old = path.join(fx.root, 'tmp', 'eski.part');
    await aged(old, 2 * HOUR);
    await putObj(fx.mirror, 30 * DAY);
    const before = JSON.stringify([await readdir(fx.root), await readdir(path.join(fx.root, 'tmp')), await readdir(fx.mirror)]);
    const c = cap();
    const calls: string[] = [];
    const connect = vi.fn((_u: string, _ro: boolean) => deadSql(calls));
    await runMaint(['--dry-run'], { env: { ...fx.env, DATABASE_URL: 'postgres://x@127.0.0.1:1/x' }, connect, expectedUid: UID, ...c.deps });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls[0]![1]).toBe(true);
    expect(calls).not.toContain('begin');
    expect(JSON.stringify([await readdir(fx.root), await readdir(path.join(fx.root, 'tmp')), await readdir(fx.mirror)])).toBe(before);
    expect(c.out.join('\n')).toContain('1 tmp: 1 ara girdi silinecek');
    expect(c.out.join('\n')).toContain('LAST_MAINT (yazılmadı)');
  });

  it('--purge-user: bayrak gerekmez; --yes yoksa salt okuma ve kilit yok; DATABASE_URL yoksa 1', async () => {
    const u = randomUUID();
    const calls: string[] = [];
    const fake: any = (strings: TemplateStringsArray) => { calls.push(strings.join('?')); return Promise.resolve([]); };
    fake.begin = async () => { calls.push('begin'); return []; };
    fake.end = async () => {};
    const connect = vi.fn(() => fake as MaintSql);
    const c = cap();
    expect(await runMaint(['--purge-user', u], { env: { ...fx.env, DATABASE_URL: 'postgres://x@127.0.0.1:1/x' }, connect, ...c.deps })).toBe(0);
    expect(connect).toHaveBeenCalledWith('postgres://x@127.0.0.1:1/x', true);
    expect(calls).not.toContain('begin');
    expect(c.out.join('\n')).toContain(`${u}: 0 belge, 0 bayt`);
    expect(existsSync(path.join(fx.root, 'maint.lock'))).toBe(false);
    expect(await runMaint(['--purge-user', u, '--yes'], { env: fx.env, connect: vi.fn(), ...cap().deps })).toBe(1);
  });
});
