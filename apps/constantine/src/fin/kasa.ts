/**
 * SPEC-FIN §10 (F7), PARCA-F7 §5.3–§5.4 — kasa uçları. Yalnız FIN_KASA=on (ve dolayısıyla FIN_LEDGER + FIN_FX) iken kaydedilir
 * (routes.ts, defter dalının sonunda, döviz uçlarından sonra). Kapalıyken hiçbiri yok (404 function_not_found).
 *
 *   GET  fin/accounts[?boat_id&all=1]           görünen hesaplar          POST fin/accounts            Merkez hesabı (yönetici)
 *   GET  fin/balances[?boat_id]                 bakiyeler + emanetler     GET  fin/accounts/:id/movements  hesap dökümü
 *   POST fin/handover · fin/handover/:id/confirm|reject|withdraw · GET fin/handovers
 *   POST fin/count · fin/count/:id/confirm|reject|withdraw · GET fin/counts
 *   POST fin/adjust · fin/adjust/:id/approve|reject|withdraw · GET fin/adjusts
 *   POST fin/transfer · GET fin/exchange/quote · POST fin/exchange · POST fin/kasa/reverse
 *   GET  fin/expense/sources · POST fin/expense/:id/payment|approve|amend · GET fin/expense/payments
 *   POST fin/merkez/allocate · GET fin/merkez/allocations · GET fin/kasa/reconcile · POST fin/expense/:id/resync (yönetici)
 *
 * Hepsi Bearer ister (yoksa 401); rol ve iş kuralları DB'de (fin.kasa_* / fin.expense_* / fin.merkez_*). Ayrıştırıcılar saf
 * (birim testli): tutarlar ondalık DİZE olarak DB'ye gider (üs SQL'de), TS para çevirmez. Log satırlarında kişisel veri yok.
 */
import type { Context, Hono } from 'hono';
import { requireAuth, type AuthContext } from '../middleware.js';
import { fnGateBypassesJwt } from '../fn-authz.js';
import { UUID_RE } from '../owner/flag.js';
import { amountString, isIsoDate, CURRENCY_RE, type Parsed } from './ledger.js';
import type { FinRouteKit } from './partnership.js';
import type { FinRouteOptions } from './routes.js';

const UNAUTHORIZED = { error: 'unauthorized' } as const;
const CURSOR_RE = /^\d{4}-\d{2}-\d{2}\|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT0_RE = /^\d{1,8}(\.\d{1,2})?$/;
const RATE_RE = /^\d{1,6}(\.\d{1,4})?$/;
const MAX_LINES = 8;

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const lc = (v: string) => v.toLowerCase();
function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}
const optText = (v: unknown, max: number): boolean => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
const optBool = (v: unknown): boolean => v === undefined || v === null || typeof v === 'boolean';

/** Sayı ya da dize → en çok 2 ondalıklı, >= 0 ondalık dize ("0" geçerli); uymuyorsa null. */
export function amount0String(v: unknown): string | null {
  let s: string;
  if (typeof v === 'number') { if (!Number.isFinite(v) || v < 0) return null; s = String(v); }
  else if (typeof v === 'string') s = v.trim();
  else return null;
  return AMOUNT0_RE.test(s) ? s : null;
}

function optUuidQ(q: Record<string, string | undefined>, k: string, value: Record<string, unknown>): string | null {
  const v = q[k];
  if (v === undefined || v === '') return null;
  if (!isUuid(v)) return k;
  value[k] = lc(v);
  return null;
}

function dateRange(q: Record<string, string | undefined>, value: Record<string, unknown>): string | null {
  for (const k of ['from', 'to'] as const) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    if (!isIsoDate(v)) return k;
    value[k] = v;
  }
  if (value.from && value.to) {
    const days = (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000;
    if (days < 0 || days > 400) return 'to';
  }
  return null;
}

/** GET fin/balances: boat_id? */
export function parseBalancesQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  const bad = optUuidQ(q, 'boat_id', value);
  return bad ? { ok: false, field: bad } : { ok: true, value };
}

