/**
 * SPEC-FIN §9 (F6), PARCA-F6 §4.5 — /functions/v1/fin/partnership* uçları. Yalnız FIN_PARTNERSHIP=on iken kaydedilir
 * (routes.ts, ledger dönüşünden ÖNCE: ledger kapalı + partnership açık da çalışır). Kapalıyken hiçbiri yok.
 *
 *   GET  fin/partnership[?boat_id=]   liste; görünürlük DB'de (fin._pship_can_view): sahip; ya da sva + (SA ya da atama)
 *   POST fin/partnership              sahibin yeni dönem / son dönem düzeltmesi (fin.partnership_set; DB yeniden denetler)
 *   GET  fin/partnership/combined     bir ortağın erişilebilen bütün teknelerdeki durumu + toplam
 *
 * Girdi ayrıştırıcıları saf (birim testli). Yüzdeler ondalık DİZE olarak DB'ye gider; TS yuvarlama yapmaz.
 * Log satırlarında kişisel veri yok (uç, tekne uuid'i, süre, kod).
 */
import type { Context, Hono } from 'hono';
import { sql } from '../db.js';
import { requireAuth, type AuthContext } from '../middleware.js';
import { UUID_RE } from '../owner/flag.js';
import { isIsoDate, type Parsed } from './ledger.js';
import { loadSettlementConfig } from './partnership-config.js';
import { computeSettlement, loadSettlementInput } from '../settlement.js';
import { mapFinDbError } from './errors.js';
import type { FinRouteOptions } from './routes.js';
import { computeBoatSettlement, cutoverReady } from './cutover.js';

type Tx = any;

export interface FinRunOut {
  body: unknown; booking?: string | null; boat?: string | null; raw?: Response; denied?: string;
  /** F4 (PARCA-F4 §5.2): işlem COMMIT edildikten SONRA çağrılır; dönüşü gövdeye `calendar` anahtarıyla eklenir. */
  after?: () => Promise<Record<string, unknown>>;
}
export type FinRun = (c: Context, endpoint: string, opts: FinRouteOptions,
  fn: (tx: Tx, auth: AuthContext) => Promise<FinRunOut>, runOpts?: { quiet?: boolean }) => Promise<Response>;

export interface FinRouteKit {
  run: FinRun;
  readJson: (c: Context) => Promise<unknown>;
  queryOf: (c: Context) => Record<string, string | undefined>;
  badRequest: (c: Context, field: string) => Response;
}

const PCT_RE = /^\d{1,3}(\.\d{1,2})?$/;
const MAX_PARTNERS = 20;
const MAX_COMBINED_DAYS = 400;
const OWNER_ONLY = { error: 'forbidden', code: 'owner_only', message: 'Ortaklık tablosunu yalnız sahip değiştirebilir.' } as const;
const NOT_CONFIGURED = { error: 'forbidden', code: 'owner_not_configured' } as const;
const UNAUTHORIZED = { error: 'unauthorized' } as const;

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}

/** Yüzde: dize ya da sayı → en çok 3 tam + 2 ondalık hane dize; uymuyorsa null. Yuvarlama yok (aralık DB'de). */
export function pctString(v: unknown): string | null {
  let s: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    s = String(v);
  } else if (typeof v === 'string') {
    s = v.trim();
  } else {
    return null;
  }
  return PCT_RE.test(s) ? s : null;
}

