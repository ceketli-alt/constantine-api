/**
 * SPEC-FIN §11 (F8), PARCA-F8 §5.4–§5.5 — geçiş günü (FIN_CUTOVER_DATE). Yalnız bayrak açıkken bağlanır:
 *   POST /functions/v1/settlement-snapshot?boat=<uuid>[&compare=1]  (server.ts; dönem < geçiş → F6 işleyicisi aynen)
 *   GET  fin/settlement/cutover            geçiş kuralı durumu (F6 görünürlüğü)
 *   POST fin/settlement/cutover            sahip: {action:'apply'|'revert', boat_id?, dry_run?}
 *   POST fin/cutover-snapshot              yönetici: {dry_run?=true, client_key?}
 *   GET  fin/collections?from&to&boat_id   Tahsilatlar ≥ geçiş
 *   GET  fin/expense/payers?from&to&boat_id  Giderler "Cebinden harcadığı" süzgeci
 *   GET  fin/cash-in?from&to&boat_id       Raporlar "Kasaya giren (nakit esası)"
 *   POST fin/reminders/run                 yönetici: {dry_run?=true}
 * Geçiş tarihi her zaman API'den (bayrak) DB'ye gider; istemci gönderemez. Rol ve iş kuralları DB'de (0040).
 * Log satırlarında kişisel veri yok (uç, tekne uuid'i, süre, kod).
 */
import type { Context, Hono } from 'hono';
import { sql } from '../db.js';
import { requireAuth, type AuthContext } from '../middleware.js';
import { fnGateBypassesJwt } from '../fn-authz.js';
import { UUID_RE } from '../owner/flag.js';
import { isIsoDate, type Parsed } from './ledger.js';
import { loadSettlementConfig } from './partnership-config.js';
import {
  computeSettlement, loadSettlementInput, handleSettlementSnapshot, handlePartnershipSnapshot, partnershipTablesReady,
  parseBoatParam, requireSettlementBoatAccess, istanbulMonth,
} from '../settlement.js';
import { computeCashSettlement, combineSettlementParts, splitPeriod, type SettlementLine } from './settlement-cash.js';
import type { FinRouteKit } from './partnership.js';
import type { FinRouteOptions } from './routes.js';

const UNAUTHORIZED = { error: 'unauthorized' } as const;
const OWNER_ONLY = { error: 'forbidden', code: 'owner_only', message: 'Geçiş kuralını yalnız sahip değiştirebilir.' } as const;
const NOT_CONFIGURED = { error: 'forbidden', code: 'owner_not_configured' } as const;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}

// ─────────────────────────────────────────────────────────────────────────────
// Hazırlık: 0040 + 0039 kurulu ve geçiş tarihi milattan önce değil (süreç başına; yalnız ok:true önbelleğe)
// ─────────────────────────────────────────────────────────────────────────────
export type CutoverReady = { ok: true } | { ok: false; reason: 'no_0040' | 'no_kasa' | 'before_milat' };
const readyCache = new Set<string>();
const loggedNotReady = new Set<string>();

export async function cutoverReady(cutover: string): Promise<CutoverReady> {
  if (readyCache.has(cutover)) return { ok: true };
  const [r] = await sql`SELECT to_regprocedure('fin._settlement_lines(uuid,date,date)') IS NOT NULL AS c,
      EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fin_movement_kasa_stamp') AS k,
      to_regprocedure('fin._kasa_milat()') IS NOT NULL AS hm`;
  if (r?.c !== true) return { ok: false, reason: 'no_0040' };
  if (r?.k !== true || r?.hm !== true) return { ok: false, reason: 'no_kasa' };
  const [m] = await sql`SELECT fin._kasa_milat()::text AS milat`;
  if (typeof m?.milat !== 'string' || cutover < m.milat) return { ok: false, reason: 'before_milat' };
  readyCache.add(cutover);
  return { ok: true };
}
/** Hazır değilse süreç başına bir kez console.error (hesaplaşma F6 yolunda kalır). */
function logNotReady(cutover: string, reason: string): void {
  const k = `${cutover}:${reason}`;
  if (loggedNotReady.has(k)) return;
  loggedNotReady.add(k);
  console.error(`[fin] FIN_CUTOVER_DATE=${cutover} ama ${reason} → hesaplaşma F6 yolunda`);
}
/** Yalnız testler için. */
export function _resetCutoverReady(): void { readyCache.clear(); loggedNotReady.clear(); }

