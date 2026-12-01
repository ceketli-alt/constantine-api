/**
 * Dosya doğrulama ve temizleme (SPEC-DOCS §7). SÖZLEŞME + KAPALI STUB.
 *
 * Sözleşme (types.ts SanitizeFn): sanitize(bytes, declaredKind) → SanitizeResult
 *   - saf ve eşzamanlı: fs, ağ, log, zamanlayıcı yok; girdi baytını değiştirmez
 *   - tür ilk baytlardan (§7.1); istemci Content-Type / uzantı yok sayılır
 *   - { ok:true, mime, bytes, sanitizer, width, height } | { ok:false, status, code, detected? | reason? }
 *   - boş dosya → 400 bad_request; izin listesi dışı → 415 + detected; temizleyici reddi → 422 + reason
 *
 * TODO(temizleyici ajanı): §7.1 sniff, §7.2 jpeg-strip-v1 / png-strip-v1, §7.3 pdf-lint-v2.
 * O zamana kadar her girdi reddedilir (kapalı başarısızlık).
 */
import type { DocKind, SanitizeResult } from './types.js';

export function sanitize(bytes: Uint8Array, _declaredKind: DocKind): SanitizeResult {
  if (bytes.length === 0) return { ok: false, status: 400, code: 'bad_request' };
  return { ok: false, status: 415, code: 'unsupported_type', detected: 'unknown' };
}
