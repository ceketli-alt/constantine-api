/**
 * §7.2 PNG temizleyici (`png-strip-v1`). Chunk yürüyüşü + CRC (`zlib.crc32`); piksel çözülmez.
 *
 * Tutulan: IHDR, PLTE, tRNS, IDAT (ardışık), gAMA, cHRM, sRGB, pHYs, IEND. `acTL` → image_animated.
 * Bilinmeyen kritik chunk → image_corrupt. Diğer yardımcı chunk'lar (tEXt/zTXt/iTXt/eXIf/iCCP/tIME…)
 * atılır. IEND sonrası atılır.
 */
import { crc32 } from 'node:zlib';
import { DOCS_LIMITS } from './types.js';
import { PNG_SIGNATURE } from './sanitize-sniff.js';
import type { ImageResult } from './sanitize-jpeg.js';

export const PNG_SANITIZER = 'png-strip-v1';

const KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'gAMA', 'cHRM', 'sRGB', 'pHYs', 'IEND']);
/** Renk türü → izinli bit derinlikleri (PNG 11.2.2). */
const DEPTHS: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

function u32(b: Uint8Array, i: number): number { return b[i]! * 0x1000000 + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!); }

function isLetter(c: number): boolean { return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a); }

export function sanitizePng(b: Uint8Array): ImageResult {
  for (let k = 0; k < 8; k++) if (b[k] !== PNG_SIGNATURE[k]) return { ok: false, reason: 'image_corrupt' };
  const kept: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  let first = true;
  let width = 0, height = 0, colorType = -1;
  let plte = false;
  let idatState: 'none' | 'in' | 'done' = 'none';
  for (;;) {
    if (i + 12 > b.length) return { ok: false, reason: 'image_truncated' };
    const len = u32(b, i);
    if (len > 0x7fffffff) return { ok: false, reason: 'image_corrupt' };
    const typeStart = i + 4;
    const dataStart = i + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > b.length) return { ok: false, reason: 'image_truncated' };
    for (let k = 0; k < 4; k++) if (!isLetter(b[typeStart + k]!)) return { ok: false, reason: 'image_corrupt' };
    const type = String.fromCharCode(b[typeStart]!, b[typeStart + 1]!, b[typeStart + 2]!, b[typeStart + 3]!);
    const crcGot = u32(b, dataEnd);
    if ((crc32(b.subarray(typeStart, dataEnd)) >>> 0) !== crcGot) return { ok: false, reason: 'image_corrupt' };
    const chunk = b.subarray(i, dataEnd + 4);
    const data = b.subarray(dataStart, dataEnd);
    i = dataEnd + 4;

    if (first) {
      if (type !== 'IHDR' || len !== 13) return { ok: false, reason: 'image_corrupt' };
      first = false;
      width = u32(data, 0);
      height = u32(data, 4);
      const depth = data[8]!;
      colorType = data[9]!;
      if (!(DEPTHS[colorType]?.includes(depth)) || data[10] !== 0 || data[11] !== 0 || data[12]! > 1) {
        return { ok: false, reason: 'image_corrupt' };
      }
      if (width === 0 || height === 0 || width > DOCS_LIMITS.maxImageEdge || height > DOCS_LIMITS.maxImageEdge
        || width * height > DOCS_LIMITS.maxImagePixels) return { ok: false, reason: 'image_dimensions' };
      kept.push(chunk);
      continue;
    }
    if (type === 'IHDR') return { ok: false, reason: 'image_corrupt' };
    if (type === 'acTL') return { ok: false, reason: 'image_animated' };
    if (type === 'IDAT') {
      if (idatState === 'done') return { ok: false, reason: 'image_corrupt' };
      if (colorType === 3 && !plte) return { ok: false, reason: 'image_corrupt' };
      idatState = 'in';
      kept.push(chunk);
      continue;
    }
    if (idatState === 'in') idatState = 'done';
    if (type === 'IEND') {
      if (idatState === 'none') return { ok: false, reason: 'image_corrupt' };
      kept.push(chunk);
      break; // IEND sonrası atılır
    }
    if (type === 'PLTE') {
      if (plte || idatState !== 'none') return { ok: false, reason: 'image_corrupt' };
      plte = true;
    }
    const critical = (b[typeStart]! & 0x20) === 0;
    if (KEEP.has(type)) { kept.push(chunk); continue; }
    if (critical) return { ok: false, reason: 'image_corrupt' };
    // yardımcı chunk: atılır
  }
  let total = 0;
  for (const p of kept) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of kept) { out.set(p, o); o += p.length; }
  return { ok: true, bytes: out, width, height };
}
