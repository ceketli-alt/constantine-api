/**
 * Uç işleyicilerinin ortak çalışma zamanı bağımlılıkları ve DB yardımcıları (SPEC-DOCS §5, §11).
 * Import YAN ETKİSİZDİR. routes.ts registerDocsRoutes() içinde bir DocsRuntime kurar; testte
 * her parça sahtelenebilir (sanitize, tarayıcı, statfs, RSS, saat, tx).
 */
import { isIP } from 'node:net';
import type { Context } from 'hono';
import type { DocsProbes } from './authz.js';
import { DocsHttpError, type DocsErrorCode } from './http.js';
import type { DocsLimits } from './limits.js';
import type { Reencoder } from './reencode.js';
import type {
  DocKind, DocRow, DocsAuth, DocsDeps, DocsRequestCtx, DocsTx, ParentKind, SanitizeFn,
} from './types.js';

/** Tarayıcı eklentisi sözleşmesi (§7.6; clamd.ts `createClamdScan` bu imzayı döner). */
export type ScanResult = 'clean' | 'found' | 'error';
export type ScanFn = (bytes: Uint8Array) => Promise<ScanResult>;

export interface DocsRuntime {
  withTx: <T>(auth: DocsAuth, fn: (tx: DocsTx) => Promise<T>) => Promise<T>;
  probes: DocsProbes;
  limits: DocsLimits;
  sanitize: SanitizeFn;
  /** statfs boş alanı, MB (§5.4 adım 5: DOCS_MIN_FREE_MB altı → 507; stats free_mb). */
  freeMb: (root: string) => Promise<number>;
  /** process RSS (bayt). */
  rss: () => number;
  /**
   * §7.6 tarayıcı. Verilmezse DOCS_SCANNER=clamd iken `createClamdScan(DOCS_SCANNER_SOCKET)`
   * (clamd.ts) kullanılır; DOCS_SCANNER=off iken hiç çağrılmaz (soket açılmaz).
   */
  scan?: ScanFn;
  /**
   * §7.4 yeniden kodlayıcı (semafor 1 + kuyruk 3 örnek başına). Verilmezse DOCS_IMAGE_REENCODE=im
   * iken ilk görüntü yüklemesinde `createReencoder({ workDir: <DOCS_DIR>/work })` bir kez kurulur.
   */
  reencoder?: Reencoder;
  /** `LAST_MAINT` (bakım durumu JSON'u; yoksa null). */
  readLastMaint: (root: string) => Promise<unknown>;
}

export type DocsDepsFull = DocsDeps & { rt: DocsRuntime };
export type DocsCtx = DocsRequestCtx & { deps: DocsDepsFull };
export type DocsFullHandler = (c: Context, ctx: DocsCtx) => Promise<Response>;

// ─────────────────────────────────────────────────────────────────────────────
// docs.documents satırları (constantine_user)
// ─────────────────────────────────────────────────────────────────────────────

/** Tüm sütunlar; bytea Buffer olarak döner. */
export const DOC_COLS =
  'id::text as id, parent_kind, parent_id::text as parent_id, kind, sensitivity, boat_id::text as boat_id, ' +
  'parent_creator::text as parent_creator, mime, byte_size, width, height, display_name, storage_key, key_id, ' +
  'wrapped_dek, content_mac, sanitizer, scan_status, uploaded_by::text as uploaded_by, created_at, deleted_at, ' +
  'deleted_by::text as deleted_by, delete_reason, purged_at';

export async function selectDoc(tx: DocsTx, id: string, opts: { live: boolean; lock: boolean }): Promise<DocRow | null> {
  const where = opts.live ? ' and deleted_at is null and purged_at is null' : '';
  const lock = opts.lock ? ' for update' : '';
  const r = await tx.unsafe(`/* docs:doc */ select ${DOC_COLS} from docs.documents where id = $1::uuid${where}${lock}`, [id], { simple: false });
  return (r?.[0] as DocRow | undefined) ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// docs.access_log (§11 DB denetimi)
// ─────────────────────────────────────────────────────────────────────────────

export type AccessAction = 'upload' | 'download' | 'list' | 'delete' | 'restore' | 'deny' | 'reject' | 'purge';

export interface AccessEntry {
  action: AccessAction;
  doc?: string | null;
  pk?: ParentKind | null;
  parentId?: string | null;
  reason?: string | null;
}

const REASON_RE = /^[a-z_]{1,40}$/;

/** DOCS_AUDIT_IP=on iken X-Real-IP (geçerli IP ise); değilse null. */
export function auditIp(c: Context, ctx: DocsCtx): string | null {
  if (!ctx.ready.cfg.auditIp) return null;
  const v = (c.req.header('x-real-ip') ?? '').trim();
  return v && isIP(v) ? v : null;
}

export async function writeAccess(tx: DocsTx, c: Context, ctx: DocsCtx, e: AccessEntry): Promise<void> {
  const reason = e.reason && REASON_RE.test(e.reason) ? e.reason : null;
  await tx`/* docs:access */ insert into docs.access_log (user_id, document_id, parent_kind, parent_id, action, reason, ip)
    values (${ctx.auth.userId}::uuid, ${e.doc ?? null}::uuid, ${e.pk ?? null}, ${e.parentId ?? null}::uuid, ${e.action}, ${reason}, ${auditIp(c, ctx)}::inet)`;
}

/**
 * Ret kalıbı: ret access_log'a `deny` (ya da `reject`) olarak yazılır ve tx COMMIT edilsin diye
 * hata FIRLATILMAZ, DÖNDÜRÜLÜR; çağıran tx bittikten sonra fırlatır (`unwrap`).
 */
export async function denyIn(
  tx: DocsTx, c: Context, ctx: DocsCtx, e: Omit<AccessEntry, 'action' | 'reason'>, err: DocsHttpError,
  action: AccessAction = 'deny',
): Promise<DocsHttpError> {
  await writeAccess(tx, c, ctx, { ...e, action, reason: err.code });
  return err;
}

export function unwrap<T>(v: T | DocsHttpError): T {
  if (v instanceof DocsHttpError) throw v;
  return v;
}

export const err = (status: number, code: DocsErrorCode, extra?: ConstructorParameters<typeof DocsHttpError>[2]) =>
  new DocsHttpError(status, code, extra);

export type { DocKind };
