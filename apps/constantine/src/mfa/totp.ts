/**
 * RFC 4226 HOTP + RFC 6238 TOTP (SPEC-2FA §5). node:crypto, bağımlılık yok. Yan etkisiz.
 * SHA1, 6 hane, 30 sn, T0 = 0. Pencere ±1: üç aday HER ZAMAN hesaplanır, sabit zamanlı
 * karşılaştırılır, erken çıkış yok; eşleşenlerden EN BÜYÜK adım seçilir.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PERIOD = 30;
export const DIGITS = 6;
/** Tanı taraması (kabul etmez): ±2..±10 adım. */
export const SKEW_SCAN = 10;

export function hotp(secret: Uint8Array, counter: number, digits = DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const off = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[off]! & 0x7f) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function stepAt(ms: number): number {
  return Math.floor(ms / 1000 / PERIOD);
}

export function totpAt(secret: Uint8Array, ms: number, digits = DIGITS): string {
  return hotp(secret, stepAt(ms), digits);
}

/** Kullanıcı girdisi: boşluklar atılır; 6 ASCII rakam değilse null. */
export function normalizeTotpInput(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const c = code.replace(/\s+/g, '');
  return /^\d{6}$/.test(c) ? c : null;
}

export interface TotpMatch {
  /** Eşleşen en büyük adım (±1 penceresinde) ya da null. */
  step: number | null;
  /** Eşleşme yoksa ±2..±10 taramasında bulunan kayma (adım, işaretli), yoksa null. */
  skew: number | null;
}

/**
 * Kodu ±1 penceresinde doğrular. Biçim hatalı kod da aynı işi yapar (sahte girdiyle), sonuç null.
 * Kayma taraması yalnız eşleşme yoksa yapılır; KABUL ETMEZ, yalnız tanı içindir.
 */
export function matchTotp(secret: Uint8Array, codeIn: unknown, nowMs: number): TotpMatch {
  const code = normalizeTotpInput(codeIn);
  const given = Buffer.from(code ?? '------', 'ascii');
  const t = stepAt(nowMs);
  let best = -1;
  for (const s of [t - 1, t, t + 1]) {
    const cand = Buffer.from(hotp(secret, s), 'ascii');
    const eq = timingSafeEqual(cand, given) && code !== null;
    // erken çıkış yok; en büyük eşleşen adım
    best = eq && s > best ? s : best;
  }
  if (best >= 0) return { step: best, skew: null };
  let skew: number | null = null;
  if (code !== null) {
    for (let d = 2; d <= SKEW_SCAN && skew === null; d++) {
      if (hotp(secret, t + d) === code) skew = d;
      else if (hotp(secret, t - d) === code) skew = -d;
    }
  }
  return { step: null, skew };
}

export function otpauthUri(secretB32: string, userId: string): string {
  const label = `crm-${userId.replace(/-/g, '').slice(0, 8).toLowerCase()}`;
  return `otpauth://totp/Constantine%20CRM:${label}?secret=${secretB32}&issuer=Constantine%20CRM&algorithm=SHA1&digits=6&period=30`;
}
