/**
 * Hız kovaları, eşzamanlılık semaforları, kullanıcı yükleme kilidi, RSS bekçisi ve gövde süresi
 * bekçisi (SPEC-DOCS §5.4 adım 1/3/6/7, §5.5 indirme, §5.6). Import YAN ETKİSİZDİR: durum yalnız
 * createDocsLimits() çağrılınca (registerDocsRoutes, yani bayrak açıkken) oluşur; zamanlayıcı
 * yalnız gövde okunurken ve indirme akışı sürerken kurulur.
 *
 * Kovalar bellek içi, sınırlı Map'lerdir (login-guard.ts deseni; en çok 5000 anahtar, en eskiler
 * budanır). Restart'ta sıfırlanır; günlük ve çöp kotası DB'den ölçülür (handlers/files-upload.ts).
 */
import { DocsHttpError } from './http.js';
import { logDocsEvent } from './log.js';
import { DOCS_LIMITS, type DocsAuth, type RateBucket, type RateCheck, type RateDenial } from './types.js';
import type { Context } from 'hono';

export const RATE_WINDOW_MS = 10 * 60 * 1000;
export const RATE_MAX_KEYS = 5000;

/** §5.6 kova sınırları (10 dk pencere). */
export const RATE_LIMITS = {
  uploadPerUser: 20,
  uploadPerIp: 40,
  readPerUser: 300,
  denyPerUser: 30,
} as const;

/** Semafor/kilit doluyken verilen bekleme (sn). */
export const BUSY_RETRY_S = 5;

// ─────────────────────────────────────────────────────────────────────────────
// Kayan pencere sayacı
// ─────────────────────────────────────────────────────────────────────────────

export class WindowCounter {
  private readonly hits = new Map<string, number[]>();
  constructor(readonly limit: number, readonly windowMs: number = RATE_WINDOW_MS, readonly maxKeys: number = RATE_MAX_KEYS) {}

  private live(key: string, now: number): number[] {
    const arr = this.hits.get(key);
    if (!arr) return [];
    const from = now - this.windowMs;
    while (arr.length && (arr[0] ?? 0) <= from) arr.shift();
    if (!arr.length) this.hits.delete(key);
    return arr;
  }

  /** Penceredeki sayı. */
  count(key: string, now: number): number { return this.live(key, now).length; }

  /** Sınır doluysa kalan bekleme (ms, > 0); değilse 0. Saymaz. */
  waitMs(key: string, now: number): number {
    const arr = this.live(key, now);
    if (arr.length < this.limit) return 0;
    return Math.max(1, (arr[arr.length - this.limit] ?? now) + this.windowMs - now);
  }

  /** Bir vuruş kaydeder; yeni sayıyı döner. */
  note(key: string, now: number): number {
    const arr = this.live(key, now);
    arr.push(now);
    if (!this.hits.has(key)) {
      this.hits.set(key, arr);
      this.prune(now);
    }
    return arr.length;
  }

  /** Sınır boşsa sayar ve 0 döner; doluysa saymadan bekleme ms döner. */
  take(key: string, now: number): number {
    const w = this.waitMs(key, now);
    if (w > 0) return w;
    this.note(key, now);
    return 0;
  }

  get size(): number { return this.hits.size; }

  private prune(now: number): void {
    if (this.hits.size <= this.maxKeys) return;
    // Önce süresi dolanlar, sonra en eski eklenenler (Map ekleme sırası).
    for (const k of [...this.hits.keys()]) { this.live(k, now); if (this.hits.size <= this.maxKeys) return; }
    for (const k of this.hits.keys()) { if (this.hits.size <= this.maxKeys) break; this.hits.delete(k); }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Semafor ve kilit
// ─────────────────────────────────────────────────────────────────────────────

export type Release = () => void;

function once(fn: () => void): Release {
  let done = false;
  return () => { if (!done) { done = true; fn(); } };
}

export class Semaphore {
  private used = 0;
  private readonly waiters: Array<(r: Release | null) => void> = [];
  constructor(readonly max: number) {}

  get inUse(): number { return this.used; }

  private grant(): Release {
    this.used++;
    return once(() => {
      this.used--;
      const next = this.waiters.shift();
      if (next) next(this.grant());
    });
  }

  /** Hemen alınabiliyorsa bırakma fonksiyonu, değilse null. */
  tryAcquire(): Release | null {
    if (this.used >= this.max || this.waiters.length) return null;
    return this.grant();
  }

  /** En çok waitMs bekler (§5.4 adım 7: işleme sırası 10 sn); süre dolarsa null. */
  acquire(waitMs: number): Promise<Release | null> {
    const r = this.tryAcquire();
    if (r) return Promise.resolve(r);
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = (rel: Release | null) => { if (timer) clearTimeout(timer); resolve(rel); };
      this.waiters.push(waiter);
      timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, waitMs);
    });
  }
}

