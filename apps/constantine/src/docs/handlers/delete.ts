/**
 * DELETE /docs/v1/files/:id (§5.5 silme).
 * STUB: ortak ön adımlar routes.ts'te geçti (giriş, hazırlık, kova, UUID). İşleyici yazılana
 * kadar kapalı başarısız olur: 503 docs_unavailable (501 değil; şartnamede 501 yok).
 * TODO(uç ajanı): bu dosyayı doldur; imza değişmez (types.ts DocsHandler).
 */
import { DocsHttpError } from '../http.js';
import type { DocsHandler } from '../types.js';

export const handleDelete: DocsHandler = async (_c, _ctx) => {
  throw new DocsHttpError(503, 'docs_unavailable');
};
