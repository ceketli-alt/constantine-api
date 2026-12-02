/**
 * T-H-06 [DOĞRULA] (SPEC-DOCS §5.6, §12.7): yükleme/indirme başına bellek tepesi ölçümü. Test DEĞİL;
 * elle ya da `DOCS_TEST_MEM=1` ile docs-mem.test.ts üzerinden koşar.
 *
 *   node --import tsx src/__tests__/docs-mem-measure.ts      # JSON sonuç stdout'a
 *   (db.ts / auth.ts import'u DATABASE_URL ve JWT_SECRET ister: yoksa sahte değer verilir; bağlantı hiç
 *   açılmaz, DB sahte.)
 *
 * Gerçekçilik: sunucu AYRI süreçte (@hono/node-server, 127.0.0.1, rastgele port), istemci bu süreçte;
 * istemci tamponları ölçüme girmez. Sunucuda gerçek parçalar: registerDocsRoutes, gerçek temizleyici
 * (sniff, jpeg-strip-v1, pdf-lint-v2), gerçek kovalar/semaforlar/RSS bekçisi (420 MB), gerçek AES-GCM
 * ve diskte gerçek şifreli dosyalar (geçici dizin). DB sahte (FakeWorld; bellek payı ihmal edilebilir).
 * RSS sunucu içinde 1 ms aralıkla örneklenir + process.resourceUsage().maxRSS.
 *
 * Girdiler (sentetik, kişisel veri yok): 15 MiB PDF (büyük görüntü akışı, açılmaz), ~15 MiB JPEG
 * (6000×4000, EXIF'li), açma bütçesinin sınırında kabul edilen PDF (2 × ~7,9 MiB ObjStm = ~15,8 MiB
 * açılır) ve 100 MiB'lik sıkıştırma bombası (pdf_too_complex).
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { ReadinessHandle } from '../docs/config.js';
import { cat, DQT, DHT, exifApp1, JFIF, PdfBuilder, SOS, sof } from './fixtures/docs/build.js';

const SELF = fileURLToPath(import.meta.url);
const MIB = 1024 * 1024;
const MAX = 15 * MIB;

// ─────────────────────────────────────────────────────────────────────────────
// Girdiler
// ─────────────────────────────────────────────────────────────────────────────
function basePdf(): PdfBuilder {
  return new PdfBuilder()
    .obj(1, '<< /Type /Catalog /Pages 2 0 R >>')
    .obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
    .obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>');
}
export function bigPdf(total = MAX): Uint8Array {
  const head = basePdf();
  const n = total - head.size - 600;
  return head.stream(5, '/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode', randomBytes(n))
    .finishTable('/Root 1 0 R');
}
export function budgetPdf(): Uint8Array {
  const part = (n: number) => deflateSync(cat('8 0 << >>', Buffer.alloc(n - 9, 0x20)));
  const p = basePdf();
  const s = part(Math.floor(7.9 * MIB));
  p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', s);
  p.stream(9, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', s);
  return p.finishTable('/Root 1 0 R');
}
export function bombPdf(): Uint8Array {
  const p = basePdf();
  p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', deflateSync(Buffer.alloc(100 * MIB, 0x20), { level: 9 }));
  return p.finishTable('/Root 1 0 R');
}
export function bigJpeg(total = MAX - 4096): Uint8Array {
  const head = cat([0xff, 0xd8], JFIF, exifApp1(6), DQT, sof(6000, 4000), DHT, SOS);
  const raw = randomBytes(total - head.length - 2);
  // 0xFF → FF 00 doldurma (entropi verisinde işaret oluşmasın); sonra tam boya kırp
  const out = Buffer.alloc(raw.length * 2);
  let j = 0;
  for (let i = 0; i < raw.length && j < raw.length; i++) {
    out[j++] = raw[i]!;
    if (raw[i] === 0xff) out[j++] = 0x00;
  }
  let body = out.subarray(0, raw.length);
  if (body[body.length - 1] === 0xff) body = body.subarray(0, body.length - 1);
  return cat(head, body, [0xff, 0xd9]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Sunucu (alt süreç)
// ─────────────────────────────────────────────────────────────────────────────
async function server(): Promise<void> {
  const { registerDocsRoutes } = await import('../docs/routes.js');
  const { sanitize } = await import('../docs/sanitize.js');
  const { BOAT_A, FakeWorld, mkFx, rmFx, uid } = await import('./docs-fake.js');
  const fx = await mkFx({ DOCS_MAX_BYTES: String(MAX) });
  const w = new FakeWorld();
  for (let i = 1; i <= 8; i++) {
    w.user({ id: uid(0x700 + i), role: 'partner', active: true, boats: [BOAT_A] });
    w.parent({ kind: 'expense', id: uid(0xe700 + i), boat_id: BOAT_A, creator: uid(0x700 + i), status: 'pending' });
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    const id = c.req.header('x-test-uid');
    if (id) c.set('auth', { userId: id, email: 'u@test.invalid', role: 'partner', raw: 'tok' });
    await next();
  });
  let peak = 0;
  let base = 0;
  const tick = setInterval(() => { const r = process.memoryUsage.rss(); if (r > peak) peak = r; }, 1);
  app.get('/__mem', (c) => c.json({ rss: process.memoryUsage.rss(), peak, base, maxRSS: process.resourceUsage().maxRSS * 1024, heap: process.memoryUsage().heapUsed, ab: process.memoryUsage().arrayBuffers }));
  app.post('/__mem/reset', (c) => {
    const g = (globalThis as { gc?: () => void }).gc;
    if (g) { g(); g(); }   // DOCS_MEM_GC=1: her senaryo temiz tabandan (yükleme başına net tepe)
    base = process.memoryUsage.rss(); peak = base; return c.json({ base });
  });
  app.post('/__exit', (c) => { setTimeout(async () => { clearInterval(tick); await rmFx(fx); process.exit(0); }, 10); return c.json({}); });
  const readiness: ReadinessHandle = { get: async () => ({ ok: true, state: fx.ready }), reset() {} };
  registerDocsRoutes(app, {
    env: fx.env, sql: w.sql(), readiness, rate: () => null,
    rt: { sanitize, freeMb: async () => 1e6, readLastMaint: async () => null },
  });
  const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
    process.stdout.write(`PORT ${info.port}\n`);
  });
  void s;
}

// ─────────────────────────────────────────────────────────────────────────────
// İstemci / düzenleyici
// ─────────────────────────────────────────────────────────────────────────────
interface Scenario { name: string; status: number[]; peakMb: number; deltaMb: number; baseMb: number; afterMb: number; ms: number }

async function client(): Promise<void> {
  const { uid } = await import('./docs-fake.js');
  const gcFlag = process.env.DOCS_MEM_GC === '1' ? ['--expose-gc'] : [];
  const rounds = Math.max(1, Number(process.env.DOCS_MEM_ROUNDS ?? 3) || 3);
  const child = spawn(process.execPath, [...gcFlag, '--import', 'tsx', SELF, 'server'], { stdio: ['ignore', 'pipe', 'inherit'], cwd: process.cwd() });
  const port: number = await new Promise((res, rej) => {
    let buf = '';
    child.stdout!.on('data', (d) => { buf += String(d); const m = /PORT (\d+)/.exec(buf); if (m) res(Number(m[1])); });
    child.on('exit', (c) => rej(new Error(`sunucu çıktı ${c}`)));
  });
  const B = `http://127.0.0.1:${port}`;
  const H = (i: number) => ({ 'x-test-uid': uid(0x700 + i) });
  const upload = async (i: number, bytes: Uint8Array, name: string) => {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(bytes)]), name);
    const r = await fetch(`${B}/docs/v1/files?parent_kind=expense&parent_id=${uid(0xe700 + i)}&kind=receipt`, { method: 'POST', headers: H(i), body: fd });
    const b = (await r.json()) as any;
    return { s: r.status, id: b.id as string | undefined, b };
  };
  const download = async (i: number, id: string) => {
    const r = await fetch(`${B}/docs/v1/files/${id}/content`, { headers: H(i) });
    const n = (await r.arrayBuffer()).byteLength;
    return { s: r.status, n };
  };
  const mem = async () => (await (await fetch(`${B}/__mem`)).json()) as { rss: number; peak: number; base: number; maxRSS: number };
  const settle = () => new Promise((r) => setTimeout(r, 400));
  const mb = (x: number) => Math.round((x / MIB) * 10) / 10;
  const out: Scenario[] = [];
  const run = async (name: string, fn: () => Promise<number[]>) => {
    await settle();
    await fetch(`${B}/__mem/reset`, { method: 'POST' });
    const t0 = Date.now();
    const status = await fn();
    const ms = Date.now() - t0;
    await settle();
    const m = await mem();
    out.push({ name, status, peakMb: mb(m.peak), deltaMb: mb(m.peak - m.base), baseMb: mb(m.base), afterMb: mb(m.rss), ms });
  };

  const pdf = bigPdf();
  const jpg = bigJpeg();
  const budget = budgetPdf();
  const bomb = bombPdf();
  const sizes = { pdf: pdf.length, jpeg: jpg.length, budgetPdf: budget.length, bomb: bomb.length };

  await run('boşta (taban)', async () => []);
  // tek tek (yükleme başına tepe)
  let dlId = '';
  await run('tek yükleme: 15 MiB PDF', async () => { const r = await upload(1, pdf, 'a.pdf'); dlId = r.id!; return [r.s]; });
  await run('tek yükleme: ~15 MiB JPEG (6000×4000)', async () => [(await upload(2, jpg, 'a.jpg')).s]);
  await run('tek yükleme: bütçe sınırında PDF (~15,8 MiB açılır)', async () => [(await upload(3, budget, 'b.pdf')).s]);
  await run('tek yükleme: 100 MiB bomba (pdf_too_complex)', async () => [(await upload(4, bomb, 'c.pdf')).s]);
  await run('tek indirme: 15 MiB', async () => [(await download(1, dlId)).s]);
  // §12.7 T-H-06: 2 × 15 MiB yükleme (biri işleme, biri alımda) + 2 indirme + 16 MiB'lik açma, eşzamanlı
  for (let round = 1; round <= rounds; round++) {
    await run(`eşzamanlı tur ${round}: 2×15 MiB yükleme + açma bütçesi PDF + 2×15 MiB indirme`, async () => {
      const rs = await Promise.all([
        upload(5, pdf, 'p.pdf').then((r) => r.s),
        upload(6, jpg, 'j.jpg').then((r) => r.s),
        upload(7, budget, 'b.pdf').then((r) => r.s),
        download(1, dlId).then((r) => r.s),
        download(1, dlId).then((r) => r.s),
      ]);
      return rs;
    });
  }
  const final = await mem();
  await fetch(`${B}/__exit`, { method: 'POST' }).catch(() => {});
  process.stdout.write(`${JSON.stringify({ node: process.version, gc: gcFlag.length > 0, sizes, scenarios: out, maxRSSMb: mb(final.maxRSS) }, null, 2)}\n`);
}

if (process.argv[1] && /docs-mem-measure\.ts$/.test(process.argv[1])) {
  process.env.DATABASE_URL ??= 'postgres://none@127.0.0.1:1/none';
  process.env.JWT_SECRET ??= randomBytes(32).toString('hex');
  (process.argv[2] === 'server' ? server() : client()).catch((e) => { console.error(e); process.exit(1); });
}
