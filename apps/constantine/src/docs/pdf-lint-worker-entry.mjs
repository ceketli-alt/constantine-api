// [Sürüm 3, SEC-2] pdf-lint worker giriş noktası (düz JS; pdf-lint-worker.ts başlatır).
// Worker boş execArgv ile başlar (tsx ve vitest bayrakları devralınmaz). pdf-lint.ts ve bağımlılıkları
// Node'un yerleşik tür ayıklamasıyla yüklenir (Node >= 22.18; yalnız tür sözdizimi kullanırlar); kaynakta
// `./x.js` yazılan göreli import'lar, .js dosyası yoksa `./x.ts`'e çözülür (tsx'in yaptığı eşleme).
import { parentPort } from 'node:worker_threads';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('.') && spec.endsWith('.js') && ctx.parentURL && ctx.parentURL.endsWith('.ts')) {
      if (!existsSync(fileURLToPath(new URL(spec, ctx.parentURL)))) return next(`${spec.slice(0, -3)}.ts`, ctx);
    }
    return next(spec, ctx);
  },
});

const port = parentPort;
if (port) {
  port.once('message', async (bytes) => {
    let r;
    try {
      const { lintPdf } = await import(new URL('./pdf-lint.ts', import.meta.url).href);
      r = lintPdf(bytes);
    } catch {
      r = { ok: false, reason: 'pdf_unscannable', detail: 'internal' };
    }
    port.postMessage(r);
    port.close();
  });
}
