/**
 * SPEC-DOCS §12.7 HTTP (birim): T-H-01 indirme başlıkları, T-H-03 hata gövdeleri, T-H-04 log
 * yakalama, T-H-05 kovalar / semaforlar / kotalar / yavaş gövde, T-H-06 RSS bekçisi (sahte).
 * Ayrıca §5.4 boru hattının ret dalları, §5.1 restore/purge/çöp/stats ve §7.6 tarayıcı kipleri.
 * (T-H-02 CORS: docs-http-cors.test.ts.)
 * Disk geçici dizinde (mkdtemp); DB sahte (docs-fake.ts); temizleyici sahte (sanitize.ts arayüzü).
 * Zaman: sahte zamanlayıcı (göreli); gerçek saate bağlı bekleme yok.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { asciiFallbackName, contentDisposition, contentHeaders, rfc5987 } from '../docs/http.js';
import { BODY_EXTRA_BYTES, RATE_LIMITS, Semaphore, WindowCounter, createDocsLimits } from '../docs/limits.js';
import type { Reencoder, ReencodeOutcome } from '../docs/reencode.js';
import {
  BOAT_A, FakeWorld, H, mkApp, mkFx, objectCount, req, rmFx, uid, upload,
  type FUser, type Fx, type TestApp,
} from './docs-fake.js';

let fx: Fx;
let logs: string[] = [];
beforeEach(async () => {
  fx = await mkFx();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await rmFx(fx); });

function mkWorld() {
  const w = new FakeWorld();
  const sa = w.user({ id: uid(0x5a), role: 'super_admin', active: true, boats: [] });
  const pA = w.user({ id: uid(0x1a), role: 'partner', active: true, boats: [BOAT_A] });
  const cap = w.user({ id: uid(0x3a), role: 'captain', active: true, boats: [BOAT_A] });
  const crew = w.user({ id: uid(0x4a), role: 'crew', active: true, boats: [BOAT_A] });
  const e = w.parent({ kind: 'expense', id: uid(0xe1), boat_id: BOAT_A, creator: cap.id, status: 'pending' });
  const b = w.parent({ kind: 'breakdown', id: uid(0xb1), boat_id: BOAT_A, creator: cap.id });
  const b2 = w.parent({ kind: 'breakdown', id: uid(0xb2), boat_id: BOAT_A, creator: crew.id });
  return { w, sa, pA, cap, crew, e, b, b2 };
}
const docLines = () => logs.filter((l) => l.startsWith('[docs]'));
const MIB = 1024 * 1024;
const PDF = (s = 'temiz') => Buffer.from(`%PDF-1.7 ${s}`);

/** Mikro görevleri ve (sahte zamanlayıcıda) 0 ms'lik işleri boşaltır. */
async function settle(cond: () => boolean, max = 200) {
  for (let i = 0; i < max && !cond(); i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((r) => setImmediate(r));
  }
  expect(cond()).toBe(true);
}

/** Gövdesi elle beslenen yükleme isteği (yavaş istemci). */
function slowUpload(t: TestApp, u: FUser, parentKind: string, parentId: string, kind: string) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; }, cancel() { cancelled = true; } });
  const res = t.app.request(`/docs/v1/files?parent_kind=${parentKind}&parent_id=${parentId}&kind=${kind}`, {
    method: 'POST', body, duplex: 'half',
    headers: { ...H(u), 'content-type': 'multipart/form-data; boundary=XyZ' },
  } as RequestInit);
  return {
    res,
    push: (n: number) => { if (!cancelled) ctl.enqueue(new Uint8Array(n).fill(0x41)); },
    get cancelled() { return cancelled; },
  };
}

// ─────────────────────────────────────────────────────────────────────────────

describe('T-H-01 indirme başlıkları (§8)', () => {
  it('200: §8 başlıkları birebir; Türkçe ad filename*; Range/ETag yok; gövde düz bayt', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const body = Buffer.from('%PDF-1.7 içerik ğüşİ');
    const d = await m.w.seedDoc(fx, { parent: m.e, by: m.cap.id, body, name: 'Fiş Ağustos "özel".pdf' });
    const r = await t.app.request(`/docs/v1/files/${d.id}/content`, { headers: H(m.cap) });
    expect(r.status).toBe(200);
    const h = Object.fromEntries(r.headers.entries());
    expect(h).toEqual({
      'content-type': 'application/pdf',
      'content-length': String(body.byteLength),
      'content-disposition': `attachment; filename="Fis Agustos ozel.pdf"; filename*=UTF-8''Fi%C5%9F%20A%C4%9Fustos%20%22%C3%B6zel%22.pdf`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      'cache-control': 'no-store, private, max-age=0',
      'pragma': 'no-cache',
      'x-robots-tag': 'noindex, nofollow',
    });
    expect(Buffer.from(await r.arrayBuffer())).toEqual(body);
    expect(t.limits.download.inUse).toBe(0);
  });

  it('ASCII yedek: ", \\, CR/LF, /, ; atılır; ASCII dışı _; uzantı türe göre', () => {
    expect(asciiFallbackName('a"b\\c/d;\r\ne.pdf', 'application/pdf')).toBe('abcde.pdf');
    expect(asciiFallbackName('ı€.jpg', 'image/jpeg')).toBe('__.jpg');
    expect(asciiFallbackName('foto.exe', 'image/png')).toBe('foto.png');
    expect(asciiFallbackName('...', 'application/pdf')).toBe('belge.pdf');
    expect(rfc5987("a'b(c)*")).toBe('a%27b%28c%29%2A');
    expect(contentDisposition('x\r\ny.pdf', 'application/pdf')).not.toMatch(/[\r\n]/);
    expect(contentHeaders('image/png', 3, 'p.png')['Content-Type']).toBe('image/png');
  });

  it('liste ve meta cevapları no-store; Doc gizli alan taşımaz; created_at artan', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const late = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, created: m.w.t - 1000, name: 'b.pdf' });
    const early = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, created: m.w.t - 5000, name: 'a.pdf' });
    const r = await req(t, m.cap, `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`);
    expect(r.r.headers.get('cache-control')).toBe('no-store, private, max-age=0');
    expect(r.b.items.map((i: any) => i.id)).toEqual([early.id, late.id]);
    expect(Object.keys(r.b.items[0]).sort()).toEqual(
      ['byte_size', 'can_delete', 'created_at', 'display_name', 'height', 'id', 'kind', 'mime', 'parent_id', 'parent_kind', 'uploaded_by', 'width'].sort());
    expect(r.text).not.toMatch(/storage_key|wrapped_dek|content_mac|key_id|sanitizer|scan_status|parent_creator|boat_id/);
  });
});

