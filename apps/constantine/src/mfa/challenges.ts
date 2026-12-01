/**
 * SPEC-2FA §6.3 — `mfa_token` (JWT değil): 32 bayt rastgele, base64url. Bellekte
 * sha256(token) → {userId, email, exp, attempts}; en çok 500 kayıt (en eski atılır); süre dolanlar
 * ekleme/okuma sırasında temizlenir (timer yok). Restart'ta kaybolur.
 * `take` eşzamanlıdır (get + delete): çağıran bunu ilk await'ten ÖNCE yapar; başarısızlıkta `putBack`.
 */
import { createHash, randomBytes } from 'node:crypto';

export const CHALLENGE_TTL_SEC = 300;
export const CHALLENGE_MAX_ATTEMPTS = 5;
const MAX_ENTRIES = 500;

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
      map.set(key, ch);
    },
    deleteForUser(userId: string): void {
      for (const [k, v] of map) if (v.userId === userId) map.delete(k);
    },
    size: () => map.size,
  };
}
export type ChallengeStore = ReturnType<typeof createChallengeStore>;
