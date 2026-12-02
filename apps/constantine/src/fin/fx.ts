/**
 * SPEC-FIN §8 (F5), PARCA-F5 §5.5 — döviz uçları. Yalnız FIN_FX=on (ve dolayısıyla FIN_LEDGER=on) iken kaydedilir
 * (routes.ts, defter dalının içinde). Kapalıyken hiçbiri yok (404 function_not_found).
 *
 *   GET  fin/fx?currency&date&channel&direction  kur önerisi (fin.fx_quote; değerleme = döviz alışı, marj yok)
 *   GET  fin/fx/latest                            son bülten, eklenebilir para birimleri, sağlık (+ son 10 deneme yöneticiye)
 *   POST fin/fx/refresh                           yönetici "Şimdi çek" (son deneme < 2 dk → 429 too_soon)
 *   POST fin/collect/quote                        tahsilat önizlemesi (fin.collect_quote; yazmaz)
 *   GET/POST fin/currencies                       para birimleri (ekleme/aktiflik yalnız yönetici)
 *   GET/POST fin/settings                         marj ve kart farkı oranları (değiştirme yalnız yönetici; S3)
 *   GET  fin/escrow[?boat_id&holder_id]           bahşiş emanetleri (görünürlük DB'de)
 *   POST fin/escrow/payout                        "bahşiş dağıtıldı"
 *
 * Hepsi Bearer ister (yoksa 401); rol kuralları DB'de (fin.*). Girdi ayrıştırıcıları saf (birim testli). TS para çevirmez ve
 * kur hesaplamaz. Log satırlarında kişisel veri yok.
 */
import type { Context, Hono } from 'hono';
import { withRequestContext } from '../db.js';
import { requireAuth } from '../middleware.js';
import { fnGateBypassesJwt } from '../fn-authz.js';
import { UUID_RE } from '../owner/flag.js';
import { amountString, isIsoDate, CURRENCY_RE, parseCollectFx, type Parsed } from './ledger.js';
import { pctString, type FinRouteKit } from './partnership.js';
import { fetchTcmb } from './fx-fetch.js';
import { mapFinDbError } from './errors.js';
import type { FinRouteOptions } from './routes.js';

const UNAUTHORIZED = { error: 'unauthorized' } as const;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
function isObj(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === 'object' && !Array.isArray(b);
}

/** GET fin/fx: currency (zorunlu), date? (YYYY-MM-DD), channel cash|bank (varsayılan bank), direction in|out|value (varsayılan value). */
export function parseFxQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  if (!q.currency || !CURRENCY_RE.test(q.currency)) return { ok: false, field: 'currency' };
  value.currency = q.currency;
  if (q.date !== undefined && q.date !== '') {
    if (!isIsoDate(q.date)) return { ok: false, field: 'date' };
    value.date = q.date;
  }
  const ch = q.channel === undefined || q.channel === '' ? 'bank' : q.channel;
  if (ch !== 'cash' && ch !== 'bank') return { ok: false, field: 'channel' };
  value.channel = ch;
  const dir = q.direction === undefined || q.direction === '' ? 'value' : q.direction;
  if (dir !== 'in' && dir !== 'out' && dir !== 'value') return { ok: false, field: 'direction' };
  value.direction = dir;
  return { ok: true, value };
}

/** POST fin/currencies: {code, active?} */
export function parseCurrencySet(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (typeof b.code !== 'string' || !CURRENCY_RE.test(b.code)) return { ok: false, field: 'code' };
  if (b.active !== undefined && b.active !== null && typeof b.active !== 'boolean') return { ok: false, field: 'active' };
  return { ok: true, value: { code: b.code, ...(typeof b.active === 'boolean' ? { active: b.active } : {}) } };
}

const SETTING_PCT_KEYS = ['fx_margin_pct', 'card_fee_individual_pct', 'card_fee_corporate_pct'] as const;

