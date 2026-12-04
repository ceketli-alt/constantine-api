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
/** F5 (PARCA-F5 §5.5): FIN_FX açıkken Hareketler süzgecinde ek türler. */
export const KINDS_FX = [...KINDS, 'tip', 'tip_payout', 'change', 'card_fee'] as const;
/** F7 (PARCA-F7 §5.2): FIN_KASA açıkken (kasa ⇒ fx) Hareketler süzgecinde ek kasa türleri. */
export const KASA_KINDS = ['transfer', 'exchange', 'handover', 'adjust', 'expense_payment'] as const;
export const KINDS_KASA = [...KINDS_FX, ...KASA_KINDS] as const;
/** F5: herhangi bir ISO kodu (hangi kodların açık olduğu DB'de: fin.currency). */
export const CURRENCY_RE = /^[A-Z]{3}$/;
const MANUAL_RATE_RE = /^\d{1,6}(\.\d{1,6})?$/;
const EXPECT_RATE_RE = /^\d{1,9}(\.\d{1,30})?$/;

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
 *  opts.cancel (FIN_CANCEL açık): kind süzgeci refund / forfeit'i de kabul eder; kapalıyken bugünkü 7 tür.
 *  F5: tür listesi verilirse (FIN_FX açık → KINDS_FX; dizi ya da opts.kinds) taban liste odur; verilmezse F1 listesi (birebir).
 *  İkisi birleşir: { cancel: true, kinds: KINDS_FX } → F1 ∪ F5 ∪ F4. */
export function parseMovementsQuery(
  q: Record<string, string | undefined>,
  opts: { cancel?: boolean; kinds?: readonly string[] } | readonly string[] = {},
): Parsed {
  const o: { cancel?: boolean; kinds?: readonly string[] } = Array.isArray(opts) ? { kinds: opts as readonly string[] } : (opts as { cancel?: boolean; kinds?: readonly string[] });
  const kinds: readonly string[] = o.kinds ?? KINDS;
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
    if (!kinds.includes(q.kind) && !(o.cancel === true && CANCEL_KINDS.includes(q.kind as never))) {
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

/** Elle kur dizesi: sayı ya da dize → en çok 6 tam + 6 ondalık pozitif dize; uymuyorsa null. */
export function rateString(v: unknown, re: RegExp = MANUAL_RATE_RE): string | null {
  let t: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    t = String(v);
  } else if (typeof v === 'string') {
    t = v.trim();
  } else {
    return null;
  }
  if (!re.test(t) || !(Number(t) > 0)) return null;
  return t;
}

/**
 * F5 (PARCA-F5 §4.6, §5.5) — POST fin/collect (FIN_FX açık) ve fin/collect/quote. F1 alanları + herhangi bir 3 harfli
 * para birimi, manual_rates (en çok 3), manual_confirm, tip, change, card_fee, expect. `quote` iken client_key isteğe bağlı.
 * Hangi para biriminin açık olduğu, rol kuralları ve tutar üssü DB'de (fin.collect_fx / fin._collect_fx_plan).
 */
export function parseCollectFx(b: unknown, opts: { quote?: boolean } = {}): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const quote = opts.quote === true;
  const base = parseCollect(quote && !isUuid(b.client_key) ? { ...b, client_key: '00000000-0000-4000-8000-000000000000', currency: undefined }
    : { ...b, currency: undefined });
  if (!base.ok) return base;
  const value = base.value;
  if (quote && !isUuid(b.client_key)) delete value.client_key;
  if (b.currency !== undefined && b.currency !== null) {
    if (typeof b.currency !== 'string' || !CURRENCY_RE.test(b.currency)) return { ok: false, field: 'currency' };
    value.currency = b.currency;
  }
  if (b.manual_rates !== undefined && b.manual_rates !== null) {
    if (!isObj(b.manual_rates)) return { ok: false, field: 'manual_rates' };
    const keys = Object.keys(b.manual_rates);
    if (keys.length > 3) return { ok: false, field: 'manual_rates' };
    const out: Record<string, string> = {};
    for (const k of keys) {
      const r = rateString(b.manual_rates[k]);
      if (!CURRENCY_RE.test(k) || k === 'TRY' || !r) return { ok: false, field: 'manual_rates' };
      out[k] = r;
    }
    if (keys.length) value.manual_rates = out;
  }
  if (b.manual_confirm !== undefined && typeof b.manual_confirm !== 'boolean') return { ok: false, field: 'manual_confirm' };
  if (b.manual_confirm === true) value.manual_confirm = true;
  for (const k of ['tip', 'change'] as const) {
    const t = b[k];
    if (t === undefined || t === null) continue;
    if (!isObj(t)) return { ok: false, field: k };
    const amount = amountString(t.amount);
    if (!amount) return { ok: false, field: k };
    if (t.currency !== undefined && t.currency !== null && (typeof t.currency !== 'string' || !CURRENCY_RE.test(t.currency))) {
      return { ok: false, field: k };
    }
    value[k] = { amount, ...(typeof t.currency === 'string' ? { currency: t.currency } : {}) };
  }
  // Para üstü tutarı yazılmadan önce önerinin para birimi (yalnız öneri; bacak yazılmaz). `change` varsa onun para birimi geçer.
  if (b.change_currency !== undefined && b.change_currency !== null) {
    if (typeof b.change_currency !== 'string' || !CURRENCY_RE.test(b.change_currency)) return { ok: false, field: 'change_currency' };
    value.change_currency = b.change_currency;
  }
  if (b.card_fee !== undefined && b.card_fee !== null) {
    const cf = b.card_fee;
    if (!isObj(cf) || typeof cf.apply !== 'boolean') return { ok: false, field: 'card_fee' };
    if (cf.segment !== undefined && cf.segment !== null && cf.segment !== 'individual' && cf.segment !== 'corporate') {
      return { ok: false, field: 'card_fee' };
    }
    value.card_fee = { apply: cf.apply, ...(cf.segment ? { segment: cf.segment } : {}) };
  }
  if (b.expect !== undefined && b.expect !== null) {
    const e = b.expect;
    if (!isObj(e)) return { ok: false, field: 'expect' };
    const out: Record<string, string> = {};
    for (const k of ['rate', 'bc_rate'] as const) {
      if (e[k] === undefined || e[k] === null) continue;
      const r = rateString(e[k], EXPECT_RATE_RE);
      if (!r) return { ok: false, field: 'expect' };
      out[k] = r;
    }
    if (Object.keys(out).length) value.expect = out;
  }
  return { ok: true, value };
}
