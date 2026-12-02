/**
 * /docs/v1 ortak HTTP yardımcıları (SPEC-DOCS §5, §5.3). Yan etkisiz.
 *
 * Hata gövdesi her zaman {"code","message"} (+415'te detected, 422'de reason, 429/503 busy'de
 * retry_after). Gövdede dosya adı, yol, SQL hatası yer almaz. İşleyiciler kısa devre için
 * `throw new DocsHttpError(...)` atar; routes.ts sarmalayıcısı bunu cevaba çevirir.
 */
import type { Context } from 'hono';
import type { DetectedType, DocJson, DocRow, RejectReason } from './types.js';

export type DocsErrorCode =
  | 'bad_request' | 'parent_kind_disabled' | 'unauthorized' | 'forbidden' | 'not_found'
  | 'body_timeout' | 'too_many_files' | 'parent_missing' | 'not_deleted' | 'purged' | 'too_large'
  | 'unsupported_type' | 'rejected_content' | 'rate_limited' | 'daily_quota' | 'trash_quota'
  | 'upload_in_progress' | 'integrity_error' | 'internal' | 'busy' | 'docs_unavailable'
  | 'scanner_unavailable' | 'insufficient_storage' | 'method_not_allowed';

/** Kısa Türkçe mesajlar (kullanıcıya gösterilebilir; ad/yol/SQL yok). */
export const DOCS_MESSAGES: Record<DocsErrorCode, string> = {
  bad_request: 'İstek geçersiz.',
  parent_kind_disabled: 'Bu kayıt türüne belge eklenemez.',
  unauthorized: 'Giriş gerekli.',
  forbidden: 'Bu işlem için yetkin yok.',
  not_found: 'Bulunamadı.',
  body_timeout: 'Yükleme çok yavaş ya da uzun sürdü.',
  too_many_files: 'Bu kayda eklenebilecek belge sınırı doldu.',
  parent_missing: 'Üst kayıt bulunamadı.',
  not_deleted: 'Belge silinmemiş.',
  purged: 'Belge kalıcı olarak silinmiş.',
  too_large: 'Dosya çok büyük.',
  unsupported_type: 'Bu dosya türü desteklenmiyor.',
  rejected_content: 'Dosya içeriği kabul edilmedi.',
  rate_limited: 'Çok fazla istek. Biraz sonra yeniden deneyin.',
  daily_quota: 'Günlük yükleme sınırı doldu.',
  trash_quota: 'Silinen belgeler kotası doldu.',
  upload_in_progress: 'Başka bir yüklemen sürüyor.',
  integrity_error: 'Belge doğrulanamadı.',
  internal: 'Beklenmeyen hata.',
  busy: 'Sunucu meşgul. Biraz sonra yeniden deneyin.',
  docs_unavailable: 'Belge deposu şu an kullanılamıyor.',
  scanner_unavailable: 'Dosya taraması şu an yapılamıyor.',
  insufficient_storage: 'Depolama alanı yetersiz.',
  method_not_allowed: 'Bu yöntem desteklenmiyor.',
};

export interface DocsErrorExtra {
  detected?: DetectedType;
  reason?: RejectReason;
  /** saniye, tamsayı; 429 ve 503 busy'de gövdeye ve Retry-After başlığına yazılır (§5.3, OPS-5). */
  retry_after?: number;
}

