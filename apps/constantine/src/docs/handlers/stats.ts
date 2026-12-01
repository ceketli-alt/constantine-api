/**
 * GET /docs/v1/stats (§5.1, yalnız SA).
 * STUB: ortak ön adımlar routes.ts'te geçti (giriş, hazırlık, kova, UUID). İşleyici yazılana
 * kadar kapalı başarısız olur: 503 docs_unavailable (501 değil; şartnamede 501 yok).
 * TODO(uç ajanı): bu dosyayı doldur; imza değişmez (types.ts DocsHandler).
 */
import { DocsHttpError } from '../http.js';
import type { DocsHandler } from '../types.js';

export const handleStats: DocsHandler = async (_c, _ctx) => {
  throw new DocsHttpError(503, 'docs_unavailable');
};