/** Kullanıcı başına tek yükleme (§5.4 adım 3, SEC-3). */
export class KeyLock {
  private readonly held = new Set<string>();
  tryLock(key: string): Release | null {
    if (this.held.has(key)) return null;
    this.held.add(key);
    return once(() => { this.held.delete(key); });
  }
  isHeld(key: string): boolean { return this.held.has(key); }
}

// ─────────────────────────────────────────────────────────────────────────────
// Limitler nesnesi
// ─────────────────────────────────────────────────────────────────────────────

export interface DocsLimits {
  /** routes.ts ortak ön adım 3 (§5.6): yükleme (kullanıcı + IP), okuma (kullanıcı), ret patlaması. */
  rate: RateCheck;
  /** 403/404 cevabından sonra çağrılır; sınır aşılınca tek `[docs] deny_burst` satırı. */
  noteDeny(userId: string): void;
  userUpload: KeyLock;
  /** [Sürüm 3, SEC-3] Kullanıcı başına eşzamanlı indirme 1: tek hesap global iki yuvayı birden tutamaz. */
  userDownload: KeyLock;
  recv: Semaphore;
  process: Semaphore;
  download: Semaphore;
  busy(): { receive: number; process: number; download: number };
}

export interface LimitsOpts {
  now?: () => number;
  /** IP anahtarı (yalnız kova için; log'a ve DB'ye yazılmaz). */
  ipOf?: (c: Context) => string;
}

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

export function realIpOf(c: Context): string {
  const v = c.req.header('x-real-ip');
  return v && v.length <= 64 ? v.trim() : 'unknown';
}

