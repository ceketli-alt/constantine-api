/**
 * §7.2 JPEG temizleyici (`jpeg-strip-v1`). Saf TS segment yürüyüşü; piksel çözülmez.
 *
 * Tutulan: SOF0/1/2, DHT, DQT, DRI, SOS + entropi verisi, APP0 (yalnız `JFIF\0`, kanonik 16 bayt,
 * küçük resim atılır), APP14 (`Adobe`, kanonik 12 bayt). Atılan: APP1–APP13, APP15, COM ve diğer
 * her şey. Orientation 2–8 ise sıfırdan ~36 baytlık bir APP1 eklenir. EOI zorunlu; EOI sonrası atılır.
 */
import { DOCS_LIMITS, type RejectReason } from './types.js';

export const JPEG_SANITIZER = 'jpeg-strip-v1';
export const JPEG_MAX_SEGMENTS = 1000;

export type ImageResult =
  | { ok: true; bytes: Uint8Array; width: number; height: number }
  | { ok: false; reason: RejectReason };

const fail = (reason: RejectReason): ImageResult => ({ ok: false, reason });

/** SOF0/1/2: temel, genişletilmiş, ilerlemeli (Huffman). */
const SOF_KEEP = new Set([0xc0, 0xc1, 0xc2]);
/** Aritmetik / kayıpsız / hiyerarşik / JPEG-LS ve ilgili işaretler → image_unsupported_encoding. */
const UNSUPPORTED = new Set([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf, 0xdc, 0xde, 0xdf, 0xf7, 0xf8]);

function u16(b: Uint8Array, i: number): number { return (b[i]! << 8) | b[i + 1]!; }

/**
 * EXIF APP1 yükünden (ilk 6 bayt `Exif\0\0`) IFD0 Orientation değerini okur. Her sınır denetlenir;
 * bozuk/eksik yapı → null (Orientation taşınmaz, ret yok).
 */
export function readExifOrientation(p: Uint8Array): number | null {
  if (p.length < 14) return null;
  if (!(p[0] === 0x45 && p[1] === 0x78 && p[2] === 0x69 && p[3] === 0x66 && p[4] === 0 && p[5] === 0)) return null;
  const t = 6;
  const le = p[t] === 0x49 && p[t + 1] === 0x49;
  const be = p[t] === 0x4d && p[t + 1] === 0x4d;
  if (!le && !be) return null;
  const r16 = (i: number) => (le ? p[i]! | (p[i + 1]! << 8) : (p[i]! << 8) | p[i + 1]!);
  const r32 = (i: number) => (le ? (p[i]! | (p[i + 1]! << 8) | (p[i + 2]! << 16)) + p[i + 3]! * 0x1000000
    : p[i]! * 0x1000000 + ((p[i + 1]! << 16) | (p[i + 2]! << 8) | p[i + 3]!));
  if (r16(t + 2) !== 42) return null;
  const ifd = t + r32(t + 4);
  if (ifd + 2 > p.length) return null;
  const n = r16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > p.length) return null;
    if (r16(e) !== 0x0112) continue;
    if (r16(e + 2) !== 3 || r32(e + 4) !== 1) return null; // SHORT × 1
    const v = r16(e + 8);
    return v >= 1 && v <= 8 ? v : null;
  }
  return null;
}

/** Yalnız Orientation taşıyan APP1 segmenti (işaret dahil 36 bayt, büyük-sonlu TIFF). */
export function orientationApp1(v: number): Uint8Array {
  const payload = [
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,             // Exif\0\0
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // MM, 42, IFD0 @8
    0x00, 0x01,                                     // 1 giriş
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, v & 0xff, 0x00, 0x00, // 0x0112 SHORT 1 = v
    0x00, 0x00, 0x00, 0x00,                         // sonraki IFD yok
  ];
  const len = payload.length + 2;
  return Uint8Array.from([0xff, 0xe1, len >> 8, len & 0xff, ...payload]);
}

function canonicalApp0(p: Uint8Array): Uint8Array | null {
  // JFIF\0 + sürüm(2) + birim(1) + Xd(2) + Yd(2) + Xt(1) + Yt(1) = 14; küçük resim atılır (Xt=Yt=0).
  if (p.length < 14) return null;
  const out = new Uint8Array(18);
  out.set([0xff, 0xe0, 0x00, 0x10]);
  out.set(p.subarray(0, 12), 4);
  out[16] = 0; out[17] = 0;
  return out;
}

