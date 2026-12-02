/**
 * POST /docs/v1/files/:id/restore (§5.1, yalnız SA; §6.2 "restore ayrıca V ve G").
 *
 *   - SA değil → 403 (belge satırı okunmadan; varlık sızmaz).
 *   - belge yok → 404; purge edilmiş → 410 purged.
 *   - üst kayıt yok ya da silinme izi var (G yanlış / V boş) → 409 parent_missing.
 *   - silinmiş belge → geri alınır (deleted_at/by/reason NULL). Parmak izi KENDİLİĞİNDEN yeniden
 *     bağlanmaz: aynı id ile başkasınca yeniden yaratılmış arızaya (arşiv yok) sessizce bağlanmasın;
 *     SA listede parent_changed görür ve ikinci bir restore ile açıkça bağlar.
 *   - canlı ama parmak izi uyuşmayan belge → "yeniden bağla": boat_id/parent_creator üst kaydın
 *     bugünkü değerleri, access_log restore reason='rebind'.
 *   - canlı ve parmak izi uyuşuyor → değişiklik yok, 200 (eşgüçlü).
 */
import { asCrmRest, fingerprintOk, measureParent, rules } from '../authz.js';
import { docsJson, toDocJson } from '../http.js';
import { denyIn, err, selectDoc, unwrap, writeAccess, type DocsFullHandler } from '../routes-shared.js';

export const handleRestore: DocsFullHandler = async (c, ctx) => {
  const id = ctx.params.id!;
  const rt = ctx.deps.rt;

  const out = unwrap(await rt.withTx(ctx.auth, async (tx) => {
    const admin = await asCrmRest(tx, (t) => rt.probes.isAdmin(t));
    if (!admin) return denyIn(tx, c, ctx, { doc: id }, err(403, 'forbidden'));
    const doc = await selectDoc(tx, id, { live: false, lock: true });
    if (!doc) return err(404, 'not_found');
    ctx.log.pk = doc.parent_kind;
    if (doc.purged_at !== null || doc.wrapped_dek === null) return err(410, 'purged');
    const at = { doc: id, pk: doc.parent_kind, parentId: doc.parent_id };
    const pa = await measureParent(tx, doc.parent_kind, doc.parent_id, { write: true, pBoat: doc.boat_id }, rt.probes);
    if (!rules.visible(pa) || !pa.v) return err(409, 'parent_missing');

    let reason: string | null = null;
    if (doc.deleted_at !== null) {
      await tx`/* docs:undelete */ update docs.documents set deleted_at = null, deleted_by = null, delete_reason = null
        where id = ${id}::uuid and purged_at is null`;
    } else if (!fingerprintOk(doc, pa.v)) {
      reason = 'rebind';
      await tx`/* docs:rebind */ update docs.documents set boat_id = ${pa.v.boat_id}::uuid, parent_creator = ${pa.v.creator}::uuid
        where id = ${id}::uuid and purged_at is null`;
    }
    await writeAccess(tx, c, ctx, { action: 'restore', ...at, reason });
    const now = await selectDoc(tx, id, { live: false, lock: false });
    if (!now) return err(404, 'not_found');
    return toDocJson(now, { canDelete: rules.del(pa, now), parentChanged: rules.parentChanged(pa, now) });
  }));
  return docsJson(c, 200, out);
};
