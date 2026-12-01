/**
 * Dosya doğrulama ve temizleme (SPEC-DOCS §7). Giriş noktası.
 *
 * Sözleşme (types.ts SanitizeFn): sanitize(bytes, declaredKind) → SanitizeResult
 *   - saf ve eşzamanlı: fs, ağ, log, zamanlayıcı yok; girdi baytını değiştirmez
 *   - tür ilk baytlardan (§7.1, sanitize-sniff.ts); istemci Content-Type / uzantı yok sayılır
 *   - boş dosya → 400 bad_request; izin listesi dışı → 415 + detected; temizleyici reddi → 422 + reason
 *   - JPEG → jpeg-strip-v1 (sanitize-jpeg.ts), PNG → png-strip-v1 (sanitize-png.ts),
 *     PDF → pdf-lint-v2 (pdf-lint.ts; dosya değişmeden döner)
 *
 * [Sürüm 3, SEC-2] Yükleme yolu `sanitizeIsolated` kullanır: aynı sonuç, ama PDF denetimi ayrı bir
 * worker_thread'de duvar saati sınırıyla (pdf-lint-worker.ts) koşar; süre aşımı → 422 pdf_too_complex.
 *
 * Eklentiler (varsayılan kapalı, async): §7.4 yeniden kodlama `reencode.ts`, §7.6 clamd `clamd.ts`.
 * İşleyici sırası (§5.4 adım 8–11): sanitize → (im) reencodeAndResanitize → (clamd) scanDocument.
 */
import type { DocKind, SanitizeResult } from './types.js';
import { sniff } from './sanitize-sniff.js';
import { JPEG_SANITIZER, sanitizeJpeg } from './sanitize-jpeg.js';
import { PNG_SANITIZER, sanitizePng } from './sanitize-png.js';
import { PDF_SANITIZER, lintPdf, type PdfLintResult } from './pdf-lint.js';
import { lintPdfIsolated } from './pdf-lint-worker.js';

function pdfResult(bytes: Uint8Array, r: PdfLintResult): SanitizeResult {
  if (!r.ok) return { ok: false, status: 422, code: 'rejected_content', reason: r.reason };
  return { ok: true, mime: 'application/pdf', bytes, sanitizer: PDF_SANITIZER, width: null, height: null };
}

export function sanitize(bytes: Uint8Array, _declaredKind: DocKind): SanitizeResult {
  if (bytes.length === 0) return { ok: false, status: 400, code: 'bad_request' };
  const s = sniff(bytes);
  switch (s.kind) {
    case 'reject':
      return { ok: false, status: 415, code: 'unsupported_type', detected: s.detected };
    case 'pdf_header':
      return { ok: false, status: 422, code: 'rejected_content', reason: 'pdf_header' };
    case 'jpeg':
    case 'png': {
      const r = s.kind === 'jpeg' ? sanitizeJpeg(bytes) : sanitizePng(bytes);
      if (!r.ok) return { ok: false, status: 422, code: 'rejected_content', reason: r.reason };
      return {
        ok: true, mime: s.kind === 'jpeg' ? 'image/jpeg' : 'image/png', bytes: r.bytes,
        sanitizer: s.kind === 'jpeg' ? JPEG_SANITIZER : PNG_SANITIZER, width: r.width, height: r.height,
      };
    }
    case 'pdf':
      return pdfResult(bytes, lintPdf(bytes));
  }
}

/** `sanitize` ile aynı, ama PDF denetimi worker'da ve süre sınırlı (SEC-2). `lint` testte değiştirilebilir. */
export async function sanitizeIsolated(
  bytes: Uint8Array,
  declaredKind: DocKind,
  lint: (b: Uint8Array) => Promise<PdfLintResult> = lintPdfIsolated,
): Promise<SanitizeResult> {
  if (bytes.length > 0 && sniff(bytes).kind === 'pdf') return pdfResult(bytes, await lint(bytes));
  return sanitize(bytes, declaredKind);
}