describe('T-H-03 hata gövdeleri', () => {
  it('beklenmeyen DB hatası → 500 {code:internal}; SQL/yol/ad gövdeye ve loga sızmaz', async () => {
    const m = mkWorld();
    m.w.failOn.set('list', new Error('relation "docs.documents" /var/lib/constantine-docs gizli-ad.pdf'));
    const t = mkApp(m.w, fx);
    const r = await req(t, m.cap, `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`);
    expect(r).toMatchObject({ s: 500, b: { code: 'internal', message: 'Beklenmeyen hata.' } });
    expect(Object.keys(r.b)).toEqual(['code', 'message']);
    expect(r.text + logs.join('\n')).not.toMatch(/relation|\/var\/lib|gizli-ad|docs\.documents/);
  });

  it('bozuk dosya → 500 integrity_error, içerik baytı yok, [docs] integrity_error (yalnız id)', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, name: 'gizli.pdf' });
    await writeFile(path.join(fx.root, 'objects', d.storage_key), Buffer.from('bozuk'));
    const r = await req(t, m.cap, `/docs/v1/files/${d.id}/content`);
    expect(r).toMatchObject({ s: 500, b: { code: 'integrity_error' } });
    expect(r.r.headers.get('content-disposition')).toBeNull();
    const ev = docLines().filter((l) => l.startsWith('[docs] integrity_error'));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toContain(d.id);
    expect(ev[0]).not.toContain('gizli');
    expect(t.limits.download.inUse).toBe(0);
  });

  it('415 detected / 422 reason gövdede; access_log reject', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic')]);
    const r1 = await upload(t, m.cap, m.b, 'photo', heic, 'IMG.HEIC');
    expect(r1).toMatchObject({ s: 415, b: { code: 'unsupported_type', detected: 'heic' } });
    const r2 = await upload(t, m.cap, m.b, 'document', PDF('EVIL'), 'x.pdf');
    expect(r2).toMatchObject({ s: 422, b: { code: 'rejected_content', reason: 'pdf_active_content' } });
    expect(m.w.access.filter((a) => a.action === 'reject').map((a) => a.reason)).toEqual(['type_heic', 'pdf_active_content']);
    expect(m.w.docs).toHaveLength(0);
    expect(await objectCount(fx.root)).toBe(0);
  });
});

describe('T-H-04 log yakalama (§11)', () => {
  it('[docs] satırlarında display_name, parent_id, IP ve gövde yok; DB denetiminde IP yalnız DOCS_AUDIT_IP=on', async () => {
    for (const audit of ['off', 'on']) {
      logs = [];
      const f2 = await mkFx({ DOCS_AUDIT_IP: audit });
      const m = mkWorld();
      const t = mkApp(m.w, f2);
      const ip = { 'x-real-ip': '203.0.113.77' };
      const up = await upload(t, m.cap, m.b, 'photo', PDF('GOVDE-ICERIGI'), 'gizli-ad-ÖZEL.pdf', ip);
      expect(up.s).toBe(201);
      await req(t, m.cap, `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`, 'GET', ip);
      await req(t, m.cap, `/docs/v1/files/${up.b.id}/content`, 'GET', ip);
      await req(t, m.pA, `/docs/v1/files/${uid(0xabc)}/content`, 'GET', ip);
      await req(t, m.cap, `/docs/v1/files/${up.b.id}`, 'DELETE', ip);
      const lines = docLines();
      expect(lines.length).toBeGreaterThanOrEqual(5);
      const all = lines.join('\n');
      for (const bad of ['gizli-ad', 'ÖZEL', m.b.id, '203.0.113.77', 'GOVDE-ICERIGI', 'fis.pdf']) expect(all).not.toContain(bad);
      for (const l of lines.filter((x) => x.startsWith('[docs] {'))) {
        expect(Object.keys(JSON.parse(l.slice(7))).every((k) => ['ts', 'op', 'st', 'code', 'doc', 'user', 'pk', 'mime', 'in', 'out', 'ms'].includes(k))).toBe(true);
      }
      expect(lines.some((l) => l.includes('"op":"upload"') && l.includes('"st":201') && l.includes('"pk":"breakdown"'))).toBe(true);
      expect(lines.some((l) => l.includes('"op":"deny"') && l.includes('"st":404'))).toBe(true);
      expect(m.w.access.map((a) => a.ip)).toEqual(m.w.access.map(() => (audit === 'on' ? '203.0.113.77' : null)));
      await rmFx(f2);
    }
  });
});

