/**
 * Sürüm 3 SEC-2: PDF denetimi yükleme yolunda ayrı worker_thread'de ve duvar saati sınırıyla koşar
 * (pdf-lint-worker.ts, sanitize.ts sanitizeIsolated). Worker gerçek: tsx yükleyicisiyle başlatılır.
 */
import { describe, it, expect, vi } from 'vitest';
import { lintPdfIsolated } from '../docs/pdf-lint-worker.js';
import { sanitize, sanitizeIsolated } from '../docs/sanitize.js';
import { DOCS_LIMITS } from '../docs/types.js';
import { jpeg, simplePdf } from './fixtures/docs/build.js';
import { PDF_ATTACKS } from './fixtures/docs/pdf-attacks.js';

describe('Sürüm 3 SEC-2 lintPdfIsolated (worker_thread + süre sınırı)', () => {
  it('worker sonucu lintPdf ile aynı: meşru → ok, JS → pdf_active_content, gizli başlık → pdf_unscannable', async () => {
    expect(await lintPdfIsolated(simplePdf())).toEqual({ ok: true });
    expect(await lintPdfIsolated(PDF_ATTACKS.plain_javascript!())).toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(await lintPdfIsolated(PDF_ATTACKS.hidden_object_comment!()))
      .toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'hidden object header' });
  }, 30_000);

  it('süre sınırı aşılırsa worker sonlandırılır → pdf_too_complex (worker başlatması 1 ms\'de bitemez)', async () => {
    expect(await lintPdfIsolated(simplePdf(), { timeoutMs: 1 })).toEqual({ ok: false, reason: 'pdf_too_complex', detail: 'timeout' });
  }, 30_000);

  it('denetim sürerken ana olay döngüsü serbest (eşzamanlı lintPdf\'in aksine)', async () => {
    let ticked = false;
    const p = lintPdfIsolated(simplePdf()).then((r) => ({ r, tickedBefore: ticked }));
    setTimeout(() => { ticked = true; }, 0);
    const { r, tickedBefore } = await p;
    expect(r).toEqual({ ok: true });
    expect(tickedBefore).toBe(true);
  }, 30_000);

  it('varsayılan sınır 5 sn, yığın tavanı tanımlı', () => {
    expect(DOCS_LIMITS.pdfLintTimeoutMs).toBe(5_000);
    expect(DOCS_LIMITS.pdfLintWorkerHeapMb).toBeGreaterThan(0);
  });
});

describe('Sürüm 3 SEC-2 sanitizeIsolated', () => {
  it('PDF worker\'a gider, sonuç sanitize ile aynı biçimde (422 + reason / pdf-lint-v2)', async () => {
    const lint = vi.fn(async () => ({ ok: false as const, reason: 'pdf_too_complex' as const, detail: 'timeout' }));
    expect(await sanitizeIsolated(simplePdf(), 'receipt', lint))
      .toEqual({ ok: false, status: 422, code: 'rejected_content', reason: 'pdf_too_complex' });
    expect(lint).toHaveBeenCalledTimes(1);
    const real = await sanitizeIsolated(simplePdf(), 'receipt');
    expect(real).toEqual(sanitize(simplePdf(), 'receipt'));
    expect(real).toMatchObject({ ok: true, mime: 'application/pdf', sanitizer: 'pdf-lint-v2' });
  }, 30_000);

  it('görüntü ve boş dosya worker\'a gitmez (eşzamanlı yol)', async () => {
    const lint = vi.fn(async () => ({ ok: true as const }));
    const j = jpeg();
    expect(await sanitizeIsolated(j, 'photo', lint)).toEqual(sanitize(j, 'photo'));
    expect(await sanitizeIsolated(new Uint8Array(0), 'photo', lint)).toEqual({ ok: false, status: 400, code: 'bad_request' });
    expect(lint).not.toHaveBeenCalled();
  });
});
