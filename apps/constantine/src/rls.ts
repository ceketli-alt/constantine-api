/**
 * RLS geçiş katmanı (0019): RLS_MODE=off|shadow|enforce.
 *
 *   off (varsayılan, tanımsız ya da bilinmeyen değer)
 *       Bugünkü kod yolu: SET ROLE yok, ek sorgu yok. api-vayo'nun .env'inde RLS_MODE yok → off.
 *   shadow
 *       Yanıt bugünkü gibi constantine_user ile üretilir. Yanında, aynı transaction içinde bir
 *       SAVEPOINT açılır, `SET LOCAL ROLE crm_rest` yapılır, aynı sorgu tekrar çalıştırılır ve
 *       savepoint HER ZAMAN geri alınır (ROLLBACK TO SAVEPOINT → rol, GUC'lar, yazılan satırlar,
 *       tetik yan etkileri geri döner). Fark varsa tek satır `[rls-shadow] {json}` loglanır.
 *       GET/HEAD: asıl sorgudan SONRA; POST/PATCH/DELETE: asıl yazmadan ÖNCE (RETURNING ile).
 *       RLS_SHADOW_SAMPLE (0..1, varsayılan 1) isteklerin ne kadarının shadow'lanacağını seçer.
 *       Shadow isteği bozmaz ya da yanıtı değiştirmez; TEK istisna: savepoint geri alınamadıysa
 *       (transaction'ın rolü/durumu bilinmiyor) istek hatayla biter (ShadowTxBroken).
 *   enforce
 *       RLS_ENFORCE_TABLES'taki tablolarda super_admin olmayan istekler `SET LOCAL ROLE crm_rest`
 *       ile çalışır. Liste TANIMSIZ ya da boşsa hiçbir tablo enforce edilmez (hepsi shadow); hepsi
 *       için açıkça '*'. Sütun guard'ı gereken tablolar (GUARDED_TABLES) DB'de
 *       app_guard_version() >= REQUIRED_GUARD_VERSION değilse enforce edilmez, shadow'da kalır.
 *
 * super_admin ve service_role hiçbir modda crm_rest'e geçmez ve shadow'lanmaz (zaten sınırsız).
 * RPC (/rest/v1/rpc/*) bu adımda crm_rest'e taşınmıyor.
 *
 * RPC iç kontrolleri (0020 §6.3): RLS_RPC_CHECKS=off|shadow|enforce, RLS_MODE'dan BAĞIMSIZ.
 *   off (varsayılan; tanımsız/bilinmeyen; api-vayo)  RPC yolunda ek sorgu YOK, bugünkü davranış.
 *   shadow   RPC'den önce, aynı transaction'da bir SAVEPOINT içinde (rol DEĞİŞMEZ) saf/yan etkisiz
 *            `public.app_rpc_check(fn, args)` çağrılır; red nedeni dönerse tek `[rls-shadow]` satırı
 *            (table = "rpc:<ad>", error.kind = "rpc_check", error.constraint = crm_rpc_*). RPC yine çalışır.
 *            super_admin/service_role atlanır; RLS_SHADOW_SAMPLE ve RLS_SHADOW_TIMEOUT_MS ortaktır.
 *   enforce  `cy.rpc_checks = 'enforce'` (transaction-local) set edilir → 0020 sarmalları kontrolü
 *            DB'de yapar ve 42501 + CONSTRAINT crm_rpc_* fırlatır (server.ts → 403). service_role atlanır.
 *
 * Log hiçbir zaman satır içeriği taşımaz: yalnız kullanıcı id'si, rol, yöntem, tablo, sorgunun
 * DEĞERSİZ biçimi (sütun + bilinen operatör), satır sayıları, eksik/fazla SAYILARI, SQLSTATE ve
 * hata nesnesindeki tablo/kısıt/sütun ADLARI (mesaj metni ve RAISE metni asla).
 */
import { createHash } from 'node:crypto';
import type { AuthContext } from './middleware.js';
import { buildExistsSQL, type ParsedQuery } from './pgrst-parser.js';
import { GATE_TABLE, RPC_GATE, type GateOp } from './rls-gate.js';

export type RlsMode = 'off' | 'shadow' | 'enforce';
export type RlsDecision = 'off' | 'shadow' | 'enforce';

export interface RlsConfig {
  mode: RlsMode;
  /** 'all' = her tablo ('*'); Set = yalnız bunlar (boş Set = hiçbiri, hepsi shadow'da kalır). */
  enforceTables: 'all' | Set<string>;
  /** Shadow sorgusunun statement_timeout'u (ms). Asıl sorguya uygulanmaz. */
  shadowTimeoutMs: number;
  /** Shadow örnekleme oranı, 0..1 (1 = her istek). */
  shadowSample: number;
}

let warnedMode = '';

export function parseRlsMode(raw: string | undefined): RlsMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'shadow' || v === 'enforce' || v === 'off') return v;
  if (v && warnedMode !== v) {
    warnedMode = v;
    console.warn(`[rls] bilinmeyen RLS_MODE=${JSON.stringify(raw)} → off`);
  }
  return 'off';
}

/**
 * RLS_ENFORCE_TABLES:
 *   tanımsız → hiçbiri (shadow'da kalır);  '' (boş) → hiçbiri;  '*' → hepsi;  'a,b' → yalnız a ve b.
 */
export function parseEnforceTables(raw: string | undefined): 'all' | Set<string> {
  if (raw === undefined) return new Set();
  const t = raw.trim();
  if (t === '*') return 'all';
  return new Set(t.split(',').map((s) => s.trim()).filter(Boolean));
}

export function parseShadowSample(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1, Math.max(0, n));
}

export function getRlsConfig(env: Record<string, string | undefined> = process.env): RlsConfig {
  const timeout = Number(env.RLS_SHADOW_TIMEOUT_MS);
  return {
    mode: parseRlsMode(env.RLS_MODE),
    enforceTables: parseEnforceTables(env.RLS_ENFORCE_TABLES),
    shadowTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.floor(timeout) : 500,
    shadowSample: parseShadowSample(env.RLS_SHADOW_SAMPLE),
  };
}

export function isEnforcedTable(cfg: RlsConfig, table: string): boolean {
  return cfg.enforceTables === 'all' || cfg.enforceTables.has(table);
}

/** Sınırsız roller: shadow'lanmaz, crm_rest'e geçmez. */
export function isUnrestrictedRole(role: string | undefined): boolean {
  return role === 'super_admin' || role === 'service_role';
}

/**
 * Bu istek için ne yapılacak? (senkron kısım; guard sürümü ve örnekleme resolveRlsDecision'da)
 *   'off'     → bugünkü yol (ek hiçbir şey yok)
 *   'shadow'  → asıl yol + savepoint içinde crm_rest karşılaştırması
 *   'enforce' → SET LOCAL ROLE crm_rest (super_admin JWT'si DB'de doğrulanırsa rol değişmez)
 */
