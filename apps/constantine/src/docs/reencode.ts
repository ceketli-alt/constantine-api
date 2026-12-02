/**
 * §7.4 eklenti: sunucuda ImageMagick ile yeniden kodlama (`DOCS_IMAGE_REENCODE=im`, varsayılan KAPALI;
 * açmak Mert onayı, S4). Import yan etkisiz: süreç yalnız `createReencoder(...).run()` çağrılınca başlar.
 *
 *   unshare --net -- setpriv --reuid=65534 --regid=65534 --clear-groups -- nice -n 10 \
 *     convert -limit memory 192MiB -limit map 256MiB -limit time 20 <coder>:- \
 *     -auto-orient -strip -resize '4096x4096>' [-quality 85] <coder>:-
 *
 * - `<coder>` sniff sonucundan (`jpeg`/`png`); PNG PNG kalır.
 * - stdin/stdout; `MAGICK_TEMPORARY_PATH=<workDir>` (canlıda /var/lib/constantine-docs/work, nobody 0700;
 *   bu modül dizin oluşturmaz).
 * - Semafor 1 + kuyruk 3 (fazlası 503 busy); 25 sn'de süreç grubu SIGKILL → 422 sanitize_timeout.
 * - Çıktı yeniden sniff + §7.2'den geçer (`reencodeAndResanitize`).
 * - `sanitizer` eki: şartname `+im6` der, ama §4.1 DB kısıtı `^[a-z0-9-]{1,32}$` `+`'ya izin vermez;
 *   bu yüzden `-im6` eklenir (ör. `jpeg-strip-v1-im6`). Şartnameden bilinçli sapma (§4.1 ile çelişki).
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { DocKind, SanitizeFail, SanitizeOk, SanitizeResult } from './types.js';

export const REENCODE_SUFFIX = '-im6';
export const REENCODE_TIMEOUT_MS = 25_000;
export const REENCODE_QUEUE = 3;
/** stdout üst sınırı: çıktı DB byte_size kısıtını (15 MiB) aşamaz. */
export const REENCODE_MAX_OUT = 15_728_640;
const STDERR_MAX = 8192;

export type SpawnFn = (cmd: string, args: readonly string[], opts: SpawnOptions) => ChildProcess;

export interface ReencoderOptions {
  /** MAGICK_TEMPORARY_PATH (nobody, 0700). */
  workDir: string;
  timeoutMs?: number;
  spawn?: SpawnFn;
  /** Süreç grubunu öldürür (test sahtesi için). */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

export type ReencodeOutcome =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; status: 422; code: 'rejected_content'; reason: 'sanitize_timeout' | 'image_corrupt' }
  | { ok: false; status: 503; code: 'busy'; retry_after: number };

/** Kum havuzu öneki + convert argümanları (test edilebilir, saf). */
export function reencodeCommand(mime: 'image/jpeg' | 'image/png'): { cmd: string; args: string[] } {
  const coder = mime === 'image/jpeg' ? 'jpeg' : 'png';
  return {
    cmd: 'unshare',
    args: [
      '--net', '--', 'setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--',
      'nice', '-n', '10',
      'convert', '-limit', 'memory', '192MiB', '-limit', 'map', '256MiB', '-limit', 'time', '20',
      `${coder}:-`, '-auto-orient', '-strip', '-resize', '4096x4096>',
      ...(coder === 'jpeg' ? ['-quality', '85'] : []),
      `${coder}:-`,
    ],
  };
}

export interface Reencoder {
  run(bytes: Uint8Array, mime: 'image/jpeg' | 'image/png'): Promise<ReencodeOutcome>;
  /** Test/gözlem: çalışan + bekleyen. */
  readonly busy: { active: number; queued: number };
}

