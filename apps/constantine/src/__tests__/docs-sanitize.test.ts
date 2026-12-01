/**
 * SPEC-DOCS §7.1–7.2, §12.5 T-F-01…T-F-05: izin listesi (sniff) ve görüntü temizleyicileri.
 * Fikstürler programla üretilir (fixtures/docs/build.ts).
 */
import { describe, it, expect } from 'vitest';
import { sanitize } from '../docs/sanitize.js';
import { sniff } from '../docs/sanitize-sniff.js';
import { readExifOrientation, sanitizeJpeg, orientationApp1 } from '../docs/sanitize-jpeg.js';
import { sanitizePng } from '../docs/sanitize-png.js';
import type { SanitizeResult } from '../docs/types.js';
import {
  cat, chunk, DQT, DHT, enc, ENTROPY, exifApp1, ihdr, idatRgb, indexOf, jpeg, jpegMarkers, JFIF, PNG_SIG, png,
  pngChunkTypes, seg, simplePdf, SOS, sof, zipFile,
} from './fixtures/docs/build.js';

const DB_SANITIZER_RE = /^[a-z0-9-]{1,32}$/;

function ok(r: SanitizeResult) {
  if (!r.ok) throw new Error(`beklenen ok, gelen ${JSON.stringify(r)}`);
  return r;
}
const reason = (r: SanitizeResult) => (r.ok ? 'ok' : r.status === 422 ? r.reason : r.status === 415 ? `415:${r.detected}` : `${r.status}`);

