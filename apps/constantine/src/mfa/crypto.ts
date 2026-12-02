/**
 * TOTP sırrı şifreleme (SPEC-2FA §4.1). AES-256-GCM, 12 bayt IV, AAD = "cy-mfa-totp-v1|uid|key_id".
 * Saklanan: iv(12) ‖ ct(20) ‖ tag(16) = 48 bayt. Yan etkisiz.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const SECRET_BYTES = 20;
export const CT_BYTES = 48;

const aad = (userId: string, keyId: number) => Buffer.from(`cy-mfa-totp-v1|${userId}|${keyId}`, 'utf8');

export function encryptSecret(key: Buffer, keyId: number, userId: string, secret: Uint8Array): Buffer {
  if (secret.length !== SECRET_BYTES) throw new Error('sır 20 bayt olmalı');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(userId, keyId));
  const ct = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}

/** Hatalı tag/AAD/uzunlukta throw. Dönen tampon kullanıldıktan sonra `fill(0)` ile silinmeli. */
export function decryptSecret(key: Buffer, keyId: number, userId: string, blob: Uint8Array): Buffer {
  const b = Buffer.from(blob);
  if (b.length !== CT_BYTES) throw new Error('şifreli sır 48 bayt değil');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(aad(userId, keyId));
  d.setAuthTag(b.subarray(32, 48));
  return Buffer.concat([d.update(b.subarray(12, 32)), d.final()]);
}
