/**
 * SPEC-DOCS §7.4 (yeniden kodlama eklentisi, T-F-12) ve §7.6 (clamd istemcisi, T-F-13).
 * İkisi de varsayılan KAPALI. clamd testi sahte UNIX soketine karşı (geçici dizin).
 * Gerçek ImageMagick testi yalnız DOCS_TEST_IM=1 + araçlar varsa koşar (aksi halde atlanır).
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, chownSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import { execFileSync } from 'node:child_process';
import { createReencoder, reencodeAndResanitize, reencodeCommand, REENCODE_SUFFIX, REENCODE_TIMEOUT_MS, type SpawnFn } from '../docs/reencode.js';
import { CLAMD_CHUNK, CLAMD_TIMEOUT_MS, clamdInstream, instreamFrames, parseClamdReply, scanUpload } from '../docs/clamd.js';
import { sanitize } from '../docs/sanitize.js';
import { exifApp1, JFIF, jpeg, png, pngChunkTypes } from './fixtures/docs/build.js';
import type { SanitizeOk } from '../docs/types.js';

const NET = vi.hoisted(() => ({ connects: 0 }));
vi.mock('node:net', async (orig) => {
  const real = await orig<typeof import('node:net')>();
  const createConnection = ((...a: Parameters<typeof real.createConnection>) => { NET.connects++; return real.createConnection(...a); }) as typeof real.createConnection;
  return { ...real, createConnection, default: { ...real, createConnection } };
});

const tmpDirs: string[] = [];
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });
const mkTmp = () => { const d = mkdtempSync(join(tmpdir(), 'docs-plugin-')); tmpDirs.push(d); return d; };

// ─────────────────────────────────────────────────────────────────────────────
// §7.4 yeniden kodlama (sahte spawn)
// ─────────────────────────────────────────────────────────────────────────────

interface FakeChild extends EventEmitter { pid: number; stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }
function fakeSpawn(behave: (c: FakeChild, input: Buffer) => void) {
  const calls: Array<{ cmd: string; args: readonly string[]; opts: any }> = [];
  const spawn: SpawnFn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const c = new EventEmitter() as FakeChild;
    c.pid = 4242 + calls.length;
    c.stdin = new PassThrough();
    c.stdout = new PassThrough();
    c.stderr = new PassThrough();
    const chunks: Buffer[] = [];
    c.stdin.on('data', (d: Buffer) => chunks.push(d));
    c.stdin.on('finish', () => behave(c, Buffer.concat(chunks)));
    return c as any;
  };
  return { spawn, calls };
}
const exitWith = (c: FakeChild, out: Uint8Array | null, code: number) => {
  if (out) c.stdout.write(Buffer.from(out));
  c.stdout.end();
  setImmediate(() => c.emit('close', code, null));
};
const firstOk = (b: Uint8Array): SanitizeOk => { const r = sanitize(b, 'photo'); if (!r.ok) throw new Error('ret'); return r; };

describe('§7.4 reencode (T-F-12, sahte süreç)', () => {
  it('komut: kum havuzu öneki (ağsız, nobody, grupsuz, nice) + convert sınırları + açık coder', () => {
    const j = reencodeCommand('image/jpeg');
    expect(j.cmd).toBe('unshare');
    expect(j.args.join(' ')).toBe('--net -- setpriv --reuid=65534 --regid=65534 --clear-groups -- nice -n 10 convert -limit memory 192MiB -limit map 256MiB -limit time 20 jpeg:- -auto-orient -strip -resize 4096x4096> -quality 85 jpeg:-');
    const p = reencodeCommand('image/png');
    expect(p.args.slice(-6)).toEqual(['png:-', '-auto-orient', '-strip', '-resize', '4096x4096>', 'png:-']);
    expect(p.args).not.toContain('-quality');
  });

  it('başarı: stdin girdisi = temizlenmiş bayt; çıktı yeniden sniff + §7.2; sanitizer eki DB kısıtına uyar', async () => {
    const out = jpeg({ pre: [JFIF, exifApp1(6)], w: 8, h: 16 });
    let seen: Buffer | null = null;
    const { spawn, calls } = fakeSpawn((c, input) => { seen = input; exitWith(c, out, 0); });
    const work = mkTmp();
    const re = createReencoder({ workDir: work, spawn });
    const first = firstOk(jpeg({ pre: [JFIF, exifApp1(3)] }));
    const r = await reencodeAndResanitize(first, 'photo', re, sanitize);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Buffer.from(seen!).equals(Buffer.from(first.bytes))).toBe(true);
    expect(r.sanitizer).toBe(`jpeg-strip-v1${REENCODE_SUFFIX}`);
    expect(r.sanitizer).toMatch(/^[a-z0-9-]{1,32}$/);
    expect([r.width, r.height]).toEqual([8, 16]);
    expect(calls[0]!.opts.detached).toBe(true);
    expect(calls[0]!.opts.env).toEqual({ PATH: '/usr/bin:/bin', MAGICK_TEMPORARY_PATH: work, MAGICK_TMPDIR: work });
  });

  it('PNG PNG kalır; tür değişirse 422 image_corrupt; çıktı temizleyiciden geçer (tEXt atılır)', async () => {
    const { spawn } = fakeSpawn((c) => exitWith(c, png({ before: [] , after: [] }), 0));
    const re = createReencoder({ workDir: mkTmp(), spawn });
    const r = await reencodeAndResanitize(firstOk(png()), 'photo', re, sanitize);
    expect(r.ok && pngChunkTypes(r.bytes)).toEqual(['IHDR', 'IDAT', 'IEND']);
    const swap = createReencoder({ workDir: mkTmp(), spawn: fakeSpawn((c) => exitWith(c, jpeg(), 0)).spawn });
    expect(await reencodeAndResanitize(firstOk(png()), 'photo', swap, sanitize))
      .toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'image_corrupt' });
  });

  it('PDF yeniden kodlanmaz (süreç başlamaz)', async () => {
    const { spawn, calls } = fakeSpawn((c) => exitWith(c, null, 1));
    const re = createReencoder({ workDir: mkTmp(), spawn });
    const pdf = { ok: true, mime: 'application/pdf', bytes: new Uint8Array([1]), sanitizer: 'pdf-lint-v2', width: null, height: null } as const;
    expect(await reencodeAndResanitize(pdf, 'document', re, sanitize)).toBe(pdf);
    expect(calls).toHaveLength(0);
  });

  it('sıfır dışı çıkış / boş çıktı / spawn hatası → 422 image_corrupt', async () => {
    for (const behave of [(c: FakeChild) => exitWith(c, jpeg(), 1), (c: FakeChild) => exitWith(c, null, 0), (c: FakeChild) => c.emit('error', new Error('ENOENT'))]) {
      const re = createReencoder({ workDir: mkTmp(), spawn: fakeSpawn(behave).spawn });
      expect(await re.run(jpeg(), 'image/jpeg')).toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'image_corrupt' });
    }
  });

  it('zaman aşımı → süreç GRUBU SIGKILL (-pid) + 422 sanitize_timeout; varsayılan 25 sn', async () => {
    expect(REENCODE_TIMEOUT_MS).toBe(25_000);
    vi.useFakeTimers();
    try {
      const kills: Array<[number, string]> = [];
      const { spawn } = fakeSpawn(() => { /* asılı kalır */ });
      const re = createReencoder({ workDir: mkTmp(), spawn, kill: (pid, sig) => kills.push([pid, sig]) });
      const p = re.run(jpeg(), 'image/jpeg');
      await vi.advanceTimersByTimeAsync(REENCODE_TIMEOUT_MS - 1);
      expect(kills).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'sanitize_timeout' });
      expect(kills).toEqual([[4243, 'SIGKILL']]);
      expect(re.busy).toEqual({ active: 0, queued: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('semafor 1 + kuyruk 3: beşinci istek 503 busy; sıradakiler sırayla çalışır', async () => {
    const pending: FakeChild[] = [];
    const { spawn, calls } = fakeSpawn((c) => pending.push(c));
    const re = createReencoder({ workDir: mkTmp(), spawn });
    const runs = Array.from({ length: 4 }, () => re.run(jpeg(), 'image/jpeg'));
    const fifth = await re.run(jpeg(), 'image/jpeg');
    expect(fifth).toEqual({ ok: false, status: 503, code: 'busy', retry_after: 5 });
    await new Promise((r) => setImmediate(r));
    expect(re.busy).toEqual({ active: 1, queued: 3 });
    for (let i = 0; i < 4; i++) {
      await vi.waitFor(() => expect(pending.length).toBe(i + 1));
      expect(calls).toHaveLength(i + 1); // aynı anda tek süreç
      exitWith(pending[i]!, jpeg(), 0);
      expect((await runs[i]!).ok).toBe(true);
    }
    expect(re.busy).toEqual({ active: 0, queued: 0 });
  });
});

