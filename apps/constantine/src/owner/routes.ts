/**
 * SPEC-OWNER Sürüm 2 §7 (K6) — /functions/v1/owner/* uçları. Yalnız OWNER_LAYER=on iken kaydedilir
 * (server.ts, /functions/v1/:fn yakalayıcılarından ÖNCE; Hono kayıt sırasıyla eşler).
 *
 * Her uç Bearer ister (yoksa 401). İşleyiciler istek bağlamında (claim = çağıran) çalışır ve önce
 * `app_is_owner()` / `app_owner_id()` okur: crm_owner boş → 403 owner_not_configured (/me hariç); sahip değil →
 * 403 owner_only + ret kaydı. DB fonksiyonları aynı kontrolü yeniden yapar (iki katman).
 * Hata gövdesi her zaman {error, code, message?, detail?}; PG iç adları sızmaz. Log satırlarında kişisel veri yok.
 */
import type { Context, Hono } from 'hono';
import { withRequestContext } from '../db.js';
import { requireAuth, type AuthContext } from '../middleware.js';
import { logDenied } from './denied.js';
import { UUID_RE } from './flag.js';
import { runUndoCalendar } from './calendar.js';
import { invalidateIdentityCache } from '../rls-identity.js';

export const OWNER_PREFIX = '/functions/v1/owner';

const OWNER_ONLY = { error: 'forbidden', code: 'owner_only', message: 'Bu sayfa yalnız sahibe açık.' } as const;
const NOT_CONFIGURED = { error: 'forbidden', code: 'owner_not_configured' } as const;
const UNAUTHORIZED = { error: 'unauthorized' } as const;

/** Plan/uygulama `{ok:false, code}` → HTTP durumu. */
export const UNDO_CODE_STATUS: Readonly<Record<string, 400 | 404 | 409 | 422>> = {
  bad_target: 400,
  change_not_found: 404,
  already_undone: 409, state_changed: 409, conflict: 409, loss_not_accepted: 409, row_exists: 409,
  restored_elsewhere: 409, fk_missing: 409, has_dependents: 409, row_missing: 409, ambiguous_tx: 409,
  not_undoable: 422, too_large: 422,
};