/** POST fin/partnership gövdesi. */
export function parsePartnershipSet(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
  if (!isIsoDate(b.valid_from)) return { ok: false, field: 'valid_from' };
  if (!Array.isArray(b.partners) || b.partners.length < 1 || b.partners.length > MAX_PARTNERS) return { ok: false, field: 'partners' };
  const partners: Array<{ profile_id: string; pct: string }> = [];
  for (const p of b.partners) {
    if (!isObj(p) || !isUuid(p.profile_id)) return { ok: false, field: 'partners' };
    const pct = pctString(p.pct);
    if (!pct) return { ok: false, field: 'pct' };
    partners.push({ profile_id: p.profile_id.toLowerCase(), pct });
  }
  if (!isUuid(b.absorb_to_profile_id)) return { ok: false, field: 'absorb_to_profile_id' };
  if (b.note !== undefined && b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) return { ok: false, field: 'note' };
  const value: Record<string, unknown> = {
    boat_id: b.boat_id.toLowerCase(), valid_from: b.valid_from, partners,
    absorb_to_profile_id: b.absorb_to_profile_id.toLowerCase(),
  };
  if (typeof b.note === 'string' && b.note.trim() !== '') value.note = b.note;
  return { ok: true, value };
}

const dayNum = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))) / 86_400_000;

/** GET fin/partnership/combined sorgusu: partner_id, start ≤ end, en çok 400 gün. */
export function parseCombinedQuery(q: Record<string, string | undefined>): Parsed {
  if (!isUuid(q.partner_id)) return { ok: false, field: 'partner_id' };
  if (!isIsoDate(q.start)) return { ok: false, field: 'start' };
  if (!isIsoDate(q.end)) return { ok: false, field: 'end' };
  if (q.start > q.end || dayNum(q.end) - dayNum(q.start) + 1 > MAX_COMBINED_DAYS) return { ok: false, field: 'range' };
  return { ok: true, value: { partner_id: q.partner_id.toLowerCase(), start: q.start, end: q.end } };
}

const TOTAL_KEYS = ['profit_share_try', 'expense_paid_from_pocket_try', 'collected_to_pocket_try', 'earned_try',
  'received_from_partners_try', 'paid_to_partners_try', 'balance_try'] as const;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** F8: yalnız FIN_CUTOVER_DATE açık (ve hazır) iken toplamlara eklenen alanlar. */
const CUTOVER_KEYS = ['kasa_given_try', 'kasa_received_try', 'pool_share_try'] as const;

