/**
 * Belge deposu bakım betiği (SPEC-DOCS §10). AYRI SÜREÇ: server.ts bu dosyayı HİÇ import etmez.
 *
 *   node --import tsx src/docs/maint.ts                      gece işi (yalnız DOCS_STORE=on iken)
 *   node --import tsx src/docs/maint.ts --dry-run            hiçbir şey değiştirmez; ne yapacağını yazar
 *   node --import tsx src/docs/maint.ts --init --key <id>    canary.<id>.cyd yazar, parmak izini basar (DB yok)
 *   node --import tsx src/docs/maint.ts --purge-user <uuid> [--yes]
 *                                                            kullanıcının sildiği belgeleri listeler / kripto-siler
 *
 * Bayrak (OPS-1): yalnız parametresiz gece işi `DOCS_STORE=on` ister; değilse DB'ye bağlanmadan,
 * dosya sistemine dokunmadan 0 ile çıkar. `--init`, `--dry-run`, `--purge-user` bayraktan muaftır.
 *
 * Kilit: cron satırı `flock -n /run/constantine-docs-maint.lock` ile sarar (§10.1). Elle çalıştırmalar
 * (`--purge-user --yes` ile gece işinin çakışması) için ayrıca `<DOCS_DIR>/maint.lock` (O_EXCL, pid;
 * sahibi ölmüşse devralınır). `--dry-run` ve `--init` kilit almaz (dry-run hiçbir şey yazmaz).
 *
 * Gece adımları (§10.2), her biri ayrı try; hata sayılır, sonraki adım yine çalışır; tek DB bağlantısı:
 *   dirs        DOCS_DIR, objects/, tmp/ sahibi + mod 0700 (hazırlık §2.3 adım 1 ile aynı ölçü)
 *   1 tmp       tmp/ ve work/ içinde 1 saatten eski girdiler silinir
 *   2 parent_gone  üst kaydı gitmiş (ya da giderde geri alınmamış deleted_records izi olan), 1 günden
 *               eski canlı belge → deleted_at=now(), delete_reason='parent_gone' (+ access_log delete)
 *   3 purge     §10.3 saklama kuralı → wrapped_dek=NULL, purged_at=now() COMMIT → unlink → access_log purge
 *   4 orphans   objects/ altında satırı olmayan ya da satırı purge edilmiş, 24 saatten eski dosyalar
 *   5 mirror    liste DB'den (purged_at is null) → rsync -a --ignore-existing --files-from (--delete YOK);
 *               budama: purge + DOCS_MIRROR_KEEP_DAYS geçmiş satırın dosyası, satırsız + 7 günden eski dosya
 *   6 integrity rastgele 20 belge çözülür (GCM + MAC) + her anahtarın canary'si; hata → ALARM
 *   7 access_log  365 günden eski denetim satırları silinir
 *   8 status    LAST_MAINT (JSON, kişisel veri yok) + total_warn / trash_warn
 *
 * EK KORUMA (şartnamede yok, yalnız daraltır): satırsız dosya silme (adım 4) ve aynada satırsız dosya
 * budaması (adım 5b), aday varken satır özeti boşsa ya da aday sayısı dosyaların en az yarısıysa HİÇ
 * silmez ve ALARM yazar. [Sürüm 3, REG-3] Alt sınır yok (eski `max(20, yarı)` küçük depoyu korumuyordu);
 * adım 4 korumaya takılırsa aynı koşuda adım 5b de atlanır. Amaç: yanlış DB'ye bağlanma ya da 0021
 * down/up sonrası boş tablo yüzünden tüm deponun/aynanın silinmemesi.
 *
 * LAST_MAINT alanları: at (ISO), ok, errors (hata sayısı), count/bytes (canlı), trash (tüm çöp baytı,
 * parent_gone hariç), user_trash_max (kullanıcı başına en büyük çöp baytı), parent_gone (bu koşuda
 * işaretlenen), parent_changed (canlı belgelerden parmak izi tutmayan, gösterge), purged (bu koşuda
 * kripto-silinen), stray (bu koşuda silinen sahipsiz dosya), mirror_bytes, free_mb.
 *
 * Çıktı: `[docs-maint] …` satırları (cron → /var/log/constantine-docs-maint.log). Dosya adı
 * (display_name), parent_id, IP, gövde, SQL hata ayrıntısı yazılmaz; hata yalnız kodu ile yazılır.
 */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants as FS } from 'node:fs';