describe('T-H-05 kovalar (§5.6)', () => {
  it('yükleme / kullanıcı 20 / 10 dk → 429 rate_limited + Retry-After + gövdede retry_after', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    for (let i = 0; i < RATE_LIMITS.uploadPerUser; i++) {
      const r = await upload(t, m.pA, i % 2 ? m.b : m.b2, 'photo');
      expect([201, 409]).toContain(r.s);
    }
    const r = await upload(t, m.pA, m.b, 'photo');
    expect(r.s).toBe(429);
    expect(r.b).toEqual({ code: 'rate_limited', message: 'Çok fazla istek. Biraz sonra yeniden deneyin.', retry_after: expect.any(Number) });
    expect(r.b.retry_after).toBeGreaterThan(0);
    expect(r.b.retry_after).toBeLessThanOrEqual(600);
    expect(r.r.headers.get('retry-after')).toBe(String(r.b.retry_after));
    const fresh = m.w.parent({ kind: 'breakdown', id: uid(0xb9), boat_id: BOAT_A, creator: m.cap.id });
    expect((await upload(t, m.cap, fresh, 'photo')).s).toBe(201);   // başka kullanıcı etkilenmez
  });

  it('yükleme / IP 40 / 10 dk (X-Real-IP)', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const users = [0, 1, 2].map((i) => m.w.user({ id: uid(0x700 + i), role: 'partner', active: true, boats: [BOAT_A] }));
    const ip = { 'x-real-ip': '198.51.100.9' };
    let n = 0;
    for (const u of users) for (let i = 0; i < 14 && n < RATE_LIMITS.uploadPerIp; i++, n++) {
      expect((await upload(t, u, m.b, 'photo', PDF(), 'a.pdf', ip)).s).not.toBe(429);
    }
    const extra = m.w.user({ id: uid(0x7ff), role: 'partner', active: true, boats: [BOAT_A] });
    expect((await upload(t, extra, m.b, 'photo', PDF(), 'a.pdf', ip)).b.code).toBe('rate_limited');
    expect((await upload(t, extra, m.b2, 'photo', PDF(), 'a.pdf', { 'x-real-ip': '198.51.100.10' })).s).toBe(201);
  });

  it('indirme + liste / kullanıcı 300 / 10 dk', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const url = `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`;
    for (let i = 0; i < RATE_LIMITS.readPerUser; i++) expect((await req(t, m.cap, url)).s).toBe(200);
    expect((await req(t, m.cap, url)).b.code).toBe('rate_limited');
    expect((await req(t, m.cap, '/docs/v1/status')).s).toBe(200);   // status kovasız
  });

  it('ret (403/404) / kullanıcı 30 / 10 dk → 429 + tek [docs] deny_burst', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    for (let i = 0; i < RATE_LIMITS.denyPerUser; i++) expect((await req(t, m.cap, `/docs/v1/files/${uid(0x9000 + i)}/content`)).s).toBe(404);
    const r = await req(t, m.cap, `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`);
    expect(r.b.code).toBe('rate_limited');
    await req(t, m.cap, `/docs/v1/files/${uid(1)}/content`);
    expect(docLines().filter((l) => l.startsWith('[docs] deny_burst'))).toHaveLength(1);
    expect((await req(t, m.crew, `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`)).s).toBe(200);
  });

  it('günlük kota DB\'den: 100 dosya ya da 300 MB / 24 saat → 429 daily_quota (retry_after en eskinin süresi)', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    // sayı sınırına (5) takılmasın diye belgeler başka arızada; kota kişiseldir
    for (let i = 0; i < 100; i++) await m.w.seedDoc(fx, { parent: m.b2, by: m.pA.id, created: m.w.t - 3_600_000 });
    const r = await upload(t, m.pA, m.b, 'photo');
    expect(r.s).toBe(429);
    expect(r.b.code).toBe('daily_quota');
    expect(r.b.retry_after).toBe(23 * 3600);
    expect(m.w.access.at(-1)).toMatchObject({ action: 'deny', reason: 'daily_quota' });

    const m2 = mkWorld();
    const t2 = mkApp(m2.w, fx);
    await m2.w.seedDoc(fx, { parent: m2.b2, by: m2.pA.id, byteSize: 300 * MIB });
    expect((await upload(t2, m2.pA, m2.b, 'photo')).b.code).toBe('daily_quota');
    expect((await upload(t2, m2.cap, m2.b, 'photo')).s).toBe(201);
  });

  it('çöp kotası DB\'den: kendi sildiği ≥ DOCS_USER_TRASH_MB → 429 trash_quota; başka kullanıcı 201', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    await m.w.seedDoc(fx, { parent: m.b2, by: m.crew.id, byteSize: 256 * MIB, created: m.w.t - 3 * 86_400_000, deleted: { by: m.cap.id, reason: 'user' } });
    const r = await upload(t, m.cap, m.b, 'photo');
    expect(r).toMatchObject({ s: 429, b: { code: 'trash_quota' } });
    expect(r.b.retry_after).toBeGreaterThan(0);
    expect((await upload(t, m.pA, m.b, 'photo')).s).toBe(201);
  });

  it('kayıt başına canlı belge sınırı → 409 too_many_files', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    for (let i = 0; i < 5; i++) await m.w.seedDoc(fx, { parent: m.b, by: m.crew.id, created: m.w.t - 3 * 86_400_000 });
    expect((await upload(t, m.cap, m.b, 'photo')).b.code).toBe('too_many_files');
  });

  it('WindowCounter: en çok 5000 anahtar; süre dolunca sayım düşer', () => {
    const w = new WindowCounter(2, 1000, 5000);
    for (let i = 0; i < 6000; i++) w.note(`k${i}`, 0);
    expect(w.size).toBeLessThanOrEqual(5000);
    expect(w.take('a', 0)).toBe(0);
    expect(w.take('a', 10)).toBe(0);
    expect(w.take('a', 20)).toBe(980);
    expect(w.take('a', 1001)).toBe(0);
  });
});