export function decideRls(cfg: RlsConfig, table: string, auth: AuthContext | undefined): RlsDecision {
  if (cfg.mode === 'off') return 'off';
  if (!auth) return 'off';                       // anonim: kullanıcı yok (yalnız public_boats)
  if (auth.role === 'service_role') return 'off';
  if (cfg.mode === 'enforce' && isEnforcedTable(cfg, table)) return 'enforce';
  return auth.role === 'super_admin' ? 'off' : 'shadow';
}

// ─────────────────────────────────────────────────────────────────────────────
// Guard kapısı: sütun kuralları DB tetiklerinde (0019 §5). Tetik yoksa bu tabloların
// satır policy'leri tek başına fazla izin verir (ör. tayfa fiyat değiştirir) → enforce edilmez.
// ─────────────────────────────────────────────────────────────────────────────

export const GUARDED_TABLES: ReadonlySet<string> = new Set([
  'bookings', 'expenses', 'tasks', 'boat_assignments', 'breakdowns', 'notifications', 'profiles',
  // 0020 (guard v2): acente masası sütun guard'ı + izin geri çekme / approved_by := ben
  'agency_requests', 'time_off',
  // 0023 (guard v3): partner satış olayı UPDATE'i (yalnız metadata.completed_at / lead'e target_id)
  'activity_events',
]);
/**
 * 0020: guard v2. DB sürümü bundan küçükse (0020 uygulanmamış) GUARDED_TABLES enforce'ta shadow'a
 * düşer (güvenli taraf). Sıra: önce 0020 DB'ye, sonra bu kod. Belge deposu hazırlığı da bunu kullanır
 * (docs/config.ts); 0023 bunu DEĞİŞTİRMEZ.
 */
export const REQUIRED_GUARD_VERSION = 2;
/**
 * Tablo başına daha yüksek guard sürümü isteyenler (SPEC-P7 v4 §2.3). activity_events'in partner
 * UPDATE policy'si + sütun guard'ı 0023'te (sürüm 3); DB 3'ten küçükse bu tablo enforce'ta shadow'a
 * düşer (0019 policy'si partner UPDATE'ini sessizce 0 satır yapardı).
 */
export const GUARD_MIN_VERSION: Readonly<Record<string, number>> = { activity_events: 3 };
const GUARD_CACHE_MS = 60_000;

/**
 * Önbellekteki sürüm: yok/null = -Infinity. `known: false` = hiç okunamadı (soğuk başlangıçta geçici
 * hata; v = +Infinity, enforce sürer). Bilinmeyen durumda tablo başına yüksek sürüm isteyen tablonun
 * YAZMASI reddedilir (GuardStateUnknownError → 503; 2 Ara inceleme REG-2).
 */
let guardCache: { at: number; v: number; known: boolean } | null = null;

/** Test için önbelleği sıfırlar. */
export function resetGuardCache(): void { guardCache = null; }

function guardStateLine(v: number): string {
  if (!(v >= REQUIRED_GUARD_VERSION)) return `HAZIR DEĞİL (app_guard_version < ${REQUIRED_GUARD_VERSION})`;
  const lag = Object.entries(GUARD_MIN_VERSION).filter(([, min]) => !(v >= min));
  if (lag.length === 0) return 'hazır';
  return `hazır; ${lag.map(([t, min]) => `${t} HAZIR DEĞİL (app_guard_version < ${min})`).join(', ')}`;
}

/**
 * DB'deki guard sürümünü (constantine_user olarak) okur ve 60 sn önbelleğe alır.
 * probe: `select public.app_guard_version()` döndüren fonksiyon. Asla fırlatmaz.
 * `required` (varsayılan REQUIRED_GUARD_VERSION): bu çağrının istediği en küçük sürüm.
 *
 * Kapalı başarısızlık (2026-11-30 doğrulama bulgusu): sorgu HATA verirse (havuz beklemesi,
 * zaman aşımı) tablolar shadow'a DÜŞMEZ — shadow tam veriyi döndürdüğü için bu, kısıtları
 * 60 sn kaldırmak olurdu. Hata halinde son bilinen durum korunur; hiç bilinmiyorsa enforce
 * sürer (satır kuralları yine çalışır, yalnız sütun guard'ı eksik kalabilir). Yalnız sürüm
 * gerçekten okunup `required`'dan küçük çıkarsa (ya da fonksiyon yoksa: 42883)
 * shadow'a düşülür. Durum her değiştiğinde log yazılır.
 */
export async function guardsReady(
  probe: () => Promise<number | null>,
  now = Date.now(),
  required: number = REQUIRED_GUARD_VERSION,
): Promise<boolean> {
  return (await guardState(probe, now, required)) !== 'not_ready';
}

/**
 * guardsReady'nin üç durumlu hali: 'ready' | 'not_ready' | 'unknown'. 'unknown' = sürüm hiç
 * okunamadı (önbellek yok + geçici hata, 5 sn yeniden deneme penceresi dahil). guardsReady bunu
 * hazır sayar (kapalı başarısızlık, yukarıda); resolveRlsDecision yazmada ayrıca ele alır.
 */
export async function guardState(
  probe: () => Promise<number | null>,
  now = Date.now(),
  required: number = REQUIRED_GUARD_VERSION,
): Promise<'ready' | 'not_ready' | 'unknown'> {
  const verdict = (c: { v: number; known: boolean }) => (!c.known ? 'unknown' : c.v >= required ? 'ready' : 'not_ready');
  if (guardCache && now - guardCache.at < GUARD_CACHE_MS) return verdict(guardCache);
  let v: number;
  try {
    const r = await probe();
    v = typeof r === 'number' && Number.isFinite(r) ? r : Number.NEGATIVE_INFINITY;
  } catch (e: any) {
    if (e?.code === '42883') {
      v = Number.NEGATIVE_INFINITY; // fonksiyon yok (ör. guard'sız DB): gerçekten hazır değil
    } else {
      // geçici hata: son durum, yoksa bilinmiyor (enforce sürer); 5 sn sonra yeniden dene
      guardCache = guardCache && guardCache.known
        ? { at: now - GUARD_CACHE_MS + 5_000, v: guardCache.v, known: true }
        : { at: now - GUARD_CACHE_MS + 5_000, v: Number.POSITIVE_INFINITY, known: false };
      return verdict(guardCache);
    }
  }
  if (!guardCache || !guardCache.known || guardStateLine(guardCache.v) !== guardStateLine(v)) {
    console.warn(`[rls] guard durumu: ${guardStateLine(v)}`);
  }
  guardCache = { at: now, v, known: true };
  return verdict(guardCache);
}

