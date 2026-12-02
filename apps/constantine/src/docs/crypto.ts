/**
 * Zarf şifreleme (SPEC-DOCS §3.4). Saf: fs/ağ/log yok, yalnız node:crypto.
 *
 *   KEK     anahtarlıktaki 32 bayt. HKDF-SHA256(KEK, salt=∅, info) → wrapKey ('cydocs/wrap/v1'),
 *           macKey ('cydocs/mac/v1').
 *   DEK     dosya başına randomBytes(32).
 *   Disk    "CYD1"(4) | 0x01(1) | nonce(12) | AES-256-GCM(DEK, düz, AAD="cydocs/v1|"+id+"|"+mime) | tag(16)
 *   wrapped nonce(12) | AES-256-GCM(wrapKey, DEK, AAD="cydocs/dek/v1|"+id) | tag(16) = 60 bayt
 *   MAC     HMAC-SHA256(macKey, düz) (düz SHA-256 tutulmaz)
 *   Canary  "CYC1"(4) | key_id(2, BE) | nonce(12) | AES-256-GCM(wrapKey_id, sabit, AAD="cydocs/canary/v1|"+id) | tag(16)
 *
 * Her doğrulama hatası tek tip IntegrityError'dur (hangi adımın tutmadığı dışarı sızmaz).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export const DISK_MAGIC = Buffer.from('CYD1', 'ascii');
export const DISK_VERSION = 0x01;
export const CANARY_MAGIC = Buffer.from('CYC1', 'ascii');
export const CANARY_PLAINTEXT = Buffer.from('cydocs canary v1', 'ascii');
const NONCE = 12;
const TAG = 16;
const KEY = 32;
export const WRAPPED_DEK_LEN = NONCE + KEY + TAG;   // 60
const DISK_HEADER = DISK_MAGIC.length + 1 + NONCE;   // 17

export class IntegrityError extends Error {
  constructor() { super('integrity_error'); this.name = 'IntegrityError'; }
}

export interface DerivedKeys { wrapKey: Buffer; macKey: Buffer }

export function deriveKeys(kek: Uint8Array): DerivedKeys {
  if (kek.length !== KEY) throw new Error('KEK 32 bayt olmalı');
  const d = (info: string) => Buffer.from(hkdfSync('sha256', kek, Buffer.alloc(0), Buffer.from(info, 'ascii'), KEY));
  return { wrapKey: d('cydocs/wrap/v1'), macKey: d('cydocs/mac/v1') };
}

/** sha256(KEK) ilk 8 hex (maint --init basar; Mert yazılı onaylar). */
export function kekFingerprint(kek: Uint8Array): string {
  return createHash('sha256').update(kek).digest('hex').slice(0, 8);
}

function gcmSeal(key: Uint8Array, plain: Uint8Array, aad: string): { nonce: Buffer; ct: Buffer; tag: Buffer } {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { nonce, ct, tag: c.getAuthTag() };
}

function gcmOpen(key: Uint8Array, nonce: Uint8Array, ct: Uint8Array, tag: Uint8Array, aad: string): Buffer {
  try {
    const d = createDecipheriv('aes-256-gcm', key, nonce);
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]);
  } catch {
    throw new IntegrityError();
  }
}

const aadContent = (id: string, mime: string) => `cydocs/v1|${id}|${mime}`;
const aadDek = (id: string) => `cydocs/dek/v1|${id}`;
const aadCanary = (keyId: number) => `cydocs/canary/v1|${keyId}`;

export function contentMac(macKey: Uint8Array, plain: Uint8Array): Buffer {
  return createHmac('sha256', macKey).update(plain).digest();
}

export interface SealedObject {
  /** Diske yazılacak bayt (CYD1 biçimi). */
  blob: Buffer;
  /** 60 bayt; DB wrapped_dek. */
  wrappedDek: Buffer;
  /** 32 bayt; DB content_mac. */
  contentMac: Buffer;
}