/** GET fin/accounts: boat_id?, all? (1|true) */
export function parseAccountsQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  const bad = optUuidQ(q, 'boat_id', value);
  if (bad) return { ok: false, field: bad };
  if (q.all !== undefined && q.all !== '') {
    if (q.all !== '1' && q.all !== 'true' && q.all !== '0' && q.all !== 'false') return { ok: false, field: 'all' };
    value.all = q.all === '1' || q.all === 'true';
  }
  return { ok: true, value };
}

/** GET fin/accounts/:id/movements: from?, to? (≤ 400 gün), cursor?, limit? (≤ 500) */
export function parseAccountMovementsQuery(id: string, q: Record<string, string | undefined>): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'account_id' };
  const value: Record<string, unknown> = { account_id: lc(id) };
  const bad = dateRange(q, value);
  if (bad) return { ok: false, field: bad };
  if (q.cursor !== undefined && q.cursor !== '') {
    if (!CURSOR_RE.test(q.cursor)) return { ok: false, field: 'cursor' };
    value.cursor = q.cursor;
  }
  if (q.limit !== undefined && q.limit !== '') {
    if (!/^\d{1,3}$/.test(q.limit) || Number(q.limit) < 1 || Number(q.limit) > 500) return { ok: false, field: 'limit' };
    value.limit = Number(q.limit);
  }
  return { ok: true, value };
}

/** POST fin/accounts: {id?} | {owner_kind:'merkez', kind, currency, label, is_default?}; değişiklikte label?, is_default?, active? */
export function parseAccountSet(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const value: Record<string, unknown> = {};
  if (b.label !== undefined) {
    if (typeof b.label !== 'string' || b.label.trim().length < 1 || b.label.trim().length > 60) return { ok: false, field: 'label' };
    value.label = b.label.trim();
  }
  if (!optBool(b.is_default)) return { ok: false, field: 'is_default' };
  if (typeof b.is_default === 'boolean') value.is_default = b.is_default;
  if (b.id !== undefined && b.id !== null) {
    if (!isUuid(b.id)) return { ok: false, field: 'id' };
    value.id = lc(b.id);
    if (!optBool(b.active)) return { ok: false, field: 'active' };
    if (typeof b.active === 'boolean') value.active = b.active;
    if (Object.keys(value).length === 1) return { ok: false, field: 'body' };
    return { ok: true, value };
  }
  if (b.owner_kind !== undefined && b.owner_kind !== 'merkez') return { ok: false, field: 'owner_kind' };
  if (b.kind !== 'cash' && b.kind !== 'bank') return { ok: false, field: 'kind' };
  if (typeof b.currency !== 'string' || !CURRENCY_RE.test(b.currency)) return { ok: false, field: 'currency' };
  if (value.label === undefined) return { ok: false, field: 'label' };
  return { ok: true, value: { ...value, owner_kind: 'merkez', kind: b.kind, currency: b.currency } };
}

/** Para birimi × tutar satırları (1..8, para birimi tekrar etmez). amountKey: 'amount' (> 0) ya da 'counted' (>= 0). */
function parseLines(v: unknown, amountKey: 'amount' | 'counted'): { ok: true; lines: Array<Record<string, string>> } | { ok: false; field: string } {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LINES) return { ok: false, field: 'lines' };
  const seen = new Set<string>();
  const out: Array<Record<string, string>> = [];
  for (const l of v) {
    if (!isObj(l) || typeof l.currency !== 'string' || !CURRENCY_RE.test(l.currency) || seen.has(l.currency)) return { ok: false, field: 'lines' };
    seen.add(l.currency);
    const a = amountKey === 'amount' ? amountString(l.amount) : amount0String(l.counted);
    if (a === null) return { ok: false, field: amountKey };
    out.push({ currency: l.currency, [amountKey]: a });
  }
  return { ok: true, lines: out };
}