describe('T-H-05 semaforlar, kullanıcı kilidi, yavaş gövde', () => {
  it('alım semaforu (3) dolu → 503 busy + retry_after 5; kullanıcı kilidi dolu → 429 upload_in_progress', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const rel = [t.limits.recv.tryAcquire()!, t.limits.recv.tryAcquire()!, t.limits.recv.tryAcquire()!];
    const r = await upload(t, m.cap, m.b, 'photo');
    expect(r.s).toBe(503);
    expect(r.b).toEqual({ code: 'busy', message: 'Sunucu meşgul. Biraz sonra yeniden deneyin.', retry_after: 5 });
    expect(r.r.headers.get('retry-after')).toBe('5');
    rel.forEach((f) => f());
    const lock = t.limits.userUpload.tryLock(m.cap.id)!;
    expect((await upload(t, m.cap, m.b, 'photo')).b).toEqual({ code: 'upload_in_progress', message: 'Başka bir yüklemen sürüyor.', retry_after: 5 });
    lock();
    expect((await upload(t, m.cap, m.b, 'photo')).s).toBe(201);
    expect(t.limits.busy()).toEqual({ receive: 0, process: 0, download: 0 });
    expect(t.limits.userUpload.isHeld(m.cap.id)).toBe(false);
  });

  it('işleme semaforu (1): en çok 10 sn sıra, sonra 503 busy; sıradaki bırakılınca alır', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const hold = t.limits.process.tryAcquire()!;
    const p = upload(t, m.cap, m.b, 'photo');
    await vi.advanceTimersByTimeAsync(10_001);
    const r = await p;
    expect(r).toMatchObject({ s: 503, b: { code: 'busy', retry_after: 5 } });
    const p2 = upload(t, m.cap, m.b, 'photo');
    await vi.advanceTimersByTimeAsync(3_000);
    hold();
    expect((await p2).s).toBe(201);
    expect(t.limits.busy().process).toBe(0);
  });

  it('Semaphore: sıra adil; zaman aşan bekleyen düşer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = new Semaphore(1);
    const a = s.tryAcquire()!;
    const w1 = s.acquire(100);
    const w2 = s.acquire(1000);
    await vi.advanceTimersByTimeAsync(150);
    expect(await w1).toBeNull();
    a();
    const r2 = await w2;
    expect(r2).not.toBeNull();
    expect(s.tryAcquire()).toBeNull();
    r2!(); r2!();   // iki kez bırakmak sayacı bozmaz
    expect(s.inUse).toBe(0);
  });

  it('yavaş gövde: X\'in ikinci bağlantısı 429; Y engellenmez (201); X 30. sn\'den sonra < 16 KiB/s → 408, slot ve kilit bırakılır', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const x = slowUpload(t, m.cap, 'breakdown', m.b.id, 'photo');
    x.push(100);
    await settle(() => t.limits.recv.inUse === 1);
    expect((await upload(t, m.cap, m.b, 'photo')).b.code).toBe('upload_in_progress');
    expect((await upload(t, m.crew, m.b2, 'photo')).s).toBe(201);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.limits.recv.inUse).toBe(1);   // 30 sn dolmadan hız ölçülmez
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await x.res;
    expect(r.status).toBe(408);
    expect(await r.json()).toEqual({ code: 'body_timeout', message: 'Yükleme çok yavaş ya da uzun sürdü.' });
    expect(x.cancelled).toBe(true);
    expect(t.limits.busy()).toEqual({ receive: 0, process: 0, download: 0 });
    expect(t.limits.userUpload.isHeld(m.cap.id)).toBe(false);
    expect(docLines().filter((l) => l.startsWith('[docs] body_timeout'))).toHaveLength(1);
    expect((await upload(t, m.cap, m.b, 'photo')).s).toBe(201);
  });

  it('yavaş gövde: hız yeterli ama toplam 240 sn → 408; 60 sn\'de tek slow_body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const f2 = await mkFx({ DOCS_MAX_BYTES: '15728640' });
    const m = mkWorld();
    const t = mkApp(m.w, f2);
    const x = slowUpload(t, m.cap, 'breakdown', m.b.id, 'photo');
    await settle(() => t.limits.recv.inUse === 1);
    const feeder = setInterval(() => x.push(17 * 1024), 1000);
    await vi.advanceTimersByTimeAsync(239_000);
    expect(t.limits.recv.inUse).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    clearInterval(feeder);
    expect((await x.res).status).toBe(408);
    expect(docLines().filter((l) => l.startsWith('[docs] slow_body'))).toHaveLength(1);
    expect(t.limits.busy().receive).toBe(0);
    await rmFx(f2);
  });

  it('indirme semaforu (2): akış açıkken üçüncü 503 busy; istemci akışı kapatınca bırakılır; en geç 120 sn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, body: Buffer.alloc(200 * 1024, 0x25) });
    // Sürüm 3 SEC-3: kullanıcı başına 1 indirme; iki yuvayı iki ayrı kullanıcı tutar.
    const get = (u: FUser = m.cap) => t.app.request(`/docs/v1/files/${d.id}/content`, { headers: H(u) });
    const r1 = await get(m.cap);
    const r2 = await get(m.crew);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(t.limits.download.inUse).toBe(2);
    const r3 = await get(m.sa);
    expect(r3.status).toBe(503);
    expect(((await r3.json()) as any).code).toBe('busy');
    await r1.body!.cancel();
    expect(t.limits.download.inUse).toBe(1);
    const r4 = await get(m.cap);
    expect(r4.status).toBe(200);
    expect((await r4.arrayBuffer()).byteLength).toBe(200 * 1024);
    expect(t.limits.download.inUse).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);   // r2 hiç okunmadı: zorla bırakılır
    expect(t.limits.download.inUse).toBe(0);
    await expect(r2.arrayBuffer()).rejects.toThrow();
  });
});

