/**
 * Giriş denemesi koruması (Crystall ERP Karar 10, 30 Kas 2026).
 *
 * İki ayrı katman:
 *  1) Hesap sayacı: aynı e-postaya 15 dk içinde 5 yanlış deneme → hesap 15 dk kilit.
 *     Var olmayan e-postalar da aynı şekilde sayılır; böylece kilit davranışı
 *     hesabın var olup olmadığını ele vermez.
 *  2) Adres sınırı: aynı IP'den 15 dk içinde 30 yanlış deneme → o IP 15 dk bekler.
 *     Tek bir yerden çok hesaba deneme yapılmasını yavaşlatır.
 *
 * Deneme, şifre kontrolünden ÖNCE (beginAttempt, eşzamanlı) sayılır. Sonra sayılsaydı
 * aynı anda gönderilen yüzlerce istek, ilk hata yazılmadan kapıdan geçerdi.
 * Başarılı girişte bu ön kayıt geri alınır (recordSuccess).
 *
 * Durum bellekte tutulur (api-constantine tek süreç, fork mode). Süreç yeniden
 * başlarsa sayaçlar sıfırlanır; kilit kısa süreli olduğu için kabul edilebilir.
 * Kilit süre dolunca kendiliğinden açılır ya da yönetici açar.
 */

export const ACCOUNT_MAX_FAILS = 5;
export const IP_MAX_FAILS = 30;
export const WINDOW_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;
export const MAX_EMAIL_LEN = 254;
export const MAX_PASSWORD_LEN = 1024;

interface Counter {
  fails: number[];      // pencere içindeki deneme zamanları (ms)
  lockedUntil: number;  // 0 = kilit yok
  lockedAt: number;     // kilidi koyan denemenin zamanı (başarılıysa geri alınır)
}

const accounts = new Map<string, Counter>();
const ips = new Map<string, Counter>();

/**
 * Hesap anahtarı. Girdi önce isValidLoginInput ile yalnız ASCII'ye indirgenir;
 * ASCII'de JS toLowerCase ile Postgres lower() aynı sonucu verir (Türkçe "İ" gibi
 * harflerle aynı hesaba farklı sayaçla ulaşılamaz).
 */
