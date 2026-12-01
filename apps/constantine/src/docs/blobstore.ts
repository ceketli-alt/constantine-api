/**
 * Disk deposu (SPEC-DOCS §3.1, §3.3, §3.4). Yan etkisiz: yalnız çağrılınca fs'e dokunur.
 *
 *   <root>/objects/<ab>/<cd>/<32hex>.cyd   root 0600, bir kez yazılır
 *   <root>/tmp/<32hex>.part                 yazım ara dosyası
 *   <root>/canary.<id>.cyd                  anahtar başına doğrulama
 *
 * Yol üretimi: storage_key önce regex, sonra path.resolve, sonra startsWith(root + sep).
 * İstemciden gelen hiçbir metin yola girmez.
 */
import { randomBytes } from 'node:crypto';
import { constants as FS } from 'node:fs';
import { mkdir, open, readFile, rename, statfs, unlink } from 'node:fs/promises';
import path from 'node:path';
import { IntegrityError, openObject, sealCanary, sealObject, verifyCanary } from './crypto.js';
import type { Keyring } from './keyring.js';
import type { DocMime } from './types.js';

export const STORAGE_KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{32}\.cyd$/;

/** Belge id'sinden bağımsız rastgele 16 bayt → `ab/cd/<32hex>.cyd`. */
export function newStorageKey(): string {
  const hex = randomBytes(16).toString('hex');
  return `${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}.cyd`;
}

function assertInside(root: string, p: string): string {
  const r = path.resolve(root);
  const abs = path.resolve(r, p);
  if (!abs.startsWith(r + path.sep)) throw new Error('docs: yol kök dışında');
  return abs;
}

/** storage_key → mutlak yol. Regex dışı ya da kök dışı → throw (T-D-01). */
export function pathFor(root: string, storageKey: string): string {
  if (typeof storageKey !== 'string' || !STORAGE_KEY_RE.test(storageKey)) throw new Error('docs: geçersiz storage_key');
  return assertInside(path.join(root, 'objects'), storageKey);
}

function tmpPathFor(root: string, storageKey: string): string {
  const hex = path.basename(storageKey, '.cyd');
  return assertInside(path.join(root, 'tmp'), `${hex}.part`);
}

export function canaryPath(root: string, keyId: number): string {
  if (!Number.isInteger(keyId) || keyId < 1 || keyId > 32767) throw new Error('docs: geçersiz key_id');
  return assertInside(root, `canary.${keyId}.cyd`);
}

async function fsyncDir(dir: string): Promise<void> {
  const h = await open(dir, FS.O_RDONLY | (FS.O_DIRECTORY ?? 0));
  try { await h.sync(); } finally { await h.close(); }
}

/**
 * §3.3 atomik yazma: tmp/<hex>.part O_CREAT|O_EXCL 0600 → yaz → fsync → rename →
 * objects/<ab>/<cd>/ dizinini fsync. Hata olursa ara dosya silinir.
 */
export async function writeObjectAtomic(root: string, storageKey: string, data: Uint8Array): Promise<void> {
  const final = pathFor(root, storageKey);
  const tmp = tmpPathFor(root, storageKey);
  const h = await open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  let renamed = false;
  try {
    try {
      await h.writeFile(data);
      await h.sync();
    } finally {
      await h.close();
    }
    const dir = path.dirname(final);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await rename(tmp, final);
    renamed = true;
    await fsyncDir(dir);
  } catch (e) {
    if (!renamed) await unlink(tmp).catch(() => {});
    throw e;
  }
}

export async function readObject(root: string, storageKey: string): Promise<Buffer> {
  return readFile(pathFor(root, storageKey));
}

/** Dosyayı siler; yoksa sessiz. */
export async function unlinkObject(root: string, storageKey: string): Promise<void> {
  try {
    await unlink(pathFor(root, storageKey));
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e;
  }
}

