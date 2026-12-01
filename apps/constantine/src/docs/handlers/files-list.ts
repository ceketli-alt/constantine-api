/**
 * GET /docs/v1/files?parent_kind=&parent_id=[&deleted=1] (§5.1, §5.5 liste + çöp listesi).
 * Ortak ön adımlar (giriş, hazırlık, kova, UUID, parent_kind) routes.ts'te geçti.
 *
 * Liste: G → [crm_rest] V, SA, W, C, me, P (üst kayıt başına BİR kez) → satırlar (constantine_user)
 * → parmak izi uyuşmayanlar SA dışına düşer (SA'ya parent_changed:true) → can_delete = rules.del
 * (silme ucuyla aynı formül, MAT-3) → can_upload = rules.upload → access_log list.
 * Çöp (deleted=1): yalnız SA (değilse 403) → V + G → purge edilmemiş silinmiş satırlar.
 */
import { measureParent, rules } from '../authz.js';
import { docsJson, toDocJson } from '../http.js';
import { DOC_COLS, denyIn, err, unwrap, writeAccess, type DocsFullHandler } from '../routes-shared.js';
import { PARENTS, type DocRow } from '../types.js';

export const handleList: DocsFullHandler = async (c, ctx) => {
  const pk = ctx.params.parentKind!;
  const pid = ctx.params.parentId!;
  const delRaw = c.req.query('deleted');
  if (delRaw !== undefined && delRaw !== '1') throw err(400, 'bad_request');
  const trash = delRaw === '1';
  const rt = ctx.deps.rt;
  const at = { pk, parentId: pid };

  const body = unwrap(await rt.withTx(ctx.auth, async (tx) => {
    const pa = await measureParent(tx, pk, pid, { write: !trash }, rt.probes);
    if (!rules.visible(pa)) return denyIn(tx, c, ctx, at, err(404, 'not_found'));
    if (trash) {
      if (!pa.admin) return denyIn(tx, c, ctx, at, err(403, 'forbidden'));
      const rows = (await tx.unsafe(
        `/* docs:trash */ select ${DOC_COLS} from docs.documents where parent_kind = $1 and parent_id = $2::uuid and deleted_at is not null and purged_at is null order by deleted_at asc, id asc`,
        [pk, pid], { simple: false },
      )) as DocRow[];
      await writeAccess(tx, c, ctx, { action: 'list', ...at, reason: 'trash' });
      return {
        items: rows.map((r) => toDocJson(r, {
          canDelete: false, includeDeletion: true, parentChanged: rules.parentChanged(pa, r),
        })),
      };
    }
    const rows = (await tx.unsafe(
      `/* docs:list */ select ${DOC_COLS} from docs.documents where parent_kind = $1 and parent_id = $2::uuid and deleted_at is null and purged_at is null order by created_at asc, id asc`,
      [pk, pid], { simple: false },
    )) as DocRow[];
    const items = rows
      .filter((r) => rules.rowVisible(pa, r))
      .map((r) => toDocJson(r, { canDelete: rules.del(pa, r), parentChanged: rules.parentChanged(pa, r) }));
    await writeAccess(tx, c, ctx, { action: 'list', ...at });
    return {
      can_upload: rules.upload(pa),
      delete_hides: PARENTS[pk].userDeleteKeeps && !pa.admin,
      items,
    };
  }));
  return docsJson(c, 200, body);
};