function canonicalApp14(p: Uint8Array): Uint8Array | null {
  // Adobe(5) + DCTEncodeVersion(2) + flags0(2) + flags1(2) + transform(1) = 12
  if (p.length < 12) return null;
  const out = new Uint8Array(16);
  out.set([0xff, 0xee, 0x00, 0x0e]);
  out.set(p.subarray(0, 12), 4);
  return out;
}

const startsAscii = (p: Uint8Array, s: string) => {
  if (p.length < s.length) return false;
  for (let i = 0; i < s.length; i++) if (p[i] !== s.charCodeAt(i)) return false;
  return true;
};

export function sanitizeJpeg(b: Uint8Array): ImageResult {
  if (!(b[0] === 0xff && b[1] === 0xd8)) return fail('image_corrupt');
  const kept: Uint8Array[] = [];
  let app0: Uint8Array | null = null;
  let app14: Uint8Array | null = null;
  let orientation: number | null = null;
  let exifSeen = false;
  let width = 0, height = 0, sofSeen = false, sosSeen = false;
  let segments = 0;
  let i = 2;
  for (;;) {
    if (i >= b.length) return fail('image_truncated');
    if (b[i] !== 0xff) return fail('image_corrupt');
    while (i < b.length && b[i] === 0xff) i++; // dolgu baytları
    if (i >= b.length) return fail('image_truncated');
    const m = b[i++]!;
    if (++segments > JPEG_MAX_SEGMENTS) return fail('image_corrupt');
    if (m === 0xd9) {
      if (!sofSeen || !sosSeen) return fail('image_corrupt');
      break; // EOI: sonrası atılır
    }
    if (m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) return fail('image_corrupt');
    if (i + 2 > b.length) return fail('image_truncated');
    const len = u16(b, i);
    if (len < 2) return fail('image_corrupt');
    const segStart = i - 2;
    const segEnd = i + len;
    if (segEnd > b.length) return fail('image_truncated');
    const payload = b.subarray(i + 2, segEnd);
    i = segEnd;

    if (UNSUPPORTED.has(m)) return fail('image_unsupported_encoding');
    if (SOF_KEEP.has(m)) {
      if (sofSeen) return fail('image_corrupt');
      if (payload.length < 6) return fail('image_corrupt');
      sofSeen = true;
      height = u16(payload, 1);
      width = u16(payload, 3);
      if (width === 0 || height === 0 || width > DOCS_LIMITS.maxImageEdge || height > DOCS_LIMITS.maxImageEdge
        || width * height > DOCS_LIMITS.maxImagePixels) return fail('image_dimensions');
      kept.push(b.subarray(segStart, segEnd));
      continue;
    }
    if (m === 0xc4 || m === 0xdb || m === 0xdd) { kept.push(b.subarray(segStart, segEnd)); continue; }
    if (m === 0xda) {
      if (!sofSeen) return fail('image_corrupt');
      sosSeen = true;
      // Entropi verisi: FF 00 ve RST (FF D0–D7) veri; FF FF dolgu; başka FF xx bir sonraki işaret.
      let j = i;
      for (;;) {
        if (j >= b.length) return fail('image_truncated');
        if (b[j] !== 0xff) { j++; continue; }
        if (j + 1 >= b.length) return fail('image_truncated');
        const n = b[j + 1]!;
        if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { j += 2; continue; }
        if (n === 0xff) { j++; continue; }
        break;
      }
      kept.push(b.subarray(segStart, j));
      i = j;
      continue;
    }
    if (m === 0xe0) {
      if (!app0 && kept.length === 0 && startsAscii(payload, 'JFIF\0')) app0 = canonicalApp0(payload);
      continue;
    }
    if (m === 0xe1) {
      if (!exifSeen && startsAscii(payload, 'Exif\0\0')) { exifSeen = true; orientation = readExifOrientation(payload); }
      continue;
    }
    if (m === 0xee) {
      if (!app14 && startsAscii(payload, 'Adobe')) app14 = canonicalApp14(payload);
      continue;
    }
    if ((m >= 0xe2 && m <= 0xef) || m === 0xfe) continue; // APP2–APP15, COM: atılır
    // C8 (JPG), F0–FD (JPGn), 02–BF (ayrılmış) ve diğerleri.
    return fail('image_corrupt');
  }

  const parts: Uint8Array[] = [Uint8Array.from([0xff, 0xd8])];
  if (app0) parts.push(app0);
  if (orientation !== null && orientation >= 2) parts.push(orientationApp1(orientation));
  if (app14) parts.push(app14);
  parts.push(...kept, Uint8Array.from([0xff, 0xd9]));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return { ok: true, bytes: out, width, height };
}
