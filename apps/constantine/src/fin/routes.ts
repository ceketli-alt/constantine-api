/**
 * SPEC-FIN §2.3, §4.9; PARCA-1 §4 — /functions/v1/fin/* uçları. Yalnız en az bir FIN_* dilimi açıkken kaydedilir
 * (server.ts, /functions/v1/:fn yakalayıcılarından ÖNCE; owner/* deseni). Kapalıyken hiçbiri yok (404 function_not_found).
 *
 * Her uç Bearer ister (yoksa 401). İşleyiciler istek bağlamında (claim = çağıran) fin.* fonksiyonunu çağırır; rol kuralı
 * DB'de (fin.*: app_is_admin / app_boat_role). Yazmalar withRequestContext({userId, role, email, jwt, clientBatch}) içinde,
 * böylece değişiklik geçmişi aktörü doğru görür. Log satırlarında kişisel veri yok (yalnız uç, rezervasyon uuid'i, süre).
 */
import type { Context, Hono } from 'hono';
import { withRequestContext } from '../db.js';
import { requireAuth, type AuthContext } from '../middleware.js';
import { fnGateBypassesJwt } from '../fn-authz.js';
import { clientBatchHeader } from '../rest.js';
import { logDenied } from '../owner/denied.js';
import type { FinFlags } from './flags.js';
import { mapFinDbError } from './errors.js';
import { movementsCsv, type FinCsvRow } from './csv.js';
import {
  parseCollect, parseReverse, parseAgency, parseClose, parseAdopt, parseMovementsQuery, parseCollectFx, KINDS_FX, KINDS_KASA, type Parsed,
} from './ledger.js';
import { parseCheck, parseOverride, parseSetting, parseConflictsQuery, parseResolve } from './conflict.js';
import { UUID_RE } from '../owner/flag.js';
import { registerPartnershipRoutes, type FinRunOut } from './partnership.js';
import {
  parseCancel, parseCancelState, parseDecision, parseRevert, parseChangeRequest, parseRequestsQuery, parseCancelReport,
  buildStatusSql,
} from './cancel.js';
import { syncBookingCalendar } from '../owner/calendar.js';
import { registerFxRoutes } from './fx.js';
import { registerKasaRoutes } from './kasa.js';
import { registerCutoverRoutes, cutoverReady } from './cutover.js';

export const FIN_PREFIX = '/functions/v1/fin';

export interface FinRouteOptions {
  flags: FinFlags;
  /** OWNER_LAYER açık mı: X-Client-Batch ve reddedilen bekçi denemesi kaydı yalnız o zaman. */
  owner: boolean;
}

const UNAUTHORIZED = { error: 'unauthorized' } as const;
const CSV_MAX_PAGES = 20;

type Tx = any;

function ctxOf(c: Context, auth: AuthContext, owner: boolean) {
  const ctx: { userId: string; role: string; email: string; jwt: string; clientBatch?: string } =
    { userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw };
  if (owner) {
    const cb = clientBatchHeader(c.req.header('X-Client-Batch'));
    if (cb) ctx.clientBatch = cb;
  }
  return ctx;
}

async function readJson(c: Context): Promise<unknown> {
  try { return await c.req.json(); } catch { return undefined; }
}

function queryOf(c: Context): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of new URL(c.req.url).searchParams.entries()) out[k] = v;
  return out;
}

const badRequest = (c: Context, field: string) => c.json({ error: 'bad_request', code: 'bad_request', field }, 400);

/**
 * Ortak çalıştırıcı: 401, istek bağlamı, hata eşlemesi, reddedilen bekçi kaydı, log satırı.
 * `fn` başarıda {body, booking?} döner.
 */