describe('Sürüm 3 SEC-3 / REG-1: HEAD ve kullanıcı başına indirme kilidi', () => {
  it('HEAD /content (> 64 KiB) → 405, Allow: GET; tx, access_log, semafor, çözme yok', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, body: Buffer.alloc(1024 * 1024, 0x25) });
    const before = m.w.access.length;
    for (let i = 0; i < 3; i++) {
      const r = await t.app.request(`/docs/v1/files/${d.id}/content`, { method: 'HEAD', headers: H(m.cap) });
      expect(r.status).toBe(405);
      expect(r.headers.get('allow')).toBe('GET');
      expect(t.limits.busy()).toEqual({ receive: 0, process: 0, download: 0 });
      expect(t.limits.userDownload.isHeld(m.cap.id)).toBe(false);
    }
    expect(m.w.access.length).toBe(before);
    expect(docLines()).toEqual([]);
    // HEAD'ler yuvaları tutmadığı için iki farklı kullanıcının GET'i hemen geçer.
    const g1 = await t.app.request(`/docs/v1/files/${d.id}/content`, { headers: H(m.cap) });
    const g2 = await t.app.request(`/docs/v1/files/${d.id}/content`, { headers: H(m.crew) });
    expect([g1.status, g2.status]).toEqual([200, 200]);
    expect((await g1.arrayBuffer()).byteLength).toBe(1024 * 1024);
    expect((await g2.arrayBuffer()).byteLength).toBe(1024 * 1024);
    expect(t.limits.busy().download).toBe(0);
  });

  it('HEAD diğer docs uçlarında da 405 (liste access_log satırı yazmaz)', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const before = m.w.access.length;
    for (const url of ['/docs/v1/status', `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}`, '/docs/v1/stats']) {
      const r = await t.app.request(url, { method: 'HEAD', headers: H(m.sa) });
      expect([url, r.status]).toEqual([url, 405]);
    }
    expect(m.w.access.length).toBe(before);
  });

  it('aynı kullanıcının okunmayan ilk indirmesi sürerken ikincisi 503 busy (retry_after); global yuva boş kalır', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id, body: Buffer.alloc(200 * 1024, 0x25) });
    const get = () => t.app.request(`/docs/v1/files/${d.id}/content`, { headers: H(m.cap) });
    const r1 = await get();
    expect(r1.status).toBe(200);
    const r2 = await get();
    expect(r2.status).toBe(503);
    expect(await r2.json()).toMatchObject({ code: 'busy', retry_after: 5 });
    expect(t.limits.download.inUse).toBe(1);
    await r1.body!.cancel();
    expect(t.limits.busy().download).toBe(0);
    expect(t.limits.userDownload.isHeld(m.cap.id)).toBe(false);
    const r3 = await get();
    expect(r3.status).toBe(200);
    await r3.arrayBuffer();
    expect(t.limits.userDownload.isHeld(m.cap.id)).toBe(false);
  });
});

describe('T-H-06 RSS bekçisi (sahte memoryUsage)', () => {
  it('rss > 420 MB → yükleme 503 busy (DB\'ye gitmeden), indirme 503 busy', async () => {
    const m = mkWorld();
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id });
    const t = mkApp(m.w, fx, { rss: 421 * MIB });
    const n0 = m.w.txCount;
    expect((await upload(t, m.cap, m.b, 'photo')).b).toMatchObject({ code: 'busy', retry_after: 5 });
    expect(m.w.txCount).toBe(n0);
    expect((await req(t, m.cap, `/docs/v1/files/${d.id}/content`)).b.code).toBe('busy');
    expect(t.limits.busy()).toEqual({ receive: 0, process: 0, download: 0 });
    const ok = mkApp(m.w, fx, { rss: 419 * MIB });
    expect((await upload(ok, m.cap, m.b, 'photo')).s).toBe(201);
  });
});