/** DB istisnası → HTTP (§7.2). */
export function mapOwnerDbError(e: unknown): { status: 400 | 403 | 409 | 503; body: Record<string, unknown> } {
  const err = (e ?? {}) as Record<string, unknown>;
  const code = typeof err.code === 'string' ? err.code : '';
  const constraint = typeof err.constraint_name === 'string' ? err.constraint_name : '';
  if (code === '23505') return { status: 409, body: { error: 'conflict', code: 'unique_conflict' } };
  if (code === '23503') return { status: 409, body: { error: 'conflict', code: 'fk_conflict' } };
  if (code === '55P03') return { status: 409, body: { error: 'conflict', code: 'busy' } };
  if (code === '22P02' || code === '22023' || code === '22003') return { status: 400, body: { error: 'bad_request', code: 'bad_target' } };
  if (code === '42501' && constraint === 'crm_guard_owner_only') return { status: 403, body: { ...OWNER_ONLY } };
  if (code === '42501' && /^crm_guard_[a-z0-9_]+$/.test(constraint)) {
    const message = typeof err.message === 'string' && err.routine === 'exec_stmt_raise' ? err.message : 'Yetki yok.';
    return { status: 409, body: { error: 'conflict', code: 'guard_rejected', message, detail: { constraint } } };
  }
  // Sürüm 3 (F11): geri almada beklenebilecek kısıt / tetikleyici hataları 409 + güvenli mesaj (503 değil).
  if (code === '42501') return { status: 409, body: { error: 'conflict', code: 'guard_rejected', message: 'Yetki yok.' } };
  if (code === '23502') return { status: 409, body: { error: 'conflict', code: 'not_null_violation', message: 'Zorunlu bir alan boş kalıyor; tablo yapısı değişmiş olabilir.' } };
  if (code === '23514') return { status: 409, body: { error: 'conflict', code: 'check_violation', message: 'Kayıt bir veri kuralına uymuyor.' } };
  if (code === '23P01') return { status: 409, body: { error: 'conflict', code: 'exclusion_conflict', message: 'Kayıt başka bir kayıtla çakışıyor.' } };
  if (code === 'P0001') {
    const raw = typeof err.message === 'string' && err.routine === 'exec_stmt_raise' ? err.message.slice(0, 300) : '';
    const message = raw && !/relation|pg_|audit\.|SQLSTATE|public\./.test(raw) ? raw : 'Bir veri kuralı işlemi durdurdu.';
    return { status: 409, body: { error: 'conflict', code: 'trigger_rejected', message } };
  }
  return { status: 503, body: { error: 'unavailable', code: 'owner_unavailable' } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Girdi doğrulama (saf; birim testli)
// ─────────────────────────────────────────────────────────────────────────────
const INT_RE = /^[0-9]{1,18}$/;
const TABLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const LABEL_RE = /^[a-z0-9:_.-]{1,200}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export type FilterResult = { ok: true; value: Record<string, string | number> } | { ok: false };

function isDate(v: string): boolean { return DATE_RE.test(v) && Number.isFinite(Date.parse(v)); }

/** GET changes / denied / alerts sorgu parametreleri. Tanınmayan parametre yok sayılır; geçersiz değer → ok:false. */
export function parseListFilter(q: Record<string, string | undefined>, allowed: readonly string[]): FilterResult {
  const out: Record<string, string | number> = {};
  const checks: Record<string, (v: string) => boolean> = {
    table: (v) => TABLE_RE.test(v),
    actor: (v) => UUID_RE.test(v),
    from: isDate, to: isDate,
    op: (v) => v === 'I' || v === 'U' || v === 'D',
    row_key: (v) => v.length > 0 && v.length <= 200,
    txid: (v) => INT_RE.test(v),
    client_batch: (v) => UUID_RE.test(v),
    kind: (v) => ['user', 'system', 'service', 'external'].includes(v),
    origin: (v) => LABEL_RE.test(v),
    status: (v) => ['active', 'undone', 'restored_elsewhere'].includes(v),
    cursor: (v) => INT_RE.test(v),
    limit: (v) => /^[0-9]{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 200,
  };
  for (const k of allowed) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    const check = checks[k];
    if (!check || !check(v)) return { ok: false };
    out[k] = k === 'limit' ? Number(v) : v;
  }
  return { ok: true, value: out };
}

export type UndoTarget = { change_id: number } | { txid: number } | { txids: number[] } | { client_batch: string };

/** Tam olarak biri: {change_id} | {txid} | {txids:[≤100]} | {client_batch}. */
export function parseUndoTarget(body: unknown): UndoTarget | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const keys = ['change_id', 'txid', 'txids', 'client_batch'].filter((k) => Object.hasOwn(b, k) && b[k] !== undefined && b[k] !== null);
  if (keys.length !== 1) return null;
  const k = keys[0]!;
  const isId = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) || (typeof v === 'string' && INT_RE.test(v) && Number(v) > 0);
  if (k === 'change_id' || k === 'txid') {
    if (!isId(b[k])) return null;
    return { [k]: Number(b[k]) } as UndoTarget;
  }
  if (k === 'txids') {
    const a = b.txids;
    if (!Array.isArray(a) || a.length === 0 || a.length > 100 || !a.every(isId)) return null;
    return { txids: [...new Set(a.map(Number))] };
  }
  const cb = b.client_batch;
  if (typeof cb !== 'string' || !UUID_RE.test(cb)) return null;
  return { client_batch: cb.toLowerCase() };
}

// ─────────────────────────────────────────────────────────────────────────────
// Ortak kapı
// ─────────────────────────────────────────────────────────────────────────────
const ctxOf = (auth: AuthContext) => ({ userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw });

type Tx = any;
type Denied = { deny: boolean };

/**
 * İstek bağlamında sahip kontrolü + işleyici. Ret kaydı transaction DIŞINDA (ayrı bağlantı) yazılır.
 */
async function asOwner(c: Context, target: string, fn: (tx: Tx, auth: AuthContext) => Promise<Response>): Promise<Response> {
  const auth = requireAuth(c);
  if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
  const d: Denied = { deny: false };
  let res: Response;
  try {
    res = await withRequestContext(ctxOf(auth), async (tx) => {
      const rows = await tx`SELECT public.app_is_owner() AS is_owner, public.app_owner_id() IS NOT NULL AS configured`;
      const s = rows[0] as { is_owner?: boolean; configured?: boolean } | undefined;
      if (!s?.configured) return c.json(NOT_CONFIGURED, 403);
      if (s.is_owner !== true) { d.deny = true; return c.json(OWNER_ONLY, 403); }
      return fn(tx, auth);
    });
  } catch (e) {
    const m = mapOwnerDbError(e);
    if (m.status === 503) console.error(`[owner] db_error code=${String((e as { code?: unknown })?.code ?? 'unknown').slice(0, 5)} target=${target}`);
    if (m.body.code === 'owner_only') d.deny = true;
    res = c.json(m.body, m.status);
  }
  if (d.deny) {
    console.warn(`[owner] deny code=owner_only target=${target}`);
    await logDenied(auth.userId, auth.role, 'fn', `fn:owner/${target}`, 'owner_only');
  }
  return res;
}

