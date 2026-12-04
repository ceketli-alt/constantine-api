/**
 * SPEC-FIN §7 (F4), PARCA-F4 §5.2 — /functions/v1/fin/cancel*, fin/requests*, fin/change-request girdi doğrulaması
 * (saf, birim testli). Biçim burada; rol ve iş kuralları DB'de (fin.cancel_open, fin.request_decide, fin.cancel_revert,
 * fin.change_open, fin.requests_list, fin.cancel_report). Tutarlar ondalık DİZE olarak DB'ye gider; TS para çevirmez.
 */
import { UUID_RE } from '../owner/flag.js';
import { amountString, isIsoDate, CURRENCIES, type Parsed } from './ledger.js';
import type { FinFlags } from './flags.js';

export const REASON_CODES = ['guest', 'weather', 'duplicate', 'wrong_entry', 'other'] as const;
export const EXPENSE_REASON_CODES = ['duplicate', 'wrong_entry', 'other'] as const;
export const REFUND_TYPES = ['full', 'partial', 'none', 'void'] as const;
export const CHANGE_FIELDS = ['total_price', 'our_share', 'currency', 'exchange_rate', 'boat_id'] as const;
export const DECISIONS = ['approve', 'reject', 'withdraw'] as const;

const SHARE_RE = /^\d{1,8}(\.\d{1,2})?$/;
const RATE_RE = /^\d{1,6}(\.\d{1,6})?$/;
const REQ_CURSOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const absent = (v: unknown) => v === undefined || v === null || v === '';
const noteOk = (v: unknown): boolean => absent(v) || (typeof v === 'string' && v.length <= 500);

/** Sayı ya da dize → en çok 2 ondalıklı, 0 dahil ondalık dize (fiyat / pay). */
export function shareString(v: unknown): string | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  return SHARE_RE.test(s) ? s : null;
}

/** Kur: en çok 6 tam + 6 ondalık, > 0. */
export function rateString(v: unknown): string | null {
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  return RATE_RE.test(s) && Number(s) > 0 ? s : null;
}

/** POST fin/cancel */
export function parseCancel(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const kind = absent(b.target_kind) ? 'booking' : b.target_kind;
  if (kind !== 'booking' && kind !== 'expense') return { ok: false, field: 'target_kind' };
  if (!isUuid(b.target_id)) return { ok: false, field: 'target_id' };
  const reasons: readonly string[] = kind === 'expense' ? EXPENSE_REASON_CODES : REASON_CODES;
  if (typeof b.reason_code !== 'string' || !reasons.includes(b.reason_code)) return { ok: false, field: 'reason_code' };
  if (!noteOk(b.note)) return { ok: false, field: 'note' };
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  if (b.reason_code === 'other' && !note) return { ok: false, field: 'note' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  if (b.approve_now !== undefined && typeof b.approve_now !== 'boolean') return { ok: false, field: 'approve_now' };
  const value: Record<string, unknown> = {
    target_kind: kind, target_id: String(b.target_id).toLowerCase(), reason_code: b.reason_code,
    client_key: String(b.client_key).toLowerCase(), approve_now: b.approve_now === true,
  };
  if (note) value.note = note;
  if (kind === 'booking' && !absent(b.refund_type)) {
    if (!REFUND_TYPES.includes(b.refund_type as never)) return { ok: false, field: 'refund_type' };
    if (b.refund_type === 'void' && b.reason_code !== 'duplicate' && b.reason_code !== 'wrong_entry') return { ok: false, field: 'refund_type' };
    value.refund_type = b.refund_type;
  }
  if (value.refund_type === 'partial') {
    const a = amountString(b.refund_amount);
    if (!a) return { ok: false, field: 'refund_amount' };
    value.refund_amount = a;
  } else if (!absent(b.refund_amount)) {
    return { ok: false, field: 'refund_amount' };
  }
  return { ok: true, value };
}

/** GET fin/cancel/state?target_kind=&target_id=&refund_amount= */
export function parseCancelState(q: Record<string, string | undefined>): Parsed {
  const kind = absent(q.target_kind) ? 'booking' : q.target_kind;
  if (kind !== 'booking' && kind !== 'expense') return { ok: false, field: 'target_kind' };
  if (!isUuid(q.target_id)) return { ok: false, field: 'target_id' };
  const value: Record<string, unknown> = { target_kind: kind, target_id: String(q.target_id).toLowerCase() };
  if (!absent(q.refund_amount)) {
    const a = amountString(q.refund_amount);
    if (!a) return { ok: false, field: 'refund_amount' };
    value.refund_amount = a;
  }
  return { ok: true, value };
}

/** POST fin/requests/:id/approve|reject|withdraw */
export function parseDecision(action: string, id: unknown, b: unknown): Parsed {
  if (!DECISIONS.includes(action as never)) return { ok: false, field: 'action' };
  if (!isUuid(id)) return { ok: false, field: 'id' };
  const body = isObj(b) ? b : {};
  if (b !== undefined && b !== null && !isObj(b)) return { ok: false, field: 'body' };
  if (!noteOk(body.note)) return { ok: false, field: 'note' };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (action === 'reject' && (note.length < 5 || note.length > 500)) return { ok: false, field: 'note' };
  const value: Record<string, unknown> = { id: String(id).toLowerCase(), action };
  if (note) value.note = note;
  return { ok: true, value };
}

/** POST fin/cancel/:id/revert {reason, client_key} */
export function parseRevert(id: unknown, b: unknown): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'id' };
  if (!isObj(b)) return { ok: false, field: 'body' };
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (reason.length < 5 || reason.length > 500) return { ok: false, field: 'reason' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  return { ok: true, value: { id: String(id).toLowerCase(), reason, client_key: String(b.client_key).toLowerCase() } };
}