async function run(
  c: Context, endpoint: string, opts: FinRouteOptions,
  fn: (tx: Tx, auth: AuthContext) => Promise<FinRunOut>,
  runOpts: { quiet?: boolean } = {},
): Promise<Response> {
  const auth = requireAuth(c);
  if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
  const t0 = Date.now();
  try {
    const out = await withRequestContext(ctxOf(c, auth, opts.owner), (tx) => fn(tx, auth));
    // F6: uç ön kontrolde reddetti (ör. sahip değil) → ret satırı + (sahip katmanı açıkken) ret kaydı.
    if (out.denied) {
      console.warn(`[fin] ${endpoint} reject code=${out.denied} status=${out.raw?.status ?? 403}`);
      if (opts.owner && out.denied === 'owner_only') await logDenied(auth.userId, auth.role, 'fn', `fn:fin/${endpoint}`, out.denied);
      return out.raw ?? c.json({ error: 'forbidden', code: out.denied }, 403);
    }
    if (out.boat !== undefined) {
      const bt = typeof out.boat === 'string' && UUID_RE.test(out.boat) ? out.boat : '-';
      console.log(`[fin] ${endpoint} ok boat=${bt} ms=${Date.now() - t0}`);
    } else {
      const b = typeof out.booking === 'string' && UUID_RE.test(out.booking) ? out.booking : '-';
      // quiet: form her değişiklikte sorar (fin/conflict/check); başarı satırı log gürültüsü olur.
      if (!runOpts.quiet) console.log(`[fin] ${endpoint} ok booking=${b} ms=${Date.now() - t0}`);
    }
    if (out.raw) return out.raw;
    if (out.after) {
      // F4: yan etki (Google takvim) yalnız COMMIT'ten sonra; hatası yanıtı bozmaz (200 + calendar.ok:false).
      let cal: Record<string, unknown>;
      try { cal = await out.after(); } catch { cal = { ok: false, error_code: 'calendar_error' }; }
      return c.json({ ...(out.body as Record<string, unknown>), calendar: cal });
    }
    return c.json(out.body as Record<string, unknown>);
  } catch (e) {
    const m = mapFinDbError(e);
    if (m.status === 503) {
      const code = String((e as { code?: unknown })?.code ?? 'unknown').slice(0, 5);
      console.error(`[fin] ${endpoint} db_error code=${/^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'}`);
    } else {
      console.warn(`[fin] ${endpoint} reject code=${String(m.body.code)} status=${m.status}`);
    }
    if (opts.owner && m.constraint && /^crm_guard_(fin|owner_fin)_/.test(m.constraint)) {
      await logDenied(auth.userId, auth.role, 'fn', `fn:fin/${endpoint}`, m.constraint);
    }
    return c.json(m.body, m.status);
  }
}

function withBody(c: Context, endpoint: string, opts: FinRouteOptions, parse: (b: unknown) => Parsed, sqlFn: string) {
  return (async () => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    const p = parse(await readJson(c));
    if (!p.ok) return badRequest(c, p.field);
    return run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify(p.value)]);
      const r = (rows[0]?.r ?? {}) as Record<string, unknown>;
      const booking = typeof p.value.booking_id === 'string' ? p.value.booking_id
        : ((r.movement as Record<string, unknown> | undefined)?.booking_id as string | undefined)
          // F5 grup ters kaydı: {movements:[...]} (F1 yanıtında movement var → bu dal F1'de çalışmaz)
          ?? ((r.movements as Array<Record<string, unknown>> | undefined)?.[0]?.booking_id as string | undefined) ?? null;
      return { body: r, booking };
    });
  })();
}

const onlySA = (c: Context, auth: AuthContext) => auth.role === 'super_admin' || fnGateBypassesJwt(c);

