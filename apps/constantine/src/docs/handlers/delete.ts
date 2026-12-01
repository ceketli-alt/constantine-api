/**
 * DELETE /docs/v1/files/:id (§5.5 silme; §6.2 silme kuralı; §6.4).
 *
 * tx: belge satırı (canlı, FOR UPDATE) → G → [crm_rest] V, SA, W (FOR KEY SHARE), C, me,
 * P(satırın boat_id'si) → rules.del (liste can_delete ile AYNI formül, MAT-3) → yumuşak silme
 * (SA: delete_reason 'admin', diğerleri 'user'; gider belgesinde 'user' yalnız gizler, §10.3) →
 * access_log delete. Dosya diskte kalır.
 */
import { measureParent, rules } from '../authz.js';
import { denyIn, err, selectDoc, unwrap, writeAccess, type DocsFullHandler } from '../routes-shared.js';

export const handleDelete: DocsFullHandler = async (c, ctx) => {
  const id = ctx.params.id!;
  const rt = ctx.deps.rt;

  unwrap(await rt.withTx(ctx.auth, async (tx) => {
    const doc = await selectDoc(tx, id, { live: true, lock: true });
    if (!doc) return denyIn(tx, c, ctx, { doc: id }, err(404, 'not_found'));
    const at = { doc: id, pk: doc.parent_kind, parentId: doc.parent_id };
    ctx.log.pk = doc.parent_kind;
    ctx.log.mime = doc.mime;
    const pa = await measureParent(tx, doc.parent_kind, doc.parent_id, { write: true, pBoat: doc.boat_id }, rt.probes);
    if (!rules.rowVisible(pa, doc)) return denyIn(tx, c, ctx, at, err(404, 'not_found'));
    if (!rules.del(pa, doc)) return denyIn(tx, c, ctx, at, err(403, 'forbidden'));
    const reason = pa.admin ? 'admin' : 'user';
    await tx`/* docs:delete */ update docs.documents
      set deleted_at = now(), deleted_by = ${ctx.auth.userId}::uuid, delete_reason = ${reason}
      where id = ${id}::uuid and deleted_at is null and purged_at is null`;
    await writeAccess(tx, c, ctx, { action: 'delete', ...at, reason });
    return true;
  }));
  return c.body(null, 204, { 'Cache-Control': 'no-store, private, max-age=0', Pragma: 'no-cache' });
};