/** POST fin/handover: {boat_id, holder_id, source_kind?, lines:[{currency, amount}], note?, client_key} */
export function parseHandoverOpen(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
  if (!isUuid(b.holder_id)) return { ok: false, field: 'holder_id' };
  if (b.source_kind !== undefined && b.source_kind !== 'escrow' && b.source_kind !== 'advance') return { ok: false, field: 'source_kind' };
  const l = parseLines(b.lines, 'amount');
  if (!l.ok) return l;
  if (!optText(b.note, 500)) return { ok: false, field: 'note' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = {
    boat_id: lc(b.boat_id), holder_id: lc(b.holder_id), source_kind: b.source_kind ?? 'escrow', lines: l.lines,
    client_key: lc(b.client_key),
  };
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  return { ok: true, value };
}

/** Teslim / sayım: confirm | reject | withdraw; düzeltme: approve | reject | withdraw. reject notu zorunlu (≤ 500). */
export function parseKasaDecision(action: string, id: string, b: unknown, allowNegative = false): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'id' };
  const body = isObj(b) ? b : {};
  if (!optText(body.note, 500)) return { ok: false, field: 'note' };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (action === 'reject' && note.length === 0) return { ok: false, field: 'note' };
  const value: Record<string, unknown> = { id: lc(id), action };
  if (note) value.note = note;
  if (allowNegative) {
    if (!optBool(body.allow_negative)) return { ok: false, field: 'allow_negative' };
    if (body.allow_negative === true) value.allow_negative = true;
  }
  return { ok: true, value };
}

/** POST fin/count: {owner_kind, boat_id?, holder_id?, account_id?, kind, lines:[{currency, counted}], note?, client_key} */
export function parseCountOpen(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!['boat', 'merkez', 'escrow', 'advance'].includes(String(b.owner_kind))) return { ok: false, field: 'owner_kind' };
  const kind = b.kind ?? 'cash';
  if (kind !== 'cash' && kind !== 'bank') return { ok: false, field: 'kind' };
  const value: Record<string, unknown> = { owner_kind: b.owner_kind, kind };
  if (b.owner_kind !== 'merkez') {
    if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
    value.boat_id = lc(b.boat_id);
  }
  if (b.owner_kind === 'escrow' || b.owner_kind === 'advance') {
    if (!isUuid(b.holder_id)) return { ok: false, field: 'holder_id' };
    value.holder_id = lc(b.holder_id);
  }
  if (b.account_id !== undefined && b.account_id !== null) {
    if (b.owner_kind !== 'merkez' || !isUuid(b.account_id)) return { ok: false, field: 'account_id' };
    value.account_id = lc(b.account_id);
  }
  const l = parseLines(b.lines, 'counted');
  if (!l.ok) return l;
  value.lines = l.lines;
  if (!optText(b.note, 500)) return { ok: false, field: 'note' };
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  value.client_key = lc(b.client_key);
  return { ok: true, value };
}

/** POST fin/adjust: {account_id, target (işaretli; "-100" emanet için), reason (1–500), client_key} */
export function parseAdjustOpen(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.account_id)) return { ok: false, field: 'account_id' };
  const raw = typeof b.target === 'number' ? String(b.target) : typeof b.target === 'string' ? b.target.trim() : null;
  const neg = raw !== null && raw.startsWith('-');
  const abs = raw === null ? null : amount0String(neg ? raw.slice(1) : raw);
  if (abs === null || (neg && Number(abs) === 0)) return { ok: false, field: 'target' };
  const target = neg ? `-${abs}` : abs;
  if (typeof b.reason !== 'string' || b.reason.trim().length < 1 || b.reason.length > 500) return { ok: false, field: 'reason' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  return { ok: true, value: { account_id: lc(b.account_id), target, reason: b.reason.trim(), client_key: lc(b.client_key) } };
}