export function registerFinRoutes(app: Hono, opts: FinRouteOptions): void {
  const P = FIN_PREFIX;
  if (!opts.flags.any) return;

  // Durum: her girişli ve DB'de aktif kullanıcı (yalnız yönetici değil). 0029 uygulanmamışsa ledger=false (FE eski ekranlarda kalır).
  // F3: FIN_CONFLICT açıkken sorguya 0032 kurulu mu sütunu eklenir; kapalıyken sorgu metni F1'deki ile birebir aynı.
  app.get(`${P}/status`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    try {
      // F1 metni bayraklar kapalıyken aynen; F3/F6 açıkken kendi kurulum sütunlarıyla (PARCA-F3 §5, PARCA-F6 §4.4).
      // F4: FIN_CANCEL açıkken tek ek dal (sabit parçalardan kurulan metin; kapalıyken 4 dal birebir aynı).
      // F5 (PARCA-F5 §5.4): FIN_FX açıkken AYRI ek sorgu (önce); ana metinler değişmez, kapalıyken ek sorgu yok.
      // F7 (PARCA-F7 §5.2, S-19): FIN_KASA açıkken AYRI ek sorgu; kasa = bayrak ∧ 0038 ∧ 0039. Kapalıyken ek sorgu yok.
      // F8 (PARCA-F8 §5.5): FIN_CUTOVER_DATE açıkken AYRI ek sorgu (cutoverReady: 0040 ∧ 0039 ∧ tarih ≥ milat); kapalıyken yok.
      let fxInstalled = false;
      let kasaOn = false;
      const rows = await withRequestContext(ctxOf(c, auth, false), async (tx) => {
        if (opts.flags.fx) {
          const fr = await (tx as any)`SELECT to_regclass('fin.currency') IS NOT NULL AS fx_installed`;
          fxInstalled = fr[0]?.fx_installed === true;
        }
        if (opts.flags.kasa) {
          const kr = await (tx as any)`SELECT to_regclass('fin.account') IS NOT NULL AS kasa_installed,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fin_movement_kasa_stamp') AS kasa_on`;
          kasaOn = kr[0]?.kasa_installed === true && kr[0]?.kasa_on === true;
        }
        return (opts.flags.cancel
        ? tx.unsafe(buildStatusSql(opts.flags))
        : opts.flags.conflict && opts.flags.partnership
        ? tx`
        SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed,
               to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed,
               to_regclass('fin.partnership') IS NOT NULL AS pinstalled`
        : opts.flags.conflict
        ? tx`
        SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed,
               to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed`
        : opts.flags.partnership
        ? tx`
        SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed,
               to_regclass('fin.partnership') IS NOT NULL AS pinstalled`
        : tx`
        SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed`);
      });
      const s = (rows[0] ?? {}) as { active?: boolean; installed?: boolean; conflict_installed?: boolean; pinstalled?: boolean; cinstalled?: boolean };
      if (s.active !== true) return c.json({ error: 'forbidden', code: 'inactive' }, 403);
      const cutover = opts.flags.cutover && (await cutoverReady(opts.flags.cutover)).ok ? opts.flags.cutover : null;
      return c.json({
        ledger: opts.flags.ledger && s.installed === true,
        conflict: opts.flags.conflict && s.conflict_installed === true,
        cancel: opts.flags.cancel && s.cinstalled === true,
        fx: opts.flags.fx && fxInstalled, partnership: opts.flags.partnership && s.pinstalled === true, kasa: opts.flags.kasa && kasaOn, cutover,
      });
    } catch (e) {
      const m = mapFinDbError(e);
      return c.json(m.body, m.status);
    }
  });

  // F3 (PARCA-F3 §5.2): kendi bayrağıyla, defter rotalarından ÖNCE (F1 kapalı, F3 açık olabilir).
  if (opts.flags.conflict) registerConflictRoutes(app, opts);
  // F6: ortaklık uçları ledger dönüşünden ÖNCE (FIN_LEDGER kapalı + FIN_PARTNERSHIP açık da çalışsın).
  if (opts.flags.partnership) registerPartnershipRoutes(app, opts, { run, readJson, queryOf, badRequest });

  if (!opts.flags.ledger) return;

  // F5 (PARCA-F5 §5.4): FIN_FX açıkken defter uçları F5 fonksiyonlarını çağırır; kapalıyken satırlar F1 ile birebir.
  const fx = opts.flags.fx;
  app.get(`${P}/ledger`, async (c) => {
    const id = new URL(c.req.url).searchParams.get('booking_id') ?? '';
    if (!UUID_RE.test(id)) return badRequest(c, 'booking_id');
    return run(c, 'ledger', opts, async (tx) => {
      const rows = fx ? await tx`SELECT fin.ledger_fx(${id.toLowerCase()}::uuid) AS r`
        : await tx`SELECT fin.ledger(${id.toLowerCase()}::uuid) AS r`;
      return { body: rows[0]?.r ?? null, booking: id.toLowerCase() };
    });
  });

  app.post(`${P}/collect`, (c) => (fx ? withBody(c, 'collect', opts, (b) => parseCollectFx(b), 'collect_fx')
    : withBody(c, 'collect', opts, parseCollect, 'collect')));
  app.post(`${P}/reverse`, (c) => withBody(c, 'reverse', opts, parseReverse, fx ? 'reverse_fx' : 'reverse'));
  app.post(`${P}/agency`, (c) => withBody(c, 'agency', opts, parseAgency, 'mark_agency'));
  app.post(`${P}/close`, (c) => withBody(c, 'close', opts, parseClose, 'close_remaining'));

  app.post(`${P}/adopt`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, auth)) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    return withBody(c, 'adopt', opts, parseAdopt, 'adopt');
  });

  app.get(`${P}/reconcile`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    if (!onlySA(c, auth)) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    return run(c, 'reconcile', opts, async (tx) => {
      const rows = await tx`SELECT fin.reconcile() AS r`;
      return { body: rows[0]?.r ?? null };
    });
  });

  // F4 (PARCA-F4 §5.2): iptal uçları defter rotalarıyla birlikte (cancel ⇒ ledger).
  if (opts.flags.cancel) registerCancelRoutes(app, opts);

  app.get(`${P}/movements`, async (c) => {
    const q = queryOf(c);
    const p = parseMovementsQuery(q, { cancel: opts.flags.cancel,
      ...(opts.flags.kasa ? { kinds: KINDS_KASA } : fx ? { kinds: KINDS_FX } : {}) });
    if (!p.ok) return badRequest(c, p.field);
    const csv = q.format === 'csv';
    return run(c, csv ? 'movements.csv' : 'movements', opts, async (tx) => {
      if (!csv) {
        const rows = fx ? await tx`SELECT fin.movements_fx(${JSON.stringify(p.value)}::text::jsonb) AS r`
          : await tx`SELECT fin.movements(${JSON.stringify(p.value)}::text::jsonb) AS r`;
        return { body: rows[0]?.r ?? null };
      }
      const all: FinCsvRow[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < CSV_MAX_PAGES; i++) {
        const arg: Record<string, unknown> = { ...p.value, limit: 500 };
        if (cursor) arg.cursor = cursor;
        const rows = fx ? await tx`SELECT fin.movements_fx(${JSON.stringify(arg)}::text::jsonb) AS r`
          : await tx`SELECT fin.movements(${JSON.stringify(arg)}::text::jsonb) AS r`;
        const r = (rows[0]?.r ?? {}) as { rows?: FinCsvRow[]; next_cursor?: string | null; from?: string; to?: string };
        all.push(...(r.rows ?? []));
        cursor = r.next_cursor ?? null;
        if (!cursor) break;
      }
      const name = `hareketler-${String(p.value.from ?? 'ay')}-${String(p.value.to ?? 'bugun')}.csv`.replace(/[^a-z0-9._-]/gi, '_');
      const raw = new Response(fx ? movementsCsv(all, { fx: true }) : movementsCsv(all), {
        status: 200,
        headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` },
      });
      return { body: null, raw };
    });
  });

  // F5: döviz uçları (FX ledger'sız açılamaz: bayrak grafiği FIN_FX → FIN_LEDGER).
  if (fx) registerFxRoutes(app, opts, { run, readJson, queryOf, badRequest });
  // F7 (PARCA-F7 §5.2): kasa uçları döviz uçlarından sonra (kasa ⇒ fx ⇒ ledger).
  if (opts.flags.kasa) registerKasaRoutes(app, opts, { run, readJson, queryOf, badRequest });
  // F8 (PARCA-F8 §5.5): geçiş uçları defter dalının sonunda (cutover ⇒ kasa ⇒ fx ⇒ ledger; cutover ⇒ partnership, cancel).
  if (opts.flags.cutover) registerCutoverRoutes(app, opts, { run, readJson, queryOf, badRequest });
}

/**
 * SPEC-FIN §7, PARCA-F4 §5.2 — iptal / onay / değişiklik talebi uçları (yalnız FIN_CANCEL=on; cancel ⇒ ledger).
 * Rol ve iş kuralları DB'de (fin.cancel_open, fin.request_decide, fin.cancel_revert, fin.change_open, ...).
 * Rezervasyon iptal edildiyse ya da Geri alındıysa Google takvim işi COMMIT'ten SONRA (syncBookingCalendar; S-18).
 */
function registerCancelRoutes(app: Hono, opts: FinRouteOptions): void {
  const P = FIN_PREFIX;
  const authed = (c: Context) => { const a = requireAuth(c); return !!a && !!a.userId; };
  const calendarAfter = (id: string) => async (): Promise<Record<string, unknown>> => {
    const r = await syncBookingCalendar(id);
    if (!r.ok) console.warn(`[fin] cancel calendar fail code=${r.error_code ?? 'calendar_error'}`);
    else if (r.skipped) console.log(`[fin] cancel calendar skip=${r.skipped}`);
    else console.log('[fin] cancel calendar ok');
    const { booking_id: _b, action: _a, ...rest } = r;
    return rest;
  };
  const call = (c: Context, endpoint: string, parsed: Parsed, sqlFn: string, quiet = false) => {
    if (!parsed.ok) return badRequest(c, parsed.field);
    return run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify(parsed.value)]);
      const r = (rows[0]?.r ?? null) as Record<string, unknown> | null;
      const cb = typeof r?.calendar_booking === 'string' && UUID_RE.test(r.calendar_booking) ? r.calendar_booking : null;
      const booking = typeof r?.booking_id === 'string' ? r.booking_id : null;
      return { body: r, booking, ...(cb ? { after: calendarAfter(cb) } : {}) };
    }, { quiet });
  };

  app.post(`${P}/cancel`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'cancel', parseCancel(await readJson(c)), 'cancel_open');
  });
  app.get(`${P}/cancel/state`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'cancel/state', parseCancelState(queryOf(c)), 'cancel_state', true);
  });
  app.get(`${P}/cancel/report`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'cancel/report', parseCancelReport(queryOf(c)), 'cancel_report', true);
  });
  app.post(`${P}/cancel/:id/revert`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'cancel/revert', parseRevert(c.req.param('id'), await readJson(c)), 'cancel_revert');
  });
  for (const action of ['approve', 'reject', 'withdraw'] as const) {
    app.post(`${P}/requests/:id/${action}`, async (c) => {
      if (!authed(c)) return c.json(UNAUTHORIZED, 401);
      return call(c, `requests/${action}`, parseDecision(action, c.req.param('id'), await readJson(c)), 'request_decide');
    });
  }
  app.get(`${P}/requests`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'requests', parseRequestsQuery(queryOf(c)), 'requests_list', true);
  });
  app.post(`${P}/change-request`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'change-request', parseChangeRequest(await readJson(c)), 'change_open');
  });
}

/** SPEC-FIN §6, PARCA-F3 §5.2 — çakışma engeli uçları (yalnız FIN_CONFLICT=on). Rol kuralı DB'de (fin.conflict_*). */
function registerConflictRoutes(app: Hono, opts: FinRouteOptions): void {
  const P = FIN_PREFIX;
  const call = (c: Context, endpoint: string, parsed: Parsed, sqlFn: string, quiet = false) => {
    if (!parsed.ok) return badRequest(c, parsed.field);
    return run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify(parsed.value)]);
      return { body: rows[0]?.r ?? null };
    }, { quiet });
  };
  const authed = (c: Context) => { const a = requireAuth(c); return !!a && !!a.userId; };

  app.post(`${P}/conflict/check`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'conflict/check', parseCheck(await readJson(c)), 'conflict_check', true);
  });
  app.post(`${P}/conflict/override`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'conflict/override', parseOverride(await readJson(c)), 'conflict_grant_override');
  });
  app.get(`${P}/conflict/settings`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return run(c, 'conflict/settings', opts, async (tx) => {
      const rows = await tx`SELECT fin.conflict_settings() AS r`;
      return { body: rows[0]?.r ?? null };
    }, { quiet: true });
  });
  app.post(`${P}/conflict/settings`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'conflict/settings', parseSetting(await readJson(c)), 'conflict_set_setting');
  });
  app.get(`${P}/conflicts`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'conflicts', parseConflictsQuery(queryOf(c)), 'conflicts_list', true);
  });
  app.post(`${P}/conflicts/:id/resolve`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'conflicts/resolve', parseResolve(c.req.param('id'), await readJson(c)), 'conflict_resolve');
  });
}
