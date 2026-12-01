/**
 * §7.6 eklenti: clamd INSTREAM istemcisi (`DOCS_SCANNER=clamd`, varsayılan KAPALI; kurulum/açma
 * Mert onayı, S3). Şartname dosya adını `scanner.ts` diye geçirir; görev tanımı gereği `clamd.ts`.
 * Import yan etkisiz: soket yalnız `clamdInstream` çağrılınca açılır; `DOCS_SCANNER=off` iken
 * `scanUpload` soket açmaz.
 *
 * Protokol: `zINSTREAM\0`, ardından parçalar (4 bayt büyük-sonlu uzunluk + veri), sonlandırıcı 4 sıfır
 * bayt. Cevap: `stream: OK\0` | `stream: <imza> FOUND\0` | `... ERROR\0`. Temizlenmiş düz bayt gönderilir.
 */
import { createConnection, type Socket } from 'node:net';
import type { ScanStatus } from './types.js';

export const CLAMD_TIMEOUT_MS = 30_000;
/** INSTREAM parça boyutu (clamd StreamMaxLength'ten bağımsız; küçük parça = düşük bellek). */
export const CLAMD_CHUNK = 64 * 1024;
const REPLY_MAX = 4096;

/** routes-shared.ts ScanFn ile yapısal olarak aynı: (bytes) → 'clean' | 'found' | 'error'. */
export type ClamdVerdict = 'clean' | 'found' | 'error';

export interface ClamdOptions {
  socketPath: string;
  timeoutMs?: number;
  chunkSize?: number;
  /** Test için bağlantı fabrikası. */
  connect?: (path: string) => Socket;
}

/** INSTREAM çerçevesi (test edilebilir, saf): komut + parçalar + 0 uzunluklu sonlandırıcı. */
export function instreamFrames(bytes: Uint8Array, chunkSize = CLAMD_CHUNK): Buffer[] {
  if (!(chunkSize >= 1)) throw new RangeError('chunkSize');
  const out: Buffer[] = [Buffer.from('zINSTREAM\0', 'latin1')];
  for (let o = 0; o < bytes.length; o += chunkSize) {
    const part = bytes.subarray(o, Math.min(bytes.length, o + chunkSize));
    const h = Buffer.alloc(4);
    h.writeUInt32BE(part.length, 0);
    out.push(h, Buffer.from(part.buffer, part.byteOffset, part.length));
  }
  out.push(Buffer.alloc(4));
  return out;
}

/** clamd cevabını sınıflar. Bilinmeyen her şey 'error'. */
export function parseClamdReply(reply: string): ClamdVerdict {
  const r = reply.replace(/[\0\r\n]+$/g, '');
  if (/^stream: OK$/.test(r)) return 'clean';
  if (/^stream: .+ FOUND$/.test(r)) return 'found';
  return 'error';
}

export function clamdInstream(bytes: Uint8Array, o: ClamdOptions): Promise<ClamdVerdict> {
  const timeoutMs = o.timeoutMs ?? CLAMD_TIMEOUT_MS;
  return new Promise((resolve) => {
    let done = false;
    let reply = '';
    let sock: Socket;
    let timer: NodeJS.Timeout | undefined;
    const finish = (v: ClamdVerdict) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock?.destroy();
      resolve(v);
    };
    try {
      sock = (o.connect ?? ((p: string) => createConnection({ path: p })))(o.socketPath);
    } catch {
      resolve('error');
      return;
    }
    timer = setTimeout(() => finish('error'), timeoutMs);
    sock.on('error', () => finish('error'));
    sock.on('data', (d: Buffer) => {
      reply += d.toString('latin1');
      if (reply.length > REPLY_MAX) return finish('error');
      const nul = reply.indexOf('\0');
      if (nul >= 0) finish(parseClamdReply(reply.slice(0, nul)));
    });
    sock.on('end', () => finish(reply ? parseClamdReply(reply) : 'error'));
    sock.on('close', () => finish(reply ? parseClamdReply(reply) : 'error'));
    sock.on('connect', () => {
      for (const f of instreamFrames(bytes, o.chunkSize ?? CLAMD_CHUNK)) sock.write(f);
    });
  });
}

/** `scanner_unavailable` ve `malware_detected` eşlemesi (§7.6, §5.3). */
export type ScanUploadResult =
  | { ok: true; scanStatus: ScanStatus }
  | { ok: false; status: 422; code: 'rejected_content'; reason: 'malware_detected' }
  | { ok: false; status: 503; code: 'scanner_unavailable' };

export interface ScannerCfg { scanner: 'off' | 'clamd'; scannerSocket: string; scannerFail: 'closed' | 'open' }

/**
 * §5.4 adım 11. `off` → soket açılmaz, `not_scanned`. `clamd`: OK → clean; FOUND → 422;
 * hata/zaman aşımı → closed: 503 scanner_unavailable, open: kabul + scan_status 'error'.
 */
export async function scanUpload(
  bytes: Uint8Array,
  cfg: ScannerCfg,
  scan: (b: Uint8Array) => Promise<ClamdVerdict> = (b) => clamdInstream(b, { socketPath: cfg.scannerSocket }),
): Promise<ScanUploadResult> {
  if (cfg.scanner !== 'clamd') return { ok: true, scanStatus: 'not_scanned' };
  let v: ClamdVerdict;
  try { v = await scan(bytes); } catch { v = 'error'; }
  if (v === 'clean') return { ok: true, scanStatus: 'clean' };
  if (v === 'found') return { ok: false, status: 422, code: 'rejected_content', reason: 'malware_detected' };
  if (cfg.scannerFail === 'open') return { ok: true, scanStatus: 'error' };
  return { ok: false, status: 503, code: 'scanner_unavailable' };
}

/** routes-shared ScanFn fabrikası: `rt.scan = createClamdScan(cfg.scannerSocket)`. */
export function createClamdScan(socketPath: string, timeoutMs = CLAMD_TIMEOUT_MS): (b: Uint8Array) => Promise<ClamdVerdict> {
  return (b) => clamdInstream(b, { socketPath, timeoutMs });
}