/**
 * Guard sürümü bilinmezken (soğuk başlangıç + geçici yoklama hatası) GUARD_MIN_VERSION'daki bir tabloya
 * enforce YAZMASI. Enforce'ta sürüm eksikse yazma sessizce 0 satır olabilirdi (0023'süz DB'de
 * activity_events UPDATE'i), shadow'a düşmek de sütun guard'ını atlar → istek 503 ile reddedilir
 * (tekrar denenebilir). Okuma enforce'ta kalır.
 */
export class GuardStateUnknownError extends Error {
  readonly table: string;
  constructor(table: string) {
    super(`guard sürümü okunamadı: ${table} yazması bekletildi`);
    this.name = 'GuardStateUnknownError';
    this.table = table;
  }
}

export const GUARD_UNAVAILABLE_BODY = Object.freeze({
  code: 'guard_unavailable',
  message: 'Yetki durumu şu an doğrulanamıyor, birkaç saniye sonra tekrar dene.',
});

/** Örnekleme: shadow kararının bu istekte uygulanıp uygulanmayacağı. */
export function sampleShadow(cfg: RlsConfig, rand: () => number = Math.random): boolean {
  if (cfg.shadowSample >= 1) return true;
  if (cfg.shadowSample <= 0) return false;
  return rand() < cfg.shadowSample;
}

/**
 * decideRls + guard kapısı + örnekleme. Guard'ı olmayan tablo enforce'tan shadow'a düşer
 * (super_admin için off). Shadow kararı örneklemede seçilmezse off.
 */
export async function resolveRlsDecision(
  cfg: RlsConfig,
  table: string,
  auth: AuthContext | undefined,
  guardProbe: () => Promise<number | null>,
  rand: () => number = Math.random,
  op: 'read' | 'write' = 'read',
): Promise<RlsDecision> {
  let d = decideRls(cfg, table, auth);
  if (d === 'enforce' && GUARDED_TABLES.has(table)) {
    const perTable = Object.hasOwn(GUARD_MIN_VERSION, table);
    const st = await guardState(guardProbe, Date.now(), perTable ? GUARD_MIN_VERSION[table] : REQUIRED_GUARD_VERSION);
    if (st === 'not_ready') d = auth?.role === 'super_admin' ? 'off' : 'shadow';
    // REG-2: bilinmeyen sürümde tablo başına sürüm isteyen tabloya yazma yok (SA dahil değil: SA crm_rest'e düşmez)
    else if (st === 'unknown' && perTable && op === 'write' && auth?.role !== 'super_admin') throw new GuardStateUnknownError(table);
  }
  if (d === 'shadow' && !sampleShadow(cfg, rand)) d = 'off';
  return d;
}

/** REST yöntemi → kapı işlemi. HEAD (supabase-js count/head) bir OKUMADIR. */
export function restOpFor(method: string): 'read' | 'write' {
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
}

/**
 * SPEC-P7 §2.4: REST yöntemi (+ Prefer) → kapı işlemleri. `prefer` küçük harfli Prefer başlığı.
 *   GET/HEAD → select · PATCH → update · DELETE → delete · POST → insert
 *   POST + resolution=merge-duplicates → insert + update (ON CONFLICT DO UPDATE iki yetkiyi de ister)
 *   PUT ve diğerleri → null (kapı atlanır, bugünkü 405)
 */
export function restCrudOps(method: string, prefer: string): GateOp[] | null {
  switch (method) {
    case 'GET': case 'HEAD': return ['select'];
    case 'PATCH': return ['update'];
    case 'DELETE': return ['delete'];
    case 'POST': return prefer.includes('resolution=merge-duplicates') ? ['insert', 'update'] : ['insert'];
    default: return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sorgu biçimi (değersiz) — log için
// ─────────────────────────────────────────────────────────────────────────────

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:(?:->>?|#>>?)[a-zA-Z0-9_{},\- ]+)?$/;
/** Gömülü kaynak filtresi anahtarı: boats.name */
const KEY_PATH_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)+$/;

/** PostgREST operatörleri. Listede olmayan her şey '?' olur (değer parçası operatör sanılmasın). */
const PGRST_OPS: ReadonlySet<string> = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'match', 'imatch', 'in', 'is', 'isdistinct',
  'fts', 'plfts', 'phfts', 'wfts', 'cs', 'cd', 'ov', 'sl', 'sr', 'nxr', 'nxl', 'adj',
]);
/** eq(any), like(all) … biçimindeki niteleyiciler. */
const OP_MOD_RE = /^([a-z]+)\((any|all)\)$/;

function knownOp(op: string): boolean {
  const m = OP_MOD_RE.exec(op);
  return PGRST_OPS.has(m ? m[1]! : op);
}

function splitTopLevel(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let buf = '';
  for (const ch of input) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 'eq.Ahmet' → 'eq.?', 'not.in.(a,b)' → 'not.in.(?x2)', 'is.null' → 'is.null', 'xyz.a' → '?'. */
export function shapeFilterValue(raw: string): string {
  let not = '';
  let v = raw;
  if (v.startsWith('not.')) { not = 'not.'; v = v.slice(4); }
  const i = v.indexOf('.');
  if (i < 0) return `${not}?`;
  const op = v.slice(0, i);
  if (!knownOp(op)) return `${not}?`;
  const val = v.slice(i + 1);
  if (op === 'is') return `${not}is.${['null', 'true', 'false', 'unknown'].includes(val) ? val : '?'}`;
  if (op === 'in') {
    const inner = val.replace(/^\(|\)$/g, '');
    return `${not}in.(?x${inner ? inner.split(',').length : 0})`;
  }
  return `${not}${op}.?`;
}

function shapeGroup(raw: string): string {
  const inner = raw.replace(/^\(|\)$/g, '');
  const parts = splitTopLevel(inner).map((sub) => {
    let s = sub;
    let not = '';
    if (s.startsWith('not.')) { not = 'not.'; s = s.slice(4); }
    const i = s.indexOf('.');
    if (i < 0) return '?';
    const col = s.slice(0, i);
    if (!IDENT_RE.test(col)) return '?';
    const shaped = shapeFilterValue(s.slice(i + 1));
    return shaped === '?' ? '?' : `${not}${col}.${shaped}`;
  });
  return `(${parts.join(',')})`;
}

/**
 * Sorgu dizgesinin değersiz biçimi: sütun adları ve BİLİNEN operatörler kalır, değerler '?' olur.
 * select/order/limit/offset yalnız güvenli karakterlerden oluşuyorsa aynen.
 */
export function queryShape(search: URLSearchParams): string {
  const out: string[] = [];
  for (const [k, v] of search.entries()) {
    if (k === 'select' || k === 'order') {
      out.push(`${k}=${/^[a-zA-Z0-9_,.*:!()\->#{} ]*$/.test(v) ? v : '?'}`);
    } else if (k === 'limit' || k === 'offset') {
      out.push(`${k}=${/^\d+$/.test(v) ? v : '?'}`);
    } else if (k === 'or' || k === 'and') {
      out.push(`${k}=${shapeGroup(v)}`);
    } else {
      out.push(`${IDENT_RE.test(k) || KEY_PATH_RE.test(k) ? k : '?'}=${shapeFilterValue(v)}`);
    }
  }
  return out.join('&');
}

// ─────────────────────────────────────────────────────────────────────────────
// Karşılaştırma ve log
// ─────────────────────────────────────────────────────────────────────────────

function idsOf(rows: unknown[]): string[] | null {
  const ids: string[] = [];
  for (const r of rows) {
    const id = r && typeof r === 'object' ? (r as Record<string, unknown>).id : undefined;
    if (id === undefined || id === null) return null;
    ids.push(String(id));
  }
  return ids;
}

/** Satırın içerik özeti (yalnız bellekte; loga asla girmez). Date → ISO, anahtarlar sıralı. */
function rowHash(r: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return Object.keys(o).sort().map((k) => [k, norm(o[k])]);
    }
    if (typeof v === 'bigint') return v.toString();
    return v;
  };
  return createHash('sha1').update(JSON.stringify(norm(r)) ?? 'undefined').digest('base64');
}