import { chmod, lstat, open, readdir, readFile, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { canaryPath, freeMb, loadDecrypted, unlinkObject, writeCanaryFile } from './blobstore.js';
import { ConfigError, docsFlagOn, parseDocsConfig, type DocsConfig } from './config.js';
import { IntegrityError, kekFingerprint, verifyCanary } from './crypto.js';
import { KeyringError, parseKeyId, readKeyring, type Keyring } from './keyring.js';
import { formatDocsEvent } from './log.js';

type Env = Record<string, string | undefined>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MaintSql = postgres.Sql<any>;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

/** Kod içi sabitler (§10.2). */
export const MAINT = {
  scratchMaxAgeMs: HOUR,            // adım 1
  orphanMinAgeMs: DAY,              // adım 4
  mirrorNoRowMinAgeMs: 7 * DAY,     // adım 5b
  integritySample: 20,              // adım 6
  accessLogKeepDays: 365,           // adım 7 (S11)
  totalWarnFraction: 0.7,           // adım 8 (SEC-5)
  guardFraction: 0.5,               // ek koruma (REG-3: alt sınır yok)
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX2_RE = /^[0-9a-f]{2}$/;
const OBJ_NAME_RE = /^[0-9a-f]{32}\.cyd$/;
const P = '[docs-maint]';

// ─────────────────────────────────────────────────────────────────────────────
// Argümanlar
// ─────────────────────────────────────────────────────────────────────────────

export type MaintMode =
  | { kind: 'nightly' }
  | { kind: 'dry' }
  | { kind: 'init'; key: number }
  | { kind: 'purge-user'; user: string; yes: boolean };

export const USAGE =
  'kullanım: maint.ts [--dry-run | --init --key <id> | --purge-user <uuid> [--yes]]';

export function parseArgs(argv: readonly string[]): MaintMode | { error: string } {
  let dry = false; let init = false; let yes = false;
  let key: string | undefined; let user: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const seen = (v: boolean) => { if (v) throw new Error(`${a} iki kez`); };
    try {
      if (a === '--dry-run') { seen(dry); dry = true; }
      else if (a === '--init') { seen(init); init = true; }
      else if (a === '--yes') { seen(yes); yes = true; }
      else if (a === '--key') { seen(key !== undefined); key = argv[++i]; if (key === undefined) return { error: '--key değer ister' }; }
      else if (a === '--purge-user') { seen(user !== undefined); user = argv[++i]; if (user === undefined) return { error: '--purge-user değer ister' }; }
      else return { error: `bilinmeyen argüman: ${a.slice(0, 40)}` };
    } catch (e) {
      return { error: (e as Error).message.slice(0, 60) };
    }
  }
  const modes = [dry, init, user !== undefined].filter(Boolean).length;
  if (modes > 1) return { error: '--dry-run, --init ve --purge-user birlikte kullanılamaz' };
  if (init) {
    if (key === undefined) return { error: '--init için --key <id> zorunlu' };
    const id = parseKeyId(key);
    if (id === null || id !== Number(key)) return { error: '--key 1–32767 arası tamsayı olmalı' };
    if (yes) return { error: '--yes yalnız --purge-user ile' };
    return { kind: 'init', key: id };
  }
  if (key !== undefined) return { error: '--key yalnız --init ile' };
  if (user !== undefined) {
    if (!UUID_RE.test(user)) return { error: '--purge-user UUID ister' };
    return { kind: 'purge-user', user: user.toLowerCase(), yes };
  }
  if (yes) return { error: '--yes yalnız --purge-user ile' };
  return dry ? { kind: 'dry' } : { kind: 'nightly' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Bağımlılıklar
// ─────────────────────────────────────────────────────────────────────────────

/** rsync çağrısı (argümanlar) → çıkış kodu. */
export type RsyncFn = (args: string[]) => Promise<number>;

export interface MaintDeps {
  env: Env;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** DB bağlantısı kurar (tek bağlantı). readOnly → oturum default_transaction_read_only. */
  connect?: (url: string, readOnly: boolean) => MaintSql;
  /** Dizin/anahtarlık sahibi (üretimde root = 0). */
  expectedUid?: number;
  /** Dosya yaşları için saat (ms). DB tarafı now() kullanır. */
  now?: () => number;
  rsync?: RsyncFn;
  isAlive?: (pid: number) => boolean;
}

export function defaultConnect(url: string, readOnly: boolean): MaintSql {
  return postgres(url, {
    max: 1,
    idle_timeout: 5,
    connect_timeout: 10,
    prepare: false,
    onnotice: () => {},
    connection: {
      application_name: 'docs-maint',
      lock_timeout: 5_000,
      statement_timeout: 120_000,
      ...(readOnly ? { default_transaction_read_only: true } : {}),
    },
  });
}

export const defaultRsync: RsyncFn = (args) => new Promise((resolve, reject) => {
  const p = spawn('rsync', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  p.stderr?.resume();
  p.on('error', reject);
  p.on('close', (code) => resolve(code ?? 1));
});

function defaultIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Hata kısa etiketi: kod varsa yalnız kod (SQL ayrıntısı/değer sızmasın). */
export function errTag(e: unknown): string {
  const x = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (x && typeof x.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(x.code)) return x.code;
  if (x instanceof MaintError) return x.message;
  if (x && typeof x.name === 'string' && /^[A-Za-z]{1,40}$/.test(x.name)) return x.name;
  return 'Error';
}

/** Bu modülün sabit metinli hatası (mesajı log'a yazılabilir). */
export class MaintError extends Error {
  constructor(msg: string) { super(msg); this.name = 'MaintError'; }
}

// ─────────────────────────────────────────────────────────────────────────────
// Dizinler, kilit
// ─────────────────────────────────────────────────────────────────────────────

function underVarWww(p: string): boolean { return p === '/var/www' || p.startsWith('/var/www/'); }

/** DOCS_DIR'i doğrular ve realpath'ini döner (§2.3 adım 1'in konum kısmı). */
export async function resolveRoot(dir: string): Promise<string> {
  if (!path.isAbsolute(dir)) throw new MaintError('DOCS_DIR göreli');
  const lex = path.resolve(dir);
  if (lex === '/' || underVarWww(lex)) throw new MaintError('DOCS_DIR yasak konum');
  let root: string;
  try { root = await realpath(lex); } catch { throw new MaintError('DOCS_DIR yok'); }
  if (root === '/' || underVarWww(root)) throw new MaintError('DOCS_DIR yasak konum');
  return root;
}

/** root, objects/, tmp/: dizin, sahibi uid, mod 0700. Sorunları döner (boş = tamam). */
export async function checkDirs(root: string, uid: number): Promise<string[]> {
  const probs: string[] = [];
  for (const [label, p] of [['DOCS_DIR', root], ['objects/', path.join(root, 'objects')], ['tmp/', path.join(root, 'tmp')]] as const) {
    let st;
    try { st = await lstat(p); } catch { probs.push(`${label} yok`); continue; }
    if (!st.isDirectory()) { probs.push(`${label} dizin değil`); continue; }
    if (st.uid !== uid) probs.push(`${label} sahibi yanlış`);
    if ((st.mode & 0o777) !== 0o700) probs.push(`${label} mod 0700 değil (${(st.mode & 0o777).toString(8)})`);
  }
  return probs;
}

export class LockBusyError extends MaintError {
  constructor() { super('kilit dolu: başka bir bakım çalışıyor'); }
}

export interface MaintLock { release(): Promise<void> }

/** `<root>/maint.lock` (O_EXCL, pid). Sahibi yaşamıyorsa devralınır. */
export async function acquireLock(root: string, isAlive: (pid: number) => boolean = defaultIsAlive): Promise<MaintLock> {
  const p = path.join(root, 'maint.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const h = await open(p, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
      try { await h.writeFile(`${process.pid}\n`); } finally { await h.close(); }
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          await unlink(p).catch(() => {});
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let pid = NaN;
      try { pid = Number.parseInt((await readFile(p, 'utf8')).trim(), 10); } catch { /* yarışta silinmiş olabilir */ }
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) throw new LockBusyError();
      await unlink(p).catch(() => {});
    }
  }
  throw new LockBusyError();
}

// ─────────────────────────────────────────────────────────────────────────────
// Adım 1: ara dosya süpürme
// ─────────────────────────────────────────────────────────────────────────────

/** tmp/ ve work/ içinde `maxAgeMs`'ten eski girdiler (dosya ya da dizin) silinir. */
export async function sweepScratch(root: string, o: { dry: boolean; nowMs: number; maxAgeMs?: number }): Promise<number> {
  const maxAge = o.maxAgeMs ?? MAINT.scratchMaxAgeMs;
  let n = 0;
  for (const sub of ['tmp', 'work']) {
    const dir = path.join(root, sub);
    let ents: string[];
    try { ents = await readdir(dir); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && sub === 'work') continue;
      throw e;
    }
    for (const name of ents) {
      const p = path.join(dir, name);
      let st;
      try { st = await lstat(p); } catch { continue; }
      if (o.nowMs - st.mtimeMs <= maxAge) continue;
      n++;
      if (o.dry) continue;
      if (st.isDirectory()) await rm(p, { recursive: true, force: true });
      else await unlink(p).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    }
  }
  return n;
}

// ─────────────────────────────────────────────────────────────────────────────
// Nesne ağacı (objects/ ve ayna aynı düzen: <ab>/<cd>/<32hex>.cyd)
// ─────────────────────────────────────────────────────────────────────────────

export interface TreeFile { key: string; abs: string; mtimeMs: number; size: number }

/** `<base>/<ab>/<cd>/<32hex>.cyd` dosyaları. Bağlantılar ve düzen dışı adlar atlanır (silinmez). */
export async function listTree(base: string): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const dirs = async (p: string) => (await readdir(p, { withFileTypes: true })).filter((e) => e.isDirectory() && HEX2_RE.test(e.name)).map((e) => e.name);
  for (const ab of await dirs(base)) {
    for (const cd of await dirs(path.join(base, ab))) {
      const d = path.join(base, ab, cd);
      for (const e of await readdir(d, { withFileTypes: true })) {
        if (!e.isFile() || !OBJ_NAME_RE.test(e.name) || !e.name.startsWith(ab + cd)) continue;
        const abs = path.join(d, e.name);
        let st;
        try { st = await lstat(abs); } catch { continue; }
        if (!st.isFile()) continue;
        out.push({ key: `${ab}/${cd}/${e.name}`, abs, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  }
  return out;
}

/** DB satır özeti: storage_key → { purged, prunable (purge + DOCS_MIRROR_KEEP_DAYS geçmiş) }. */
export type RowIndex = ReadonlyMap<string, { purged: boolean; prunable: boolean }>;

export class GuardError extends MaintError {
  constructor(what: string) { super(`ALARM ${what}_guard: satırsız aday çok, silinmedi`); }
}

/**
 * Ek koruma (REG-3): satırsız aday varken satır özeti boşsa ya da adaylar dosyaların en az yarısıysa
 * tetiklenir. Oran tabanlı, alt sınır yok: 15 dosyalık depo da korunur.
 */
export function guardTrips(candidates: number, total: number, rowsEmpty: boolean): boolean {
  if (candidates <= 0) return false;
  return rowsEmpty || candidates >= Math.ceil(total * MAINT.guardFraction);
}

// ─────────────────────────────────────────────────────────────────────────────
// Adım 4: sahipsiz dosya
// ─────────────────────────────────────────────────────────────────────────────

/**
 * objects/ altında satırı olmayan ya da satırı purge edilmiş, `orphanMinAgeMs`'ten eski dosyalar
 * silinir. Satırsız aday sayısı korumayı aşarsa hiçbir satırsız dosya silinmez (GuardError);
 * purge'lü satırın dosyası yine silinir (DEK yok, okunamaz).
 */
export async function sweepOrphans(root: string, rows: RowIndex, o: { dry: boolean; nowMs: number }): Promise<{ removed: number; guarded: boolean }> {
  const files = await listTree(path.join(root, 'objects'));
  const old = files.filter((f) => o.nowMs - f.mtimeMs > MAINT.orphanMinAgeMs);
  const noRow = old.filter((f) => !rows.has(f.key));
  const purged = old.filter((f) => rows.get(f.key)?.purged === true);
  const guarded = guardTrips(noRow.length, files.length, rows.size === 0);
  const victims = guarded ? purged : [...noRow, ...purged];
  if (!o.dry) for (const f of victims) await unlink(f.abs).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  return { removed: victims.length, guarded };
}

// ─────────────────────────────────────────────────────────────────────────────
// Adım 5: ayna
// ─────────────────────────────────────────────────────────────────────────────

/** Ayna dizini: mutlak, var, DOCS_DIR ile iç içe değil, /var/www altında değil. */
export async function resolveMirror(mirrorDir: string, root: string): Promise<string> {
  if (!path.isAbsolute(mirrorDir)) throw new MaintError('DOCS_MIRROR_DIR göreli');
  let m: string;
  try { m = await realpath(mirrorDir); } catch { throw new MaintError('DOCS_MIRROR_DIR yok'); }
  const st = await lstat(m);
  if (!st.isDirectory()) throw new MaintError('DOCS_MIRROR_DIR dizin değil');
  const inside = (a: string, b: string) => a === b || a.startsWith(b + path.sep);
  if (m === '/' || underVarWww(m) || inside(m, root) || inside(root, m)) throw new MaintError('DOCS_MIRROR_DIR yasak konum');
  return m;
}

export interface MirrorResult {
  copied: number; missing: number; missingKeys: string[]; pruned: number; bytes: number; guarded: boolean;
  /** REG-3: adım 4 korumaya takıldığı için satırsız budama (5b) bu koşuda atlandı. */
  noRowSkipped: boolean;
}

/**
 * §10.2 adım 5 (OPS-16): kopyalanacak liste YALNIZ DB'den (purge edilmemiş satırların anahtarları);
 * satırsız dosya aynaya hiç gitmez. `rsync -a --ignore-existing --files-from` (--delete yok).
 * Budama: (a) satırı purge + keepDays geçmiş dosya, (b) satırı hiç olmayan ve 7 günden eski dosya.
 * DB'de olup objects/'te olmayan canlı dosya → `missing` (çağıran ALARM sayar).
 */
export async function syncMirror(
  root: string, mirror: string, rows: RowIndex,
  o: { dry: boolean; nowMs: number; rsync: RsyncFn; skipNoRowPrune?: boolean },
): Promise<MirrorResult> {
  const objects = path.join(root, 'objects');
  const present = new Set((await listTree(objects)).map((f) => f.key));
  const liveKeys = [...rows.entries()].filter(([, r]) => !r.purged).map(([k]) => k).sort();
  const toCopy = liveKeys.filter((k) => present.has(k));
  const missingKeys = liveKeys.filter((k) => !present.has(k));
  const missing = missingKeys.length;

  let before = await listTree(mirror);
  const inMirror = new Set(before.map((f) => f.key));
  const copied = toCopy.filter((k) => !inMirror.has(k)).length;

  if (!o.dry && copied > 0) {
    const list = path.join(root, 'tmp', `mirror-${randomBytes(8).toString('hex')}.list`);
    const h = await open(list, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
    try {
      try { await h.writeFile(toCopy.join('\n') + '\n'); } finally { await h.close(); }
      const code = await o.rsync(['-a', '--ignore-existing', `--files-from=${list}`, objects + path.sep, mirror + path.sep]);
      if (code !== 0) throw new MaintError(`rsync çıkış ${code}`);
    } finally {
      await unlink(list).catch(() => {});
    }
    before = await listTree(mirror);
  }

  const prunePurged = before.filter((f) => rows.get(f.key)?.prunable === true);
  const noRow = before.filter((f) => !rows.has(f.key) && o.nowMs - f.mtimeMs > MAINT.mirrorNoRowMinAgeMs);
  const noRowSkipped = o.skipNoRowPrune === true && noRow.length > 0;
  const guarded = !o.skipNoRowPrune && guardTrips(noRow.length, before.length, rows.size === 0);
  const victims = guarded || o.skipNoRowPrune ? prunePurged : [...prunePurged, ...noRow];
  if (!o.dry) for (const f of victims) await unlink(f.abs).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
  const gone = new Set(victims.map((f) => f.key));
  const bytes = before.reduce((s, f) => s + (gone.has(f.key) ? 0 : f.size), 0);
  return { copied, missing, missingKeys, pruned: victims.length, bytes, guarded, noRowSkipped };
}

// ─────────────────────────────────────────────────────────────────────────────
// Adım 6: bütünlük
// ─────────────────────────────────────────────────────────────────────────────

export interface SampleRow {
  id: string; mime: string; storage_key: string; key_id: number;
  wrapped_dek: Uint8Array | null; content_mac: Uint8Array;
}

/** Her anahtarın canary'si + örnek belgeler. Dönen: bozuk canary id'leri, bozuk belge id'leri. */
export async function checkIntegrity(root: string, keyring: Keyring, sample: readonly SampleRow[]): Promise<{ checked: number; badDocs: string[]; badCanaries: number[] }> {
  const badCanaries: number[] = [];
  for (const [id, kek] of keyring.keys) {
    let buf: Buffer | null = null;
    try { buf = await readFile(canaryPath(root, id)); } catch { buf = null; }
    if (!buf || !verifyCanary(id, kek, buf)) badCanaries.push(id);
  }
  const badDocs: string[] = [];
  for (const r of sample) {
    try {
      const plain = await loadDecrypted(root, keyring, r);
      plain.fill(0);
    } catch (e) {
      if (e instanceof IntegrityError || (e as Error)?.name === 'PurgedError') badDocs.push(r.id);
      else throw e;
    }
  }
  return { checked: sample.length, badDocs, badCanaries };
}

// ─────────────────────────────────────────────────────────────────────────────
// Adım 8: durum
// ─────────────────────────────────────────────────────────────────────────────

export interface LastMaint {
  at: string; ok: boolean; errors: number;
  count: number | null; bytes: number | null; trash: number | null; user_trash_max: number | null;
  parent_gone: number | null; parent_changed: number | null; purged: number | null; stray: number | null;
  mirror_bytes: number | null; free_mb: number | null;
}

export interface Aggregates { liveN: number; liveB: number; trashB: number; goneB: number; userTrashMax: number; parentChanged: number }

/** SEC-5 uyarıları: canlı + parent_gone ≥ %70 tavan → total_warn; tüm çöp > DOCS_MAX_TRASH_MB → trash_warn. */
export function quotaWarnings(a: Pick<Aggregates, 'liveB' | 'goneB' | 'trashB'>, cfg: Pick<DocsConfig, 'maxTotalMb' | 'maxTrashMb'>): { total: boolean; trash: boolean } {
  return {
    total: a.liveB + a.goneB >= cfg.maxTotalMb * MIB * MAINT.totalWarnFraction,
    trash: a.trashB > cfg.maxTrashMb * MIB,
  };
}

/** LAST_MAINT atomik yazılır (tmp/ → rename), mod 0644. */
export async function writeLastMaint(root: string, lm: LastMaint): Promise<void> {
  const tmp = path.join(root, 'tmp', `LAST_MAINT.${randomBytes(8).toString('hex')}.part`);
  const h = await open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o644);
  try {
    try { await h.writeFile(JSON.stringify(lm) + '\n'); await h.sync(); } finally { await h.close(); }
    await chmod(tmp, 0o644);
    await rename(tmp, path.join(root, 'LAST_MAINT'));
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SQL (sabit metin; istemci metni yok)
// ─────────────────────────────────────────────────────────────────────────────

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/** §10.2 adım 2 koşulu (d = docs.documents). */
function parentGoneCond(sql: MaintSql) {
  return sql`d.deleted_at is null and d.purged_at is null and d.created_at < now() - interval '1 day' and (
       (d.parent_kind = 'expense' and (
            not exists (select 1 from public.expenses e where e.id = d.parent_id)
         or exists (select 1 from public.deleted_records r
                     where r.table_name = 'expenses' and r.record_id = d.parent_id and r.restored_at is null)))
    or (d.parent_kind = 'breakdown' and not exists (select 1 from public.breakdowns b where b.id = d.parent_id)))`;
}

/** §10.3 saklama kuralı (MAT-1, SEC-5). user + expense ve parent_gone + expense HİÇ purge edilmez. */
function retentionCond(sql: MaintSql, days: number) {
  return sql`purged_at is null and deleted_at is not null and (
       (delete_reason = 'admin' and deleted_at < now() - make_interval(days => ${days}::int))
    or (delete_reason = 'user' and parent_kind = 'breakdown' and (
            deleted_at < now() - make_interval(days => ${days}::int)
         or (deleted_by = uploaded_by and deleted_at <= created_at + interval '24 hours')))
    or (delete_reason = 'parent_gone' and parent_kind = 'breakdown'
        and deleted_at < now() - make_interval(days => ${days}::int)))`;
}

interface PurgedRow { id: string; storage_key: string; parent_kind: string; parent_id: string }

/** COMMIT'lenmiş purge'lerin dosyalarını siler, sonra access_log purge yazar (§10.2 adım 3 sırası). */
async function afterPurge(sql: MaintSql, root: string, rows: readonly PurgedRow[], reason: string, onUnlinkErr: () => void): Promise<void> {
  for (const r of rows) {
    try { await unlinkObject(root, r.storage_key); } catch { onUnlinkErr(); }
  }
  if (rows.length === 0) return;
  await sql`/* docs-maint:purge_log */ insert into docs.access_log (document_id, parent_kind, parent_id, action, reason)
    select d, k, p, 'purge', ${reason} from unnest(${rows.map((r) => r.id)}::uuid[], ${rows.map((r) => r.parent_kind)}::text[],
                                                  ${rows.map((r) => r.parent_id)}::uuid[]) as t(d, k, p)`;
}

async function loadRowIndex(sql: MaintSql, keepDays: number): Promise<Map<string, { purged: boolean; prunable: boolean }>> {
  const rows = await sql`/* docs-maint:rows */ select storage_key, purged_at is not null as purged,
      (purged_at is not null and purged_at < now() - make_interval(days => ${keepDays}::int)) as prunable
    from docs.documents`;
  const m = new Map<string, { purged: boolean; prunable: boolean }>();
  for (const r of rows) m.set(String(r.storage_key), { purged: r.purged === true, prunable: r.prunable === true });
  return m;
}

async function loadAggregates(sql: MaintSql): Promise<Aggregates> {
  const a = (await sql`/* docs-maint:agg */ select
      count(*) filter (where deleted_at is null) as live_n,
      coalesce(sum(byte_size) filter (where deleted_at is null), 0) as live_b,
      coalesce(sum(byte_size) filter (where deleted_at is not null and purged_at is null and delete_reason <> 'parent_gone'), 0) as trash_b,
      coalesce(sum(byte_size) filter (where purged_at is null and delete_reason = 'parent_gone'), 0) as gone_b,
      (select coalesce(max(s), 0) from (select sum(byte_size) as s from docs.documents
          where deleted_by is not null and deleted_at is not null and purged_at is null group by deleted_by) u) as user_trash_max
    from docs.documents`)[0] ?? {};
  const c = (await sql`/* docs-maint:changed */ select count(*) as n from docs.documents d
      left join public.expenses e on d.parent_kind = 'expense' and e.id = d.parent_id
      left join public.breakdowns b on d.parent_kind = 'breakdown' and b.id = d.parent_id
      where d.deleted_at is null and (
        (e.id is not null and (d.boat_id is distinct from e.boat_id or d.parent_creator is distinct from e.created_by))
        or (b.id is not null and (d.boat_id is distinct from b.boat_id or d.parent_creator is distinct from b.reported_by)))`)[0];
  return {
    liveN: num(a.live_n), liveB: num(a.live_b), trashB: num(a.trash_b), goneB: num(a.gone_b),
    userTrashMax: num(a.user_trash_max), parentChanged: num(c?.n),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Kipler
// ─────────────────────────────────────────────────────────────────────────────

interface Io { out: (l: string) => void; err: (l: string) => void }

function io(d: MaintDeps): Io {
  return {
    out: d.out ?? ((l) => process.stdout.write(l + '\n')),
    err: d.err ?? ((l) => process.stderr.write(l + '\n')),
  };
}

async function loadConfigRoot(d: MaintDeps, o: Io): Promise<{ cfg: DocsConfig; root: string } | null> {
  let cfg: DocsConfig;
  try { cfg = parseDocsConfig(d.env); } catch (e) {
    o.err(`${P} yapılandırma hatası: ${e instanceof ConfigError ? e.step : 'config'}`);
    return null;
  }
  try { return { cfg, root: await resolveRoot(cfg.dir) }; } catch (e) {
    o.err(`${P} ${errTag(e)}`);
    return null;
  }
}

/** `--init --key <id>` (OPS-3): DB'ye bağlanmaz, DOCS_STORE gerekmez, var olan canary'nin üzerine yazmaz. */
async function runInit(d: MaintDeps, key: number, o: Io): Promise<number> {
  const cr = await loadConfigRoot(d, o);
  if (!cr) return 1;
  const { cfg, root } = cr;
  const uid = d.expectedUid ?? 0;
  const probs = await checkDirs(root, uid);
  for (const p of probs) o.err(`${P} dizin: ${p}`);
  if (probs.length) { o.err(`${P} --init durdu: dizin izinleri (§3.1)`); return 1; }
  try {
    const w = await lstat(path.join(root, 'work'));
    if (!w.isDirectory() || (w.mode & 0o777) !== 0o700) o.out(`${P} uyarı: work/ 0700 dizin değil (yalnız DOCS_IMAGE_REENCODE=im için)`);
  } catch { o.out(`${P} bilgi: work/ yok (yalnız DOCS_IMAGE_REENCODE=im için gerekir)`); }

  let keyring: Keyring;
  try {
    // Aktif anahtar seçimi değil: yalnız <id>'nin anahtarlıkta olduğunu doğrular. DOCS_KEK_ID'ye dokunmaz.
    keyring = await readKeyring({ file: cfg.keyringFile, kekIdRaw: String(key), expectedUid: uid });
  } catch (e) {
    if (e instanceof KeyringError) o.err(`${P} anahtarlık: ${e.step === 'kek_id' ? `anahtar ${key} anahtarlıkta yok` : e.message}`);
    else o.err(`${P} anahtarlık: ${errTag(e)}`);
    return 1;
  }
  const kek = keyring.keys.get(key)!;
  try {
    await writeCanaryFile(root, key, kek);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') o.err(`${P} canary.${key}.cyd zaten var; üzerine yazılmaz`);
    else o.err(`${P} canary yazılamadı: ${errTag(e)}`);
    return 1;
  }
  const back = await readFile(canaryPath(root, key));
  if (!verifyCanary(key, kek, back)) { o.err(`${P} ALARM canary.${key}.cyd yazıldı ama doğrulanamadı`); return 1; }
  o.out(`${P} canary.${key}.cyd yazıldı`);
  o.out(`${P} anahtar ${key} parmak izi (sha256(KEK) ilk 8 hex): ${kekFingerprint(kek)}`);
  const active = parseKeyId(cfg.kekIdRaw);
  o.out(`${P} aktif anahtar: ${active === null ? 'DOCS_KEK_ID tanımsız' : `DOCS_KEK_ID=${active}`} (değişmedi)`);
  return 0;
}

/** `--purge-user <uuid> [--yes]` (SEC-5): kullanıcının SİLDİĞİ, purge edilmemiş belgeleri. */
async function runPurgeUser(d: MaintDeps, user: string, yes: boolean, o: Io): Promise<number> {
  const cr = await loadConfigRoot(d, o);
  if (!cr) return 1;
  const { root } = cr;
  const url = d.env.DATABASE_URL;
  if (!url) { o.err(`${P} DATABASE_URL tanımsız`); return 1; }
  let lock: MaintLock | null = null;
  if (yes) {
    try { lock = await acquireLock(root, d.isAlive); } catch (e) { o.err(`${P} ${errTag(e)}`); return 1; }
  }
  const sql = (d.connect ?? defaultConnect)(url, !yes);
  try {
    const rows = await sql`/* docs-maint:user_trash */ select id::text as id, parent_kind, byte_size, deleted_at, delete_reason
      from docs.documents where deleted_by = ${user}::uuid and deleted_at is not null and purged_at is null
      order by deleted_at, id`;
    let total = 0;
    for (const r of rows) {
      total += num(r.byte_size);
      o.out(`${P} ${r.id} ${r.parent_kind} ${num(r.byte_size)} ${new Date(r.deleted_at as string).toISOString()} ${r.delete_reason}`);
    }
    o.out(`${P} ${user}: ${rows.length} belge, ${total} bayt`);
    if (!yes) {
      if (rows.length) o.out(`${P} kripto-silmek için: --purge-user ${user} --yes`);
      return 0;
    }
    const purged = await sql.begin(async (tx) => (await tx`/* docs-maint:purge_user */ update docs.documents
        set delete_reason = 'admin', wrapped_dek = null, purged_at = now()
        where deleted_by = ${user}::uuid and deleted_at is not null and purged_at is null
        returning id::text as id, storage_key, parent_kind, parent_id::text as parent_id`) as unknown as PurgedRow[]);
    let unlinkErr = 0;
    await afterPurge(sql, root, purged, 'purge_user', () => { unlinkErr++; });
    o.out(`${P} ${purged.length} belge kripto-silindi${unlinkErr ? `; ${unlinkErr} dosya silinemedi (gece bakımı siler)` : ''}`);
    return 0;
  } catch (e) {
    o.err(`${P} --purge-user hata: ${errTag(e)}`);
    return 1;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
    await lock?.release();
  }
}

/** Gece işi ve `--dry-run`. */
async function runNightly(d: MaintDeps, dry: boolean, o: Io): Promise<number> {
  const cr = await loadConfigRoot(d, o);
  if (!cr) return 1;
  const { cfg, root } = cr;
  const now = d.now ?? Date.now;
  const uid = d.expectedUid ?? 0;
  const tag = dry ? ' (dry-run)' : '';

  let lock: MaintLock | null = null;
  if (!dry) {
    try { lock = await acquireLock(root, d.isAlive); } catch (e) { o.err(`${P} ${errTag(e)}`); return 1; }
  }

  let errors = 0;
  let orphanGuarded = false;
  const fail = (step: string, e: unknown) => { errors++; o.err(`${P} HATA ${step}: ${errTag(e)}`); };
  const step = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { fail(name, e); }
  };

  const url = d.env.DATABASE_URL;
  let sql: MaintSql | null = null;
  const db = (): MaintSql => {
    if (!url) throw new MaintError('DATABASE_URL tanımsız');
    if (!sql) sql = (d.connect ?? defaultConnect)(url, dry);
    return sql;
  };

  const lm: LastMaint = {
    at: new Date(now()).toISOString(), ok: false, errors: 0,
    count: null, bytes: null, trash: null, user_trash_max: null, parent_gone: null, parent_changed: null,
    purged: null, stray: null, mirror_bytes: null, free_mb: null,
  };
  o.out(`${P} başladı${tag}`);

  try {
    await step('dirs', async () => {
      const probs = await checkDirs(root, uid);
      if (probs.length) throw new MaintError(probs.join('; '));
    });

    await step('tmp', async () => {
      const n = await sweepScratch(root, { dry, nowMs: now() });
      o.out(`${P} 1 tmp: ${n} ara girdi ${dry ? 'silinecek' : 'silindi'}`);
    });

    await step('parent_gone', async () => {
      const s = db();
      if (dry) {
        const r = await s`/* docs-maint:parent_gone_dry */ select count(*) as n from docs.documents d where ${parentGoneCond(s)}`;
        lm.parent_gone = num(r[0]?.n);
      } else {
        const r = await s.begin(async (tx) => tx`/* docs-maint:parent_gone */ with g as (
            update docs.documents d set deleted_at = now(), delete_reason = 'parent_gone'
            where ${parentGoneCond(tx as unknown as MaintSql)}
            returning d.id, d.parent_kind, d.parent_id),
          a as (insert into docs.access_log (document_id, parent_kind, parent_id, action, reason)
            select id, parent_kind, parent_id, 'delete', 'parent_gone' from g)
          select count(*) as n from g`);
        lm.parent_gone = num(r[0]?.n);
      }
      o.out(`${P} 2 parent_gone: ${lm.parent_gone} belge ${dry ? 'işaretlenecek' : 'işaretlendi'}`);
    });

    await step('purge', async () => {
      const s = db();
      if (dry) {
        const r = await s`/* docs-maint:purge_dry */ select count(*) as n from docs.documents where ${retentionCond(s, cfg.retentionDays)}`;
        lm.purged = num(r[0]?.n);
      } else {
        const rows = await s.begin(async (tx) => (await tx`/* docs-maint:purge */ update docs.documents
            set wrapped_dek = null, purged_at = now()
            where ${retentionCond(tx as unknown as MaintSql, cfg.retentionDays)}
            returning id::text as id, storage_key, parent_kind, parent_id::text as parent_id`) as unknown as PurgedRow[]);
        let unlinkErr = 0;
        await afterPurge(s, root, rows, 'retention', () => { unlinkErr++; });
        lm.purged = rows.length;
        if (unlinkErr) o.out(`${P} 3 purge: ${unlinkErr} dosya silinemedi (adım 4 / ertesi gece)`);
      }
      o.out(`${P} 3 purge: ${lm.purged} belge ${dry ? 'kripto-silinecek' : 'kripto-silindi'}`);
    });

    await step('orphans', async () => {
      const rows = await loadRowIndex(db(), cfg.mirrorKeepDays);
      const r = await sweepOrphans(root, rows, { dry, nowMs: now() });
      lm.stray = r.removed;
      o.out(`${P} 4 orphans: ${r.removed} dosya ${dry ? 'silinecek' : 'silindi'}`);
      if (r.guarded) { orphanGuarded = true; throw new GuardError('orphan'); }
    });

    await step('mirror', async () => {
      const mirror = await resolveMirror(cfg.mirrorDir, root);
      const rows = await loadRowIndex(db(), cfg.mirrorKeepDays);
      const r = await syncMirror(root, mirror, rows, { dry, nowMs: now(), rsync: d.rsync ?? defaultRsync, skipNoRowPrune: orphanGuarded });
      lm.mirror_bytes = r.bytes;
      o.out(`${P} 5 mirror: ${r.copied} kopya, ${r.pruned} budama${dry ? ' (yapılacak)' : ''}; ayna ${r.bytes} bayt`);
      if (r.noRowSkipped) o.out(`${P} 5 mirror: satırsız budama atlandı (adım 4 koruması)`);
      if (r.missing) {
        // Eşzamanlı SA purge'ü (COMMIT → unlink) yanlış alarm vermesin: hâlâ canlı olanları say.
        const still = num((await db()`/* docs-maint:missing */ select count(*) as n from docs.documents
            where purged_at is null and storage_key = any(${r.missingKeys}::text[])`)[0]?.n);
        if (still) { o.err(`${P} ALARM missing: ${still} canlı satırın dosyası yok`); errors++; }
      }
      if (r.guarded) throw new GuardError('mirror');
    });

    await step('integrity', async () => {
      const keyring = await readKeyring({ file: cfg.keyringFile, kekIdRaw: cfg.kekIdRaw, expectedUid: uid });
      const sample = (await db()`/* docs-maint:sample */ select id::text as id, mime, storage_key, key_id, wrapped_dek, content_mac
          from docs.documents where purged_at is null order by random() limit ${MAINT.integritySample}`) as unknown as SampleRow[];
      const r = await checkIntegrity(root, keyring, sample);
      for (const id of r.badCanaries) o.err(`${P} ALARM canary ${id}`);
      for (const id of r.badDocs) o.err(formatDocsEvent('integrity_error', { doc: id }, new Date(now())));
      o.out(`${P} 6 integrity: ${r.checked} belge, ${keyring.keys.size} canary; bozuk ${r.badDocs.length + r.badCanaries.length}`);
      if (r.badDocs.length || r.badCanaries.length) throw new MaintError('ALARM integrity');
    });

    await step('access_log', async () => {
      const s = db();
      const r = dry
        ? await s`/* docs-maint:audit_dry */ select count(*) as n from docs.access_log where at < now() - make_interval(days => ${MAINT.accessLogKeepDays}::int)`
        : await s`/* docs-maint:audit */ with x as (delete from docs.access_log where at < now() - make_interval(days => ${MAINT.accessLogKeepDays}::int) returning 1)
                  select count(*) as n from x`;
      o.out(`${P} 7 access_log: ${num(r[0]?.n)} satır ${dry ? 'silinecek' : 'silindi'}`);
    });

    let warn = { total: false, trash: false };
    await step('status', async () => {
      const a = await loadAggregates(db());
      lm.count = a.liveN; lm.bytes = a.liveB; lm.trash = a.trashB; lm.user_trash_max = a.userTrashMax;
      lm.parent_changed = a.parentChanged;
      warn = quotaWarnings(a, cfg);
      const at = new Date(now());
      if (warn.total) o.err(`${formatDocsEvent('total_warn', {}, at)} ${a.liveB + a.goneB}/${cfg.maxTotalMb * MIB}`);
      if (warn.trash) o.err(`${formatDocsEvent('trash_warn', {}, at)} ${a.trashB}/${cfg.maxTrashMb * MIB}`);
    });
    await step('free_mb', async () => { lm.free_mb = await freeMb(root); });

    lm.errors = errors;
    lm.ok = errors === 0 && !warn.total && !warn.trash;
    if (dry) {
      o.out(`${P} LAST_MAINT (yazılmadı) ${JSON.stringify(lm)}`);
    } else {
      try { await writeLastMaint(root, lm); } catch (e) { fail('last_maint', e); }
      o.out(`${P} LAST_MAINT ${JSON.stringify(lm)}`);
    }
  } finally {
    if (sql) await (sql as MaintSql).end({ timeout: 5 }).catch(() => {});
    await lock?.release();
  }
  o.out(`${P} bitti${tag}: ${errors} hata`);
  return errors > 0 ? 1 : 0;
}

/** Giriş noktası (test edilebilir). Dönen değer süreç çıkış kodudur. */
export async function runMaint(argv: readonly string[], d: MaintDeps): Promise<number> {
  const o = io(d);
  const m = parseArgs(argv);
  if ('error' in m) { o.err(`${P} ${m.error}`); o.err(USAGE); return 2; }
  // OPS-1: bayrak yalnız parametresiz gece işine uygulanır; kapalıysa hiçbir şey yapılmaz.
  if (m.kind === 'nightly' && !docsFlagOn(d.env)) return 0;
  switch (m.kind) {
    case 'init': return runInit(d, m.key, o);
    case 'purge-user': return runPurgeUser(d, m.user, m.yes, o);
    case 'dry': return runNightly(d, true, o);
    case 'nightly': return runNightly(d, false, o);
  }
}

// Doğrudan çalıştırılınca (node --import tsx src/docs/maint.ts …). Import edilince hiçbir şey yapmaz.
const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invoked === import.meta.url) {
  void (async () => {
    await import('../load-env.js'); // cwd'deki .env (constantine); override:true
    process.exitCode = await runMaint(process.argv.slice(2), { env: process.env });
  })();
}
