/**
 * SPEC-2FA §2.1 — AUTH_2FA bayrağı. Yan etkisiz.
 *   tanımsız ya da tam `off` → kapalı (rota/sorgu/timer/log yok; api-vayo)
 *   tam `on`                → açık
 *   başka her tanımlı değer → throw: süreç başlamaz (yazım hatası sessiz güvenlik gerilemesi olmasın).
 */
export const AUTH_2FA_ENV_KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID'] as const;
export const DEFAULT_KEY_FILE = '/etc/constantine-auth/totp.key';

export function mfaFlagOn(env: Record<string, string | undefined>): boolean {
  const v = env.AUTH_2FA;
  if (v === undefined || v === 'off') return false;
  if (v === 'on') return true;
  throw new Error('[mfa] AUTH_2FA yalnız on|off olabilir');
}
