/**
 * §7.1 izin listesi: tür yalnız ilk baytlardan belirlenir (istemci Content-Type ve uzantı yok sayılır).
 * Saf ve yan etkisiz.
 */
import type { DetectedType } from './types.js';

export type Sniff =
  | { kind: 'jpeg' }
  | { kind: 'png' }
  | { kind: 'pdf' }
  /** `%PDF-` var ama ofset 0'da değil ya da sürüm izinli değil (§7.3 adım 1 → 422 pdf_header). */
  | { kind: 'pdf_header' }
  | { kind: 'reject'; detected: DetectedType };

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1']);
const OFFICE_ZIP_NAMES = ['[Content_Types].xml', 'word/', 'xl/', 'ppt/', 'docProps/', 'mimetype'];
/** `%PDF-` ofset 0'da değilse bu kadar bayt içinde aranır (başta çöp → pdf_header). */
const PDF_HEADER_SEARCH = 1024;

function ascii(b: Uint8Array, start: number, len: number): string {
  let s = '';
  const end = Math.min(b.length, start + len);
  for (let i = start; i < end; i++) s += String.fromCharCode(b[i]!);
  return s;
}

function startsWith(b: Uint8Array, sig: readonly number[], at = 0): boolean {
  if (b.length < at + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (b[at + i] !== sig[i]) return false;
  return true;
}

function indexOfAscii(b: Uint8Array, needle: string, from: number, to: number): number {
  const n = needle.length;
  const end = Math.min(b.length - n, to);
  outer: for (let i = from; i <= end; i++) {
    for (let j = 0; j < n; j++) if (b[i + j] !== needle.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/** İzinli PDF başlığı: `%PDF-1.[0-7]` ya da `%PDF-2.0` (ofset 0). */
export function pdfHeaderOk(b: Uint8Array): boolean {
  const h = ascii(b, 0, 8);
  return /^%PDF-(1\.[0-7]|2\.0)$/.test(h);
}

/** Metin tabanlı biçimler (SVG/HTML): BOM ve boşluk atlanır, büyük/küçük harf duyarsız. */
function sniffMarkup(b: Uint8Array): DetectedType | null {
  let i = 0;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
  while (i < b.length && i < 4096 && (b[i] === 0x20 || b[i] === 0x09 || b[i] === 0x0a || b[i] === 0x0d || b[i] === 0x0c)) i++;
  const head = ascii(b, i, 16).toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'svg';
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<body')
    || head.startsWith('<script') || head.startsWith('<!--') || head.startsWith('<iframe')) return 'html';
  return null;
}

export function sniff(b: Uint8Array): Sniff {
  if (startsWith(b, [0xff, 0xd8, 0xff])) return { kind: 'jpeg' };
  if (startsWith(b, PNG_SIGNATURE)) return { kind: 'png' };
  if (ascii(b, 0, 5) === '%PDF-') return pdfHeaderOk(b) ? { kind: 'pdf' } : { kind: 'pdf_header' };

  if (ascii(b, 4, 4) === 'ftyp' && HEIC_BRANDS.has(ascii(b, 8, 4))) return { kind: 'reject', detected: 'heic' };
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return { kind: 'reject', detected: 'webp' };
  const g = ascii(b, 0, 6);
  if (g === 'GIF87a' || g === 'GIF89a') return { kind: 'reject', detected: 'gif' };
  if (startsWith(b, [0xd0, 0xcf, 0x11, 0xe0])) return { kind: 'reject', detected: 'office' };
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) {
    // Yerel dosya başlığı: ad uzunluğu ofset 26, ad ofset 30. OOXML/ODF → office, diğer → zip.
    const nameLen = b.length >= 30 ? b[26]! | (b[27]! << 8) : 0;
    const name = ascii(b, 30, Math.min(nameLen, 64));
    return { kind: 'reject', detected: OFFICE_ZIP_NAMES.some((p) => name.startsWith(p)) ? 'office' : 'zip' };
  }
  if (startsWith(b, [0x50, 0x4b, 0x05, 0x06]) || startsWith(b, [0x50, 0x4b, 0x07, 0x08])) return { kind: 'reject', detected: 'zip' };
  const markup = sniffMarkup(b);
  if (markup) return { kind: 'reject', detected: markup };
  // Başta çöp + PDF: izin listesi dışında ama PDF niyeti açık → 422 pdf_header (§7.3 adım 1, T-F-07).
  if (indexOfAscii(b, '%PDF-', 1, PDF_HEADER_SEARCH) >= 0) return { kind: 'pdf_header' };
  return { kind: 'reject', detected: 'unknown' };
}
