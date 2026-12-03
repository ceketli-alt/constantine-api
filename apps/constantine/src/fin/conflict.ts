/**
 * SPEC-FIN §6 (F3), PARCA-F3 §5.2 — /functions/v1/fin/conflict* girdi doğrulaması (saf, birim testli).
 * Rol kuralı ve iş kuralları DB'de (fin.conflict_*); burada yalnız biçim. Hatada { ok:false, field }.
 */
import { UUID_RE } from '../owner/flag.js';
import { isIsoDate, type Parsed } from './ledger.js';

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(:([0-5]\d))?$/;
const DURATION_RE = /^\d{1,2}(\.\d{1,2})?$/;
const CURSOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z\|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
const absent = (v: unknown): boolean => v === undefined || v === null;

/** null/undefined → null; 'HH:MM' ya da 'HH:MM:SS' (00–23, 00–59) → aynı dize; başka → undefined (geçersiz). */
export function timeOrNull(v: unknown): string | null | undefined {
  if (absent(v) || v === '') return null;
  return typeof v === 'string' && TIME_RE.test(v) ? v : undefined;
}

/** null/undefined → null; sonlu 0 < x ≤ 24 (en çok 2 ondalık) → sayı; başka → undefined. */
export function durationOrNull(v: unknown): number | null | undefined {
  if (absent(v) || v === '') return null;
  let n: number;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return undefined;
    if (!DURATION_RE.test(String(v))) return undefined;
    n = v;
  } else if (typeof v === 'string' && DURATION_RE.test(v.trim())) {
    n = Number(v.trim());
  } else {
    return undefined;
  }
  return n > 0 && n <= 24 ? n : undefined;
}

/** Ortak aday alanları (check / override). */
function candidate(b: Record<string, unknown>): Parsed {
  if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
  if (!isIsoDate(b.date)) return { ok: false, field: 'date' };
  const start = timeOrNull(b.start_time);
  if (start === undefined) return { ok: false, field: 'start_time' };
  const dur = durationOrNull(b.duration_hours);
  if (dur === undefined) return { ok: false, field: 'duration_hours' };
  const value: Record<string, unknown> = { boat_id: b.boat_id.toLowerCase(), date: b.date, start_time: start, duration_hours: dur };
  for (const k of ['product_id', 'exclude_booking_id', 'exclude_request_id'] as const) {
    if (absent(b[k])) continue;
    if (!isUuid(b[k])) return { ok: false, field: k };
    value[k] = String(b[k]).toLowerCase();
  }
  return { ok: true, value };
}

export function parseCheck(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const c = candidate(b);
  if (!c.ok) return c;
  if (!absent(b.as_request) && typeof b.as_request !== 'boolean') return { ok: false, field: 'as_request' };
  c.value.as_request = b.as_request === true;
  return c;
}

export function parseOverride(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const c = candidate(b);
  if (!c.ok) return c;
  const r = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (r.length < 5 || r.length > 500) return { ok: false, field: 'reason' };
  c.value.reason = r;
  return c;
}

export function parseSetting(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const value: Record<string, unknown> = {};
  for (const k of ['boat_id', 'product_id'] as const) {
    if (absent(b[k])) { value[k] = null; continue; }
    if (!isUuid(b[k])) return { ok: false, field: k };
    value[k] = String(b[k]).toLowerCase();
  }
  if (!('buffer_min' in b)) return { ok: false, field: 'buffer_min' };
  const m = b.buffer_min;
  if (m === null) value.buffer_min = null;
  else if (typeof m === 'number' && Number.isInteger(m) && m >= 0 && m <= 240) value.buffer_min = m;
  else return { ok: false, field: 'buffer_min' };
  return { ok: true, value };
}

export function parseConflictsQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  const status = q.status ?? 'open';
  if (status !== 'open' && status !== 'all') return { ok: false, field: 'status' };
  value.status = status;
  if (q.boat_id !== undefined && q.boat_id !== '') {
    if (!isUuid(q.boat_id)) return { ok: false, field: 'boat_id' };
    value.boat_id = q.boat_id.toLowerCase();
  }
  if (q.limit !== undefined) {
    if (!/^\d{1,3}$/.test(q.limit)) return { ok: false, field: 'limit' };
    const n = Number(q.limit);
    if (n < 1 || n > 200) return { ok: false, field: 'limit' };
    value.limit = n;
  }
  if (q.cursor !== undefined && q.cursor !== '') {
    if (!CURSOR_RE.test(q.cursor)) return { ok: false, field: 'cursor' };
    value.cursor = q.cursor;
  }
  return { ok: true, value };
}

export function parseResolve(id: string, b: unknown): Parsed {
  if (!isUuid(id)) return { ok: false, field: 'id' };
  const body = b === undefined ? {} : b;
  if (!isObj(body)) return { ok: false, field: 'body' };
  if (!absent(body.note) && (typeof body.note !== 'string' || body.note.length > 500)) return { ok: false, field: 'note' };
  const value: Record<string, unknown> = { id: id.toLowerCase() };
  if (typeof body.note === 'string' && body.note.trim() !== '') value.note = body.note.trim();
  return { ok: true, value };
}
