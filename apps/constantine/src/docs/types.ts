/**
 * Belge deposu ortak tipleri ve sabitleri (SPEC-DOCS Sürüm 2).
 *
 * Bu dosya modüller arası SÖZLEŞMEDİR: sanitize.ts, authz.ts, handlers/*.ts, limits ve maint
 * yalnız buradaki tiplere dayanır. Yan etkisizdir (yalnız tip + sabit).
 */
import type { Context } from 'hono';
import type { AuthContext } from '../middleware.js';
import type { ContextTx } from '../db.js';

// ─────────────────────────────────────────────────────────────────────────────
// Türler (§4.1 kısıtlarıyla birebir)
// ─────────────────────────────────────────────────────────────────────────────

export type ParentKind = 'expense' | 'breakdown';
export type DocKind = 'receipt' | 'photo' | 'document';
export type DocMime = 'image/jpeg' | 'image/png' | 'application/pdf';
export type DeleteReason = 'user' | 'parent_gone' | 'admin';
export type ScanStatus = 'not_scanned' | 'clean' | 'error';

export const DOC_MIMES: readonly DocMime[] = ['image/jpeg', 'image/png', 'application/pdf'];
export const DOC_KINDS: readonly DocKind[] = ['receipt', 'photo', 'document'];

/**
 * §6.2 PARENTS haritası. İstemci metni SQL'e girmez: tablo adı yalnız buradan gelir.
 * staff (SGK), purchase (2b): yok → 400 parent_kind_disabled.
 *   archive: deleted_records.table_name (O17; breakdowns'ta arşiv yok → yalnız parmak izi korur)
 *   userDeleteKeeps: SA dışının silmesi yalnız gizler, purge edilmez (§10.3, MAT-1)
 */
export const PARENTS = {
  expense:   { table: 'public.expenses',   archive: 'expenses', creatorCol: 'created_by',  kinds: ['receipt', 'document'], max: 10, userDeleteKeeps: true },
  breakdown: { table: 'public.breakdowns', archive: null,       creatorCol: 'reported_by', kinds: ['photo', 'document'],   max: 5,  userDeleteKeeps: false },
} as const satisfies Record<ParentKind, {
  table: string; archive: string | null; creatorCol: string; kinds: readonly DocKind[]; max: number; userDeleteKeeps: boolean;
}>;

export function isParentKind(v: unknown): v is ParentKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(PARENTS, v);
}
export function isDocKind(v: unknown): v is DocKind {
  return typeof v === 'string' && (DOC_KINDS as readonly string[]).includes(v);
}
/** Tür çifti (§4.1 documents_kind_pair_ck). */
export function kindAllowed(pk: ParentKind, kind: DocKind): boolean {
  return (PARENTS[pk].kinds as readonly string[]).includes(kind);
}

/** Kod içi sabitler (§2.1 son paragraf; env değil). */
export const DOCS_LIMITS = {
  maxImageEdge: 12000,
  maxImagePixels: 50_000_000,
  recvPerUser: 1,
  recvGlobal: 3,
  processGlobal: 1,
  processQueueWaitMs: 10_000,
  downloadGlobal: 2,
  downloadHoldMaxMs: 120_000,
  bodyTotalMs: 240_000,
  bodyMinRateAfterMs: 30_000,
  bodyMinBytesPerSec: 16 * 1024,
  rssGuardBytes: 420 * 1024 * 1024,
  pdfInflateBudget: 16 * 1024 * 1024,
  pdfInflatePerStream: 8 * 1024 * 1024,
  /** [Sürüm 3, SEC-2] PDF denetimi worker'da; duvar saati sınırı (başlatma dahil) ve yığın tavanı. */
  pdfLintTimeoutMs: 5_000,
  pdfLintWorkerHeapMb: 192,
  slowOpMs: 5_000,
  slowBodyMs: 60_000,
  dailyFiles: 100,
  dailyBytes: 300 * 1024 * 1024,
} as const;

/** DB'nin byte_size üst sınırı (§4.1); DOCS_MAX_BYTES bunu aşamaz (§2.3 adım 1, OPS-12). */
export const DB_MAX_BYTE_SIZE = 15_728_640;

// ─────────────────────────────────────────────────────────────────────────────
// DB satırı ve dış nesne (§4.1, §5.2)
// ─────────────────────────────────────────────────────────────────────────────

