/**
 * SPEC-FIN §4.9, PARCA-1 §4.2 — /functions/v1/fin/* girdi doğrulaması (saf, birim testli).
 * zod yok; elle doğrulama (owner/routes.ts deseni). Rol kuralı ve iş kuralları DB'de (fin.*); burada yalnız biçim.
 * Tutarlar ondalık DİZE olarak DB'ye gider (SQL round(amount*100)); TS para çevirmez.
 */
import { UUID_RE } from '../owner/flag.js';

export type Parsed = { ok: true; value: Record<string, unknown> } | { ok: false; field: string };

const AMOUNT_RE = /^\d{1,8}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURSOR_RE = /^\d{4}-\d{2}-\d{2}\|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CURRENCIES = ['TRY', 'EUR', 'USD'] as const;
export const METHODS = ['cash', 'transfer', 'card', 'other'] as const;
export const OVERPAY_CLASSES = ['price_update', 'tip', 'extra', 'to_refund'] as const;
export const KINDS = ['collection', 'legacy_deposit', 'legacy_paid', 'legacy_adjust', 'agency', 'discount', 'reversal'] as const;
/** F4 (FIN_CANCEL açıkken) ek hareket türleri: iade ve iadesiz kapora. */
export const CANCEL_KINDS = ['refund', 'forfeit'] as const;

function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}

/** Sayı ya da dize → en çok 2 ondalıklı pozitif ondalık dize; uymuyorsa null. */
export function amountString(v: unknown): string | null {
  let s: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    s = String(v);
  } else if (typeof v === 'string') {
    s = v.trim();
  } else {
    return null;
  }
  if (!AMOUNT_RE.test(s)) return null;
  if (!(Number(s) > 0)) return null;
  return s;
}

export function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const optText = (v: unknown, max: number): boolean => v === undefined || v === null || (typeof v === 'string' && v.length <= max);
const reasonOk = (v: unknown, min: number): v is string => typeof v === 'string' && v.trim().length >= min && v.length <= 500;

export function parseCollect(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.booking_id)) return { ok: false, field: 'booking_id' };
  const amount = amountString(b.amount);
  if (!amount) return { ok: false, field: 'amount' };
  if (b.currency !== undefined && !CURRENCIES.includes(b.currency as never)) return { ok: false, field: 'currency' };
  if (!METHODS.includes(b.method as never)) return { ok: false, field: 'method' };
  if (b.holder_id !== undefined && b.holder_id !== null && !isUuid(b.holder_id)) return { ok: false, field: 'holder_id' };
  if (b.date !== undefined && b.date !== null && !isIsoDate(b.date)) return { ok: false, field: 'date' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  let price: string | null = null;
  if (b.price !== undefined && b.price !== null) {
    price = amountString(b.price);
    if (!price) return { ok: false, field: 'price' };
  }
  if (b.overpay_class !== undefined && b.overpay_class !== null && !OVERPAY_CLASSES.includes(b.overpay_class as never)) {
    return { ok: false, field: 'overpay_class' };
  }
  if (b.dup_ok !== undefined && typeof b.dup_ok !== 'boolean') return { ok: false, field: 'dup_ok' };
  const value: Record<string, unknown> = {
    booking_id: String(b.booking_id).toLowerCase(), amount, method: b.method, client_key: String(b.client_key).toLowerCase(),
    dup_ok: b.dup_ok === true,
  };
  if (b.currency !== undefined) value.currency = b.currency;
  if (b.holder_id) value.holder_id = String(b.holder_id).toLowerCase();
  if (b.date) value.business_date = b.date;
  if (price) value.price = price;
  if (b.overpay_class) value.overpay_class = b.overpay_class;
  return { ok: true, value };
}

export function parseReverse(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.movement_id)) return { ok: false, field: 'movement_id' };
  if (!reasonOk(b.reason, 5)) return { ok: false, field: 'reason' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  return { ok: true, value: { movement_id: String(b.movement_id).toLowerCase(), reason: b.reason.trim(), client_key: String(b.client_key).toLowerCase() } };
}

export function parseAgency(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.booking_id)) return { ok: false, field: 'booking_id' };
  if (!optText(b.note, 500)) return { ok: false, field: 'note' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { booking_id: String(b.booking_id).toLowerCase(), client_key: String(b.client_key).toLowerCase() };
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  return { ok: true, value };
}

export function parseClose(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.booking_id)) return { ok: false, field: 'booking_id' };
  if (!reasonOk(b.reason, 5)) return { ok: false, field: 'reason' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  return { ok: true, value: { booking_id: String(b.booking_id).toLowerCase(), reason: b.reason.trim(), client_key: String(b.client_key).toLowerCase() } };
}

export function parseAdopt(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.booking_id)) return { ok: false, field: 'booking_id' };
  if (!reasonOk(b.reason, 10)) return { ok: false, field: 'reason' };
  return { ok: true, value: { booking_id: String(b.booking_id).toLowerCase(), reason: b.reason.trim() } };
}

/** GET movements: from, to (≤ 400 gün), boat_id?, holder_id?, kind?, cursor?, limit? (≤ 500), format?
 *  opts.cancel (FIN_CANCEL açık): kind süzgeci refund / forfeit'i de kabul eder; kapalıyken bugünkü 7 tür. */
export function parseMovementsQuery(q: Record<string, string | undefined>, opts: { cancel?: boolean } = {}): Parsed {
  const value: Record<string, unknown> = {};
  for (const k of ['from', 'to'] as const) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    if (!isIsoDate(v)) return { ok: false, field: k };
    value[k] = v;
  }
  if (value.from && value.to) {
    const days = (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000;
    if (days < 0 || days > 400) return { ok: false, field: 'to' };
  }
  for (const k of ['boat_id', 'holder_id'] as const) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    if (!isUuid(v)) return { ok: false, field: k };
    value[k] = v.toLowerCase();
  }
  if (q.kind !== undefined && q.kind !== '') {
    if (!KINDS.includes(q.kind as never) && !(opts.cancel === true && CANCEL_KINDS.includes(q.kind as never))) {
      return { ok: false, field: 'kind' };
    }
    value.kind = q.kind;
  }
  if (q.cursor !== undefined && q.cursor !== '') {
    if (!CURSOR_RE.test(q.cursor)) return { ok: false, field: 'cursor' };
    value.cursor = q.cursor;
  }
  if (q.limit !== undefined && q.limit !== '') {
    if (!/^\d{1,3}$/.test(q.limit) || Number(q.limit) < 1 || Number(q.limit) > 500) return { ok: false, field: 'limit' };
    value.limit = Number(q.limit);
  }
  if (q.format !== undefined && q.format !== '' && q.format !== 'csv' && q.format !== 'json') return { ok: false, field: 'format' };
  return { ok: true, value };
}