describe('§5.4 boru hattı ret dalları', () => {
  it('Content-Length > DOCS_MAX_BYTES + 1 MiB → 413, gövde okunmaz', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    let pulled = 0;
    const body = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(10)); } });
    const r = await t.app.request(`/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}&kind=photo`, {
      method: 'POST', body, duplex: 'half',
      headers: { ...H(m.cap), 'content-type': 'multipart/form-data; boundary=a', 'content-length': String(64 * 1024 + BODY_EXTRA_BYTES + 1) },
    } as RequestInit);
    expect(r.status).toBe(413);
    expect(((await r.json()) as any).code).toBe('too_large');
    expect(pulled).toBeLessThanOrEqual(1);
    expect(t.limits.busy().receive).toBe(0);
  });

  it('Content-Length\'siz akış sınırı aşarsa 413 (ayrıştırma başlamaz); dosya > DOCS_MAX_BYTES → 413', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    let sent = 0;
    const body = new ReadableStream({ pull(c) { sent += 64 * 1024; c.enqueue(new Uint8Array(64 * 1024)); } });
    const r = await t.app.request(`/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}&kind=photo`, {
      method: 'POST', body, duplex: 'half', headers: { ...H(m.cap), 'content-type': 'multipart/form-data; boundary=a' },
    } as RequestInit);
    expect(r.status).toBe(413);
    expect(sent).toBeLessThan(64 * 1024 + BODY_EXTRA_BYTES + 3 * 64 * 1024);
    const big = Buffer.concat([PDF(), Buffer.alloc(64 * 1024)]);
    expect((await upload(t, m.cap, m.b, 'photo', big)).b.code).toBe('too_large');
    expect(t.limits.busy()).toEqual({ receive: 0, process: 0, download: 0 });
  });

  it('iki file alanı, fazladan alan, multipart değil, boş dosya → 400', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const url = `/docs/v1/files?parent_kind=breakdown&parent_id=${m.b.id}&kind=photo`;
    const fd2 = new FormData();
    fd2.append('file', new Blob([PDF()]), 'a.pdf');
    fd2.append('file', new Blob([PDF()]), 'b.pdf');
    expect((await t.app.request(url, { method: 'POST', headers: H(m.cap), body: fd2 })).status).toBe(400);
    const fd3 = new FormData();
    fd3.append('file', new Blob([PDF()]), 'a.pdf');
    fd3.append('note', 'x');
    expect((await t.app.request(url, { method: 'POST', headers: H(m.cap), body: fd3 })).status).toBe(400);
    const fd4 = new FormData();
    fd4.append('file', 'metin');
    expect((await t.app.request(url, { method: 'POST', headers: H(m.cap), body: fd4 })).status).toBe(400);
    expect((await t.app.request(url, { method: 'POST', headers: { ...H(m.cap), 'content-type': 'application/pdf' }, body: PDF() })).status).toBe(400);
    expect((await upload(t, m.cap, m.b, 'photo', Buffer.alloc(0))).b.code).toBe('bad_request');
    expect(m.w.docs).toHaveLength(0);
    expect(t.limits.userUpload.isHeld(m.cap.id)).toBe(false);
  });

  it('507: boş alan < DOCS_MIN_FREE_MB ya da canlı + parent_gone > DOCS_MAX_TOTAL_MB', async () => {
    const m = mkWorld();
    expect((await upload(mkApp(m.w, fx, { free: 4095 }), m.cap, m.b, 'photo')).s).toBe(507);
    const f2 = await mkFx({ DOCS_MAX_TOTAL_MB: '1' });
    const m2 = mkWorld();
    await m2.w.seedDoc(f2, { parent: m2.b2, by: m2.crew.id, byteSize: MIB, created: m2.w.t - 3 * 86_400_000, deleted: { by: m2.sa.id, reason: 'parent_gone' } });
    const r = await upload(mkApp(m2.w, f2), m2.cap, m2.b, 'photo');
    expect(r).toMatchObject({ s: 507, b: { code: 'insufficient_storage' } });
    await rmFx(f2);
  });

  it('Tx-2 kısıt ihlali (23514) → 500 internal, dosya silinir, satır yok', async () => {
    const m = mkWorld();
    m.w.failOn.set('insert', Object.assign(new Error('check constraint "documents_kind_pair_ck"'), { code: '23514' }));
    const t = mkApp(m.w, fx);
    const r = await upload(t, m.cap, m.b, 'photo');
    expect(r).toMatchObject({ s: 500, b: { code: 'internal' } });
    expect(await objectCount(fx.root)).toBe(0);
    expect(m.w.docs).toHaveLength(0);
    expect(docLines().some((l) => l.includes('"code":"internal"') && l.includes('"op":"upload"'))).toBe(true);
    expect(logs.join('\n')).not.toContain('documents_kind_pair_ck');
  });

  it('başarılı yükleme: 201 Doc, temiz ad, sniff türü, parmak izi V\'den, access_log upload, tmp boş', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const r = await upload(t, m.crew, m.b2, 'photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), '../../etc/passwd‮.png');
    expect(r.s).toBe(201);
    expect(r.b).toMatchObject({ parent_kind: 'breakdown', parent_id: m.b2.id, kind: 'photo', mime: 'image/jpeg', width: 10, height: 20, uploaded_by: m.crew.id, can_delete: true });
    expect(r.b.display_name).toBe('etcpasswd.jpg');
    const row = m.w.docs[0]!;
    expect(row).toMatchObject({ boat_id: BOAT_A, parent_creator: m.crew.id, scan_status: 'not_scanned', key_id: 1 });
    expect(row.storage_key).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{32}\.cyd$/);
    expect(m.w.access.map((a) => a.action)).toEqual(['upload']);
    expect(await readdir(path.join(fx.root, 'tmp'))).toEqual([]);
    const dl = await t.app.request(`/docs/v1/files/${r.b.id}/content`, { headers: H(m.crew) });
    expect(dl.headers.get('content-type')).toBe('image/jpeg');
    expect([...new Uint8Array(await dl.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  });

  it('§7.4 DOCS_IMAGE_REENCODE=im: görüntü yeniden kodlanır (sanitizer -im6, inen bayt yeni çıktı); PDF dokunulmaz; kuyruk dolu 503 busy; zaman aşımı 422 + reject', async () => {
    const f2 = await mkFx({ DOCS_IMAGE_REENCODE: 'im' });
    const OUT = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const run = vi.fn(async (): Promise<ReencodeOutcome> => ({ ok: true, bytes: OUT }));
    const reencoder: Reencoder = { run, busy: { active: 0, queued: 0 } };
    const m = mkWorld();
    const t = mkApp(m.w, f2, { rt: { reencoder } });
    const r = await upload(t, m.cap, m.b, 'photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'a.jpg');
    expect(r.s).toBe(201);
    expect(run).toHaveBeenCalledTimes(1);
    expect(m.w.docs[0]!.sanitizer).toBe('jpeg-strip-v1-im6');
    const dl = await t.app.request(`/docs/v1/files/${r.b.id}/content`, { headers: H(m.cap) });
    expect([...new Uint8Array(await dl.arrayBuffer())]).toEqual([...OUT]);
    // PDF yeniden kodlanmaz
    expect((await upload(t, m.cap, m.b, 'document', PDF())).s).toBe(201);
    expect(run).toHaveBeenCalledTimes(1);
    expect(m.w.docs[1]!.sanitizer).toBe('pdf-lint-v2');
    // kuyruk dolu → 503 busy (retry_after gövdede); zaman aşımı → 422 sanitize_timeout + access_log reject
    run.mockResolvedValueOnce({ ok: false, status: 503, code: 'busy', retry_after: 5 });
    const busy = await upload(t, m.cap, m.b, 'photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]), 'b.jpg');
    expect(busy).toMatchObject({ s: 503, b: { code: 'busy', retry_after: 5 } });
    run.mockResolvedValueOnce({ ok: false, status: 422, code: 'rejected_content', reason: 'sanitize_timeout' });
    const to = await upload(t, m.cap, m.b, 'photo', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]), 'c.jpg');
    expect(to).toMatchObject({ s: 422, b: { code: 'rejected_content', reason: 'sanitize_timeout' } });
    expect(m.w.access.filter((a) => a.action === 'reject').map((a) => a.reason)).toEqual(['sanitize_timeout']);
    expect(m.w.docs).toHaveLength(2);
    expect(await objectCount(f2.root)).toBe(2);
    await rmFx(f2);
  });

  it('§7.6 DOCS_SCANNER=clamd: FOUND 422 malware_detected; hata+closed 503; hata+open kabul scan_status=error; OK clean; off → tarayıcı çağrılmaz', async () => {
    const run = async (env: Record<string, string>, scan?: (b: Uint8Array) => Promise<'clean' | 'found' | 'error'>) => {
      const f2 = await mkFx(env);
      const m = mkWorld();
      const r = await upload(mkApp(m.w, f2, { rt: scan ? { scan } : {} }), m.cap, m.b, 'photo');
      await rmFx(f2);
      return { r, row: m.w.docs[0] };
    };
    expect((await run({ DOCS_SCANNER: 'clamd' }, async () => 'found')).r.b).toMatchObject({ code: 'rejected_content', reason: 'malware_detected' });
    expect((await run({ DOCS_SCANNER: 'clamd' }, async () => 'error')).r.b.code).toBe('scanner_unavailable');
    expect((await run({ DOCS_SCANNER: 'clamd' }, async () => { throw new Error('soket'); })).r.b.code).toBe('scanner_unavailable');
    expect((await run({ DOCS_SCANNER: 'clamd' })).r.b.code).toBe('scanner_unavailable');
    const open = await run({ DOCS_SCANNER: 'clamd', DOCS_SCANNER_FAIL: 'open' }, async () => 'error');
    expect(open.r.s).toBe(201);
    expect(open.row?.scan_status).toBe('error');
    expect((await run({ DOCS_SCANNER: 'clamd' }, async () => 'clean')).row?.scan_status).toBe('clean');
    const spy = vi.fn(async () => 'clean' as const);
    expect((await run({}, spy)).row?.scan_status).toBe('not_scanned');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('§5.1 SA uçları: çöp listesi, restore, purge, stats', () => {
  it('çöp listesi (deleted=1): SA dışı 403; SA silinmiş + purge edilmemişleri deleted_* ile görür; deleted=2 → 400', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.e, by: m.cap.id, deleted: { by: m.cap.id, reason: 'user' } });
    await m.w.seedDoc(fx, { parent: m.e, by: m.cap.id });
    const url = `/docs/v1/files?parent_kind=expense&parent_id=${m.e.id}&deleted=1`;
    expect((await req(t, m.pA, url)).s).toBe(403);
    const r = await req(t, m.sa, url);
    expect(r.s).toBe(200);
    expect(r.b.items).toHaveLength(1);
    expect(r.b.items[0]).toMatchObject({ id: d.id, deleted_by: m.cap.id, delete_reason: 'user', can_delete: false });
    expect(typeof r.b.items[0].deleted_at).toBe('string');
    expect((await req(t, m.sa, url.replace('deleted=1', 'deleted=2'))).s).toBe(400);
  });

  it('SA dışında gider belgesi silme yalnız gizler (user), SA çöpten geri alır', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const up = await upload(t, m.cap, m.e, 'receipt');
    expect((await req(t, m.cap, `/docs/v1/files/${up.b.id}`, 'DELETE')).s).toBe(204);
    expect(m.w.docs[0]).toMatchObject({ delete_reason: 'user', deleted_by: m.cap.id });
    expect((await req(t, m.cap, `/docs/v1/files?parent_kind=expense&parent_id=${m.e.id}`)).b.items).toEqual([]);
    expect((await req(t, m.cap, `/docs/v1/files/${up.b.id}/restore`, 'POST')).s).toBe(403);
    const rs = await req(t, m.sa, `/docs/v1/files/${up.b.id}/restore`, 'POST');
    expect(rs).toMatchObject({ s: 200, b: { id: up.b.id, can_delete: true } });
    expect(rs.b.deleted_at).toBeUndefined();
    expect((await req(t, m.cap, `/docs/v1/files?parent_kind=expense&parent_id=${m.e.id}`)).b.items).toHaveLength(1);
  });

  it('purge: SA dışı 403; silinmemiş 409 not_deleted; silinmiş → 204, kripto-silme + unlink; sonra indirme 404, restore 410', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    const d = await m.w.seedDoc(fx, { parent: m.b, by: m.cap.id });
    expect((await req(t, m.pA, `/docs/v1/files/${d.id}/purge`, 'POST')).s).toBe(403);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}/purge`, 'POST')).b.code).toBe('not_deleted');
    expect((await req(t, m.sa, `/docs/v1/files/${uid(0x123456)}/purge`, 'POST')).s).toBe(404);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}`, 'DELETE')).s).toBe(204);
    expect(await objectCount(fx.root)).toBe(1);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}/purge`, 'POST')).s).toBe(204);
    const row = m.w.docs[0]!;
    expect(row).toMatchObject({ delete_reason: 'admin', wrapped_dek: null });
    expect(row.purged_at).not.toBeNull();
    expect(await objectCount(fx.root)).toBe(0);
    expect(m.w.access.filter((a) => a.action === 'purge')).toHaveLength(1);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}/purge`, 'POST')).s).toBe(204);   // eşgüçlü
    expect(m.w.access.filter((a) => a.action === 'purge')).toHaveLength(1);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}/content`)).s).toBe(404);
    expect((await req(t, m.sa, `/docs/v1/files/${d.id}/restore`, 'POST')).b.code).toBe('purged');
  });

  it('restore: olmayan 404; SA dışı 403 (belge satırı okunmadan)', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx);
    expect((await req(t, m.sa, `/docs/v1/files/${uid(0x55555)}/restore`, 'POST')).s).toBe(404);
    m.w.events = [];
    expect((await req(t, m.cap, `/docs/v1/files/${uid(0x55555)}/restore`, 'POST')).s).toBe(403);
    expect(m.w.events.some((e) => e.startsWith('doc@'))).toBe(false);
  });

  it('stats: SA dışı 403; SA şartname alanlarıyla 200', async () => {
    const m = mkWorld();
    const t = mkApp(m.w, fx, { free: 9000 });
    expect((await req(t, m.cap, '/docs/v1/stats')).s).toBe(403);
    const r = await req(t, m.sa, '/docs/v1/stats');
    expect(r.s).toBe(200);
    expect(Object.keys(r.b).sort()).toEqual(['busy', 'bytes', 'count', 'free_mb', 'last_maint', 'max_total_mb', 'mirror_bytes', 'parent_changed', 'parent_gone', 'purged', 'rss_mb', 'trash', 'user_trash_top'].sort());
    expect(r.b).toMatchObject({ free_mb: 9000, max_total_mb: 3072, busy: { receive: 0, process: 0, download: 0 }, rss_mb: 100 });
    expect(r.r.headers.get('cache-control')).toBe('no-store, private, max-age=0');
    expect(docLines().filter((l) => l.startsWith('[docs] {'))).toHaveLength(0);   // stats işlem satırı yazmaz
  });
});

describe('limitler modülü yan etkisiz', () => {
  it('createDocsLimits zamanlayıcı kurmaz', () => {
    const st = vi.spyOn(globalThis, 'setTimeout');
    const si = vi.spyOn(globalThis, 'setInterval');
    createDocsLimits();
    expect(st).not.toHaveBeenCalled();
    expect(si).not.toHaveBeenCalled();
  });
});