export class DocsHttpError extends Error {
  readonly status: number;
  readonly code: DocsErrorCode;
  readonly extra: DocsErrorExtra;
  constructor(status: number, code: DocsErrorCode, extra: DocsErrorExtra = {}) {
    super(code);
    this.name = 'DocsHttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Liste/meta/hata cevapları önbelleğe girmez (§8). */
export const NO_STORE = 'no-store, private, max-age=0';

export function docsJson(c: Context, status: number, body: unknown): Response {
  c.header('Cache-Control', NO_STORE);
  c.header('Pragma', 'no-cache');
  return c.json(body as object, status as any);
}

export function docsError(c: Context, status: number, code: DocsErrorCode, extra: DocsErrorExtra = {}): Response {
  const body: Record<string, unknown> = { code, message: DOCS_MESSAGES[code] };
  if (extra.detected !== undefined) body.detected = extra.detected;
  if (extra.reason !== undefined) body.reason = extra.reason;
  if (extra.retry_after !== undefined) {
    const s = Math.max(1, Math.ceil(extra.retry_after));
    body.retry_after = s;
    c.header('Retry-After', String(s));
  }
  return docsJson(c, status, body);
}

export function docsErrorFrom(c: Context, e: DocsHttpError): Response {
  return docsError(c, e.status, e.code, e.extra);
}

// ─────────────────────────────────────────────────────────────────────────────
// Girdi doğrulama
// ─────────────────────────────────────────────────────────────────────────────

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UUID ise küçük harfli halini, değilse null döner (sorgu atılmadan 404 için, §5 adım 4). */
export function normUuid(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Doc nesnesi (§5.2)
// ─────────────────────────────────────────────────────────────────────────────

function iso(v: Date | string): string {
  return (v instanceof Date ? v : new Date(v)).toISOString();
}

export interface DocJsonOpts {
  canDelete: boolean;
  /** Yalnız SA cevabında; yalnız true iken alan eklenir. */
  parentChanged?: boolean;
  /** Çöp listesi (deleted=1): deleted_at, deleted_by, delete_reason eklenir. */
  includeDeletion?: boolean;
}

/** DB satırını dış nesneye çevirir. Gizli alanlar (storage_key, wrapped_dek, …) asla kopyalanmaz. */
export function toDocJson(row: DocRow, opts: DocJsonOpts): DocJson {
  const out: DocJson = {
    id: row.id,
    parent_kind: row.parent_kind,
    parent_id: row.parent_id,
    kind: row.kind,
    mime: row.mime,
    byte_size: row.byte_size,
    width: row.width ?? null,
    height: row.height ?? null,
    display_name: row.display_name,
    created_at: iso(row.created_at),
    uploaded_by: row.uploaded_by,
    can_delete: opts.canDelete,
  };
  if (opts.parentChanged === true) out.parent_changed = true;
  if (opts.includeDeletion && row.deleted_at) {
    out.deleted_at = iso(row.deleted_at);
    out.deleted_by = row.deleted_by;
    if (row.delete_reason) out.delete_reason = row.delete_reason;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// İndirme başlıkları (§8)
// ─────────────────────────────────────────────────────────────────────────────

const EXT_BY_MIME: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf' };

/** Uzantıyı türe göre zorlar (display_name zaten temiz; yine de son kez). */
function withExt(name: string, mime: string): string {
  const ext = EXT_BY_MIME[mime] ?? '';
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return (base || 'belge') + ext;
}

/** ASCII yedek: ASCII dışı → '_', `"`, `\`, CR/LF, `/`, denetim karakterleri ve `;` atılır. */
export function asciiFallbackName(displayName: string, mime: string): string {
  const s = displayName.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/["\\/;\r\n]/g, '')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/^[.\s]+/, '');
  return withExt(s, mime);
}

/** RFC 5987 değer kodlaması (filename*). */
export function rfc5987(v: string): string {
  return encodeURIComponent(v).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function contentDisposition(displayName: string, mime: string): string {
  const full = withExt(displayName.replace(/[\r\n]/g, ''), mime);
  return `attachment; filename="${asciiFallbackName(displayName, mime)}"; filename*=UTF-8''${rfc5987(full)}`;
}

/** §8: her 200 içerik cevabının başlıkları (CORP ve Referrer-Policy global secureHeaders'tan gelir). */
export function contentHeaders(mime: string, length: number, displayName: string): Record<string, string> {
  return {
    'Content-Type': mime,
    'Content-Length': String(length),
    'Content-Disposition': contentDisposition(displayName, mime),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
    'Cache-Control': NO_STORE,
    'Pragma': 'no-cache',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}
