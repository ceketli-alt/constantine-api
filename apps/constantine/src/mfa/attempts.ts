/**
 * SPEC-2FA §6 ortak — ikinci faktör sayacı (DB, `mfa.factors`). Restart ve şifre başarısı sıfırlamaz.
 * Kod kabul eden her uçta doğrulamadan ÖNCE tek koşullu UPDATE (autocommit) ile ön sayım:
 * eşzamanlı istekler satır kilidinde sıralanır, her biri kendi sayısını görür.
 * Başarısızlıkta her 5. hata 15 dk yumuşak kilit, 20. hata sert kilit (yalnız SA unlock/reset açar).
 */
export const SOFT_EVERY = 5;
export const HARD_AT = 20;
export const SOFT_LOCK_SEC = 15 * 60;

export type PreCount =
  | { ok: true; count: number }
  | { ok: false; kind: 'none' }
  | { ok: false; kind: 'soft'; retryAfterSec: number }
  | { ok: false; kind: 'hard' };

export async function preCount(sql: any, userId: string): Promise<PreCount> {
  const rows = await sql`
    UPDATE mfa.factors SET failed_count = least(failed_count + 1, ${HARD_AT})
     WHERE user_id = ${userId} AND hard_locked_at IS NULL AND (locked_until IS NULL OR locked_until <= now())
    RETURNING failed_count`;
  if (rows.length) return { ok: true, count: Number(rows[0].failed_count) };
  const st = await sql`
    SELECT hard_locked_at IS NOT NULL AS hard,
           greatest(0, ceil(extract(epoch from (locked_until - now()))))::int AS left_sec
      FROM mfa.factors WHERE user_id = ${userId}`;
  if (!st.length) return { ok: false, kind: 'none' };
  if (st[0].hard) return { ok: false, kind: 'hard' };
  return { ok: false, kind: 'soft', retryAfterSec: Math.max(1, Number(st[0].left_sec ?? 1)) };
}

/** Başarısız doğrulamadan sonra: kilit gerekiyorsa koyar. Dönen: konan kilit (yoksa null). */
export async function onFailure(sql: any, userId: string, count: number): Promise<null | { hard: boolean }> {
  if (count >= HARD_AT) {
    await sql`UPDATE mfa.factors SET hard_locked_at = now(), last_lockout_at = now() WHERE user_id = ${userId}`;
    return { hard: true };
  }
  if (count % SOFT_EVERY === 0) {
    await sql`UPDATE mfa.factors SET locked_until = now() + make_interval(secs => ${SOFT_LOCK_SEC}), last_lockout_at = now()
               WHERE user_id = ${userId}`;
    return { hard: false };
  }
  return null;
}

/** Başarı (kodu tüketen transaction'ın içinde). */
export async function onSuccess(tx: any, userId: string): Promise<void> {
  await tx`UPDATE mfa.factors SET failed_count = 0, locked_until = NULL WHERE user_id = ${userId}`;
}
