/**
 * SPEC-2FA §6.3 — `mfa_token` (JWT değil): 32 bayt rastgele, base64url. Bellekte
 * sha256(token) → {userId, email, exp, attempts}; en çok 500 kayıt (en eski atılır); süre dolanlar
 * ekleme/okuma sırasında temizlenir (timer yok). Restart'ta kaybolur.
 * [v3] SEC-06: kişi başı en çok 3 bekleyen challenge (yeni gelen, o kişinin en eskisini atar). Tek bir
 * hesabın şifresini bilen biri doğru şifreli girişlerle başkalarının ikinci adımını düşüremez; genel
 * sınır yalnız bellek tavanıdır (500'e ulaşmak için 167 ayrı hesabın şifresi gerekir).
 * `take` eşzamanlıdır (get + delete): çağıran bunu ilk await'ten ÖNCE yapar; başarısızlıkta `putBack`.
 */
import { createHash, randomBytes } from 'node:crypto';

export const CHALLENGE_TTL_SEC = 300;
export const CHALLENGE_MAX_ATTEMPTS = 5;
const MAX_ENTRIES = 500;
export const CHALLENGE_MAX_PER_USER = 3;

export interface Challenge { userId: string; email: string; exp: number; attempts: number }

export function createChallengeStore(now: () => number = () => Date.now()) {
  const map = new Map<string, Challenge>();
  const h = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');
  const prune = () => {
    const t = now();
    for (const [k, v] of map) if (v.exp <= t) map.delete(k);
  };
  return {
    issue(userId: string, email: string): string {
      prune();
      // Ekleme sırası = yaş: kişinin ilk bulunan kaydı en eskisidir.
      const own = [...map].filter(([, v]) => v.userId === userId).map(([k]) => k);
      while (own.length >= CHALLENGE_MAX_PER_USER) map.delete(own.shift()!);
      while (map.size >= MAX_ENTRIES) map.delete(map.keys().next().value!);
      const token = randomBytes(32).toString('base64url');
      map.set(h(token), { userId, email, exp: now() + CHALLENGE_TTL_SEC * 1000, attempts: 0 });
      return token;
    },
    /** Eşzamanlı: bulunursa haritadan ÇIKARILIR. Süresi dolmuşsa null. */
    take(token: unknown): { key: string; ch: Challenge } | null {
      if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
      const key = h(token);
      const ch = map.get(key);
      if (!ch) return null;
      map.delete(key);
      if (ch.exp <= now()) { prune(); return null; }
      return { key, ch };
    },
    /** Başarısızlıkta geri koy (süre dolmamış ve deneme hakkı kalmışsa). */
    putBack(key: string, ch: Challenge): void {
      if (ch.exp <= now() || ch.attempts >= CHALLENGE_MAX_ATTEMPTS) return;
      let n = 0;
      for (const v of map.values()) if (v.userId === ch.userId) n++;
      if (n >= CHALLENGE_MAX_PER_USER) return;   // bu arada daha yenileri verildi
      map.set(key, ch);
    },
    deleteForUser(userId: string): void {
      for (const [k, v] of map) if (v.userId === userId) map.delete(k);
    },
    size: () => map.size,
  };
}
export type ChallengeStore = ReturnType<typeof createChallengeStore>;