export function createDocsLimits(o: LimitsOpts = {}): DocsLimits {
  const now = o.now ?? Date.now;
  const ipOf = o.ipOf ?? realIpOf;
  const upUser = new WindowCounter(RATE_LIMITS.uploadPerUser);
  const upIp = new WindowCounter(RATE_LIMITS.uploadPerIp);
  const readUser = new WindowCounter(RATE_LIMITS.readPerUser);
  const deny = new WindowCounter(RATE_LIMITS.denyPerUser);
  const recv = new Semaphore(DOCS_LIMITS.recvGlobal);
  const proc = new Semaphore(DOCS_LIMITS.processGlobal);
  const dl = new Semaphore(DOCS_LIMITS.downloadGlobal);

  const deny429 = (ms: number): RateDenial => ({ code: 'rate_limited', retryAfter: secs(ms) });

  const rate: RateCheck = (bucket: RateBucket, auth: DocsAuth, c: Context) => {
    const t = now();
    const u = auth.userId;
    const d = deny.waitMs(u, t);
    if (d > 0) return deny429(d);
    if (bucket === 'upload') {
      const a = upUser.waitMs(u, t);
      if (a > 0) return deny429(a);
      const ip = ipOf(c);
      const b = upIp.waitMs(ip, t);
      if (b > 0) return deny429(b);
      upUser.note(u, t);
      upIp.note(ip, t);
      return null;
    }
    const w = readUser.take(u, t);
    return w > 0 ? deny429(w) : null;
  };

  return {
    rate,
    noteDeny(userId: string) {
      const n = deny.note(userId, now());
      if (n === RATE_LIMITS.denyPerUser) logDocsEvent('deny_burst', { user: userId });
    },
    userUpload: new KeyLock(),
    userDownload: new KeyLock(),
    recv,
    process: proc,
    download: dl,
    busy: () => ({ receive: recv.inUse, process: proc.inUse, download: dl.inUse }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// RSS bekçisi (§5.6, OPS-7)
// ─────────────────────────────────────────────────────────────────────────────

export const defaultRss = (): number => process.memoryUsage.rss();

/** rss > 420 MB → 503 busy. */
export function assertRssOk(rss: () => number): void {
  if (rss() > DOCS_LIMITS.rssGuardBytes) throw new DocsHttpError(503, 'busy', { retry_after: BUSY_RETRY_S });
}

// ─────────────────────────────────────────────────────────────────────────────
// Gövde alımı (§5.4 adım 6, SEC-3/OPS-6)
// ─────────────────────────────────────────────────────────────────────────────

export interface BodyGuardOpts {
  /** İstek gövdesi sınırı (DOCS_MAX_BYTES + 1 MiB). Aşılırsa 413 (akışla sayılır). */
  maxBytes: number;
  totalMs?: number;
  minRateAfterMs?: number;
  minBytesPerSec?: number;
  checkEveryMs?: number;
  slowMs?: number;
  now?: () => number;
  /** log alanı. */
  user?: string;
}

export const BODY_CHECK_EVERY_MS = 10_000;
export const BODY_EXTRA_BYTES = 1024 * 1024;

/**
 * İstek gövdesini sınırlı ve süreli okur. Content-Length beyanı sınırı aşıyorsa hiç okumadan 413.
 * Toplam 240 sn ya da 30. sn'den sonra her 10 sn'de ortalama < 16 KiB/s → okuma iptal, 408
 * body_timeout + `[docs] body_timeout`. 60 sn'yi aşan alım tek `[docs] slow_body` yazar.
 */
export async function readBodyGuarded(req: Request, o: BodyGuardOpts): Promise<Uint8Array> {
  const now = o.now ?? Date.now;
  const totalMs = o.totalMs ?? DOCS_LIMITS.bodyTotalMs;
  const minAfter = o.minRateAfterMs ?? DOCS_LIMITS.bodyMinRateAfterMs;
  const minRate = o.minBytesPerSec ?? DOCS_LIMITS.bodyMinBytesPerSec;
  const every = o.checkEveryMs ?? BODY_CHECK_EVERY_MS;
  const slowMs = o.slowMs ?? DOCS_LIMITS.slowBodyMs;

  const cl = req.headers.get('content-length');
  if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl.trim()) > o.maxBytes) throw new DocsHttpError(413, 'too_large');
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const ac = new AbortController();
  const t0 = now();
  let got = 0;
  let slowLogged = false;
  const chunks: Uint8Array[] = [];

  const check = () => {
    const el = now() - t0;
    if (!slowLogged && el > slowMs) { slowLogged = true; logDocsEvent('slow_body', { user: o.user, in: got, ms: el }); }
    if (el >= totalMs) ac.abort('total');
    else if (el >= minAfter && got / (el / 1000) < minRate) ac.abort('rate');
  };
  const onAbort = () => { reader.cancel().catch(() => {}); };
  ac.signal.addEventListener('abort', onAbort, { once: true });
  const iv = setInterval(check, every);
  const hard = setTimeout(() => ac.abort('total'), totalMs);
  try {
    for (;;) {
      let r: Awaited<ReturnType<typeof reader.read>>;
      try { r = await reader.read(); } catch (e) {
        if (ac.signal.aborted) break;
        throw e;
      }
      if (ac.signal.aborted) break;
      if (r.done) break;
      got += r.value.byteLength;
      if (got > o.maxBytes) {
        reader.cancel().catch(() => {});
        throw new DocsHttpError(413, 'too_large');
      }
      chunks.push(r.value);
    }
  } finally {
    clearInterval(iv);
    clearTimeout(hard);
    ac.signal.removeEventListener('abort', onAbort);
  }
  if (ac.signal.aborted) {
    logDocsEvent('body_timeout', { user: o.user, in: got, ms: now() - t0, st: 408 });
    throw new DocsHttpError(408, 'body_timeout');
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  chunks.length = 0;
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// İndirme akışı (§5.5): semafor akış bitene/kapanana ya da en geç 120 sn'ye kadar tutulur
// ─────────────────────────────────────────────────────────────────────────────

export const DOWNLOAD_CHUNK = 64 * 1024;

/**
 * Düz tamponu parça parça veren akış. Son parçada, iptalde (istemci kapattı) ya da holdMaxMs
 * dolunca semafor bırakılır ve tampon referansı düşer; süre dolarsa akış hata ile kesilir
 * (Content-Length tutmaz, istemci yarım dosyayı kabul etmez).
 */
export function streamWithRelease(buf: Uint8Array, release: Release, holdMaxMs: number = DOCS_LIMITS.downloadHoldMaxMs): ReadableStream<Uint8Array> {
  let off = 0;
  let data: Uint8Array | null = buf;
  let ctl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const done = () => { clearTimeout(timer); data = null; release(); };
  const timer = setTimeout(() => {
    const wasOpen = data !== null;
    done();
    if (wasOpen) { try { ctl?.error(new Error('docs: indirme süresi doldu')); } catch { /* kapalı */ } }
  }, holdMaxMs);
  return new ReadableStream<Uint8Array>({
    start(c) { ctl = c; },
    pull(ctrl) {
      try {
        if (!data || off >= data.byteLength) { done(); ctrl.close(); return; }
        const end = Math.min(off + DOWNLOAD_CHUNK, data.byteLength);
        ctrl.enqueue(data.subarray(off, end));
        off = end;
        if (off >= data.byteLength) { done(); ctrl.close(); }
      } catch (e) {
        done();
        throw e;
      }
    },
    cancel() { done(); },
  });
}