export interface DocRow {
  id: string;
  parent_kind: ParentKind;
  parent_id: string;
  kind: DocKind;
  sensitivity: 'normal' | 'special';
  boat_id: string | null;
  parent_creator: string | null;
  mime: DocMime;
  byte_size: number;
  width: number | null;
  height: number | null;
  display_name: string;
  storage_key: string;
  key_id: number;
  wrapped_dek: Uint8Array | null;
  content_mac: Uint8Array;
  sanitizer: string;
  scan_status: ScanStatus;
  uploaded_by: string;
  created_at: Date | string;
  deleted_at: Date | string | null;
  deleted_by: string | null;
  delete_reason: DeleteReason | null;
  purged_at: Date | string | null;
}

/** §5.2 Doc. storage_key, wrapped_dek, content_mac, key_id, boat_id, parent_creator, sanitizer, scan_status ASLA dönmez. */
export interface DocJson {
  id: string;
  parent_kind: ParentKind;
  parent_id: string;
  kind: DocKind;
  mime: DocMime;
  byte_size: number;
  width: number | null;
  height: number | null;
  display_name: string;
  created_at: string;
  uploaded_by: string;
  can_delete: boolean;
  /** Yalnız SA cevabında ve yalnız true iken bulunur (§5.2, SEC-1). */
  parent_changed?: true;
  /** Yalnız çöp listesinde (deleted=1, §5.1). */
  deleted_at?: string;
  deleted_by?: string | null;
  delete_reason?: DeleteReason;
}

// ─────────────────────────────────────────────────────────────────────────────
// (a) sanitize.ts sözleşmesi (§7)
// ─────────────────────────────────────────────────────────────────────────────

/** 415'te `detected` (§5.3). */
export type DetectedType = 'heic' | 'webp' | 'gif' | 'svg' | 'html' | 'zip' | 'office' | 'unknown';

/** 422 `rejected_content` `reason` değerleri (§7). */
export type RejectReason =
  | 'image_unsupported_encoding' | 'image_dimensions' | 'image_truncated' | 'image_corrupt' | 'image_animated'
  | 'pdf_header' | 'pdf_trailing_data' | 'pdf_unscannable' | 'pdf_encrypted' | 'pdf_too_complex' | 'pdf_active_content'
  | 'sanitize_timeout' | 'malware_detected';

export type SanitizeOk = {
  ok: true;
  /** Sniff sonucu (istemci beyanı değil). */
  mime: DocMime;
  /** Temizlenmiş düz bayt (görüntüde üst veri atılmış; PDF değişmeden). */
  bytes: Uint8Array;
  /** `jpeg-strip-v1 | png-strip-v1 | pdf-lint-v2` (+`+im6` eklentiyle); DB kısıtı ^[a-z0-9-]{1,32}$ */
  sanitizer: string;
  width: number | null;
  height: number | null;
};
export type SanitizeFail =
  | { ok: false; status: 400; code: 'bad_request' }                                   // boş dosya
  | { ok: false; status: 415; code: 'unsupported_type'; detected: DetectedType }
  | { ok: false; status: 422; code: 'rejected_content'; reason: RejectReason };
export type SanitizeResult = SanitizeOk | SanitizeFail;

/**
 * sanitize(bytes, declaredKind): fs/ağ/log yok. declaredKind yalnız politika içindir, tür sniff'ten gelir.
 * [Sürüm 3, SEC-2] Yükleme yolundaki varsayılan (`sanitizeIsolated`) PDF denetimini worker'da koşturduğu için
 * Promise dönebilir; `sanitize` (saf, eşzamanlı) aynı sözleşmeye uyar.
 */
export type SanitizeFn = (bytes: Uint8Array, declaredKind: DocKind) => SanitizeResult | Promise<SanitizeResult>;

// ─────────────────────────────────────────────────────────────────────────────
// (b) authz.ts sözleşmesi (§6.2, §6.3)
// ─────────────────────────────────────────────────────────────────────────────

/** Bir istek transaction'ı (postgres.js TransactionSql ya da test sahtesi). */
export type DocsTx = ContextTx;

/** V satırı: üst kaydın teknesi ve sahibi (expense.created_by / breakdown.reported_by). */
export interface ParentFacts { boat_id: string | null; creator: string | null }

/**
 * §6.2 yoklamaları. HEPSİ çağıranın verdiği tx içinde çalışır; V/W/C/P `crm_rest` altında,
 * G `constantine_user` altında (bkz. asCrmRest). SQL metinleri sabittir, tablo adı PARENTS'tan.
 */