function multisetDiff(a: string[], b: string[]): { missing: number; extra: number } {
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  let extra = 0;
  for (const x of b) {
    const c = counts.get(x) ?? 0;
    if (c > 0) counts.set(x, c - 1); else extra++;
  }
  let missing = 0;
  for (const c of counts.values()) missing += c;
  return { missing, extra };
}

export interface RowDiff {
  same: boolean;
  /** 'id': her satırda id var, id kümesi; 'hash': satır içerik özetlerinin çoklu kümesi. */
  by: 'id' | 'hash';
  missing: number;
  extra: number;
}

/**
 * Her satırda `id` varsa id çoklu kümesi, yoksa satır özetlerinin (sha1) çoklu kümesi
 * karşılaştırılır. Yalnız SAYILAR döner; içerik ya da id loglanmaz.
 */
export function compareRows(real: unknown[], rls: unknown[]): RowDiff {
  const a = idsOf(real);
  const b = idsOf(rls);
  const by: RowDiff['by'] = a && b ? 'id' : 'hash';
  const { missing, extra } = by === 'id'
    ? multisetDiff(a!, b!)
    : multisetDiff(real.map(rowHash), rls.map(rowHash));
  return { same: missing === 0 && extra === 0, by, missing, extra };
}

export interface ShadowMeta {
  user: string;
  role: string;
  method: string;
  table: string;
  query: string;
}

/** Hata özeti: SQLSTATE + PG hata alanlarındaki tanımlayıcı adlar + sınıf. Mesaj metni YOK. */
export interface ShadowError {
  code: string;
  kind?: 'rls_policy' | 'permission' | 'guard' | 'rpc_check' | 'timeout' | 'other'
    | 'gate' | 'nested_filter' | 'forbidden_row';
  table?: string;
  constraint?: string;
  column?: string;
}

const NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const nameOrUndef = (v: unknown): string | undefined => (typeof v === 'string' && NAME_RE.test(v) ? v : undefined);

/**
 * PG hatasından loga yalnız şunlar geçer: SQLSTATE, postgres.js'in ayrı alanlarındaki
 * table_name / constraint_name / column_name (yalnız tanımlayıcı biçimindeyse) ve sabit bir sınıf.
 * Mesaj, detail, hint ve RAISE metni hiç okunmaz/yazılmaz (değer taşıyabilirler).
 */
export function sanitizeError(e: unknown): ShadowError {
  const err = (e ?? {}) as Record<string, unknown>;
  const code = typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code) ? err.code : 'unknown';
  const constraint = nameOrUndef(err.constraint_name);
  const msg = typeof err.message === 'string' ? err.message : '';
  let kind: ShadowError['kind'] = 'other';
  if (constraint?.startsWith('crm_guard_')) kind = 'guard';
  else if (constraint?.startsWith('crm_rpc_')) kind = 'rpc_check';
  else if (constraint?.startsWith('crm_gate_')) kind = 'gate';
  else if (code === '57014') kind = 'timeout';
  else if (code === '42501' && /row-level security/.test(msg)) kind = 'rls_policy';
  else if (code === '42501') kind = 'permission';
  const out: ShadowError = { code, kind };
  const table = nameOrUndef(err.table_name);
  const column = nameOrUndef(err.column_name);
  if (table) out.table = table;
  if (constraint) out.constraint = constraint;
  if (column) out.column = column;
  return out;
}

const stats = { checks: 0, mismatches: 0, errors: 0, since: Date.now(), lastEmit: Date.now() };
const STATS_EVERY_MS = 15 * 60 * 1000;
/** SPEC-P7 §8: kapı sayaçları ([rls-shadow-stats] satırına eklenir). */
const gateStats = { gate_denies: 0, gate_transitions: 0, forbidden_rows: 0, nested_filters: 0 };
/** rls-identity kendi sayaçlarını (role_mismatches, identity_errors) buradan verir; rls.ts db'yi import etmez. */
let extraStatsSource: (() => { role_mismatches: number; identity_errors: number }) | null = null;

/** rls-identity modülü yüklenirken çağırır (yalnız atama; sorgu/log yok). */
export function registerIdentityStatsSource(fn: () => { role_mismatches: number; identity_errors: number }): void {
  extraStatsSource = fn;
}

function bumpStats(mismatch: boolean, error: boolean): void {
  stats.checks++;
  if (mismatch) stats.mismatches++;
  if (error) stats.errors++;
  maybeEmitStats();
}

function maybeEmitStats(): void {
  const now = Date.now();
  if (now - stats.lastEmit >= STATS_EVERY_MS) {
    stats.lastEmit = now;
    let extra = { role_mismatches: 0, identity_errors: 0 };
    try { if (extraStatsSource) { const e = extraStatsSource(); extra = { role_mismatches: e.role_mismatches, identity_errors: e.identity_errors }; } } catch { /* yok say */ }
    safeLog('[rls-shadow-stats]', {
      since: new Date(stats.since).toISOString(), checks: stats.checks, mismatches: stats.mismatches, errors: stats.errors,
      ...gateStats, ...extra,
    });
  }
}

export function getShadowStats() { return { ...stats, ...gateStats }; }

function safeLog(tag: string, obj: Record<string, unknown>): void {
  try { console.log(`${tag} ${JSON.stringify(obj)}`); } catch { /* log asla isteği bozmasın */ }
}

export interface ShadowReport {
  meta: ShadowMeta;
  realRows: number;
  rlsRows: number | null;
  diff?: RowDiff;
  realTotal?: number;
  rlsTotal?: number | null;
  error?: ShadowError;
  /** SPEC-P7 §5.3: enforce'ta alınacak yanıt (forbidden_row önizlemesi / 42501 → 403). */
  wouldStatus?: number;
}