/** Düz baytı yeni bir DEK ile şifreler ve DEK'i KEK'ten türetilen wrapKey ile sarar. */
export function sealObject(kek: Uint8Array, id: string, mime: string, plain: Uint8Array): SealedObject {
  const { wrapKey, macKey } = deriveKeys(kek);
  const dek = randomBytes(KEY);
  try {
    const body = gcmSeal(dek, plain, aadContent(id, mime));
    const blob = Buffer.concat([DISK_MAGIC, Buffer.from([DISK_VERSION]), body.nonce, body.ct, body.tag]);
    const w = gcmSeal(wrapKey, dek, aadDek(id));
    const wrappedDek = Buffer.concat([w.nonce, w.ct, w.tag]);
    return { blob, wrappedDek, contentMac: contentMac(macKey, plain) };
  } finally {
    dek.fill(0);
  }
}

/**
 * Diskteki baytı çözer. GCM tag'i ve MAC doğrulanmadan sonuç dönmez; her hata IntegrityError.
 * id/mime AAD'ye girdiği için iki satırın storage_key'i takas edilirse yakalanır.
 */
export function openObject(
  kek: Uint8Array, id: string, mime: string, blob: Uint8Array, wrappedDek: Uint8Array, mac: Uint8Array,
): Buffer {
  if (wrappedDek.length !== WRAPPED_DEK_LEN || mac.length !== 32) throw new IntegrityError();
  if (blob.length < DISK_HEADER + TAG) throw new IntegrityError();
  const b = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (!b.subarray(0, 4).equals(DISK_MAGIC) || b[4] !== DISK_VERSION) throw new IntegrityError();
  const { wrapKey, macKey } = deriveKeys(kek);
  const w = Buffer.from(wrappedDek.buffer, wrappedDek.byteOffset, wrappedDek.byteLength);
  const dek = gcmOpen(wrapKey, w.subarray(0, NONCE), w.subarray(NONCE, NONCE + KEY), w.subarray(NONCE + KEY), aadDek(id));
  try {
    const plain = gcmOpen(dek, b.subarray(5, DISK_HEADER), b.subarray(DISK_HEADER, b.length - TAG), b.subarray(b.length - TAG), aadContent(id, mime));
    const want = Buffer.from(mac.buffer, mac.byteOffset, mac.byteLength);
    if (!timingSafeEqual(contentMac(macKey, plain), want)) { plain.fill(0); throw new IntegrityError(); }
    return plain;
  } finally {
    dek.fill(0);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Canary (§3.4, OPS-3)
// ─────────────────────────────────────────────────────────────────────────────

export function sealCanary(keyId: number, kek: Uint8Array): Buffer {
  if (!Number.isInteger(keyId) || keyId < 1 || keyId > 32767) throw new Error('key_id 1–32767 olmalı');
  const { wrapKey } = deriveKeys(kek);
  const s = gcmSeal(wrapKey, CANARY_PLAINTEXT, aadCanary(keyId));
  const id = Buffer.alloc(2);
  id.writeUInt16BE(keyId);
  return Buffer.concat([CANARY_MAGIC, id, s.nonce, s.ct, s.tag]);
}

/** Canary başlığındaki key_id beklenenle aynı ve kendi anahtarıyla çözülüyorsa true. */
export function verifyCanary(expectedKeyId: number, kek: Uint8Array, buf: Uint8Array): boolean {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length !== 4 + 2 + NONCE + CANARY_PLAINTEXT.length + TAG) return false;
  if (!b.subarray(0, 4).equals(CANARY_MAGIC)) return false;
  if (b.readUInt16BE(4) !== expectedKeyId) return false;
  try {
    const { wrapKey } = deriveKeys(kek);
    const p = gcmOpen(wrapKey, b.subarray(6, 6 + NONCE), b.subarray(6 + NONCE, b.length - TAG), b.subarray(b.length - TAG), aadCanary(expectedKeyId));
    return p.equals(CANARY_PLAINTEXT);
  } catch {
    return false;
  }
}