/** POST fin/change-request {booking_id, changes, note?, client_key} */
export function parseChangeRequest(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.booking_id)) return { ok: false, field: 'booking_id' };
  if (!isObj(b.changes)) return { ok: false, field: 'changes' };
  const keys = Object.keys(b.changes);
  if (keys.length === 0 || keys.some((k) => !CHANGE_FIELDS.includes(k as never))) return { ok: false, field: 'changes' };
  const changes: Record<string, string> = {};
  for (const k of keys) {
    const v = (b.changes as Record<string, unknown>)[k];
    let s: string | null = null;
    if (k === 'total_price' || k === 'our_share') s = shareString(v);
    else if (k === 'exchange_rate') s = rateString(v);
    else if (k === 'currency') s = CURRENCIES.includes(v as never) ? String(v) : null;
    else s = isUuid(v) ? String(v).toLowerCase() : null;
    if (s === null) return { ok: false, field: `changes.${k}` };
    changes[k] = s;
  }
  if (!noteOk(b.note)) return { ok: false, field: 'note' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  const value: Record<string, unknown> = { booking_id: String(b.booking_id).toLowerCase(), changes, client_key: String(b.client_key).toLowerCase() };
  if (typeof b.note === 'string' && b.note.trim()) value.note = b.note.trim();
  return { ok: true, value };
}

/** GET fin/requests?status=&kind=&target_kind=&target_id=&boat_id=&from=&to=&mine=1&cursor=&limit= */
export function parseRequestsQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  if (!absent(q.status)) {
    if (!['pending', 'decided', 'all'].includes(String(q.status))) return { ok: false, field: 'status' };
    value.status = q.status;
  }
  if (!absent(q.kind)) {
    if (!['cancel', 'change', 'all'].includes(String(q.kind))) return { ok: false, field: 'kind' };
    value.kind = q.kind;
  }
  if (!absent(q.target_kind)) {
    if (q.target_kind !== 'booking' && q.target_kind !== 'expense') return { ok: false, field: 'target_kind' };
    value.target_kind = q.target_kind;
  }
  for (const k of ['target_id', 'boat_id'] as const) {
    if (absent(q[k])) continue;
    if (!isUuid(q[k])) return { ok: false, field: k };
    value[k] = String(q[k]).toLowerCase();
  }
  for (const k of ['from', 'to'] as const) {
    if (absent(q[k])) continue;
    if (!isIsoDate(q[k])) return { ok: false, field: k };
    value[k] = q[k];
  }
  if (value.from && value.to && String(value.to) < String(value.from)) return { ok: false, field: 'to' };
  if (!absent(q.mine)) {
    if (q.mine !== '1' && q.mine !== '0' && q.mine !== 'true' && q.mine !== 'false') return { ok: false, field: 'mine' };
    value.mine = q.mine === '1' || q.mine === 'true';
  }
  if (!absent(q.cursor)) {
    if (!REQ_CURSOR_RE.test(String(q.cursor))) return { ok: false, field: 'cursor' };
    value.cursor = q.cursor;
  }
  if (!absent(q.limit)) {
    if (!/^\d{1,3}$/.test(String(q.limit)) || Number(q.limit) < 1 || Number(q.limit) > 200) return { ok: false, field: 'limit' };
    value.limit = Number(q.limit);
  }
  return { ok: true, value };
}

/** GET fin/cancel/report?from=&to=&boat_id= (en çok 400 gün) */
export function parseCancelReport(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  for (const k of ['from', 'to'] as const) {
    if (absent(q[k])) continue;
    if (!isIsoDate(q[k])) return { ok: false, field: k };
    value[k] = q[k];
  }
  if (value.from && value.to) {
    const days = (Date.parse(`${value.to}T00:00:00Z`) - Date.parse(`${value.from}T00:00:00Z`)) / 86_400_000;
    if (days < 0 || days > 400) return { ok: false, field: 'to' };
  }
  if (!absent(q.boat_id)) {
    if (!isUuid(q.boat_id)) return { ok: false, field: 'boat_id' };
    value.boat_id = String(q.boat_id).toLowerCase();
  }
  return { ok: true, value };
}

/** F4 fin/status metni (FIN_CANCEL açıkken): sabit parçalar, girdi yok (kapalıyken routes.ts'teki 4 dal aynen). */
export function buildStatusSql(f: FinFlags): string {
  const cols = ['public.app_active_uid() IS NOT NULL AS active', "to_regclass('fin.movement') IS NOT NULL AS installed"];
  if (f.conflict) cols.push("to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed");
  if (f.partnership) cols.push("to_regclass('fin.partnership') IS NOT NULL AS pinstalled");
  if (f.cancel) cols.push("to_regclass('fin.cancel_request') IS NOT NULL AS cinstalled");
  return `SELECT ${cols.join(', ')}`;
}
