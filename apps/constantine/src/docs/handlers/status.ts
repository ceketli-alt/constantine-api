/** GET /docs/v1/status (§5.1). Ortak ön adımlar (giriş, hazırlık) routes.ts'te geçti. */
import { docsJson } from '../http.js';
import { DOC_MIMES, PARENTS, type DocsHandler, type ParentKind } from '../types.js';

export const handleStatus: DocsHandler = async (c, ctx) => {
  const cfg = ctx.ready.cfg;
  const parents = Object.keys(PARENTS) as ParentKind[];
  const maxFiles = Object.fromEntries(parents.map((p) => [p, PARENTS[p].max]));
  return docsJson(c, 200, {
    enabled: true,
    version: 1,
    max_bytes: cfg.maxBytes,
    types: [...DOC_MIMES],
    parents,
    max_files: maxFiles,
    image_reencode: cfg.imageReencode,
    scanner: cfg.scanner,
  });
};
