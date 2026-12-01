/**
 * Kurtarma kodları (SPEC-2FA §4.3). 10 × 16 sembol, alfabe 32 sembol (I/O/0/1 yok) = 80 bit.
 * DB'de SHA-256("cy-mfa-rc-v1\0" ‖ user_id ‖ "\0" ‖ kod). Anahtardan bağımsız. Yan etkisiz.
 */
import { createHash, randomBytes } from 'node:crypto';
import { base32Encode } from './base32.js';

export const RC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const RC_COUNT = 10;

export function generateRecoveryCode(): string {
  const raw = base32Encode(randomBytes(10), RC_ALPHABET); // 80 bit → 16 sembol
  return raw.match(/.{4}/g)!.join('-');
}

export function generateRecoveryCodes(n = RC_COUNT): string[] {
  const set = new Set<string>();
  while (set.size < n) set.add(generateRecoveryCode());
  return [...set];
}

/** Büyük harf, '-' ve boşluk atılır; 16 alfabe sembolü değilse null. */
export function normalizeRecoveryCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const c = input.toUpperCase().replace(/[-\s]+/g, '');
  if (c.length !== 16) return null;
  for (const ch of c) if (!RC_ALPHABET.includes(ch)) return null;
  return c;
}

/** Biçimsiz girdi de hash'lenir (zamanlama aynı); sonucu hiçbir satırla eşleşmez. */
export function hashRecoveryCode(userId: string, normalized: string | null): Buffer {
  return createHash('sha256').update(`cy-mfa-rc-v1\0${userId}\0${normalized ?? '<invalid>'}`, 'utf8').digest();
}