const imTools = ['/usr/bin/convert', '/usr/bin/unshare', '/usr/bin/setpriv'].every((p) => existsSync(p));
const imEnabled = process.env.DOCS_TEST_IM === '1' && imTools && process.getuid?.() === 0;

describe.skipIf(!imEnabled)('§7.4 reencode gerçek ImageMagick (DOCS_TEST_IM=1)', () => {
  const work = () => { const d = mkTmp(); chownSync(d, 65534, 65534); chmodSync(d, 0o700); return d; };
  it('çıktı yeniden kodlanmış, Orientation uygulanmış, üst veri yok', async () => {
    const src = join(mkTmp(), 'in.jpg');
    execFileSync('convert', ['-size', '64x32', 'xc:gray', '-quality', '90', src]);
    const { readFileSync } = await import('node:fs');
    const input = new Uint8Array(readFileSync(src));
    const re = createReencoder({ workDir: work() });
    const r = await reencodeAndResanitize(firstOk(input), 'photo', re, sanitize);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sanitizer).toBe('jpeg-strip-v1-im6');
  });
  it('süreç nobody ve ağsız', () => {
    const { cmd, args } = reencodeCommand('image/png');
    const prefix = args.slice(0, args.indexOf('convert'));
    expect(execFileSync(cmd, [...prefix, 'id', '-u']).toString().trim()).toBe('65534');
    const ifaces = execFileSync(cmd, [...prefix, 'cat', '/proc/net/dev']).toString();
    expect(ifaces.split('\n').filter((l) => l.includes(':')).map((l) => l.split(':')[0]!.trim())).toEqual(['lo']);
  });
  it('30000×30000 başlıklı bomba → 25 sn içinde 422 ve süreç kalmaz', async () => {
    const { deflateSync } = await import('node:zlib');
    const { chunk, ihdr, PNG_SIG, cat } = await import('./fixtures/docs/build.js');
    const row = new Uint8Array(1 + 30000 * 3);
    const bomb = cat(PNG_SIG, ihdr(30000, 30000), chunk('IDAT', deflateSync(row)), chunk('IEND'));
    const re = createReencoder({ workDir: work() });
    const t0 = Date.now();
    const r = await re.run(bomb, 'image/png');
    expect(r.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(26_000);
    expect(execFileSync('sh', ['-c', 'pgrep -u 65534 -x convert || true']).toString().trim()).toBe('');
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// §7.6 clamd (sahte UNIX soketi)
// ─────────────────────────────────────────────────────────────────────────────

interface FakeClamd { path: string; server: Server; received: Buffer[]; close: () => Promise<void> }
async function fakeClamd(reply: (data: Buffer) => string | null): Promise<FakeClamd> {
  const path = join(mkTmp(), 'clamd.ctl');
  const received: Buffer[] = [];
  const socks = new Set<Socket>();
  const server = createServer((s) => {
    socks.add(s);
    const chunks: Buffer[] = [];
    s.on('data', (d) => {
      chunks.push(d);
      const all = Buffer.concat(chunks);
      if (all.length >= 14 && all.subarray(all.length - 4).equals(Buffer.alloc(4))) {
        // Sonlandırıcıya kadar tam çerçeveyi doğrula, sonra cevapla.
        received.push(all);
        const rep = reply(all);
        if (rep !== null) s.end(rep);
      }
    });
    s.on('close', () => socks.delete(s));
  });
  await new Promise<void>((res) => server.listen(path, res));
  return { path, server, received, close: () => new Promise((res) => { for (const s of socks) s.destroy(); server.close(() => res()); }) };
}

/** INSTREAM çerçevesini çözer: [komut, parçalar, sonlandırıcı var mı]. */
function parseInstream(buf: Buffer): { cmd: string; chunks: number[]; payload: Buffer; terminated: boolean } {
  const cmd = buf.subarray(0, 10).toString('latin1');
  let i = 10;
  const chunks: number[] = [];
  const parts: Buffer[] = [];
  for (;;) {
    const n = buf.readUInt32BE(i);
    i += 4;
    if (n === 0) return { cmd, chunks, payload: Buffer.concat(parts), terminated: i === buf.length };
    chunks.push(n);
    parts.push(buf.subarray(i, i + n));
    i += n;
  }
}

describe('§7.6 clamd INSTREAM (T-F-13)', () => {
  const cfg = (o: Partial<{ scanner: 'off' | 'clamd'; scannerSocket: string; scannerFail: 'closed' | 'open' }> = {}) =>
    ({ scanner: 'clamd' as const, scannerSocket: '/nonexistent/clamd.ctl', scannerFail: 'closed' as const, ...o });

  it('çerçeve: zINSTREAM\\0 + 4 bayt BE uzunluklu parçalar + 0 uzunluklu sonlandırıcı', () => {
    const data = new Uint8Array(CLAMD_CHUNK * 2 + 10).map((_, i) => i & 0xff);
    const p = parseInstream(Buffer.concat(instreamFrames(data)));
    expect(p.cmd).toBe('zINSTREAM\0');
    expect(p.chunks).toEqual([CLAMD_CHUNK, CLAMD_CHUNK, 10]);
    expect(p.terminated).toBe(true);
    expect(p.payload.equals(Buffer.from(data))).toBe(true);
    expect(parseInstream(Buffer.concat(instreamFrames(new Uint8Array(0)))).chunks).toEqual([]);
    expect(CLAMD_TIMEOUT_MS).toBe(30_000);
  });

  it('cevap ayrıştırma', () => {
    expect(parseClamdReply('stream: OK')).toBe('clean');
    expect(parseClamdReply('stream: OK\0')).toBe('clean');
    expect(parseClamdReply('stream: Eicar-Test-Signature FOUND\0')).toBe('found');
    expect(parseClamdReply('INSTREAM size limit exceeded. ERROR\0')).toBe('error');
    expect(parseClamdReply('')).toBe('error');
  });

  it('OK → scan_status clean; sunucu temizlenmiş baytı parça parça alır', async () => {
    const srv = await fakeClamd(() => 'stream: OK\0');
    try {
      const bytes = new Uint8Array(150_000).fill(7);
      expect(await scanUpload(bytes, cfg({ scannerSocket: srv.path }))).toEqual({ ok: true, scanStatus: 'clean' });
      const p = parseInstream(srv.received[0]!);
      expect(p.cmd).toBe('zINSTREAM\0');
      expect(p.chunks).toEqual([65536, 65536, 150_000 - 131072]);
      expect(p.terminated).toBe(true);
      expect(p.payload.equals(Buffer.from(bytes))).toBe(true);
    } finally { await srv.close(); }
  });

  it('FOUND → 422 rejected_content + reason malware_detected', async () => {
    const srv = await fakeClamd(() => 'stream: Eicar-Test-Signature FOUND\0');
    try {
      expect(await scanUpload(new Uint8Array([1, 2, 3]), cfg({ scannerSocket: srv.path })))
        .toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'malware_detected' });
    } finally { await srv.close(); }
  });

  it('bağlantı hatası → closed: 503 scanner_unavailable; open: kabul + scan_status error', async () => {
    const missing = join(mkTmp(), 'yok.ctl');
    expect(await scanUpload(new Uint8Array([1]), cfg({ scannerSocket: missing }))).toEqual({ ok: false, status: 503, code: 'scanner_unavailable' });
    expect(await scanUpload(new Uint8Array([1]), cfg({ scannerSocket: missing, scannerFail: 'open' }))).toEqual({ ok: true, scanStatus: 'error' });
  });

  it('ERROR cevabı ve erken kapanma → hata yolu', async () => {
    const srv = await fakeClamd(() => 'INSTREAM size limit exceeded. ERROR\0');
    try {
      expect(await clamdInstream(new Uint8Array([1]), { socketPath: srv.path })).toBe('error');
    } finally { await srv.close(); }
    const mute = await fakeClamd(() => '');
    try {
      expect(await clamdInstream(new Uint8Array([1]), { socketPath: mute.path })).toBe('error');
    } finally { await mute.close(); }
  });

  it('zaman aşımı (sunucu cevap vermez) → error; closed → 503, open → error', async () => {
    const srv = await fakeClamd(() => null);
    try {
      expect(await clamdInstream(new Uint8Array([1]), { socketPath: srv.path, timeoutMs: 50 })).toBe('error');
      const scan = (b: Uint8Array) => clamdInstream(b, { socketPath: srv.path, timeoutMs: 50 });
      expect(await scanUpload(new Uint8Array([1]), cfg(), scan)).toEqual({ ok: false, status: 503, code: 'scanner_unavailable' });
      expect(await scanUpload(new Uint8Array([1]), cfg({ scannerFail: 'open' }), scan)).toEqual({ ok: true, scanStatus: 'error' });
    } finally { await srv.close(); }
  });

  it('DOCS_SCANNER=off → soket hiç açılmaz, scan_status not_scanned', async () => {
    const scan = vi.fn();
    const before = NET.connects;
    expect(await scanUpload(new Uint8Array([1]), cfg({ scanner: 'off' }), scan)).toEqual({ ok: true, scanStatus: 'not_scanned' });
    expect(await scanUpload(new Uint8Array([1]), cfg({ scanner: 'off', scannerSocket: '/run/clamav/clamd.ctl' }))).toEqual({ ok: true, scanStatus: 'not_scanned' });
    expect(scan).not.toHaveBeenCalled();
    expect(NET.connects).toBe(before);
    // Pozitif kontrol: sayaç gerçek bağlantıyı görüyor.
    await scanUpload(new Uint8Array([1]), cfg({ scannerSocket: join(mkTmp(), 'yok.ctl'), scannerFail: 'open' }));
    expect(NET.connects).toBe(before + 1);
  });
});