/** POST fin/transfer: {from_account_id, to_account_id, amount, note?, business_date?, allow_negative?, client_key} */
export function parseTransfer(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.from_account_id)) return { ok: false, field: 'from_account_id' };
  // "Avans ver" (ilk kez): hedef hesap yerine kişi — kaynağın teknesinde o kişinin avans hesabı (sunucu açar)
  if (b.to_account_id === undefined && isUuid(b.to_advance_holder_id)) {
    const r = parseTransfer({ ...b, to_account_id: '00000000-0000-4000-8000-000000000000', to_advance_holder_id: undefined });
    if (!r.ok) return r;
    const { to_account_id: _t, ...rest } = r.value;
    return { ok: true, value: { ...rest, to_advance_holder_id: lc(b.to_advance_holder_id) } };
  }
  if (!isUuid(b.to_account_id)) return { ok: false, field: 'to_account_id' };
  if (lc(b.from_account_id) === lc(b.to_account_id)) return { ok: false, field: 'to_account_id' };
  const amount = amountString(b.amount);
  if (!amount) return { ok: false, field: 'amount' };
  if (!optText(b.note, 500)) return { ok: false, field: 'note' };
  if (b.business_date !== undefined && b.business_date !== null && !isIsoDate(b.business_date)) return { ok: false, field: 'business_date' };
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = {
    from_account_id: lc(b.from_account_id), to_account_id: lc(b.to_account_id), amount, client_key: lc(b.client_key),
  };
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  if (b.business_date) value.business_date = b.business_date;
  if (b.allow_negative === true) value.allow_negative = true;
  return { ok: true, value };
}

/** GET fin/exchange/quote: from_account_id, to_account_id, from_amount */
export function parseExchangeQuote(q: Record<string, string | undefined>): Parsed {
  if (!isUuid(q.from_account_id)) return { ok: false, field: 'from_account_id' };
  if (!isUuid(q.to_account_id)) return { ok: false, field: 'to_account_id' };
  const amount = amountString(q.from_amount);
  if (!amount) return { ok: false, field: 'from_amount' };
  return { ok: true, value: { from_account_id: lc(q.from_account_id), to_account_id: lc(q.to_account_id), from_amount: amount } };
}

/** POST fin/exchange: {from_account_id, to_account_id, from_amount, to_amount?, note?, allow_negative?, client_key} */
export function parseExchange(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.from_account_id)) return { ok: false, field: 'from_account_id' };
  if (!isUuid(b.to_account_id)) return { ok: false, field: 'to_account_id' };
  if (lc(b.from_account_id) === lc(b.to_account_id)) return { ok: false, field: 'to_account_id' };
  const from = amountString(b.from_amount);
  if (!from) return { ok: false, field: 'from_amount' };
  let to: string | null = null;
  if (b.to_amount !== undefined && b.to_amount !== null && b.to_amount !== '') {
    to = amountString(b.to_amount);
    if (!to) return { ok: false, field: 'to_amount' };
  }
  if (!optText(b.note, 500)) return { ok: false, field: 'note' };
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = {
    from_account_id: lc(b.from_account_id), to_account_id: lc(b.to_account_id), from_amount: from, client_key: lc(b.client_key),
  };
  if (to) value.to_amount = to;
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  if (b.allow_negative === true) value.allow_negative = true;
  return { ok: true, value };
}

/** POST fin/kasa/reverse: {movement_id, reason (3–500), allow_negative?, client_key} */
export function parseKasaReverse(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.movement_id)) return { ok: false, field: 'movement_id' };
  if (typeof b.reason !== 'string' || b.reason.trim().length < 3 || b.reason.length > 500) return { ok: false, field: 'reason' };
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { movement_id: lc(b.movement_id), reason: b.reason.trim(), client_key: lc(b.client_key) };
  if (b.allow_negative === true) value.allow_negative = true;
  return { ok: true, value };
}

/** POST fin/expense/:id/payment: {account_id: uuid|null, allow_negative?, client_key} */
export function parseExpensePayment(id: string, b: unknown): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'expense_id' };
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!('account_id' in b) || (b.account_id !== null && !isUuid(b.account_id))) return { ok: false, field: 'account_id' };
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { expense_id: lc(id), account_id: b.account_id === null ? null : lc(b.account_id as string),
    client_key: lc(b.client_key) };
  if (b.allow_negative === true) value.allow_negative = true;
  return { ok: true, value };
}

