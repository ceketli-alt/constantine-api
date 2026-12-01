/**
 * GET /docs/v1/stats (§5.1, yalnız SA; §11). İşlem satırı ve access_log yazmaz.
 *
 * {count, bytes}            canlı (deleted_at is null) belgeler
 * trash {count, bytes}      purge edilmemiş, silinmiş, parent_gone hariç
 * user_trash_top            kullanıcı başına çöp (ilk 5; DOCS_USER_TRASH_MB kotasının ölçüsü)
 * parent_gone {count,bytes} üst kaydı gitmiş (purge edilmemiş)
 * parent_changed            canlı belgelerden üst kaydı var ama parmak izi tutmayanlar
 * purged                    kripto-silinmiş satır sayısı
 * free_mb, max_total_mb, mirror_bytes (LAST_MAINT'ten), last_maint, busy, rss_mb
 */
import { asCrmRest } from '../authz.js';
import { docsJson } from '../http.js';
import { err, type DocsFullHandler } from '../routes-shared.js';

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export const handleStats: DocsFullHandler = async (c, ctx) => {
  const rt = ctx.deps.rt;
  const cfg = ctx.ready.cfg;

  const db = await rt.withTx(ctx.auth, async (tx) => {
    const admin = await asCrmRest(tx, (t) => rt.probes.isAdmin(t));
    if (!admin) return null;
    const agg = (await tx`/* docs:stats */ select
        count(*) filter (where deleted_at is null) as live_n,
        coalesce(sum(byte_size) filter (where deleted_at is null), 0) as live_b,
        count(*) filter (where deleted_at is not null and purged_at is null and delete_reason <> 'parent_gone') as trash_n,
        coalesce(sum(byte_size) filter (where deleted_at is not null and purged_at is null and delete_reason <> 'parent_gone'), 0) as trash_b,
        count(*) filter (where purged_at is null and delete_reason = 'parent_gone') as gone_n,
        coalesce(sum(byte_size) filter (where purged_at is null and delete_reason = 'parent_gone'), 0) as gone_b,
        count(*) filter (where purged_at is not null) as purged_n
      from docs.documents`)[0] ?? {};
    const top = await tx`/* docs:stats_top */ select deleted_by::text as u, sum(byte_size) as b from docs.documents
      where deleted_at is not null and purged_at is null and deleted_by is not null
      group by deleted_by order by sum(byte_size) desc, deleted_by limit 5`;
    const changed = (await tx`/* docs:stats_changed */ select count(*) as n from docs.documents d
      left join public.expenses e on d.parent_kind = 'expense' and e.id = d.parent_id
      left join public.breakdowns b on d.parent_kind = 'breakdown' and b.id = d.parent_id
      where d.deleted_at is null and (
        (e.id is not null and (d.boat_id is distinct from e.boat_id or d.parent_creator is distinct from e.created_by))
        or (b.id is not null and (d.boat_id is distinct from b.boat_id or d.parent_creator is distinct from b.reported_by)))`)[0];
    return { agg, top, changed: num(changed?.n) };
  });
  if (!db) throw err(403, 'forbidden');

  let free: number | null = null;
  try { free = await rt.freeMb(ctx.ready.root); } catch { free = null; }
  let lastMaint: unknown = null;
  try { lastMaint = await rt.readLastMaint(ctx.ready.root); } catch { lastMaint = null; }
  const mb = (lastMaint as { mirror_bytes?: unknown } | null)?.mirror_bytes;

  const a = db.agg as Record<string, unknown>;
  return docsJson(c, 200, {
    count: num(a.live_n),
    bytes: num(a.live_b),
    trash: { count: num(a.trash_n), bytes: num(a.trash_b) },
    user_trash_top: (db.top as Array<{ u: string; b: unknown }>).map((r) => ({ user: r.u, bytes: num(r.b) })),
    parent_gone: { count: num(a.gone_n), bytes: num(a.gone_b) },
    parent_changed: db.changed,
    purged: num(a.purged_n),
    free_mb: free,
    max_total_mb: cfg.maxTotalMb,
    mirror_bytes: typeof mb === 'number' && Number.isFinite(mb) ? mb : null,
    last_maint: lastMaint,
    busy: rt.limits.busy(),
    rss_mb: Math.round(rt.rss() / (1024 * 1024)),
  });
};