export function createReencoder(o: ReencoderOptions): Reencoder {
  const spawn: SpawnFn = o.spawn ?? ((c, a, s) => nodeSpawn(c, a as string[], s));
  const kill = o.kill ?? ((pid, sig) => { try { process.kill(-pid, sig); } catch { /* süreç zaten yok */ } });
  const timeoutMs = o.timeoutMs ?? REENCODE_TIMEOUT_MS;
  let active = 0;
  const waiters: Array<() => void> = [];

  const acquire = (): Promise<boolean> => {
    if (active === 0) { active = 1; return Promise.resolve(true); }
    if (waiters.length >= REENCODE_QUEUE) return Promise.resolve(false);
    return new Promise((res) => waiters.push(() => res(true)));
  };
  const release = () => {
    const w = waiters.shift();
    if (w) w(); else active = 0;
  };

  const once = (bytes: Uint8Array, mime: 'image/jpeg' | 'image/png'): Promise<ReencodeOutcome> => new Promise((resolve) => {
    const { cmd, args } = reencodeCommand(mime);
    let done = false;
    const chunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let child: ChildProcess;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: ReencodeOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const corrupt = (): ReencodeOutcome => ({ ok: false, status: 422, code: 'rejected_content', reason: 'image_corrupt' });
    try {
      child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true, // kendi süreç grubu: zaman aşımında -pid ile tüm grup öldürülür
        env: { PATH: '/usr/bin:/bin', MAGICK_TEMPORARY_PATH: o.workDir, MAGICK_TMPDIR: o.workDir },
      });
    } catch {
      resolve(corrupt());
      return;
    }
    timer = setTimeout(() => {
      if (child.pid) kill(child.pid, 'SIGKILL');
      finish({ ok: false, status: 422, code: 'rejected_content', reason: 'sanitize_timeout' });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => {
      outLen += d.length;
      if (outLen > REENCODE_MAX_OUT) {
        if (child.pid) kill(child.pid, 'SIGKILL');
        finish(corrupt());
        return;
      }
      chunks.push(d);
    });
    child.stderr?.on('data', (d: Buffer) => { errLen += d.length; if (errLen > STDERR_MAX) child.stderr?.removeAllListeners('data'); });
    child.stdin?.on('error', () => { /* EPIPE: süreç erken çıktı; çıkış koduyla karar verilir */ });
    child.on('error', () => finish(corrupt()));
    child.on('close', (code, signal) => {
      if (code === 0 && !signal && outLen > 0) {
        const b = Buffer.concat(chunks);
        finish({ ok: true, bytes: new Uint8Array(b.buffer, b.byteOffset, b.length) });
      } else {
        finish(corrupt());
      }
    });
    child.stdin?.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length));
  });

  return {
    get busy() { return { active, queued: waiters.length }; },
    async run(bytes, mime) {
      if (!(await acquire())) return { ok: false, status: 503, code: 'busy', retry_after: 5 };
      try {
        return await once(bytes, mime);
      } finally {
        release();
      }
    },
  };
}

export type ReencodeFlowResult = SanitizeResult | { ok: false; status: 503; code: 'busy'; retry_after: number };

/**
 * §5.4 adım 10: temizlenmiş görüntü → yeniden kodla → çıktı yeniden sniff + §7.2. PDF dokunulmaz.
 * Çıktının türü girdiyle aynı olmalı (PNG PNG kalır); değilse 422 image_corrupt.
 */
export async function reencodeAndResanitize(
  first: SanitizeOk,
  kind: DocKind,
  reencoder: Reencoder,
  sanitize: (b: Uint8Array, k: DocKind) => SanitizeResult | Promise<SanitizeResult>,
): Promise<ReencodeFlowResult> {
  if (first.mime === 'application/pdf') return first;
  const r = await reencoder.run(first.bytes, first.mime);
  if (!r.ok) {
    if (r.status === 503) return r;
    return { ok: false, status: 422, code: 'rejected_content', reason: r.reason } satisfies SanitizeFail;
  }
  const second = await sanitize(r.bytes, kind);
  if (!second.ok) return second;
  if (second.mime !== first.mime) return { ok: false, status: 422, code: 'rejected_content', reason: 'image_corrupt' };
  return { ...second, sanitizer: `${first.sanitizer}${REENCODE_SUFFIX}` };
}