describe('§7.1 izin listesi (T-F-01)', () => {
  it('boş dosya → 400 bad_request', () => {
    expect(sanitize(new Uint8Array(0), 'receipt')).toEqual({ ok: false, status: 400, code: 'bad_request' });
  });

  it('.jpg adlı HTML → 415 html (ad/Content-Type yok sayılır)', () => {
    expect(sanitize(enc('<!DOCTYPE html><html><script>alert(1)</script></html>'), 'photo'))
      .toEqual({ ok: false, status: 415, code: 'unsupported_type', detected: 'html' });
    expect(reason(sanitize(Uint8Array.from(Buffer.from('\ufeff  <HTML><body>x</body></HTML>', 'utf8')), 'photo'))).toBe('415:html');
    expect(reason(sanitize(enc('\r\n<script>alert(1)</script>'), 'photo'))).toBe('415:html');
  });

  it.each([
    ['svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['svg', '<?xml version="1.0"?><svg/>'],
    ['gif', 'GIF89a\x01\x00\x01\x00\x00\x00\x00;'],
    ['gif', 'GIF87a\x01\x00\x01\x00'],
    ['webp', 'RIFF\x24\x00\x00\x00WEBPVP8 '],
    ['heic', '\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic'],
    ['heic', '\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic'],
    ['office', '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'],
    ['unknown', 'just text'],
    ['unknown', '\x00\x00\x00\x18ftypavif'],
  ])('%s → 415', (detected, body) => {
    expect(sanitize(enc(body), 'document')).toEqual({ ok: false, status: 415, code: 'unsupported_type', detected });
  });

  it('ZIP → zip, DOCX (OOXML) → office', () => {
    expect(reason(sanitize(zipFile('a.txt'), 'document'))).toBe('415:zip');
    expect(reason(sanitize(zipFile('[Content_Types].xml', '<Types/>'), 'document'))).toBe('415:office');
    expect(reason(sanitize(zipFile('word/document.xml', '<w/>'), 'document'))).toBe('415:office');
  });

  it('izinli imzalar: JPEG, PNG, PDF 1.0–1.7 ve 2.0', () => {
    expect(sniff(jpeg()).kind).toBe('jpeg');
    expect(sniff(png()).kind).toBe('png');
    for (const v of ['1.0', '1.4', '1.7', '2.0']) expect(sniff(enc(`%PDF-${v}\n`)).kind).toBe('pdf');
    expect(sniff(enc('%PDF-1.8\n')).kind).toBe('pdf_header');
    expect(sniff(enc('%PDF-3.0\n')).kind).toBe('pdf_header');
  });

  it('tür istemci beyanından değil sniff sonucundan gelir (declaredKind MIME belirlemez)', () => {
    expect(ok(sanitize(png(), 'receipt')).mime).toBe('image/png');
    expect(ok(sanitize(jpeg(), 'document')).mime).toBe('image/jpeg');
    expect(ok(sanitize(simplePdf(), 'photo')).mime).toBe('application/pdf');
  });

  it('sanitizer değerleri DB kısıtına uyar; girdi tamponu değişmez', () => {
    for (const [b, s] of [[jpeg({ pre: [JFIF, exifApp1(6)] }), 'jpeg-strip-v1'], [png(), 'png-strip-v1'], [simplePdf(), 'pdf-lint-v2']] as const) {
      const before = Buffer.from(b);
      const r = ok(sanitize(b, 'document'));
      expect(r.sanitizer).toBe(s);
      expect(r.sanitizer).toMatch(DB_SANITIZER_RE);
      expect(Buffer.from(b).equals(before)).toBe(true);
    }
  });
});

describe('§7.2 JPEG (jpeg-strip-v1)', () => {
  it('T-F-02 JPEG+ZIP poliglotu → kabul; EOI sonrası 0 bayt, ZIP imzası yok', () => {
    const zip = zipFile('payload.js', 'alert(1)');
    const input = jpeg({ trailer: zip });
    expect(indexOf(input, [0x50, 0x4b, 3, 4] as unknown as Uint8Array)).toBeGreaterThan(0);
    const r = ok(sanitize(input, 'receipt'));
    const out = r.bytes;
    expect(out[out.length - 2]).toBe(0xff);
    expect(out[out.length - 1]).toBe(0xd9);
    expect(indexOf(out, Uint8Array.from([0x50, 0x4b, 3, 4]))).toBe(-1);
    expect(indexOf(out, Uint8Array.from([0x50, 0x4b, 5, 6]))).toBe(-1);
    // ZIP bir APP segmentine gizlenmişse de atılır.
    const hidden = ok(sanitize(jpeg({ pre: [JFIF, seg(0xe5, zip)] }), 'receipt')).bytes;
    expect(indexOf(hidden, Uint8Array.from([0x50, 0x4b, 3, 4]))).toBe(-1);
  });

  it('T-F-03 GPS\'li EXIF → APP1 yalnız Orientation; GPS IFD yok; Orientation=6 korunur', () => {
    const input = jpeg({ pre: [JFIF, exifApp1(6, true), seg(0xe2, enc('ICC_PROFILE\0xxxx')), seg(0xfe, enc('yorum: kisi@test.invalid'))] });
    expect(indexOf(input, 'TESTCAM')).toBeGreaterThan(0);
    const out = ok(sanitize(input, 'receipt')).bytes;
    const markers = jpegMarkers(out);
    expect(markers.filter((m) => m === 0xe1)).toHaveLength(1);
    expect(markers).not.toContain(0xe2);
    expect(markers).not.toContain(0xfe);
    // APP1 = sıfırdan üretilmiş 36 bayt, tek giriş (0x0112)
    const app1At = indexOf(out, Uint8Array.from([0xff, 0xe1]));
    const app1 = out.subarray(app1At, app1At + 36);
    expect(Buffer.from(app1).equals(Buffer.from(orientationApp1(6)))).toBe(true);
    expect(readExifOrientation(app1.subarray(4))).toBe(6);
    expect(indexOf(out, 'TESTCAM')).toBe(-1);
    expect(indexOf(out, Uint8Array.from([0x88, 0x25]))).toBe(-1); // GPS IFD etiketi (BE)
    expect(indexOf(out, Uint8Array.from([0x25, 0x88]))).toBe(-1); // GPS IFD etiketi (LE)
    expect(indexOf(out, 'kisi@test.invalid')).toBe(-1);
    expect(indexOf(out, 'ICC_PROFILE')).toBe(-1);
  });

  it('Orientation 1 ya da EXIF yok → APP1 eklenmez; Orientation 2–8 her biri korunur', () => {
    expect(jpegMarkers(ok(sanitize(jpeg({ pre: [JFIF, exifApp1(1)] }), 'receipt')).bytes)).not.toContain(0xe1);
    expect(jpegMarkers(ok(sanitize(jpeg(), 'receipt')).bytes)).not.toContain(0xe1);
    for (let v = 2; v <= 8; v++) {
      const out = ok(sanitize(jpeg({ pre: [JFIF, exifApp1(v, false)] }), 'receipt')).bytes;
      const at = indexOf(out, Uint8Array.from([0xff, 0xe1]));
      expect(readExifOrientation(out.subarray(at + 4, at + 36))).toBe(v);
    }
  });

  it('bozuk EXIF IFD (sınır dışı ofset) → ret yok, Orientation taşınmaz', () => {
    const bad = seg(0xe1, [...enc('Exif\0\0II'), 42, 0, 0xff, 0xff, 0, 0]);
    const out = ok(sanitize(jpeg({ pre: [JFIF, bad] }), 'receipt')).bytes;
    expect(jpegMarkers(out)).not.toContain(0xe1);
  });

  it('APP0 kanonik (küçük resim atılır); APP14 Adobe tutulur; diğer APPn ve COM atılır', () => {
    const adobe = seg(0xee, [...enc('Adobe'), 0, 100, 0, 0, 0, 0, 1, 0xde, 0xad]);
    const out = ok(sanitize(jpeg({ pre: [JFIF, adobe, seg(0xed, enc('Photoshop 3.0\0')), seg(0xe1, enc('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>'))] }), 'receipt')).bytes;
    const markers = jpegMarkers(out);
    expect(markers.slice(0, 3)).toEqual([0xe0, 0xee, 0xdb]);
    expect(markers).toEqual([0xe0, 0xee, 0xdb, 0xc0, 0xc4, 0xda, 0xd9]);
    expect(out.subarray(4, 6)).toEqual(Uint8Array.from([0x00, 0x10])); // APP0 uzunluğu 16
    expect(indexOf(out, Uint8Array.from([0xaa, 0xbb, 0xcc]))).toBe(-1);   // küçük resim baytları
    expect(indexOf(out, Uint8Array.from([0xde, 0xad]))).toBe(-1);         // APP14 fazlası
    expect(indexOf(out, 'xmpmeta')).toBe(-1);
  });

  it('entropi verisi (FF00, RST) ve ilerlemeli çoklu tarama korunur; çıktı yeniden temizlenince aynı kalır', () => {
    const prog = cat([0xff, 0xd8], JFIF, DQT, sof(16, 8, 0xc2), DHT, SOS, ENTROPY, DHT, SOS, ENTROPY, [0xff, 0xd9]);
    const r = ok(sanitize(prog, 'receipt'));
    expect(jpegMarkers(r.bytes)).toEqual([0xe0, 0xdb, 0xc2, 0xc4, 0xda, 0xc4, 0xda, 0xd9]);
    expect(indexOf(r.bytes, ENTROPY)).toBeGreaterThan(0);
    const again = ok(sanitize(r.bytes, 'receipt'));
    expect(Buffer.from(again.bytes).equals(Buffer.from(r.bytes))).toBe(true);
    expect([r.width, r.height]).toEqual([16, 8]);
  });

  it('T-F-05 başlıkta 30000×30000 (gövde küçük) → 422 image_dimensions; 0, kenar > 12000, > 50 MP', () => {
    expect(reason(sanitize(jpeg({ w: 30000, h: 30000 }), 'receipt'))).toBe('image_dimensions');
    expect(reason(sanitize(jpeg({ w: 0, h: 10 }), 'receipt'))).toBe('image_dimensions');
    expect(reason(sanitize(jpeg({ w: 12001, h: 10 }), 'receipt'))).toBe('image_dimensions');
    expect(reason(sanitize(jpeg({ w: 8000, h: 7000 }), 'receipt'))).toBe('image_dimensions'); // 56 MP
    expect(reason(sanitize(jpeg({ w: 12000, h: 4000 }), 'receipt'))).toBe('ok');            // 48 MP
  });

  it('aritmetik / kayıpsız / hiyerarşik SOF → image_unsupported_encoding', () => {
    for (const m of [0xc3, 0xc5, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xf7]) {
      expect(reason(sanitize(jpeg({ sofMarker: m }), 'receipt'))).toBe('image_unsupported_encoding');
    }
    expect(reason(sanitize(jpeg({ mid: [seg(0xcc, [0, 0])] }), 'receipt'))).toBe('image_unsupported_encoding'); // DAC
  });

  it('EOI yok → image_truncated; segment dosya dışına taşıyor → image_truncated; > 1000 segment → image_corrupt', () => {
    expect(reason(sanitize(jpeg({ eoi: false }), 'receipt'))).toBe('image_truncated');
    expect(reason(sanitize(cat([0xff, 0xd8], JFIF, [0xff, 0xdb, 0xff, 0xff, 1, 2]), 'receipt'))).toBe('image_truncated');
    const many = Array.from({ length: 1001 }, () => seg(0xe3, [1]));
    expect(reason(sanitize(jpeg({ pre: [JFIF, ...many] }), 'receipt'))).toBe('image_corrupt');
    expect(reason(sanitize(jpeg({ pre: [JFIF, ...many.slice(0, 990)] }), 'receipt'))).toBe('ok');
  });

  it('yapı hataları → image_corrupt (SOF yok, iki SOF, uzunluk < 2, ayrılmış işaret)', () => {
    expect(sanitizeJpeg(cat([0xff, 0xd8], DQT, DHT, SOS, ENTROPY, [0xff, 0xd9]))).toEqual({ ok: false, reason: 'image_corrupt' });
    expect(sanitizeJpeg(jpeg({ mid: [sof(8, 8)] }))).toEqual({ ok: false, reason: 'image_corrupt' });
    expect(sanitizeJpeg(cat([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01]))).toEqual({ ok: false, reason: 'image_corrupt' });
    expect(sanitizeJpeg(jpeg({ mid: [seg(0x02, [0])] }))).toEqual({ ok: false, reason: 'image_corrupt' });
  });
});

describe('§7.2 PNG (png-strip-v1)', () => {
  it('T-F-04 tEXt/iTXt/zTXt/eXIf/iCCP/tIME + IEND sonrası veri → yalnız izinli chunk\'lar', () => {
    const input = png({
      before: [
        chunk('gAMA', [0, 0, 0xb1, 0x8f]), chunk('sRGB', [0]), chunk('pHYs', [0, 0, 0x0b, 0x13, 0, 0, 0x0b, 0x13, 1]),
        chunk('tEXt', enc('Author\0kisi@test.invalid')), chunk('iTXt', enc('XML:com.adobe.xmp\0\0\0\0\0<x/>')),
        chunk('zTXt', enc('k\0\0xx')), chunk('eXIf', enc('MM\0*\0\0\0\x08')), chunk('iCCP', enc('p\0\0xx')),
        chunk('tIME', [7, 0xea, 12, 1, 0, 0, 0]), chunk('prVt', enc('private')),
      ],
      after: [chunk('tEXt', enc('Comment\0after idat'))],
      trailer: cat(zipFile(), '<html>'),
    });
    const r = ok(sanitize(input, 'photo'));
    expect(pngChunkTypes(r.bytes)).toEqual(['IHDR', 'gAMA', 'sRGB', 'pHYs', 'IDAT', 'IEND']);
    expect(indexOf(r.bytes, 'test.invalid')).toBe(-1);
    expect(indexOf(r.bytes, Uint8Array.from([0x50, 0x4b, 3, 4]))).toBe(-1);
    expect(indexOf(r.bytes, '<html>')).toBe(-1);
    expect(r.bytes.subarray(r.bytes.length - 8)).toEqual(Uint8Array.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]));
    expect([r.width, r.height]).toEqual([4, 3]);
  });

  it('PLTE + tRNS (renk türü 3) ve cHRM tutulur', () => {
    const b = cat(PNG_SIG, ihdr(2, 2, 8, 3), chunk('cHRM', new Array(32).fill(0)), chunk('PLTE', [0, 0, 0, 255, 255, 255]), chunk('tRNS', [0]),
      chunk('IDAT', [0x78, 0x9c, 0x63, 0x60, 0, 0, 0, 2, 0, 1]), chunk('IEND'));
    expect(pngChunkTypes(ok(sanitize(b, 'photo')).bytes)).toEqual(['IHDR', 'cHRM', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
  });

  it('bozuk CRC → 422 image_corrupt', () => {
    expect(reason(sanitize(png({ before: [chunk('tEXt', enc('a\0b'), true)] }), 'photo'))).toBe('image_corrupt');
    expect(reason(sanitize(cat(PNG_SIG, chunk('IHDR', [0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0], true), idatRgb(4, 3), chunk('IEND')), 'photo'))).toBe('image_corrupt');
  });

  it('APNG (acTL) → 422 image_animated', () => {
    expect(reason(sanitize(png({ before: [chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0])] }), 'photo'))).toBe('image_animated');
  });

  it('T-F-05 IHDR 30000×30000 (gövde küçük) → image_dimensions; 0 → image_dimensions', () => {
    expect(reason(sanitize(png({ w: 30000, h: 30000 }), 'photo'))).toBe('image_dimensions');
    expect(reason(sanitize(png({ w: 0, h: 5 }), 'photo'))).toBe('image_dimensions');
    expect(reason(sanitize(png({ w: 7100, h: 7100 }), 'photo'))).toBe('image_dimensions');
  });

  it('bilinmeyen kritik chunk, IHDR ilk değil, geçersiz bit derinliği, ardışık olmayan IDAT → image_corrupt', () => {
    expect(reason(sanitize(png({ before: [chunk('ABCD', [1])] }), 'photo'))).toBe('image_corrupt');
    expect(reason(sanitize(cat(PNG_SIG, chunk('gAMA', [0, 0, 0, 1]), ihdr(1, 1), idatRgb(1, 1), chunk('IEND')), 'photo'))).toBe('image_corrupt');
    expect(reason(sanitize(cat(PNG_SIG, ihdr(1, 1, 3, 2), idatRgb(1, 1), chunk('IEND')), 'photo'))).toBe('image_corrupt');
    expect(reason(sanitize(png({ idat: [idatRgb(4, 3), chunk('tEXt', enc('a\0b')), idatRgb(4, 3)] }), 'photo'))).toBe('image_corrupt');
    expect(reason(sanitize(cat(PNG_SIG, ihdr(1, 1, 8, 3), idatRgb(1, 1), chunk('IEND')), 'photo'))).toBe('image_corrupt'); // PLTE yok
  });

  it('IEND yok ya da kesik chunk → image_truncated', () => {
    expect(reason(sanitize(cat(PNG_SIG, ihdr(4, 3), idatRgb(4, 3)), 'photo'))).toBe('image_truncated');
    const full = png();
    expect(reason(sanitize(full.subarray(0, full.length - 6), 'photo'))).toBe('image_truncated');
  });

  it('çıktı yeniden temizlenince değişmez', () => {
    const r1 = sanitizePng(png({ before: [chunk('tEXt', enc('a\0b'))] }));
    if (!r1.ok) throw new Error('beklenmeyen ret');
    const r2 = sanitizePng(r1.bytes);
    if (!r2.ok) throw new Error('beklenmeyen ret');
    expect(Buffer.from(r2.bytes).equals(Buffer.from(r1.bytes))).toBe(true);
  });
});

describe('§7.3 adım 1 (sanitize üzerinden)', () => {
  it('başta çöp + PDF → 422 pdf_header; desteklenmeyen sürüm → pdf_header', () => {
    expect(sanitize(cat('JUNK\n', simplePdf()), 'receipt')).toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'pdf_header' });
    expect(reason(sanitize(enc('%PDF-1.9\n%%EOF\n'), 'receipt'))).toBe('pdf_header');
  });
  it('PDF reddi 422 + reason, kabul edilen PDF baytları değişmeden döner', () => {
    const js = simplePdf({ extraCatalog: '/OpenAction << /S /JavaScript /JS (app.alert(1)) >>' });
    expect(sanitize(js, 'receipt')).toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'pdf_active_content' });
    const good = simplePdf();
    const r = ok(sanitize(good, 'receipt'));
    expect(r.bytes).toBe(good);
    expect([r.width, r.height]).toEqual([null, null]);
  });
});

