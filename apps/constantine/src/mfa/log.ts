/**
 * `[mfa] ` satırları (SPEC-2FA §9). Yalnız uuid ve sayı; e-posta, sır, kod, token YOK.
 * DB hatalarında yalnız `e.code`.
 */
export type MfaLogger = (line: string) => void;
export const defaultMfaLogger: MfaLogger = (line) => console.log(`[mfa] ${line}`);

export function pgCode(e: unknown): string {
  const c = (e as { code?: unknown })?.code;
  return typeof c === 'string' && /^[0-9A-Z_]{1,12}$/.test(c) ? c : 'unknown';
}

/** Tablo/şema yok (down bayrak açıkken koşuldu). */
export function isMissingRelation(e: unknown): boolean {
  const c = (e as { code?: unknown })?.code;
  return c === '42P01' || c === '3F000';
}