export function registerPartnershipRoutes(app: Hono, opts: FinRouteOptions, kit: FinRouteKit): void {
  const P = '/functions/v1/fin/partnership';
  const { run, readJson, queryOf, badRequest } = kit;

  app.get(P, async (c) => {
    const b = queryOf(c).boat_id;
    if (b !== undefined && !isUuid(b)) return badRequest(c, 'boat_id');
    const boat = b ? b.toLowerCase() : null;
    return run(c, 'partnership', opts, async (tx) => {
      const rows = await tx`SELECT fin.partnership_list(${boat}::uuid) AS r`;
      return { body: rows[0]?.r ?? null, boat };
    });
  });

  app.post(P, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    const p = parsePartnershipSet(await readJson(c));
    if (!p.ok) return badRequest(c, p.field);
    const boat = String(p.value.boat_id);
    return run(c, 'partnership', opts, async (tx) => {
      const [s] = await tx`SELECT public.app_is_owner() AS is_owner, public.app_owner_id() IS NOT NULL AS configured`;
      if (s?.configured !== true) return { body: null, boat, raw: c.json(NOT_CONFIGURED, 403), denied: 'owner_not_configured' };
      if (s?.is_owner !== true) return { body: null, boat, raw: c.json(OWNER_ONLY, 403), denied: 'owner_only' };
      const rows = await tx.unsafe('SELECT fin.partnership_set($1::text::jsonb) AS r', [JSON.stringify(p.value)]);
      // F8 (PARCA-F8 §4.1 madde 5): bayrak açık ve hazırken aynı işlemde geçiş kesiği (yeni girilen tekne de absorb'suz başlar).
      if (opts.flags.cutover && (await cutoverReady(opts.flags.cutover)).ok) {
        const cx = await tx.unsafe('SELECT fin.settlement_cutover_set($1::text::jsonb) AS r',
          [JSON.stringify({ boat_id: boat, action: 'apply', cutover: opts.flags.cutover })]);
        return { body: { ...(rows[0]?.r ?? {}), cutover: cx[0]?.r ?? null }, boat };
      }
      return { body: rows[0]?.r ?? null, boat };
    });
  });

  app.get(`${P}/combined`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    const q = parseCombinedQuery(queryOf(c));
    if (!q.ok) return badRequest(c, q.field);
    const partnerId = String(q.value.partner_id);
    const start = String(q.value.start);
    const end = String(q.value.end);
    const t0 = Date.now();
    try {
      const [me] = await sql`SELECT p.settlement_view_access AS sva, (p.role = 'super_admin') AS sa FROM profiles p WHERE p.id = ${auth.userId}`;
      if (!me?.sva) return c.json({ error: 'forbidden', code: 'forbidden', message: 'Hesaplaşma sayfasına erişim yetkin yok' }, 403);
      const boats = await sql`
        SELECT b.id::text AS id, b.name,
               (${me.sa === true} OR EXISTS (SELECT 1 FROM boat_assignments a WHERE a.user_id = ${auth.userId} AND a.boat_id = b.id)) AS visible
          FROM public.boats b
         WHERE EXISTS (SELECT 1 FROM fin.partnership p WHERE p.boat_id = b.id AND p.partner_profile_id = ${partnerId}::uuid
                         AND p.valid_from <= ${end}::date AND (p.valid_to IS NULL OR p.valid_to >= ${start}::date))
         ORDER BY b.name, b.id`;
      const [who] = await sql`SELECT coalesce(full_name, '') AS name FROM profiles WHERE id = ${partnerId}::uuid`;
      const out: Array<Record<string, unknown>> = [];
      // F8: bayrak açık ve hazırken her tekne computeBoatSettlement (dönem geçişi kesiyorsa iki parça); kapalıyken satır satır F6.
      const C = opts.flags.cutover;
      const cut = C && (await cutoverReady(C)).ok ? C : null;
      const keys: readonly string[] = cut ? [...TOTAL_KEYS, ...CUTOVER_KEYS] : TOTAL_KEYS;
      const totals: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
      let hidden = 0;
      for (const b of boats as any[]) {
        if (b.visible !== true) { hidden++; continue; }
        if (cut) {
          const r = await computeBoatSettlement(b.id, start, end, cut) as { partners?: any[]; partnership?: { uncovered?: unknown } } | null;
          if (!r) continue;
          const standing = (r.partners ?? []).find((x: any) => x.partner_id === partnerId) ?? null;
          if (standing) for (const k of keys) totals[k] = totals[k]! + Number(standing[k] ?? 0);
          out.push({ boat_id: b.id, boat_name: b.name, standing, uncovered: r.partnership?.uncovered ?? null });
          continue;
        }
        const cfg = await loadSettlementConfig(sql, b.id, start, end);
        if (!cfg) continue;
        const r = computeSettlement(await loadSettlementInput(b.id, start, end), { ...cfg, meta: true }) as ReturnType<typeof computeSettlement> & {
          partnership?: { uncovered: unknown };
        };
        const standing = r.partners.find((x) => x.partner_id === partnerId) ?? null;
        if (standing) for (const k of TOTAL_KEYS) totals[k] = totals[k]! + Number(standing[k] ?? 0);
        out.push({ boat_id: b.id, boat_name: b.name, standing, uncovered: r.partnership?.uncovered ?? null });
      }
      for (const k of keys) totals[k] = round2(totals[k]!);
      console.log(`[fin] partnership/combined ok boats=${out.length} ms=${Date.now() - t0}`);
      return c.json({ partner_id: partnerId, partner_name: String(who?.name ?? ''), start, end, boats: out, totals, hidden_boat_count: hidden });
    } catch (e) {
      const m = mapFinDbError(e);
      const code = String((e as { code?: unknown })?.code ?? 'unknown').slice(0, 5);
      console.error(`[fin] partnership/combined db_error code=${/^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'}`);
      return c.json(m.body, m.status);
    }
  });
}