/** Fark ya da hata varsa tek JSON satırı basar. true = loglandı. */
export function reportShadow(r: ShadowReport): boolean {
  try {
    const totalsDiffer = r.realTotal !== undefined && r.rlsTotal !== undefined && r.realTotal !== r.rlsTotal;
    const mismatch = !!r.error || !r.diff?.same || totalsDiffer;
    bumpStats(mismatch, !!r.error);
    if (!mismatch) return false;
    const line: Record<string, unknown> = {
      ts: new Date().toISOString(),
      user: r.meta.user,
      role: r.meta.role,
      method: r.meta.method,
      table: r.meta.table,
      query: r.meta.query,
      real_rows: r.realRows,
      rls_rows: r.rlsRows,
    };
    if (r.diff) {
      if (r.diff.by === 'id') { line.missing_ids = r.diff.missing; line.extra_ids = r.diff.extra; }
      else { line.missing_rows = r.diff.missing; line.extra_rows = r.diff.extra; }
    }
    if (r.realTotal !== undefined) { line.real_total = r.realTotal; line.rls_total = r.rlsTotal ?? null; }
    line.error = r.error ?? null;
    if (r.wouldStatus !== undefined) line.would_status = r.wouldStatus;
    safeLog('[rls-shadow]', line);
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7 §8: kapı satırları (REST / RPC / FN ortak). Dedupe 60 sn, en çok 5000 anahtar.
// ─────────────────────────────────────────────────────────────────────────────

export type GateLogKind = 'gate' | 'nested_filter' | 'forbidden_row';

export interface GateReport {
  /** Kullanıcı id'si (uuid biçiminde değilse '?'). */
  user: string;
  /** DB rolü ya da 'none'. */
  role: string;
  /** JWT rolü; yalnız `role`'den farklıysa yazılır. */
  jwtRole?: string;
  /** GET|HEAD|POST|PATCH|DELETE|RPC|FN */
  method: string;
  /** tablo | rpc:<ad> | fn:<ad> */
  table: string;
  /** queryShape | action=<delete|upsert> | rule=<kural> (değer yok). */
  query: string;
  /** crm_gate_* */
  constraint: string;
  kind: GateLogKind;
  wouldStatus: number;
  /** SQLSTATE (varsayılan 42501). */
  code?: string;
  /** §2.3 geçiş hücresi (would_status 200). */
  transition?: boolean;
  /** §6.1 via_agency dalı doğrulanmadan kullanıldı. */
  viaAgencyUnverified?: boolean;
}

export const GATE_DEDUPE_MS = 60_000;
export const GATE_DEDUPE_MAX = 5000;
const gateDedupe = new Map<string, { until: number; suppressed: number }>();

/** Test için: dedupe haritası ve kapı sayaçları sıfırlanır. */
export function resetGateState(): void {
  gateDedupe.clear();
  gateStats.gate_denies = 0; gateStats.gate_transitions = 0; gateStats.forbidden_rows = 0; gateStats.nested_filters = 0;
}

export function getGateStats() { return { ...gateStats, dedupe_keys: gateDedupe.size }; }

/** Kullanıcı alanı: uuid ya da yalnız harf/rakam/tire (e-posta vb. asla). */
const USER_FIELD_RE = /^[A-Za-z0-9-]{1,64}$/;
const FN_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/;
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const GATE_CONSTRAINT_RE = /^crm_gate_[a-z0-9_]{1,54}$/;

/** Satırın table alanı: tablo adı tanımlayıcı (≤63), rpc:/fn: önekli adlar da aynı sınırla; değilse '?'. */
function gateTableField(t: string): string {
  if (t.startsWith('rpc:')) return `rpc:${NAME_RE.test(t.slice(4)) ? t.slice(4) : '?'}`;
  if (t.startsWith('fn:')) return `fn:${FN_NAME_RE.test(t.slice(3)) ? t.slice(3) : '?'}`;
  return NAME_RE.test(t) ? t : '?';
}

/**
 * Dedupe anahtarında adı olduğu gibi kullanılabilecek (sayısı sınırlı) adlar: kapı tablosundaki tablolar,
 * RPC rol haritasındaki adlar ve fn: kural adları (fn-authz yalnız tablodaki adla log yazar).
 */
function isBoundedGateName(t: string): boolean {
  if (t.startsWith('fn:')) return true;
  if (t.startsWith('rpc:')) return Object.hasOwn(RPC_GATE, t.slice(4));
  return Object.hasOwn(GATE_TABLE, t);
}

/**
 * Tek `[rls-shadow]` satırı (§8). Satır içeriği, gövde değeri, id, e-posta ya da isim YOK.
 * Aynı (user|method|table|constraint) 60 sn içinde bir kez yazılır; pencere kapanınca sonraki satır
 * `repeat:n` (bastırılan sayısı) taşır. İstemcinin seçtiği ad taşıyan kısıtlarda
 * (crm_gate_unknown_table, crm_gate_rpc_unmapped) ve kısıt ne olursa olsun kapı tablosunda olmayan
 * düz tablo adlarında (ör. crm_gate_nested_filter + /rest/v1/a1, a2, …; SPEC-P7 v3 §15 F2) anahtardaki
 * table yerine '?' kullanılır (sınırsız anahtar/satır üretilemesin); satırın table alanı yine yazılır.
 * Sayaçlar dedupe'tan ÖNCE artar. Asla fırlatmaz. true = yazıldı.
 */
export function reportGate(r: GateReport, now: number = Date.now()): boolean {
  try {
    if (r.kind === 'nested_filter') gateStats.nested_filters++;
    else if (r.kind === 'forbidden_row') gateStats.forbidden_rows++;
    else if (r.transition) gateStats.gate_transitions++;
    else if (r.constraint !== 'crm_gate_fn_eval_error') gateStats.gate_denies++;
    const user = USER_FIELD_RE.test(r.user) ? r.user : '?';
    const table = gateTableField(r.table);
    const constraint = GATE_CONSTRAINT_RE.test(r.constraint) ? r.constraint : 'crm_gate_unknown';
    const keyTable = constraint === 'crm_gate_unknown_table' || constraint === 'crm_gate_rpc_unmapped'
      || !isBoundedGateName(table) ? '?' : table;
    const method = /^[A-Z]{2,8}$/.test(r.method) ? r.method : '?';
    const key = `${user}|${method}|${keyTable}|${constraint}`;
    const prev = gateDedupe.get(key);
    if (prev && now < prev.until) { prev.suppressed++; maybeEmitStats(); return false; }
    const repeat = prev?.suppressed ?? 0;
    gateDedupe.delete(key);
    gateDedupe.set(key, { until: now + GATE_DEDUPE_MS, suppressed: 0 });
    while (gateDedupe.size > GATE_DEDUPE_MAX) {
      const oldest = gateDedupe.keys().next().value;
      if (oldest === undefined) break;
      gateDedupe.delete(oldest);
    }
    const role = /^[a-z_]{1,32}$/.test(r.role) ? r.role : '?';
    const line: Record<string, unknown> = { ts: new Date(now).toISOString(), user, role };
    if (r.jwtRole !== undefined && r.jwtRole !== r.role) line.jwt_role = /^[a-z_]{1,32}$/.test(r.jwtRole) ? r.jwtRole : '?';
    line.method = method;
    line.table = table;
    line.query = r.query;
    line.real_rows = null;
    line.rls_rows = null;
    line.error = { code: r.code && SQLSTATE_RE.test(r.code) ? r.code : (r.code === undefined ? '42501' : 'unknown'), kind: r.kind, constraint };
    line.would_status = r.wouldStatus;
    if (r.transition) line.transition = true;
    if (r.viaAgencyUnverified) line.via_agency_unverified = true;
    if (repeat > 0) line.repeat = repeat;
    safeLog('[rls-shadow]', line);
    maybeEmitStats();
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7 §5.2: REST 42501 → 403 (yalnız enforce)
// ─────────────────────────────────────────────────────────────────────────────

const CRM_CONSTRAINT_RE = /^crm_(guard|rpc|gate)_[a-z0-9_]+$/;
export const ROW_FORBIDDEN_MSG = 'Bu kayıt için yetkin yok.';

export type RestErrorResponse =
  | { status: 400; body: { message: unknown; code: 'rest_error' } }
  | { status: 403; body: { code: 'forbidden'; message: string; constraint?: string; column?: string } };

/**
 * REST catch bloğu. Off ve shadow'da (ve 42501 dışı her hatada) bugünkü `400 {message, code:'rest_error'}`
 * aynen. Enforce + 42501 → 403: mesaj bizim RAISE'imizse (routine = exec_stmt_raise; sabit Türkçe,
 * değer yok) olduğu gibi; değilse RLS için 'Bu kayıt için yetkin yok.', grant için 'Yetki yok.'.
 * constraint yalnız crm_(guard|rpc|gate)_* biçimindeyse, column yalnız o durumda ve tanımlayıcıysa.
 */
export function mapRestError(e: any, cfg: Pick<RlsConfig, 'mode'>): RestErrorResponse {
  if (cfg.mode === 'enforce' && e && e.code === '42501') {
    const raw = typeof e.message === 'string' ? e.message : '';
    const message = e.routine === 'exec_stmt_raise' && raw
      ? raw
      : /row-level security/i.test(raw) ? ROW_FORBIDDEN_MSG : 'Yetki yok.';
    const body: { code: 'forbidden'; message: string; constraint?: string; column?: string } = { code: 'forbidden', message };
    if (typeof e.constraint_name === 'string' && CRM_CONSTRAINT_RE.test(e.constraint_name)) {
      body.constraint = e.constraint_name;
      const column = nameOrUndef(e.column_name);
      if (column) body.column = column;
    }
    return { status: 403, body };
  }
  return { status: 400, body: { message: e.message, code: 'rest_error' } };
}

/**
 * §5.3: tek filtre, sütun `id`, operatör eq ya da in, `not` yok, or grubu yok. Başka filtreler
 * sızıntı kehaneti olurdu (?id=eq.X&guest_name=eq.Y misafir adını doğrulatırdı).
 */
export function isPkOnlyFilter(pq: Pick<ParsedQuery, 'filters' | 'orGroups'>): boolean {
  if ((pq.orGroups ?? []).length !== 0) return false;
  if (pq.filters.length !== 1) return false;
  const f = pq.filters[0]!;
  return f.column === 'id' && (f.op === 'eq' || f.op === 'in') && !f.not;
}

// ─────────────────────────────────────────────────────────────────────────────
// Savepoint içinde crm_rest olarak çalıştırma
// ─────────────────────────────────────────────────────────────────────────────

/** postgres.js TransactionSql'in burada kullanılan kısmı. */
export interface SavepointTx {
  savepoint(fn: (sp: any) => Promise<unknown>): Promise<unknown>;
}

const SHADOW_ROLLBACK = Symbol('rls-shadow-rollback');

/**
 * Savepoint geri alınamadı ve dış transaction'ın durumu/rolü doğrulanamadı (ya da hâlâ crm_rest).
 * Bu tek durumda shadow isteği bozar: asıl sorgunun yanlış rolle ya da kırık transaction'da
 * çalışması yerine istek hatayla biter.
 */
export class ShadowTxBroken extends Error {
  constructor() { super('rls shadow: savepoint geri alınamadı, transaction durumu bilinmiyor'); this.name = 'ShadowTxBroken'; }
}

/**
 * Savepoint beklenmedik biçimde bittikten sonra dış tx kullanılabilir ve rolü beklenen mi?
 * expectRole yoksa: rol crm_rest OLMAMALI (shadow: dış tx constantine_user). expectRole='crm_rest'
 * (forbidden_row yoklaması: dış tx enforce'ta crm_rest): rol tam olarak o olmalı.
 */
async function assertTxUsable(tx: SavepointTx, expectRole?: 'crm_rest'): Promise<void> {
  if (typeof tx !== 'function') throw new ShadowTxBroken();
  let who: unknown;
  try {
    const r = await (tx as unknown as (s: TemplateStringsArray) => Promise<Array<{ u?: unknown }>>)`SELECT current_user AS u`;
    who = r?.[0]?.u;
  } catch {
    throw new ShadowTxBroken();
  }
  if (expectRole ? who !== expectRole : who === 'crm_rest') throw new ShadowTxBroken();
}

export type ShadowOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * fn'i SAVEPOINT içinde crm_rest olarak çalıştırır ve savepoint'i HER ZAMAN geri alır.
 * postgres.js savepoint'i yalnız callback fırlatırsa ROLLBACK TO yapar, başarıda RELEASE bile
 * etmez (SET LOCAL ROLE kalırdı) → callback her durumda sentinel fırlatır.
 * Savepoint sentinel dışında bir hatayla biterse (ROLLBACK TO başarısız, bağlantı koptu…) sonuç
 * ok:false olur ve dış tx doğrulanır; kullanılamıyorsa ShadowTxBroken fırlatılır (tek istisna).
 * Shadow sorguları yalnız `sp` ile atılmalı: `tx` ile atılan başarısız sorgu dış transaction'ı düşürür.
 */
export async function runInRlsSavepoint<T>(
  tx: SavepointTx,
  timeoutMs: number,
  fn: (sp: any) => Promise<T>,
): Promise<ShadowOutcome<T>> {
  return runInShadowSavepoint(tx, timeoutMs, fn, true);
}

/**
 * runInRlsSavepoint'in ortak gövdesi. asCrmRest=false: rol DEĞİŞMEZ (RPC kontrolü constantine_user
 * olarak çalışır; app_rpc_check DEFINER ve crm_rest'e kapalı), yalnız statement_timeout + geri alma.
 */
async function runInShadowSavepoint<T>(
  tx: SavepointTx,
  timeoutMs: number,
  fn: (sp: any) => Promise<T>,
  asCrmRest: boolean,
): Promise<ShadowOutcome<T>> {
  let value: T | undefined;
  let ok = false;
  let error: unknown;
  try {
    await tx.savepoint(async (sp: any) => {
      try {
        await sp`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
        if (asCrmRest) {
          await sp.unsafe('SET LOCAL ROLE crm_rest', [], { simple: false });
          // cy.rls yalnız rol gerçekten değiştikten sonra (savepoint geri alınca o da döner).
          await sp`SELECT set_config('cy.rls', 'enforce', true)`;
        }
        value = await fn(sp);
        ok = true;
      } catch (e) {
        error = e;
      }
      throw SHADOW_ROLLBACK;
    });
  } catch (e) {
    if (e !== SHADOW_ROLLBACK) {
      ok = false;
      if (error === undefined) error = e;
      await assertTxUsable(tx);
    }
  }
  return ok ? { ok: true, value: value as T } : { ok: false, error };
}

/**
 * SPEC-P7 §5.3: enforce'ta (crm_rest altında) PATCH/DELETE id filtresiyle 0 satıra dokunduysa,
 * satır gerçekte var mı (yalnız RLS mi gizledi)? Aynı transaction'da SAVEPOINT içinde:
 *   statement_timeout → current_user = 'crm_rest' doğrulaması (değilse, ör. DB'de SA: false) →
 *   RESET ROLE → SELECT EXISTS(aynı WHERE) → her durumda ROLLBACK TO (rol yeniden crm_rest).
 * Ayrı bağlantı kullanılmaz (havuz max 10). true yalnız satır kesin varsa; zaman aşımı/hata → false.
 * Savepoint geri alınamaz ve dış tx crm_rest olarak doğrulanamazsa ShadowTxBroken (istek düşer).
 */
export async function probeHiddenRow(
  tx: SavepointTx,
  cfg: Pick<RlsConfig, 'shadowTimeoutMs'>,
  table: string,
  pq: ParsedQuery,
): Promise<boolean> {
  let exists = false;
  try {
    await tx.savepoint(async (sp: any) => {
      try {
        await sp`SELECT set_config('statement_timeout', ${String(cfg.shadowTimeoutMs)}, true)`;
        const who = await sp`SELECT current_user AS u`;
        if (who?.[0]?.u === 'crm_rest') {
          await sp.unsafe('RESET ROLE', [], { simple: false });
          const params: unknown[] = [];
          const { sqlText } = buildExistsSQL(table, pq, params);
          const r = await sp.unsafe(sqlText, params, { simple: false });
          exists = r?.[0]?.e === true;
        }
      } catch {
        exists = false;
      }
      throw SHADOW_ROLLBACK;
    });
  } catch (e) {
    if (e !== SHADOW_ROLLBACK) {
      exists = false;
      await assertTxUsable(tx, 'crm_rest');
    }
  }
  return exists;
}

/**
 * GET/HEAD shadow: asıl sorgu çalıştıktan sonra aynı SELECT (ve count=exact ise COUNT) crm_rest
 * olarak. Yalnız ShadowTxBroken fırlatır.
 */
export async function shadowRead(
  tx: SavepointTx,
  cfg: RlsConfig,
  meta: ShadowMeta,
  q: { sqlText: string; params: unknown[]; countText?: string; countParams?: unknown[]; realRows: unknown[]; realTotal?: number },
): Promise<void> {
  try {
    const out = await runInRlsSavepoint(tx, cfg.shadowTimeoutMs, async (sp) => {
      const rows: unknown[] = await sp.unsafe(q.sqlText, [...q.params], { simple: false });
      let total: number | undefined;
      if (q.countText) {
        const c = await sp.unsafe(q.countText, [...(q.countParams ?? [])], { simple: false });
        total = Number(c?.[0]?.count ?? 0);
      }
      return { rows: Array.from(rows), total };
    });
    if (out.ok) {
      reportShadow({
        meta,
        realRows: q.realRows.length,
        rlsRows: out.value.rows.length,
        diff: compareRows(q.realRows, out.value.rows),
        realTotal: q.realTotal,
        rlsTotal: q.realTotal !== undefined ? (out.value.total ?? null) : undefined,
      });
    } else {
      reportShadow({ meta, realRows: q.realRows.length, rlsRows: null, realTotal: q.realTotal, rlsTotal: q.realTotal !== undefined ? null : undefined, error: sanitizeError(out.error) });
    }
  } catch (e) {
    if (e instanceof ShadowTxBroken) throw e;
    /* diğer her şey yutulur: shadow isteği bozmaz */
  }
}

/**
 * POST/PATCH/DELETE shadow, ASIL YAZMADAN ÖNCE: aynı ifade (RETURNING * dahil — RLS'te
 * RETURNING satırı SELECT policy'sinden de geçmek zorunda) crm_rest olarak çalışır, yalnız
 * satır sayısı ve id'ler tutulur, savepoint geri alınır. Yalnız ShadowTxBroken fırlatır.
 */
export async function shadowWriteProbe(
  tx: SavepointTx,
  cfg: RlsConfig,
  q: { sqlText: string; params: unknown[] },
): Promise<ShadowOutcome<unknown[]>> {
  try {
    return await runInRlsSavepoint(tx, cfg.shadowTimeoutMs, async (sp) => {
      const rows: unknown[] = await sp.unsafe(q.sqlText, [...q.params], { simple: false });
      // Yalnız id'leri tut (içerik bellekte bile taşınmasın).
      return Array.from(rows).map((r) => {
        const id = r && typeof r === 'object' ? (r as Record<string, unknown>).id : undefined;
        return { id };
      });
    });
  } catch (e) {
    if (e instanceof ShadowTxBroken) throw e;
    return { ok: false, error: e };
  }
}

/**
 * Asıl yazma başarıyla bittikten sonra çağrılır. Asla fırlatmaz.
 * POST'ta id'ler karşılaştırılmaz: gövdede id yoksa iki INSERT ayrı gen_random_uuid() üretir.
 */
export function reportShadowWrite(
  meta: ShadowMeta,
  probe: ShadowOutcome<unknown[]>,
  realRows: unknown[],
  opts: { pkOnly?: boolean } = {},
): void {
  try {
    const idOnly = (rows: unknown[]) => Array.from(rows).map((r) => ({ id: r && typeof r === 'object' ? (r as Record<string, unknown>).id : undefined }));
    const countOnly = (rows: unknown[]) => Array.from(rows).map(() => ({}));
    const shape = meta.method === 'POST' ? countOnly : idOnly;
    const realIds = shape(realRows);
    if (probe.ok) {
      // §5.3 önizleme: enforce'ta bu istek forbidden_row (403) alırdı.
      const forbiddenRow = opts.pkOnly === true && (meta.method === 'PATCH' || meta.method === 'DELETE')
        && probe.value.length === 0 && realIds.length > 0;
      if (forbiddenRow) gateStats.forbidden_rows++;
      reportShadow({
        meta, realRows: realIds.length, rlsRows: probe.value.length, diff: compareRows(realIds, shape(probe.value)),
        ...(forbiddenRow ? { error: { code: '42501', kind: 'forbidden_row', constraint: 'crm_gate_forbidden_row' }, wouldStatus: 403 } : {}),
      });
    } else {
      const error = sanitizeError(probe.error);
      reportShadow({ meta, realRows: realIds.length, rlsRows: null, error, ...(error.code === '42501' ? { wouldStatus: 403 } : {}) });
    }
  } catch {
    /* yut */
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// RPC iç kontrolleri (0020 §6.3): RLS_RPC_CHECKS=off|shadow|enforce
// ─────────────────────────────────────────────────────────────────────────────

export type RpcCheckMode = 'off' | 'shadow' | 'enforce';

let warnedRpcMode = '';

/** Tanımsız / boş / bilinmeyen → off (bilinmeyen değerde bir kez uyarır). */
export function parseRpcCheckMode(raw: string | undefined): RpcCheckMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'shadow' || v === 'enforce' || v === 'off') return v;
  if (v && warnedRpcMode !== v) {
    warnedRpcMode = v;
    console.warn(`[rls] bilinmeyen RLS_RPC_CHECKS=${JSON.stringify(raw)} → off`);
  }
  return 'off';
}

export function getRpcCheckMode(env: Record<string, string | undefined> = process.env): RpcCheckMode {
  return parseRpcCheckMode(env.RLS_RPC_CHECKS);
}

/** 0020'siz DB'de (app_rpc_check yok, 42883) shadow kontrolü süreç boyunca kapanır. */
let rpcCheckMissing = false;
/** Test için. */
export function resetRpcCheckState(): void { rpcCheckMissing = false; }

/**
 * Shadow RPC kontrolü: SAVEPOINT içinde (rol değişmez, statement_timeout) saf
 * `public.app_rpc_check(fn, args)` çağrılır; savepoint her zaman geri alınır. Red nedeni dönerse
 * `[rls-shadow]` satırı (değer yok: yalnız fn adı, argüman ADLARI, kısıt adı). RPC'yi asla engellemez.
 * Yalnız ShadowTxBroken fırlatır.
 */
export async function shadowRpcCheck(
  tx: SavepointTx,
  cfg: RlsConfig,
  meta: ShadowMeta,
  fn: string,
  params: Record<string, unknown>,
): Promise<void> {
  if (rpcCheckMissing) return;
  try {
    const out = await runInShadowSavepoint(tx, cfg.shadowTimeoutMs, async (sp) => {
      // Nesne olarak verilir: postgres.js parametre tipini sunucudan öğrenip (jsonb) kendisi serileştirir.
      // JSON.stringify ile verilirse İKİ KEZ kodlanır (jsonb dizge skaleri) ve her kontrol yanlış red döner.
      const rows = await sp.unsafe('SELECT public.app_rpc_check($1, $2::jsonb) AS r', [fn, params ?? {}], { simple: false });
      const r = rows?.[0]?.r;
      return typeof r === 'string' ? r : null;
    }, false);
    if (out.ok) {
      const reason = out.value;
      if (reason === null) {
        reportShadow({ meta, realRows: 0, rlsRows: 0, diff: { same: true, by: 'hash', missing: 0, extra: 0 } });
      } else {
        const constraint = nameOrUndef(reason);
        reportShadow({ meta, realRows: 0, rlsRows: null, error: { code: '42501', kind: 'rpc_check', ...(constraint ? { constraint } : {}) } });
      }
      return;
    }
    const err = out.error as { code?: unknown } | undefined;
    if (err?.code === '42883') {
      rpcCheckMissing = true;
      console.warn('[rls] app_rpc_check bulunamadı (0020 uygulanmamış?) → RPC shadow kontrolü kapandı');
      return;
    }
    reportShadow({ meta, realRows: 0, rlsRows: null, error: sanitizeError(out.error) });
  } catch (e) {
    if (e instanceof ShadowTxBroken) throw e;
    /* shadow isteği bozmaz */
  }
}

/** applyRpcChecks'in kullandığı tx: tagged template + savepoint. */
export interface RpcCheckTx extends SavepointTx {
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<any>;
}

/**
 * /rest/v1/rpc/:fn — RPC'den ÖNCE, aynı transaction içinde çağrılır.
 *   off      → hiçbir şey (ek sorgu yok; api-vayo ve bugünkü Constantine)
 *   enforce  → set_config('cy.rpc_checks', 'enforce', true) (service_role hariç; SA'yı DB doğrular)
 *   shadow   → shadowRpcCheck (super_admin/service_role ve örneklem dışı atlanır; isSA verilirse
 *              SA kararı DB kimliğinden: JWT'si bayat ama DB'de SA olan atlanır, tersi atlanmaz)
 * Yalnız ShadowTxBroken fırlatabilir (shadow) ya da set_config hatası (enforce: istek düşer = kapalı başarısızlık).
 */
export async function applyRpcChecks(
  tx: RpcCheckTx,
  mode: RpcCheckMode,
  cfg: RlsConfig,
  auth: AuthContext | undefined,
  fn: string,
  params: Record<string, unknown>,
  isSA?: boolean,
  rand: () => number = Math.random,
): Promise<'off' | 'shadow' | 'enforce'> {
  if (mode === 'off' || !auth || auth.role === 'service_role') return 'off';
  if (mode === 'enforce') {
    await tx`SELECT set_config('cy.rpc_checks', 'enforce', true)`;
    return 'enforce';
  }
  // SPEC-P7 §3: DB kimliği okunduysa (RLS_MODE ≠ off) SA kararı ondan; değilse bugünkü JWT davranışı.
  const sa = isSA === undefined ? isUnrestrictedRole(auth.role) : isSA;
  if (sa || !sampleShadow(cfg, rand) || rpcCheckMissing) return 'off';
  const meta: ShadowMeta = {
    user: auth.userId ?? '',
    role: auth.role ?? '',
    method: 'RPC',
    table: `rpc:${fn}`,
    query: `args=${Object.keys(params ?? {}).filter((k) => NAME_RE.test(k)).join(',')}`,
  };
  await shadowRpcCheck(tx, cfg, meta, fn, params);
  return 'shadow';
}
