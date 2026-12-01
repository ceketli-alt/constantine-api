/**
 * Dosya adı (SPEC-DOCS §3.2). Saf.
 *
 * Diskteki ad sunucu üretimidir (blobstore.newStorageKey). İstemcinin dosya adı yalnız
 * display_name olur: NFC; denetim karakterleri, yön denetim karakterleri (U+202A–202E,
 * U+2066–2069; ayrıca U+200E/U+200F/U+061C), `/ \ :` ve baştaki noktalar atılır; uzantı
 * saklanan türe göre yeniden yazılır; toplam ≤ 120 karakter (kod noktası; DB char_length);
 * boşsa `belge`. display_name LOG'A ASLA YAZILMAZ.
 */
import type { DocMime } from './types.js';

export const DISPLAY_NAME_MAX = 120;

const EXT: Record<DocMime, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'application/pdf': '.pdf',
};

// \p{Cc}: C0, DEL, C1 (PG [:cntrl:] ile uyumlu); yön denetimleri; yol ayraçları.
const STRIP_RE = /[\p{Cc}‪-‮⁦-⁩‎‏؜/\\:]/gu;

export function cleanDisplayName(raw: unknown, mime: DocMime): string {
  const ext = EXT[mime];
  let s = typeof raw === 'string' ? raw : '';
  s = s.normalize('NFC').replace(STRIP_RE, '').replace(/^[.\s]+/, '').trim();
  // Uzantıyı at (son noktadan sonrası); kalan baştaki noktalar yine atılır.
  const dot = s.lastIndexOf('.');
  if (dot > 0) s = s.slice(0, dot);
  s = s.replace(/^[.\s]+/, '').trim();
  let cps = Array.from(s);
  const room = DISPLAY_NAME_MAX - ext.length;
  if (cps.length > room) cps = cps.slice(0, room);
  s = cps.join('').trimEnd();
  if (!s) s = 'belge';
  return s + ext;
}
