/**
 * `[docs]` log satırları (SPEC-DOCS §11). Yan etkisiz (yalnız çağrılınca yazar).
 *
 * İşlem satırı: `[docs] {"ts","op","st","code","doc","user","pk","mime","in","out","ms"}`.
 * Alan listesi SABİT ve beyaz listelidir: dosya adı, parent_id, IP, gövde, hata yığını bu
 * fonksiyonlardan geçemez (bilinmeyen anahtar düşer; doc/user UUID değilse '?').
 */
import type { DocsLogFields, DocsOp } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPS: ReadonlySet<string> = new Set<DocsOp>(['upload', 'download', 'list', 'delete', 'restore', 'purge', 'deny', 'reject']);
const PKS: ReadonlySet<string> = new Set(['expense', 'breakdown']);
const MIMES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'application/pdf']);
const CODE_RE = /^[a-z_]{1,40}$/;

/** Ayrı uyarı/olay satırları (§11). */
export type DocsEvent =
  | 'slow' | 'slow_body' | 'body_timeout' | 'integrity_error' | 'deny_burst' | 'total_warn' | 'trash_warn';
const EVENTS: ReadonlySet<string> = new Set<DocsEvent>(['slow', 'slow_body', 'body_timeout', 'integrity_error', 'deny_burst', 'total_warn', 'trash_warn']);

function uuidOrQ(v: unknown): string { return typeof v === 'string' && UUID_RE.test(v) ? v.toLowerCase() : '?'; }
function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

/** Beyaz listeli, sabit sıralı JSON nesnesi. */
export function sanitizeLogFields(f: Partial<DocsLogFields>, ts: string): Record<string, unknown> {
  const o: Record<string, unknown> = { ts };
  if (f.op !== undefined) o.op = OPS.has(f.op) ? f.op : '?';
  if (f.st !== undefined) o.st = Number.isInteger(f.st) ? f.st : 0;
  if (f.code !== undefined) o.code = CODE_RE.test(f.code) ? f.code : '?';
  if (f.doc !== undefined) o.doc = uuidOrQ(f.doc);
  if (f.user !== undefined) o.user = uuidOrQ(f.user);
  if (f.pk !== undefined) o.pk = PKS.has(f.pk) ? f.pk : '?';
  if (f.mime !== undefined) o.mime = MIMES.has(f.mime) ? f.mime : '?';
  const i = nonNegInt(f.in); if (i !== undefined) o.in = i;
  const out = nonNegInt(f.out); if (out !== undefined) o.out = out;
  const ms = nonNegInt(f.ms); if (ms !== undefined) o.ms = ms;
  return o;
}

export function formatDocsLine(f: DocsLogFields, now: Date = new Date()): string {
  return `[docs] ${JSON.stringify(sanitizeLogFields(f, now.toISOString()))}`;
}

/** İşlem satırı (stdout → PM2 log). */
export function logDocsOp(f: DocsLogFields, now: Date = new Date()): void {
  console.log(formatDocsLine(f, now));
}

export function formatDocsEvent(ev: DocsEvent, f: Partial<DocsLogFields> = {}, now: Date = new Date()): string {
  const name = EVENTS.has(ev) ? ev : 'unknown';
  return `[docs] ${name} ${JSON.stringify(sanitizeLogFields(f, now.toISOString()))}`;
}

/** Olay satırı; integrity_error ALARM sayılır (console.error). */
export function logDocsEvent(ev: DocsEvent, f: Partial<DocsLogFields> = {}, now: Date = new Date()): void {
  const line = formatDocsEvent(ev, f, now);
  if (ev === 'integrity_error') console.error(line);
  else console.warn(line);
}

/** Hazırlık adımı etiketleri (§2.3). Sır ve yol içeriği taşımaz. */
export type NotReadyStep =
  | 'config' | 'dir' | 'max_bytes' | 'keyring' | 'kek_id' | 'canary' | 'db' | 'authz_inputs_not_enforced';

export function formatNotReady(step: NotReadyStep): string {
  return `[docs] hazır değil: ${step}`;
}

export function logNotReady(step: NotReadyStep): void {
  console.warn(formatNotReady(step));
}

export const UNKNOWN_FLAG_LINE = '[docs] bilinmeyen DOCS_STORE değeri → kapalı';