/** POST fin/expense/:id/approve: {account_id?: uuid|null, allow_negative?, client_key}. account_id yoksa planlanan kaynak. */
export function parseExpenseApprove(id: string, b: unknown): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'expense_id' };
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (b.account_id !== undefined && b.account_id !== null && !isUuid(b.account_id)) return { ok: false, field: 'account_id' };
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { expense_id: lc(id), client_key: lc(b.client_key) };
  if ('account_id' in b && b.account_id !== undefined) value.account_id = b.account_id === null ? null : lc(b.account_id as string);
  if (b.allow_negative === true) value.allow_negative = true;
  return { ok: true, value };
}

/** POST fin/expense/:id/amend: {amount?, currency?, exchange_rate?, boat_id? | merkez?:true, account_id?, reason, allow_negative?,
 *  client_key}; en az bir para alanı ya da account_id. */
export function parseExpenseAmend(id: string, b: unknown): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'expense_id' };
  if (!isObj(b)) return { ok: false, field: 'body' };
  const value: Record<string, unknown> = { expense_id: lc(id) };
  if (b.amount !== undefined) {
    const a = amountString(b.amount);
    if (!a) return { ok: false, field: 'amount' };
    value.amount = a;
  }
  if (b.currency !== undefined) {
    if (typeof b.currency !== 'string' || !CURRENCY_RE.test(b.currency)) return { ok: false, field: 'currency' };
    value.currency = b.currency;
  }
  if (b.exchange_rate !== undefined) {
    const r = typeof b.exchange_rate === 'number' ? String(b.exchange_rate) : typeof b.exchange_rate === 'string' ? b.exchange_rate.trim() : '';
    if (!RATE_RE.test(r) || !(Number(r) > 0)) return { ok: false, field: 'exchange_rate' };
    value.exchange_rate = r;
  }
  if (b.merkez !== undefined) {
    if (b.merkez !== true) return { ok: false, field: 'merkez' };
    if (b.boat_id !== undefined) return { ok: false, field: 'boat_id' };
    value.merkez = true;
  } else if (b.boat_id !== undefined) {
    if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
    value.boat_id = lc(b.boat_id);
  }
  if (b.account_id !== undefined) {
    if (b.account_id !== null && !isUuid(b.account_id)) return { ok: false, field: 'account_id' };
    value.account_id = b.account_id === null ? null : lc(b.account_id as string);
  }
  if (!['amount', 'currency', 'exchange_rate', 'boat_id', 'merkez', 'account_id'].some((k) => k in value)) return { ok: false, field: 'body' };
  if (typeof b.reason !== 'string' || b.reason.trim().length < 3 || b.reason.length > 500) return { ok: false, field: 'reason' };
  value.reason = b.reason.trim();
  if (!optBool(b.allow_negative)) return { ok: false, field: 'allow_negative' };
  if (b.allow_negative === true) value.allow_negative = true;
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  value.client_key = lc(b.client_key);
  return { ok: true, value };
}

/** POST fin/merkez/allocate: {expense_id, lines:[{boat_id, amount}] (0..50; boş = dağıtımı kaldır), client_key} */
export function parseMerkezAllocate(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.expense_id)) return { ok: false, field: 'expense_id' };
  if (!Array.isArray(b.lines) || b.lines.length > 50) return { ok: false, field: 'lines' };
  const seen = new Set<string>();
  const lines: Array<Record<string, string>> = [];
  for (const l of b.lines) {
    if (!isObj(l) || !isUuid(l.boat_id) || seen.has(lc(l.boat_id))) return { ok: false, field: 'lines' };
    seen.add(lc(l.boat_id));
    const a = amountString(l.amount);
    if (!a) return { ok: false, field: 'amount' };
    lines.push({ boat_id: lc(l.boat_id), amount: a });
  }
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  return { ok: true, value: { expense_id: lc(b.expense_id), lines, client_key: lc(b.client_key) } };
}

