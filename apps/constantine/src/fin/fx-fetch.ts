/**
 * PARCA-F5 §5.3 — TCMB kur çekimi. Yalnız FIN_FX=on iken cron-scheduler (10:00 ve 15:45 İstanbul, açılışta yetişme çekimi)
 * ve yöneticinin "Şimdi çek" ucu (fin/fx/refresh) çağırır.
 *
 * Dışarı kimlik gitmez: istek yalnız `Accept` ve genel `User-Agent: Mozilla/5.0` başlığıyla; çerez, yetki başlığı,
 * uygulama/sunucu adı, sorgu parametresi yok. Başka hosta yönlendirme → `redirect`. Hata → son kur kalır, fin.fx_fetch_log'a
 * uyarı satırı (fin.fx_ingest {ok:false}). Log satırlarında kişisel veri yok (yalnız bülten tarihi, sayılar, hata kodu).
 */
import { parseTcmbXml, TCMB_MAX_BYTES } from './fx-parse.js';

export const TCMB_URL = 'https://www.tcmb.gov.tr/kurlar/today.xml';
export const TCMB_HOST = 'www.tcmb.gov.tr';
export const TCMB_TIMEOUT_MS = 15_000;

export type FxTrigger = 'cron' | 'startup' | 'manual';
type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect?: 'follow' }) => Promise<{
  ok: boolean; status: number; url: string; text: () => Promise<string>;
}>;

/** SQL çalıştırıcı: `fin.fx_ingest($1::text::jsonb)` sonucunu döner (cron: süreç bağlantısı; uç: istek bağlamı). */
export type IngestRunner = (payload: Record<string, unknown>) => Promise<Record<string, unknown> | null>;

export interface FxFetchOut {
  ok: boolean;
  error_code?: string;
  http_status?: number;
  bulletin_date?: string;
  inserted?: number;
  changed?: number;
}

function errCode(e: unknown): string {
  const name = (e as { name?: unknown })?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return 'network';
}

/** Ağdan çek + ayrıştır; DB'ye yazmaz. */
export async function fetchTcmb(fetchImpl: FetchLike = fetch as unknown as FetchLike):
  Promise<{ ok: true; http_status: number; bulletin_date: string; bulletin_no: string; rows: unknown[] } | { ok: false; error_code: string; http_status?: number }> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(TCMB_URL, {
      headers: { Accept: 'application/xml', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(TCMB_TIMEOUT_MS),
      redirect: 'follow',
    });
  } catch (e) {
    return { ok: false, error_code: errCode(e) };
  }
  let host = '';
  try { host = new URL(res.url || TCMB_URL).host; } catch { host = ''; }
  if (host !== TCMB_HOST) return { ok: false, error_code: 'redirect', http_status: res.status };
  if (!res.ok) return { ok: false, error_code: `http_${Math.trunc(res.status) || 0}`.slice(0, 40), http_status: res.status };
  let body: string;
  try {
    body = await res.text();
  } catch (e) {
    return { ok: false, error_code: errCode(e), http_status: res.status };
  }
  if (Buffer.byteLength(body, 'utf8') > TCMB_MAX_BYTES) return { ok: false, error_code: 'parse', http_status: res.status };
  const p = parseTcmbXml(body);
  if (!p.ok) return { ok: false, error_code: p.error === 'parse' ? 'parse' : `parse_${p.error}`, http_status: res.status };
  return { ok: true, http_status: res.status, bulletin_date: p.bulletinDate, bulletin_no: p.bulletinNo, rows: p.rows };
}

/** Çek + fin.fx_ingest. Hata da bir günlük satırıdır (uyarı). Asla throw etmez (cron güvenli). */
export async function runFxFetch(ingest: IngestRunner, opts: { trigger: FxTrigger; fetchImpl?: FetchLike }): Promise<FxFetchOut> {
  const f = await fetchTcmb(opts.fetchImpl);
  const payload: Record<string, unknown> = f.ok
    ? { ok: true, trigger: opts.trigger, http_status: f.http_status, bulletin_date: f.bulletin_date, bulletin_no: f.bulletin_no, rows: f.rows }
    : { ok: false, trigger: opts.trigger, ...(f.http_status !== undefined ? { http_status: f.http_status } : {}), error_code: f.error_code };
  try {
    const r = (await ingest(payload)) ?? {};
    if (f.ok) {
      const ins = Number(r.inserted ?? 0); const chg = Number(r.changed ?? 0);
      console.log(`[fin] fx fetch ok trigger=${opts.trigger} bulletin=${f.bulletin_date} inserted=${ins} changed=${chg}`);
      return { ok: true, http_status: f.http_status, bulletin_date: f.bulletin_date, inserted: ins, changed: chg };
    }
    console.error(`[fin] fx fetch error trigger=${opts.trigger} code=${f.error_code}`);
    return { ok: false, error_code: f.error_code, ...(f.http_status !== undefined ? { http_status: f.http_status } : {}) };
  } catch (e) {
    const code = String((e as { code?: unknown })?.code ?? 'unknown').slice(0, 5);
    console.error(`[fin] fx fetch db_error trigger=${opts.trigger} code=${/^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'}`);
    return { ok: false, error_code: 'db_error' };
  }
}
