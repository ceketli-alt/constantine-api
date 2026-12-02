/**
 * [Sürüm 3, SEC-2] pdf-lint-v2'yi ana olay döngüsünün dışında, ayrı bir worker_thread'de ve duvar saati
 * sınırıyla koşturur. Ayrıştırıcıdaki bir hata ya da öngörülmemiş bir karmaşıklık ana süreci (CRM, REST,
 * docs) dondurmasın diye: süre dolarsa worker `terminate()` edilir ve 422 `pdf_too_complex` döner.
 *
 * - Yükleme başına bir worker (işleme semaforu 1 olduğundan aynı anda en çok bir tane); bayrak kapalıyken
 *   ya da PDF yüklenmedikçe hiçbir worker başlamaz (bu modülün import'u yan etkisizdir).
 * - Worker yalnız `lintPdf` sonucunu döner; dosya baytları ana iş parçacığında kalır (kopya gönderilir).
 * - Yığın sınırı `resourceLimits` ile; aşılırsa (ERR_WORKER_OUT_OF_MEMORY) ya da worker beklenmedik
 *   biçimde ölürse kapalı başarısızlık: `pdf_too_complex` / `pdf_unscannable`.
 * - Worker giriş noktası düz JS'tir (pdf-lint-worker-entry.mjs) ve boş execArgv ile başlar: üretimdeki
 *   `--import tsx` worker'da güvenilir çalışmıyor (ölçüldü: göreli `.js` → `.ts` eşlemesi yapılmıyor), bu yüzden
 *   giriş noktası Node'un yerleşik tür ayıklamasını ve küçük bir eşzamanlı çözümleme kancasını kullanır.
 */
import { Worker } from 'node:worker_threads';
import { DOCS_LIMITS } from './types.js';
import type { PdfLintResult } from './pdf-lint.js';

export interface IsolatedLintOptions {
  /** Duvar saati sınırı (worker başlatma dahil). Varsayılan DOCS_LIMITS.pdfLintTimeoutMs. */
  timeoutMs?: number;
}

export function lintPdfIsolated(bytes: Uint8Array, o: IsolatedLintOptions = {}): Promise<PdfLintResult> {
  const timeoutMs = o.timeoutMs ?? DOCS_LIMITS.pdfLintTimeoutMs;
  return new Promise<PdfLintResult>((resolve) => {
    let settled = false;
    let w: Worker | null = null;
    const finish = (r: PdfLintResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (w) void w.terminate().catch(() => {});
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: 'pdf_too_complex', detail: 'timeout' }), timeoutMs);
    try {
      w = new Worker(new URL('./pdf-lint-worker-entry.mjs', import.meta.url), {
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: DOCS_LIMITS.pdfLintWorkerHeapMb, maxYoungGenerationSizeMb: 32 },
        stdout: true,
        stderr: true,
      });
    } catch {
      finish({ ok: false, reason: 'pdf_unscannable', detail: 'worker' });
      return;
    }
    // Worker çıktısı log'a gitmez (ör. tür ayıklama uyarısı); okunup atılır.
    w.stdout.resume();
    w.stderr.resume();
    w.on('message', (m: unknown) => {
      const r = m as PdfLintResult;
      if (r && typeof r === 'object' && typeof r.ok === 'boolean') finish(r);
      else finish({ ok: false, reason: 'pdf_unscannable', detail: 'worker message' });
    });
    w.on('error', (e: unknown) => {
      const code = (e as { code?: string } | null)?.code;
      finish({ ok: false, reason: code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'pdf_too_complex' : 'pdf_unscannable', detail: 'worker error' });
    });
    w.on('exit', () => finish({ ok: false, reason: 'pdf_unscannable', detail: 'worker exit' }));
    w.postMessage(bytes);
  });
}