/** GET fin/expense/sources: expense_id | (boat_id? + currency) */
export function parseSourcesQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  if (q.expense_id !== undefined && q.expense_id !== '') {
    if (!isUuid(q.expense_id)) return { ok: false, field: 'expense_id' };
    value.expense_id = lc(q.expense_id);
    return { ok: true, value };
  }
  const bad = optUuidQ(q, 'boat_id', value);
  if (bad) return { ok: false, field: bad };
  if (!q.currency || !CURRENCY_RE.test(q.currency)) return { ok: false, field: 'currency' };
  value.currency = q.currency;
  return { ok: true, value };
}

/** GET fin/handovers | fin/counts | fin/adjusts: status?, boat_id?, mine? */
export function parseKasaListQuery(q: Record<string, string | undefined>, statuses: readonly string[]): Parsed {
  const value: Record<string, unknown> = {};
  if (q.status !== undefined && q.status !== '') {
    if (!statuses.includes(q.status)) return { ok: false, field: 'status' };
    value.status = q.status;
  }
  const bad = optUuidQ(q, 'boat_id', value);
  if (bad) return { ok: false, field: bad };
  if (q.mine !== undefined && q.mine !== '') {
    if (q.mine !== '1' && q.mine !== 'true' && q.mine !== '0' && q.mine !== 'false') return { ok: false, field: 'mine' };
    value.mine = q.mine === '1' || q.mine === 'true';
  }
  return { ok: true, value };
}

/** GET fin/expense/payments | fin/merkez/allocations: from?, to?, boat_id? */
export function parseRangeQuery(q: Record<string, string | undefined>, withBoat = true): Parsed {
  const value: Record<string, unknown> = {};
  const bad = dateRange(q, value);
  if (bad) return { ok: false, field: bad };
  if (withBoat) {
    const b = optUuidQ(q, 'boat_id', value);
    if (b) return { ok: false, field: b };
  }
  return { ok: true, value };
}

export const HANDOVER_STATUSES = ['pending', 'confirmed', 'rejected', 'withdrawn', 'reversed'] as const;
export const COUNT_STATUSES = ['pending', 'confirmed', 'rejected', 'withdrawn'] as const;
export const ADJUST_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn', 'superseded'] as const;