/** POST fin/settings: dört anahtardan en az biri. Yüzdeler en çok 2 ondalık dize; aralık DB'de (marj 0–10, kart 0–30). */
export function parseSettingsSet(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  const value: Record<string, unknown> = {};
  for (const k of Object.keys(b)) {
    if (!(SETTING_PCT_KEYS as readonly string[]).includes(k) && k !== 'card_fee_individual_channels') return { ok: false, field: k };
  }
  for (const k of SETTING_PCT_KEYS) {
    if (b[k] === undefined) continue;
    const s = pctString(b[k]);
    if (s === null) return { ok: false, field: k };
    value[k] = s;
  }
  if (b.card_fee_individual_channels !== undefined) {
    const a = b.card_fee_individual_channels;
    if (!Array.isArray(a) || a.length > 50 || !a.every(isUuid)) return { ok: false, field: 'card_fee_individual_channels' };
    value.card_fee_individual_channels = Array.from(new Set(a.map((x) => x.toLowerCase())));
  }
  if (Object.keys(value).length === 0) return { ok: false, field: 'body' };
  return { ok: true, value };
}

/** GET fin/escrow: boat_id?, holder_id? */
export function parseEscrowQuery(q: Record<string, string | undefined>): Parsed {
  const value: Record<string, unknown> = {};
  for (const k of ['boat_id', 'holder_id'] as const) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    if (!isUuid(v)) return { ok: false, field: k };
    value[k] = v.toLowerCase();
  }
  return { ok: true, value };
}

/** POST fin/escrow/payout: {boat_id, holder_id, currency, amount, note (3–500), client_key, date?} */
export function parseEscrowPayout(b: unknown): Parsed {
  if (!isObj(b)) return { ok: false, field: 'body' };
  if (!isUuid(b.boat_id)) return { ok: false, field: 'boat_id' };
  if (!isUuid(b.holder_id)) return { ok: false, field: 'holder_id' };
  if (typeof b.currency !== 'string' || !CURRENCY_RE.test(b.currency)) return { ok: false, field: 'currency' };
  const amount = amountString(b.amount);
  if (!amount) return { ok: false, field: 'amount' };
  if (typeof b.note !== 'string' || b.note.trim().length < 3 || b.note.length > 500) return { ok: false, field: 'note' };
  if (!isUuid(b.client_key)) return { ok: false, field: 'client_key' };
  if (b.date !== undefined && b.date !== null && !isIsoDate(b.date)) return { ok: false, field: 'date' };
  const value: Record<string, unknown> = {
    boat_id: b.boat_id.toLowerCase(), holder_id: b.holder_id.toLowerCase(), currency: b.currency, amount,
    note: b.note.trim(), client_key: b.client_key.toLowerCase(),
  };
  if (b.date) value.business_date = b.date;
  return { ok: true, value };
}

/** "Şimdi çek" alt sınırı: son deneme bu süreden yeniyse 429. */
export const FX_REFRESH_MIN_MS = 2 * 60_000;

