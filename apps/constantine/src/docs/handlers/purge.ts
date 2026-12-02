/**
 * POST /docs/v1/files/:id/purge (§5.1, yalnız SA; kripto-silme §3.4).
 *
 *   - SA değil → 403 (belge satırı okunmadan).
 *   - belge yok → 404; silinmemiş → 409 not_deleted; zaten purge edilmiş → 204 (eşgüçlü, satır yazılmaz).
 *   - delete_reason := 'admin', wrapped_dek := NULL, purged_at := now() + access_log purge → COMMIT,
 *     SONRA dosya unlink (başarısızsa gece bakımı satırı purge'lü dosyayı siler, §10.2 adım 4).
 */
import { asCrmRest } from '../authz.js';
import { unlinkObject } from '../blobstore.js';
import { denyIn, err, selectDoc, unwrap, writeAccess, type DocsFullHandler } from '../routes-shared.js';

export const handlePurge: DocsFullHandler = async (c, ctx) => {
  const id = ctx.params.id!;
  const rt = ctx.deps.rt;

  const key = unwrap(await rt.withTx(ctx.auth, async (tx) => {
    const admin = await asCrmRest(tx, (t) => rt.probes.isAdmin(t));
    if (!admin) return denyIn(tx, c, ctx, { doc: id }, err(403, 'forbidden'));
    const doc = await selectDoc(tx, id, { live: false, lock: true });
    if (!doc) return err(404, 'not_found');
    ctx.log.pk = doc.parent_kind;
    if (doc.purged_at !== null) return null;
    if (doc.deleted_at === null) return err(409, 'not_deleted');
    await tx`/* docs:purge */ update docs.documents set delete_reason = 'admin', wrapped_dek = null, purged_at = now()
      where id = ${id}::uuid and purged_at is null`;
    await writeAccess(tx, c, ctx, { action: 'purge', doc: id, pk: doc.parent_kind, parentId: doc.parent_id });
    return doc.storage_key;
  }));
  if (key) await unlinkObject(ctx.ready.root, key).catch(() => {});
  return c.body(null, 204, { 'Cache-Control': 'no-store, private, max-age=0', Pragma: 'no-cache' });
};