// ─────────────────────────────────────────────────────────────────────────────
// Hesaplaşma
// ─────────────────────────────────────────────────────────────────────────────
function toSafe(v: unknown, field: string): number {
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`settlement line ${field} out of range`);
  return n;
}

/** fin._settlement_lines (global sql; yetki işleyicide — bugünkü hesaplaşma sorguları gibi). */
export async function loadSettlementLines(boat: string, from: string, to: string): Promise<SettlementLine[]> {
  const rows = await sql`SELECT kind, ref_id::text AS ref_id, booking_id::text AS booking_id, line_date::text AS line_date,
      holder_id::text AS holder_id, pool, amount_minor::text AS amount_minor, base_minor::text AS base_minor, meta
    FROM fin._settlement_lines(${boat}::uuid, ${from}::date, ${to}::date)`;
  return Array.from(rows as any[]).map((r) => ({
    kind: r.kind, ref_id: String(r.ref_id), booking_id: r.booking_id ?? null, line_date: String(r.line_date).slice(0, 10),
    holder_id: r.holder_id ?? null, pool: r.pool === true, amount_minor: toSafe(r.amount_minor, 'amount_minor'),
    base_minor: r.base_minor == null ? null : toSafe(r.base_minor, 'base_minor'), meta: (r.meta ?? null) as Record<string, unknown> | null,
  }));
}

async function cashPart(boat: string, start: string, end: string, cutover: string) {
  const cfg = await loadSettlementConfig(sql, boat, start, end);
  if (!cfg) return null;
  const input = await loadSettlementInput(boat, start, end);
  const lines = await loadSettlementLines(boat, start, end);
  return computeCashSettlement({
    start, end, cutover, bookings: input.bookings, transactions: input.transactions,
    ...(input.forfeits ? { forfeits: input.forfeits } : {}), lines,
  }, { ...cfg, meta: true });
}

/**
 * Bir teknenin [start, end] hesaplaşması (PARCA-F8 §4.2): e < C → F6; s ≥ C → yeni yol; s < C ≤ e → iki parça + toplam.
 * compare → `compare.old` = bütün dönem için F6 (eski kural; coalesce(absorb, legacy)). Ortaklığı yoksa null.
 */
export async function computeBoatSettlement(boat: string, start: string, end: string, cutover: string, o: { compare?: boolean } = {}):
  Promise<Record<string, unknown> | null> {
  const cfg = await loadSettlementConfig(sql, boat, start, end);
  if (!cfg) return null;
  const parts = splitPeriod(start, end, cutover);
  let body: Record<string, unknown>;
  if (parts.legacy && parts.cash) {
    const [ls, le] = parts.legacy;
    const [cs, ce] = parts.cash;
    const legCfg = (await loadSettlementConfig(sql, boat, ls, le))!;
    const legacy = computeSettlement(await loadSettlementInput(boat, ls, le), { ...legCfg, meta: true }) as Record<string, unknown>;
    const cash = (await cashPart(boat, cs, ce, cutover))!;
    body = combineSettlementParts(legacy, cash as unknown as Record<string, unknown>,
      { start, end, cutover, legacyRange: parts.legacy, cashRange: parts.cash });
  } else if (parts.cash) {
    body = (await cashPart(boat, start, end, cutover)) as unknown as Record<string, unknown>;
  } else {
    return computeSettlement(await loadSettlementInput(boat, start, end), { ...cfg, meta: true }) as Record<string, unknown>;
  }
  if (o.compare) {
    body = { ...body, compare: { old: computeSettlement(await loadSettlementInput(boat, start, end), { ...cfg, meta: true }) } };
  }
  return body;
}

/** `?compare=1` (yalnız tam '1'). */
export function parseCompare(url: string): boolean {
  return new URL(url).searchParams.get('compare') === '1';
}

/**
 * POST /functions/v1/settlement-snapshot?boat=<uuid>[&compare=1] (FIN_CUTOVER_DATE açık). Dönem geçişten önce bitiyorsa,
 * tarih geçersiz/ters ise ya da hazırlık yoksa F6 işleyicisi (handlePartnershipSnapshot) AYNEN çağrılır: yanıt bayt bayt F6.
 */
