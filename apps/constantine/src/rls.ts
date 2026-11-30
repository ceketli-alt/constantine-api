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
 * Log hiçbir zaman satır içeriği taşımaz: yalnız kullanıcı id'si, rol, yöntem, tablo, sorgunun
 * DEĞERSİZ biçimi (sütun + bilinen operatör), satır sayıları, eksik/fazla SAYILARI, SQLSTATE ve
 * hata nesnesindeki tablo/kısıt/sütun ADLARI (mesaj metni ve RAISE metni asla).
 */
import { createHash } from 'node:crypto';
import type { AuthContext } from './middleware.js';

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
]);
export const REQUIRED_GUARD_VERSION = 1;
const GUARD_CACHE_MS = 60_000;

let guardCache: { at: number; ok: boolean } | null = null;

/** Test için önbelleği sıfırlar. */
export function resetGuardCache(): void { guardCache = null; }

/**
 * DB'deki guard sürümünü (constantine_user olarak) okur ve 60 sn önbelleğe alır.
 * probe: `select public.app_guard_version()` döndüren fonksiyon. Asla fırlatmaz.
 *
 * Kapalı başarısızlık (2026-11-30 doğrulama bulgusu): sorgu HATA verirse (havuz beklemesi,
 * zaman aşımı) tablolar shadow'a DÜŞMEZ — shadow tam veriyi döndürdüğü için bu, kısıtları
 * 60 sn kaldırmak olurdu. Hata halinde son bilinen durum korunur; hiç bilinmiyorsa enforce
 * sürer (satır kuralları yine çalışır, yalnız sütun guard'ı eksik kalabilir). Yalnız sürüm
 * gerçekten okunup REQUIRED_GUARD_VERSION'dan küçük çıkarsa (ya da fonksiyon yoksa: 42883)
 * shadow'a düşülür. Durum her değiştiğinde log yazılır.
 */
export async function guardsReady(probe: () => Promise<number | null>, now = Date.now()): Promise<boolean> {
  if (guardCache && now - guardCache.at < GUARD_CACHE_MS) return guardCache.ok;
  let ok: boolean;
  try {
    const v = await probe();
    ok = typeof v === 'number' && Number.isFinite(v) && v >= REQUIRED_GUARD_VERSION;
  } catch (e: any) {
    if (e?.code === '42883') {
      ok = false; // fonksiyon yok (ör. guard'sız DB): gerçekten hazır değil
    } else {
      ok = guardCache ? guardCache.ok : true; // geçici hata: son durum, yoksa enforce
      guardCache = { at: now - GUARD_CACHE_MS + 5_000, ok }; // 5 sn sonra yeniden dene
      return ok;
    }
  }
  if (!guardCache || guardCache.ok !== ok) {
    console.warn(`[rls] guard durumu: ${ok ? 'hazır' : `HAZIR DEĞİL (app_guard_version < ${REQUIRED_GUARD_VERSION})`}`);
  }
  guardCache = { at: now, ok };
  return ok;
}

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
): Promise<RlsDecision> {
  let d = decideRls(cfg, table, auth);
  if (d === 'enforce' && GUARDED_TABLES.has(table) && !(await guardsReady(guardProbe))) {
    d = auth?.role === 'super_admin' ? 'off' : 'shadow';
  }
  if (d === 'shadow' && !sampleShadow(cfg, rand)) d = 'off';
  return d;
}

/** REST yöntemi → kapı işlemi. HEAD (supabase-js count/head) bir OKUMADIR. */
export function restOpFor(method: string): 'read' | 'write' {
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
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
  kind?: 'rls_policy' | 'permission' | 'guard' | 'timeout' | 'other';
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

function bumpStats(mismatch: boolean, error: boolean): void {
  stats.checks++;
  if (mismatch) stats.mismatches++;
  if (error) stats.errors++;
  const now = Date.now();
  if (now - stats.lastEmit >= STATS_EVERY_MS) {
    stats.lastEmit = now;
    safeLog('[rls-shadow-stats]', { since: new Date(stats.since).toISOString(), checks: stats.checks, mismatches: stats.mismatches, errors: stats.errors });
  }
}

export function getShadowStats() { return { ...stats }; }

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
    safeLog('[rls-shadow]', line);
    return true;
  } catch {
    return false;
  }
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

/** Savepoint beklenmedik biçimde bittikten sonra dış tx kullanılabilir ve rolü crm_rest değil mi? */
async function assertTxUsable(tx: SavepointTx): Promise<void> {
  if (typeof tx !== 'function') throw new ShadowTxBroken();
  let who: unknown;
  try {
    const r = await (tx as unknown as (s: TemplateStringsArray) => Promise<Array<{ u?: unknown }>>)`SELECT current_user AS u`;
    who = r?.[0]?.u;
  } catch {
    throw new ShadowTxBroken();
  }
  if (who === 'crm_rest') throw new ShadowTxBroken();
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
  let value: T | undefined;
  let ok = false;
  let error: unknown;
  try {
    await tx.savepoint(async (sp: any) => {
      try {
        await sp`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
        await sp.unsafe('SET LOCAL ROLE crm_rest', [], { simple: false });
        // cy.rls yalnız rol gerçekten değiştikten sonra (savepoint geri alınca o da döner).
        await sp`SELECT set_config('cy.rls', 'enforce', true)`;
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
export function reportShadowWrite(meta: ShadowMeta, probe: ShadowOutcome<unknown[]>, realRows: unknown[]): void {
  try {
    const idOnly = (rows: unknown[]) => Array.from(rows).map((r) => ({ id: r && typeof r === 'object' ? (r as Record<string, unknown>).id : undefined }));
    const countOnly = (rows: unknown[]) => Array.from(rows).map(() => ({}));
    const shape = meta.method === 'POST' ? countOnly : idOnly;
    const realIds = shape(realRows);
    if (probe.ok) {
      reportShadow({ meta, realRows: realIds.length, rlsRows: probe.value.length, diff: compareRows(realIds, shape(probe.value)) });
    } else {
      reportShadow({ meta, realRows: realIds.length, rlsRows: null, error: sanitizeError(probe.error) });
    }
  } catch {
    /* yut */
  }
}