async function readJson(c: Context): Promise<unknown> {
  try { return await c.req.json(); } catch { return undefined; }
}

function queryOf(c: Context): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of new URL(c.req.url).searchParams.entries()) out[k] = v;
  return out;
}

const BAD_FILTER = { error: 'bad_request', code: 'bad_filter' } as const;
const BAD_TARGET = { error: 'bad_request', code: 'bad_target' } as const;

/** undo_apply sonucu kimlik tablolarına (profiles / boat_assignments) dokundu mu (F8). Saf. */
export function undoTouchesIdentity(tables: unknown): boolean {
  return Array.isArray(tables) && tables.some((t) => t === 'profiles' || t === 'boat_assignments');
}

function undoFailure(c: Context, r: Record<string, unknown>): Response {
  const code = String(r.code ?? 'owner_unavailable');
  const status = UNDO_CODE_STATUS[code] ?? 409;
  const body: Record<string, unknown> = { error: status === 400 ? 'bad_request' : status === 404 ? 'not_found' : status === 422 ? 'unprocessable' : 'conflict', code };
  for (const k of ['reason', 'change_id', 'table', 'blocking', 'preview']) if (r[k] !== undefined) body[k] = r[k];
  return c.json(body, status);
}

// ─────────────────────────────────────────────────────────────────────────────
// Kayıt
// ─────────────────────────────────────────────────────────────────────────────
export function registerOwnerRoutes(app: Hono): void {
  const P = OWNER_PREFIX;

  app.get(`${P}/me`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    try {
      const rows = await withRequestContext(ctxOf(auth), (tx) => tx`
        SELECT public.app_is_owner() AS is_owner, public.app_owner_id() AS owner_id,
               (SELECT p.role::text = 'super_admin' AND p.active IS TRUE FROM public.profiles p WHERE p.id::text = ${auth.userId}) AS caller_sa`);
      const s = (rows[0] ?? {}) as { is_owner?: boolean; owner_id?: string | null; caller_sa?: boolean | null };
      const body: Record<string, unknown> = { owner_layer: 'on', configured: !!s.owner_id, is_owner: s.is_owner === true };
      if (s.owner_id && s.caller_sa === true) body.owner_user_id = s.owner_id;
      return c.json(body);
    } catch (e) {
      const m = mapOwnerDbError(e);
      return c.json(m.body, m.status);
    }
  });

  app.get(`${P}/tables`, (c) => asOwner(c, 'tables', async (tx) => {
    const rows = await tx`SELECT audit.tables() AS r`;
    return c.json({ items: rows[0]?.r ?? [] });
  }));

  app.get(`${P}/changes`, async (c) => {
    const f = parseListFilter(queryOf(c), ['table', 'actor', 'from', 'to', 'op', 'row_key', 'txid', 'client_batch', 'kind', 'origin', 'status', 'cursor', 'limit']);
    if (!f.ok) return c.json(BAD_FILTER, 400);
    return asOwner(c, 'changes', async (tx) => {
      const rows = await tx`SELECT audit.list_changes(${JSON.stringify(f.value)}::text::jsonb) AS r`;
      return c.json(rows[0]?.r ?? { items: [], next_cursor: null });
    });
  });

  app.get(`${P}/changes/:id`, async (c) => {
    const id = c.req.param('id');
    if (!INT_RE.test(id)) return c.json({ error: 'not_found', code: 'change_not_found' }, 404);
    return asOwner(c, 'changes/:id', async (tx) => {
      const rows = await tx`SELECT audit.get_change(${id}::bigint) AS r`;
      const r = rows[0]?.r;
      if (!r) return c.json({ error: 'not_found', code: 'change_not_found' }, 404);
      return c.json(r);
    });
  });

  app.get(`${P}/tx/:txid`, async (c) => {
    const txid = c.req.param('txid');
    if (!INT_RE.test(txid)) return c.json({ error: 'not_found', code: 'tx_not_found' }, 404);
    return asOwner(c, 'tx/:txid', async (tx) => {
      const rows = await tx`SELECT audit.get_tx(${txid}::bigint) AS r`;
      const r = rows[0]?.r;
      if (!r) return c.json({ error: 'not_found', code: 'tx_not_found' }, 404);
      return c.json(r);
    });
  });

  app.get(`${P}/denied`, async (c) => {
    const f = parseListFilter(queryOf(c), ['actor', 'from', 'to', 'cursor', 'limit']);
    if (!f.ok) return c.json(BAD_FILTER, 400);
    return asOwner(c, 'denied', async (tx) => {
      const rows = await tx`SELECT audit.list_denied(${JSON.stringify(f.value)}::text::jsonb) AS r`;
      return c.json(rows[0]?.r ?? { items: [], next_cursor: null });
    });
  });

  app.get(`${P}/alerts`, async (c) => {
    const f = parseListFilter(queryOf(c), ['from', 'to', 'cursor', 'limit']);
    if (!f.ok) return c.json(BAD_FILTER, 400);
    return asOwner(c, 'alerts', async (tx) => {
      const rows = await tx`SELECT audit.list_alerts(${JSON.stringify(f.value)}::text::jsonb) AS r`;
      return c.json(rows[0]?.r ?? { items: [], next_cursor: null });
    });
  });

  app.post(`${P}/undo/preview`, async (c) => {
    const target = parseUndoTarget(await readJson(c));
    if (!target) return c.json(BAD_TARGET, 400);
    return asOwner(c, 'undo/preview', async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '60s'`, [], { simple: false });
      const rows = await tx`SELECT audit.undo_preview(${JSON.stringify(target)}::text::jsonb) AS r`;
      const r = (rows[0]?.r ?? {}) as Record<string, unknown>;
      if (r.ok !== true) return undoFailure(c, r);
      const { ok: _ok, ...plan } = r;
      return c.json(plan);
    });
  });

  app.post(`${P}/undo/:batch_id/calendar`, async (c) => {
    const batchId = c.req.param('batch_id');
    if (!INT_RE.test(batchId)) return c.json({ error: 'not_found', code: 'batch_not_found' }, 404);
    return asOwner(c, 'undo/:batch_id/calendar', async (tx) => {
      const rows = await tx`SELECT audit.get_batch(${batchId}::bigint) AS r`;
      const batch = rows[0]?.r;
      if (!batch) return c.json({ error: 'not_found', code: 'batch_not_found' }, 404);
      let results;
      try {
        results = await runUndoCalendar(batch);
      } catch {
        return c.json({ error: 'unavailable', code: 'calendar_unavailable' }, 503);
      }
      await tx`SELECT audit.log_calendar(${batchId}::bigint, ${JSON.stringify(results)}::text::jsonb)`;
      const ok = results.filter((r) => r.ok).length;
      console.log(`[owner] calendar batch=${batchId} ok=${ok} fail=${results.length - ok}`);
      return c.json({ results });
    });
  });

  app.post(`${P}/undo`, async (c) => {
    const body = await readJson(c);
    const target = parseUndoTarget(body && typeof body === 'object' ? Object.fromEntries(
      Object.entries(body as Record<string, unknown>).filter(([k]) => ['change_id', 'txid', 'txids', 'client_batch'].includes(k))) : body);
    if (!target) return c.json(BAD_TARGET, 400);
    const b = body as Record<string, unknown>;
    const token = b.preview_token;
    if (typeof token !== 'string' || !HEX64_RE.test(token)) return c.json({ error: 'bad_request', code: 'bad_token' }, 400);
    const force = b.force === true;
    const acceptLoss = b.accept_loss === true;
    if (b.reason !== undefined && b.reason !== null && (typeof b.reason !== 'string' || b.reason.length > 500)) {
      return c.json({ error: 'bad_request', code: 'bad_reason' }, 400);
    }
    const reason = typeof b.reason === 'string' ? b.reason : null;
    let identityTouched = false;
    const res = await asOwner(c, 'undo', async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = '120s'`, [], { simple: false });
      const rows = await tx`SELECT audit.undo_apply(${JSON.stringify(target)}::text::jsonb, ${token}, ${force}, ${acceptLoss}, ${reason}) AS r`;
      const r = (rows[0]?.r ?? {}) as Record<string, unknown>;
      if (r.ok !== true) return undoFailure(c, r);
      identityTouched = undoTouchesIdentity(r.tables);
      const applied = Array.isArray(r.applied) ? r.applied.length : 0;
      console.log(`[owner] undo batch=${String(r.batch_id)} changes=${applied} forced=${force} loss=${acceptLoss}`);
      return c.json({ batch_id: r.batch_id, applied: r.applied, skipped_rows: r.skipped_rows, side_effects: r.side_effects });
    });
    // F8: rol / atama geri alındıysa P7 kimlik önbelleği COMMIT'ten sonra temizlenir (rest.ts IDENTITY_TABLES ile aynı).
    if (identityTouched) invalidateIdentityCache();
    return res;
  });
}