export interface AuthzProbes {
  /** V: görünürse {boat_id, creator}, değilse null. */
  probeV(tx: DocsTx, pk: ParentKind, parentId: string): Promise<ParentFacts | null>;
  /** W: `select 1 … for key share` 1 satır döndü mü. */
  probeW(tx: DocsTx, pk: ParentKind, parentId: string): Promise<boolean>;
  /** C: yalnız breakdown; V.creator = app_active_uid(). */
  probeC(tx: DocsTx, pk: ParentKind, v: ParentFacts): Promise<boolean>;
  /** P: app_is_admin() or boat = any(app_boat_ids_with('{partner}')). */
  probeP(tx: DocsTx, boatId: string | null): Promise<boolean>;
  /** G: deleted_records'ta geri alınmamış silinme izi YOK (constantine_user ile). archive null → true. */
  probeG(tx: DocsTx, pk: ParentKind, parentId: string): Promise<boolean>;
  /** app_is_admin() (crm_rest altında). */
  isAdmin(tx: DocsTx): Promise<boolean>;
}

/** F: belge parmak izi canlı üst kayıtla uyuşuyor mu (saf). */
export type FingerprintOk = (doc: Pick<DocRow, 'boat_id' | 'parent_creator'>, v: ParentFacts) => boolean;

/**
 * §6.3 kalıbı: sql.begin + lock/statement timeout + applyRequestContext (opts YOK) → fn(tx).
 * asCrmRest(tx, f): SET LOCAL ROLE crm_rest → current_user iddiası → f → RESET ROLE → iddia.
 * İddia tutmazsa DocsHttpError(503,'docs_unavailable'); lock_timeout (55P03) → 503 busy.
 */
export type WithDocsTx = <T>(auth: DocsAuth, fn: (tx: DocsTx) => Promise<T>) => Promise<T>;
export type AsCrmRest = <T>(tx: DocsTx, fn: (tx: DocsTx) => Promise<T>) => Promise<T>;

// ─────────────────────────────────────────────────────────────────────────────
// (c) routes.ts uç işleyicileri
// ─────────────────────────────────────────────────────────────────────────────

/** Ortak ön adımdan geçmiş kimlik: userId küçük harfli UUID, rol anon/service_role değil. */
export type DocsAuth = AuthContext & { userId: string };

/** §11 işlem satırı alanları (log.ts). */
export type DocsOp = 'upload' | 'download' | 'list' | 'delete' | 'restore' | 'purge' | 'deny' | 'reject';
export interface DocsLogFields {
  op: DocsOp;
  st: number;
  code?: string;
  doc?: string;
  user?: string;
  pk?: string;
  mime?: string;
  in?: number;
  out?: number;
  ms?: number;
}

/** İşleyiciye ortak ön adımlardan sonra verilen bağlam. */
export interface DocsRequestCtx {
  auth: DocsAuth;
  /** Hazırlık geçmiş yapılandırma ve anahtarlık (config.ts / keyring.ts). */
  ready: import('./config.js').ReadyState;
  /** Yol/sorgu parametreleri; UUID'ler doğrulanmış ve küçük harfli. */
  params: { id?: string; parentKind?: ParentKind; parentId?: string };
  /** İşleyici §11 satırına eklemek istediklerini buraya yazar (doc, pk, mime, in, out, code, op). */
  log: Partial<DocsLogFields>;
  deps: DocsDeps;
}

export type DocsHandler = (c: Context, ctx: DocsRequestCtx) => Promise<Response>;

/** Hız kovası sonucu: null = geç; aksi halde 429 gövdesi (limits modülü, §5.6). */
export interface RateDenial { code: 'rate_limited' | 'daily_quota' | 'trash_quota' | 'upload_in_progress'; retryAfter: number }
export type RateBucket = 'upload' | 'read';
export type RateCheck = (bucket: RateBucket, auth: DocsAuth, c: Context) => RateDenial | null;

/** registerDocsRoutes'a enjekte edilen bağımlılıklar (testte sahtelenir). */
export interface DocsDeps {
  env: Record<string, string | undefined>;
  /** Global postgres.js istemcisi (db.ts sql). */
  sql: any;
  now: () => number;
  readiness: import('./config.js').ReadinessHandle;
  /** limits modülü bağlanana kadar tanımsız (kova yok). */
  rate?: RateCheck;
}
