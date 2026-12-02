/**
 * SPEC-2FA §6 ortak — ikinci faktör sayacı (DB, `mfa.factors`). Restart ve şifre başarısı sıfırlamaz.
 * Kod kabul eden her uçta doğrulamadan ÖNCE tek koşullu UPDATE (autocommit) ile ön sayım:
 * eşzamanlı istekler satır kilidinde sıralanır, her biri kendi sayısını görür.
 * Her 5. sayı 15 dk yumuşak kilit, 20. sayı sert kilit (yalnız SA unlock/reset açar).
 * [v3] SEC-03: kilit ÖN SAYIMDA konur (önceden yalnız başarısızlıktan sonra konuyordu; arada gelen
 * eşzamanlı istekler kilide takılmadan doğrulanıyordu). Kilidi koyan istek doğru kod verirse kendi
 * kilidini kaldırır (`onSuccess(…, pc)`); başarı yolu başkasının koyduğu sert kilide saygı gösterir.
 */
export const SOFT_EVERY = 5;
export const HARD_AT = 20;
export const SOFT_LOCK_SEC = 15 * 60;

export type PreCountOk = { ok: true; count: number; provisional: 'soft' | 'hard' | null };
export type PreCount =
  | PreCountOk
  | { ok: false; kind: 'none' }
  | { ok: false; kind: 'soft'; retryAfterSec: number }
  | { ok: false; kind: 'hard' };

export async function preCount(sql: any, userId: string): Promise<PreCount> {
  const rows = await sql`
    UPDATE mfa.factors SET
           failed_count = least(failed_count + 1, ${HARD_AT}),
           hard_locked_at = CASE WHEN failed_count + 1 >= ${HARD_AT} THEN now() ELSE hard_locked_at END,
           locked_until = CASE WHEN failed_count + 1 < ${HARD_AT} AND (failed_count + 1) % ${SOFT_EVERY} = 0
                               THEN now() + make_interval(secs => ${SOFT_LOCK_SEC}) ELSE locked_until END
     WHERE user_id = ${userId} AND hard_locked_at IS NULL AND (locked_until IS NULL OR locked_until <= now())
    RETURNING failed_count`;
  if (rows.length) {
    const count = Number(rows[0].failed_count);
    return { ok: true, count, provisional: count >= HARD_AT ? 'hard' : count % SOFT_EVERY === 0 ? 'soft' : null };
  }
  const st = await sql`
    SELECT hard_locked_at IS NOT NULL AS hard,
           greatest(0, ceil(extract(epoch from (locked_until - now()))))::int AS left_sec
      FROM mfa.factors WHERE user_id = ${userId}`;
  if (!st.length) return { ok: false, kind: 'none' };
  if (st[0].hard) return { ok: false, kind: 'hard' };
  return { ok: false, kind: 'soft', retryAfterSec: Math.max(1, Number(st[0].left_sec ?? 1)) };
}

/**
 * Başarısız doğrulamadan sonra: kilit gerekiyorsa (yeniden) koyar ve `last_lockout_at` yazar. Kilit ön
 * sayımda zaten konmuştur; burada yeniden yazılması araya giren başka bir başarının onu kaldırdığı
 * durumda da kilidin yerinde olmasını sağlar. Dönen: konan kilit (yoksa null).
 */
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

/**
 * Başarı (kodu tüketen transaction'ın içinde). `pc` bu isteğin ön sayımı: sert kilidi bu istek
 * koyduysa kaldırılır; başkası koyduysa (ön sayımdan sonra) başarı SAYILMAZ → false, çağıran
 * transaction'ı geri alır (kod tüketimi de geri alınır) ve 429 `mfa_locked` döner.
 */
export async function onSuccess(tx: any, userId: string, pc?: PreCountOk): Promise<boolean> {
  const ownHard = pc?.provisional === 'hard';
  const r = await tx`
    UPDATE mfa.factors SET failed_count = 0, locked_until = NULL,
           hard_locked_at = CASE WHEN ${ownHard} THEN NULL ELSE hard_locked_at END
     WHERE user_id = ${userId} AND (hard_locked_at IS NULL OR ${ownHard})
    RETURNING 1`;
  return r.length === 1;
}