export function registerFxRoutes(app: Hono, opts: FinRouteOptions, kit: FinRouteKit): void {
  const P = '/functions/v1/fin';
  const { run, readJson, queryOf, badRequest } = kit;
  const authed = (c: Context) => { const a = requireAuth(c); return !!a && !!a.userId; };
  const call = (c: Context, endpoint: string, parsed: Parsed, sqlFn: string, quiet = false) => {
    if (!parsed.ok) return badRequest(c, parsed.field);
    return run(c, endpoint, opts, async (tx) => {
      const rows = await tx.unsafe(`SELECT fin.${sqlFn}($1::text::jsonb) AS r`, [JSON.stringify(parsed.value)]);
      const r = (rows[0]?.r ?? null) as Record<string, unknown> | null;
      const booking = typeof parsed.value.booking_id === 'string' ? parsed.value.booking_id : undefined;
      return { body: r, ...(booking ? { booking } : {}) };
    }, { quiet });
  };
  const call0 = (c: Context, endpoint: string, sqlFn: string) => run(c, endpoint, opts, async (tx) => {
    const rows = await tx.unsafe(`SELECT fin.${sqlFn}() AS r`);
    return { body: rows[0]?.r ?? null };
  }, { quiet: true });

  app.get(`${P}/fx`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'fx', parseFxQuery(queryOf(c)), 'fx_quote', true);
  });
  app.get(`${P}/fx/latest`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call0(c, 'fx/latest', 'fx_latest');
  });
  app.post(`${P}/fx/refresh`, async (c) => {
    const auth = requireAuth(c);
    if (!auth || !auth.userId) return c.json(UNAUTHORIZED, 401);
    if (!(auth.role === 'super_admin' || fnGateBypassesJwt(c))) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
    // Ön kontrol (istek bağlamında): son deneme 2 dakikadan yeniyse çekme (TCMB'yi yorma). Çekim DB işlemi DIŞINDA.
    try {
      const rows = await withRequestContext({ userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw }, (tx: any) => tx`
        SELECT public.app_is_admin() AS admin,
               EXISTS (SELECT 1 FROM fin.fx_fetch_log g WHERE g.attempted_at > now() - make_interval(secs => ${FX_REFRESH_MIN_MS / 1000})) AS recent`);
      const s = ((rows as any[])[0] ?? {}) as { admin?: boolean; recent?: boolean };
      if (s.admin !== true) return c.json({ error: 'forbidden', code: 'forbidden' }, 403);
      if (s.recent === true) {
        console.warn('[fin] fx/refresh reject code=too_soon status=429');
        return c.json({ error: 'too_many_requests', code: 'too_soon' }, 429);
      }
    } catch (e) {
      const m = mapFinDbError(e);
      return c.json(m.body, m.status);
    }
    const f = await fetchTcmb();
    const payload: Record<string, unknown> = f.ok
      ? { ok: true, trigger: 'manual', http_status: f.http_status, bulletin_date: f.bulletin_date, bulletin_no: f.bulletin_no, rows: f.rows }
      : { ok: false, trigger: 'manual', ...(f.http_status !== undefined ? { http_status: f.http_status } : {}), error_code: f.error_code };
    if (!f.ok) console.error(`[fin] fx fetch error trigger=manual code=${f.error_code}`);
    return run(c, 'fx/refresh', opts, async (tx) => {
      const rows = await tx.unsafe('SELECT fin.fx_ingest($1::text::jsonb) AS r', [JSON.stringify(payload)]);
      const r = (rows[0]?.r ?? {}) as Record<string, unknown>;
      if (f.ok) console.log(`[fin] fx fetch ok trigger=manual bulletin=${f.bulletin_date} inserted=${Number(r.inserted ?? 0)} changed=${Number(r.changed ?? 0)}`);
      return { body: f.ok ? { ok: true, bulletin_date: f.bulletin_date, inserted: r.inserted ?? 0, changed: r.changed ?? 0 }
        : { ok: false, error_code: f.error_code } };
    }, { quiet: true });
  });

  app.post(`${P}/collect/quote`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'collect/quote', parseCollectFx(await readJson(c), { quote: true }), 'collect_quote', true);
  });

  app.get(`${P}/currencies`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call0(c, 'currencies', 'currencies');
  });
  app.post(`${P}/currencies`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'currencies', parseCurrencySet(await readJson(c)), 'currency_set');
  });

  app.get(`${P}/settings`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call0(c, 'settings', 'settings');
  });
  app.post(`${P}/settings`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'settings', parseSettingsSet(await readJson(c)), 'settings_set');
  });

  app.get(`${P}/escrow`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'escrow', parseEscrowQuery(queryOf(c)), 'escrow', true);
  });
  app.post(`${P}/escrow/payout`, async (c) => {
    if (!authed(c)) return c.json(UNAUTHORIZED, 401);
    return call(c, 'escrow/payout', parseEscrowPayout(await readJson(c)), 'tip_payout');
  });
}