export function registerKasaRoutes(app: Hono, opts: FinRouteOptions, kit: FinRouteKit): void {
  const P = '/functions/v1/fin';
  const { run, readJson, queryOf, badRequest } = kit;
  const authOf = (c: Context): AuthContext | null => { const a = requireAuth(c); return a && a.userId ? a : null; };
  const onlySA = (c: Context, a: AuthContext) => a.role === 'super_admin' || fnGateBypassesJwt(c);
  /** fin.<sqlFn>(jsonb) çağrısı; log alanı tekne uuid'i (varsa). */
  const call = (c: Context, endpoint: string, parsed: Parsed, sqlFn: string, quiet = false) => {
    if (!parsed.ok) return badRequest(c, parsed.field);
    return run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify(parsed.value)]);
      const r = (rows[0]?.r ?? null) as Record<string, unknown> | null;
      if (quiet) return { body: r };
      const boat = typeof parsed.value.boat_id === 'string' ? parsed.value.boat_id : null;
      return { body: r, boat };
    }, { quiet });
  };
  const post = (path: string, endpoint: string, sqlFn: string, parse: (c: Context, body: unknown) => Parsed) => {
    app.post(`${P}/${path}`, async (c) => {
      if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
      return call(c, endpoint, parse(c, await readJson(c)), sqlFn);
    });
  };
  const get = (path: string, endpoint: string, sqlFn: string, parse: (c: Context) => Parsed) => {
    app.get(`${P}/${path}`, async (c) => {
      if (!authOf(c)) return c.json(UNAUTHORIZED, 401);
      return call(c, endpoint, parse(c), sqlFn, true);
    });
  };

  get('accounts', 'accounts', 'kasa_accounts', (c) => parseAccountsQuery(queryOf(c)));
  post('accounts', 'accounts', 'kasa_account_set', (_c, b) => parseAccountSet(b));
  get('balances', 'balances', 'kasa_balances', (c) => parseBalancesQuery(queryOf(c)));
  get('accounts/:id/movements', 'accounts/movements', 'kasa_account_movements',
    (c) => parseAccountMovementsQuery(c.req.param('id') ?? '', queryOf(c)));

  post('handover', 'handover', 'kasa_handover_open', (_c, b) => parseHandoverOpen(b));
  for (const action of ['confirm', 'reject', 'withdraw'] as const) {
    post(`handover/:id/${action}`, `handover/${action}`, 'kasa_handover_decide', (c, b) => parseKasaDecision(action, c.req.param('id') ?? '', b));
    post(`count/:id/${action}`, `count/${action}`, 'kasa_count_decide', (c, b) => parseKasaDecision(action, c.req.param('id') ?? '', b));
  }
  get('handovers', 'handovers', 'kasa_handovers', (c) => parseKasaListQuery(queryOf(c), HANDOVER_STATUSES));
  post('count', 'count', 'kasa_count_open', (_c, b) => parseCountOpen(b));
  get('counts', 'counts', 'kasa_counts', (c) => parseKasaListQuery(queryOf(c), COUNT_STATUSES));
  post('adjust', 'adjust', 'kasa_adjust_open', (_c, b) => parseAdjustOpen(b));
  for (const action of ['approve', 'reject', 'withdraw'] as const) {
    post(`adjust/:id/${action}`, `adjust/${action}`, 'kasa_adjust_decide', (c, b) => parseKasaDecision(action, c.req.param('id') ?? '', b, true));
  }
  get('adjusts', 'adjusts', 'kasa_adjusts', (c) => parseKasaListQuery(queryOf(c), ADJUST_STATUSES));

  post('transfer', 'transfer', 'kasa_transfer', (_c, b) => parseTransfer(b));
  get('exchange/quote', 'exchange/quote', 'kasa_exchange_quote', (c) => parseExchangeQuote(queryOf(c)));
  post('exchange', 'exchange', 'kasa_exchange', (_c, b) => parseExchange(b));
  post('kasa/reverse', 'kasa/reverse', 'kasa_reverse', (_c, b) => parseKasaReverse(b));

  get('expense/sources', 'expense/sources', 'kasa_sources', (c) => parseSourcesQuery(queryOf(c)));
  get('expense/payments', 'expense/payments', 'expense_payments', (c) => parseRangeQuery(queryOf(c)));
  post('expense/:id/payment', 'expense/payment', 'expense_payment_set', (c, b) => parseExpensePayment(c.req.param('id') ?? '', b));
  post('expense/:id/approve', 'expense/approve', 'expense_approve', (c, b) => parseExpenseApprove(c.req.param('id') ?? '', b));
  post('expense/:id/amend', 'expense/amend', 'expense_amend', (c, b) => parseExpenseAmend(c.req.param('id') ?? '', b));

  post('merkez/allocate', 'merkez/allocate', 'merkez_allocate', (_c, b) => parseMerkezAllocate(b));
  get('merkez/allocations', 'merkez/allocations', 'merkez_allocations', (c) => parseRangeQuery(queryOf(c), false));

  // Yalnız yönetici: ön kontrol DB'ye gitmeden (onlySA), rol DB'de bir kez daha.
  app.get(`${P}/kasa/reconcile`, async (c) => {
    const a = authOf(c);
    if (!a) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, a)) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    return run(c, 'kasa/reconcile', opts, async (tx) => {
      const rows = await tx`SELECT fin.kasa_reconcile() AS r`;
      return { body: rows[0]?.r ?? null };
    }, { quiet: true });
  });
  app.post(`${P}/expense/:id/resync`, async (c) => {
    const a = authOf(c);
    if (!a) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, a)) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    const id = c.req.param('id') ?? '';
    if (!isUuid(id)) return badRequest(c, 'expense_id');
    return call(c, 'expense/resync', { ok: true, value: { expense_id: lc(id) } }, 'expense_resync');
  });
}