export function normEmail(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

/** E-posta: ≤254, yalnız ASCII, içinde @. Şifre: ≤1024. Aksi halde tek tip hata. */
export function isValidLoginInput(email: unknown, password: unknown): boolean {
  if (typeof email !== 'string' || typeof password !== 'string') return false;
  const e = email.trim();
  if (!e || e.length > MAX_EMAIL_LEN || !e.includes('@')) return false;
  if (/[^\x21-\x7E]/.test(e)) return false; // yalnız görünür ASCII, boşluk yok
  if (!password || password.length > MAX_PASSWORD_LEN) return false;
  return true;
}

function prune(c: Counter, now: number): void {
  const from = now - WINDOW_MS;
  while (c.fails.length && (c.fails[0] ?? 0) <= from) c.fails.shift();
  if (c.lockedUntil && c.lockedUntil <= now) { c.lockedUntil = 0; c.lockedAt = 0; }
}

function lockRemainingMs(map: Map<string, Counter>, key: string, now: number): number {
  const c = map.get(key);
  if (!c) return 0;
  prune(c, now);
  return c.lockedUntil > now ? c.lockedUntil - now : 0;
}

function bump(map: Map<string, Counter>, key: string, max: number, now: number): void {
  let c = map.get(key);
  if (!c) { c = { fails: [], lockedUntil: 0, lockedAt: 0 }; map.set(key, c); }
  prune(c, now);
  c.fails.push(now);
  if (c.fails.length >= max) {
    c.lockedUntil = now + LOCK_MS;
    c.lockedAt = now;
    c.fails = [];
  }
}

export interface Attempt { key: string; ip: string; at: number }

export type GuardResult =
  | { ok: true; attempt: Attempt }
  | { ok: false; scope: 'account' | 'ip'; retryAfterSec: number };

/**
 * Şifre kontrolünden önce, await olmadan çağrılır. Kilit varsa reddeder; yoksa
 * denemeyi hemen sayar (hata varsayılır). Bu denemenin kendisi sınırı doldurursa
 * kilit konur ama bu deneme yine değerlendirilir (5. deneme hakkı).
 */
export function beginAttempt(email: string, ip: string, now = Date.now()): GuardResult {
  const key = normEmail(email);
  const ipMs = lockRemainingMs(ips, ip, now);
  if (ipMs > 0) return { ok: false, scope: 'ip', retryAfterSec: Math.ceil(ipMs / 1000) };
  const accMs = lockRemainingMs(accounts, key, now);
  if (accMs > 0) return { ok: false, scope: 'account', retryAfterSec: Math.ceil(accMs / 1000) };
  bump(accounts, key, ACCOUNT_MAX_FAILS, now);
  bump(ips, ip, IP_MAX_FAILS, now);
  sweep(now);
  return { ok: true, attempt: { key, ip, at: now } };
}

/** Geçersiz girdi (çok uzun, ASCII dışı): yalnız IP sayacına yazılır, hesap anahtarı açılmaz. */
export function recordInvalidInput(ip: string, now = Date.now()): GuardResult {
  const ipMs = lockRemainingMs(ips, ip, now);
  if (ipMs > 0) return { ok: false, scope: 'ip', retryAfterSec: Math.ceil(ipMs / 1000) };
  bump(ips, ip, IP_MAX_FAILS, now);
  sweep(now);
  return { ok: true, attempt: { key: '', ip, at: now } };
}

/**
 * Başarılı giriş: hesap sayacı sıfırlanır; bu denemenin IP sayacına yazdığı kayıt
 * geri alınır (doğru şifreyle giren kimse IP sınırını doldurmasın).
 */
export function recordSuccess(a: Attempt): void {
  accounts.delete(a.key);
  const c = ips.get(a.ip);
  if (!c) return;
  const i = c.fails.lastIndexOf(a.at);
  if (i >= 0) c.fails.splice(i, 1);
  if (c.lockedAt === a.at) { c.lockedUntil = 0; c.lockedAt = 0; }
}

/**
 * Yönetici kilidi açar (ya da şifre sıfırlar). Hesap kilidini kaldırır; aynı anda
 * bütün IP kilitlerini de kaldırır (yönetici hangi IP'nin kilitli olduğunu bilemez;
 * kullanıcı sayısı küçük, bunun bir sakıncası yok). Herhangi bir kilit vardıysa true.
 */
export function unlockAccount(email: string, now = Date.now()): boolean {
  const key = normEmail(email);
  let wasLocked = lockRemainingMs(accounts, key, now) > 0;
  accounts.delete(key);
  for (const [k, c] of ips) {
    if (lockRemainingMs(ips, k, now) > 0) wasLocked = true;
    c.lockedUntil = 0; c.lockedAt = 0; c.fails = [];
  }
  return wasLocked;
}

/** Bellek şişmesin: süresi dolmuş, boş sayaçları at. */
let lastSweep = 0;
function sweep(now: number): void {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const map of [accounts, ips]) {
    for (const [k, c] of map) {
      prune(c, now);
      if (!c.fails.length && !c.lockedUntil) map.delete(k);
    }
  }
}

/**
 * İstemci IP'si. API yalnız 127.0.0.1'de dinliyor ve önündeki nginx
 * X-Real-IP'yi $remote_addr ile eziyor; bu yüzden başlık güvenilir.
 */
export function clientIp(header: (name: string) => string | undefined): string {
  const real = header('x-real-ip')?.trim();
  if (real) return real;
  const fwd = header('x-forwarded-for')?.split(',').pop()?.trim();
  return fwd || 'unknown';
}

/** Testler için. */
export function _resetLoginGuard(): void {
  accounts.clear();
  ips.clear();
  lastSweep = 0;
}

export const LOGIN_FAILED_MESSAGE = 'Kullanıcı bilgileri veya şifre hatalı';
export const LOGIN_LOCKED_MESSAGE = 'Çok fazla hatalı deneme. 15 dakika sonra tekrar deneyin.';