/** statfs boş alanı (MB, aşağı yuvarlanmış). */
export type StatfsFn = (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
export async function freeMb(root: string, sf: StatfsFn = statfs as unknown as StatfsFn): Promise<number> {
  const s = await sf(root);
  return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
}
/** Boş alan DOCS_MIN_FREE_MB'ın altındaysa false (çağıran 507 döner, §5.4 adım 5; T-D-02). */
export async function hasFreeSpace(root: string, minFreeMb: number, sf?: StatfsFn): Promise<boolean> {
  return (await freeMb(root, sf)) >= minFreeMb;
}

// ─────────────────────────────────────────────────────────────────────────────
// Şifreli yazma / okuma akışı
// ─────────────────────────────────────────────────────────────────────────────

export interface StoredObject {
  storageKey: string;
  keyId: number;
  wrappedDek: Buffer;
  contentMac: Buffer;
}

/** Aktif KEK ile şifreler ve atomik yazar (§5.4 adım 12). DB satırı çağıranın işidir. */
export async function storeEncrypted(
  root: string, keyring: Keyring, id: string, mime: DocMime, plain: Uint8Array,
): Promise<StoredObject> {
  const kek = keyring.keys.get(keyring.activeId);
  if (!kek) throw new Error('docs: aktif anahtar yok');
  const sealed = sealObject(kek, id, mime, plain);
  const storageKey = newStorageKey();
  await writeObjectAtomic(root, storageKey, sealed.blob);
  return { storageKey, keyId: keyring.activeId, wrappedDek: sealed.wrappedDek, contentMac: sealed.contentMac };
}

/**
 * §3.3 + §5.4 adım 12–13: dosyayı yazar, sonra commit'i (Tx-2) çalıştırır. Commit fırlatırsa
 * dosya hemen unlink edilir ve hata yeniden fırlatılır (T-D-03).
 */
export async function storeThenCommit<T>(
  root: string, keyring: Keyring, id: string, mime: DocMime, plain: Uint8Array,
  commit: (obj: StoredObject) => Promise<T>,
): Promise<T> {
  const obj = await storeEncrypted(root, keyring, id, mime, plain);
  try {
    return await commit(obj);
  } catch (e) {
    await unlinkObject(root, obj.storageKey).catch(() => {});
    throw e;
  }
}

/** wrapped_dek NULL = kripto-silinmiş (çağıran 404 döner, T-C-04). */
export class PurgedError extends Error {
  constructor() { super('purged'); this.name = 'PurgedError'; }
}

export interface LoadRow {
  id: string;
  mime: string;
  storage_key: string;
  key_id: number;
  wrapped_dek: Uint8Array | null;
  content_mac: Uint8Array;
}

/**
 * Dosyayı okur ve çözer; GCM tag + MAC doğrulanmadan bayt dönmez. Eksik dosya, bilinmeyen
 * key_id, bozuk bayt, takas edilmiş storage_key → IntegrityError (çağıran 500 integrity_error).
 */
export async function loadDecrypted(root: string, keyring: Keyring, row: LoadRow): Promise<Buffer> {
  if (row.wrapped_dek === null) throw new PurgedError();
  const kek = keyring.keys.get(row.key_id);
  if (!kek) throw new IntegrityError();
  let blob: Buffer;
  try { blob = await readObject(root, row.storage_key); } catch { throw new IntegrityError(); }
  return openObject(kek, row.id, row.mime, blob, row.wrapped_dek, row.content_mac);
}

// ─────────────────────────────────────────────────────────────────────────────
// Canary dosyaları (§3.4, OPS-3)
// ─────────────────────────────────────────────────────────────────────────────

/** `canary.<id>.cyd` yazar; varsa ÜZERİNE YAZMAZ (EEXIST fırlatır, T-C-06). */
export async function writeCanaryFile(root: string, keyId: number, kek: Uint8Array): Promise<void> {
  const p = canaryPath(root, keyId);
  const h = await open(p, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try {
    await h.writeFile(sealCanary(keyId, kek));
    await h.sync();
  } finally {
    await h.close();
  }
  await fsyncDir(path.resolve(root));
}

/** Anahtarlıktaki HER id için canary var ve kendi anahtarıyla çözülüyor mu (§2.3 adım 3). */
export async function verifyAllCanaries(root: string, keyring: Keyring): Promise<boolean> {
  for (const [id, kek] of keyring.keys) {
    let buf: Buffer;
    try { buf = await readFile(canaryPath(root, id)); } catch { return false; }
    if (!verifyCanary(id, kek, buf)) return false;
  }
  return true;
}