export async function handleCutoverSnapshot(c: Context, cutover: string) {
  try {
    if (!(await partnershipTablesReady())) return handleSettlementSnapshot(c);
    const ready = await cutoverReady(cutover);
    if (!ready.ok) { logNotReady(cutover, ready.reason); return handlePartnershipSnapshot(c); }
    const boatId = parseBoatParam(new URL(c.req.url).searchParams.get('boat'));
    if (!boatId) return handlePartnershipSnapshot(c);
    const body = await c.req.json().catch(() => ({}));
    let start = String(body?.start || '');
    let end = String(body?.end || '');
    if (!YMD_RE.test(start) || !YMD_RE.test(end)) ({ start, end } = istanbulMonth());
    if (start > end || end < cutover) return handlePartnershipSnapshot(c);

    const access = await requireSettlementBoatAccess(c, boatId);
    if ('error' in access) return c.json({ error: access.error, ...(access.code ? { code: access.code } : {}) }, access.status);
    const out = await computeBoatSettlement(boatId, start, end, cutover, { compare: parseCompare(c.req.url) });
    if (!out) return c.json({ error: 'Bu tekne için ortaklık tanımlı değil', code: 'no_partnership' }, 404);
    return c.json(out);
  } catch (e: any) {
    console.error('settlement-snapshot error:', e);
    return c.json({ error: e?.message || 'snapshot error' }, 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Ayrıştırıcılar (saf, birim testli)
// ─────────────────────────────────────────────────────────────────────────────
const optBool = (v: unknown): boolean => v === undefined || v === null || typeof v === 'boolean';

/** POST fin/settlement/cutover gövdesi. */
export function parseCutoverSet(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (b.action !== 'apply' && b.action !== 'revert') return { ok: false, field: 'action' };
  if (b.boat_id !== undefined && b.boat_id !== null && !isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
  if (!optBool(b.dry_run)) return { ok: false, field: 'dry_run' };
  const value: Record<string, unknown> = { action: b.action };
  if (isUuid(b.boat_id)) value.boat_id = b.boat_id.toLowerCase();
  if (typeof b.dry_run === 'boolean') value.dry_run = b.dry_run;
  return { ok: true, value };
}

/** POST fin/cutover-snapshot gövdesi (boş gövde = kuru). */
export function parseSnapshot(b: unknown): Parsed {
  if (b === undefined || b === null) return { ok: true, value: { dry_run: true } };
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!optBool(b.dry_run)) return { ok: false, field: 'dry_run' };
  if (b.client_key !== undefined && b.client_key !== null && !isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { dry_run: typeof b.dry_run === 'boolean' ? b.dry_run : true };
  if (isUuid(b.client_key)) value.client_key = b.client_key.toLowerCase();
  return { ok: true, value };
}

/** POST fin/reminders/run gövdesi (boş gövde = kuru). */
export function parseRemindersRun(b: unknown): Parsed {
  if (b === undefined || b === null) return { ok: true, value: { dry_run: true } };
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!optBool(b.dry_run)) return { ok: false, field: 'dry_run' };
  return { ok: true, value: { dry_run: typeof b.dry_run === 'boolean' ? b.dry_run : true } };
}

/**
 * from/to/boat_id sorgusu. from yoksa: requireFromCutover iken geçiş günü, değilse İstanbul ayının başı; to yoksa İstanbul ayının
 * sonu (from'dan önceyse from'un ayının sonu). requireFromCutover iken from < geçiş → 'before_cutover' (uç 422'ye çevirir).
 */
export function parseRangeQuery(q: Record<string, string | undefined>, o: { cutover: string; requireFromCutover?: boolean; now?: Date }):
  Parsed | { ok: false; field: 'before_cutover' } {
  const month = istanbulMonth(o.now);
  const from = q.from === undefined || q.from === '' ? (o.requireFromCutover ? o.cutover : month.start) : q.from;
  if (!isIsoDate(from)) return { ok: false, field: 'from' };
  let to = q.to === undefined || q.to === '' ? month.end : q.to;
  if (!isIsoDate(to)) return { ok: false, field: 'to' };
  if ((q.to === undefined || q.to === '') && to < from) {
    const [y, m] = from.split('-').map(Number) as [number, number];
    to = `${from.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  }
  if (q.boat_id !== undefined && q.boat_id !== '' && !isUuid(q.boat_id)) return { ok: false, field: 'boat_id' };
  if (o.requireFromCutover && from < o.cutover) return { ok: false, field: 'before_cutover' };
  const value: Record<string, unknown> = { from, to };
  if (isUuid(q.boat_id)) value.boat_id = q.boat_id.toLowerCase();
  return { ok: true, value };
}

// ─────────────────────────────────────────────────────────────────────────────
// Uçlar
// ─────────────────────────────────────────────────────────────────────────────
export function registerCutoverRoutes(app: Hono, opts: FinRouteOptions, kit: FinRouteKit): void {
  const C = opts.flags.cutover;
  if (!C) return;
  const P = '/functions/v1/fin';
  const { run, readJson, queryOf, badRequest } = kit;
  const authOf = (c: Context): AuthContext | null => { const a = requireAuth(c); return a && a.userId ? a : null; };
  const onlySA = (c: Context, a: AuthContext) => a.role === 'super_admin' || fnGateBypassesJwt(c);
  const forbidden = (c: Context) => c.json({ error: 'forbidden', code: 'forbidden' }, 403);
  /** fin.<sqlFn>(jsonb) — geçiş tarihi her zaman eklenir. */
  const call = (c: Context, endpoint: string, value: Record<string, unknown>, sqlFn: string, quiet: boolean,
                post?: (r: Record<string, unknown> | null) => Record<string, unknown> | null) =>
    run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify({ ...value, cutover: C })]);
      const r = (rows[0]?.r ?? null) as Record<string, unknown> | null;
      const body = post ? post(r) : r;
      if (quiet) return { body };
      return { body, boat: typeof value.boat_id === 'string' ? value.boat_id : null };
    }, { quiet });
  const range = (c: Context, requireFromCutover: boolean) => {
    const p = parseRangeQuery(queryOf(c), { cutover: C, requireFromCutover });
    if (!p.ok && p.field === 'before_cutover') {
      return { res: c.json({ error: 'unprocessable', code: 'before_cutover', detail: { cutover: C } }, 422) };
    }
    if (!p.ok) return { res: badRequest(c, p.field) };
    return { value: (p as { ok: true; value: Record<string, unknown> }).value };
  };

  app.get(`${P}/settlement/cutover`, async (c) => {
    if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
    const b = queryOf(c).boat_id;
    if (b !== undefined && b !== '' && !isUuid(b)) return badRequest(c, 'boat_id');
    return call(c, 'settlement/cutover', b ? { boat_id: b.toLowerCase() } : {}, 'settlement_cutover_state', true,
      (r) => (r ? { is_owner: r.is_owner, cutover: C, boats: r.boats } : r));
  });

  app.post(`${P}/settlement/cutover`, async (c) => {
    if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
    const p = parseCutoverSet(await readJson(c));
    if (!p.ok) return badRequest(c, p.field);
    const boat = typeof p.value.boat_id === 'string' ? p.value.boat_id : null;
    return run(c, 'settlement/cutover', opts, async (tx) => {
      const [s] = await tx`SELECT public.app_is_owner() AS is_owner, public.app_owner_id() IS NOT NULL AS configured`;
      if (s?.configured !== true) return { body: null, boat, raw: c.json(NOT_CONFIGURED, 403), denied: 'owner_not_configured' };
      if (s?.is_owner !== true) return { body: null, boat, raw: c.json(OWNER_ONLY, 403), denied: 'owner_only' };
      const rows = await tx.unsafe('SELECT fin.settlement_cutover_set($1::text::jsonb) AS r', [JSON.stringify({ ...p.value, cutover: C })]);
      return { body: rows[0]?.r ?? null, boat };
    });
  });

  app.post(`${P}/cutover-snapshot`, async (c) => {
    const a = authOf(c);
    if (!a) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, a)) return forbidden(c);
    const p = parseSnapshot(await readJson(c));
    if (!p.ok) return badRequest(c, p.field);
    return call(c, 'cutover-snapshot', p.value, 'cutover_snapshot', false);
  });

  app.post(`${P}/reminders/run`, async (c) => {
    const a = authOf(c);
    if (!a) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, a)) return forbidden(c);
    const p = parseRemindersRun(await readJson(c));
    if (!p.ok) return badRequest(c, p.field);
    return call(c, 'reminders/run', p.value, 'reminders_run', false);
  });

  app.get(`${P}/collections`, async (c) => {
    if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
    const r = range(c, true);
    if (r.res) return r.res;
    return call(c, 'collections', r.value!, 'collection_rows', true);
  });
  app.get(`${P}/expense/payers`, async (c) => {
    if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
    const r = range(c, false);
    if (r.res) return r.res;
    return call(c, 'expense/payers', r.value!, 'expense_payers', true);
  });
  app.get(`${P}/cash-in`, async (c) => {
    if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
    const r = range(c, false);
    if (r.res) return r.res;
    return call(c, 'cash-in', r.value!, 'cash_in', true);
  });
}
