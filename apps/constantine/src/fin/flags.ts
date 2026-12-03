/**
 * SPEC-FIN §2.2 — finans dilimlerinin .env bayrakları. Yan etkisiz (yalnız çağrılınca log yazar).
 *   tanımsız ya da tam `off` → kapalı;  tam `on` → açık;
 *   başka her değer (boş dize, `ON`, `1` dahil) → throw: süreç başlamaz (owner/flag.ts kalıbı).
 * Bağımlılığı kapalı olan dilim kapalı sayılır ve tek satır console.error yazılır; süreç durmaz.
 * Tanınmayan FIN_* anahtarı → console.warn, yok sayılır.
 * Bağımlılık grafiği yalnız burada. F1: FIN_LEDGER; F3: FIN_CONFLICT; F6: FIN_PARTNERSHIP (ikisinin de bağımlılığı yok,
 * spec §2.2); F4: FIN_CANCEL (FIN_LEDGER ister); F5: FIN_FX (FIN_LEDGER'a bağlı); F7: FIN_KASA (FIN_LEDGER + FIN_FX;
 * FIN_FX'ten SONRA: çözücü öncekileri okur); F8: FIN_CUTOVER_DATE (tarih türlü: tanımsız/`off` → kapalı, YYYY-AA-GG gerçek
 * takvim günü → açık, başka her değer → throw; FIN_KASA + FIN_PARTNERSHIP + FIN_CANCEL ister; FIN_PARTNERSHIP'ten SONRA).
 * Sonraki dilimler kendi satırını (ve FinFlags alanını) ekler.
 */

export interface FinFlags {
  ledger: boolean;
  /** F3 çakışma engeli (FIN_CONFLICT): fin/conflict* uçları, acente onayında talep GUC'u, Google içe aktarma işareti. */
  conflict: boolean;
  /** F4 (PARCA-F4 §5.1): iptal / iade / onay akışı (fin/cancel*, fin/requests*, fin/change-request). FIN_LEDGER ister. */
  cancel: boolean;
  /** F6 (PARCA-F6 §4.1): tekne bazlı ortaklık tablosu, hesaplaşma uçları tekne parametresiyle. */
  partnership: boolean;
  /** F5 döviz (PARCA-F5 §5.1; FIN_LEDGER'a bağlı): fin/fx*, fin/currencies, fin/settings, fin/escrow*, collect/quote; TCMB cron işi. */
  fx: boolean;
  /** F7 kasa (PARCA-F7 §5.1; FIN_LEDGER + FIN_FX): fin/balances, fin/accounts, fin/handover, fin/count, fin/adjust,
   *  fin/transfer, fin/exchange, fin/kasa/*, fin/expense/*, fin/merkez/*. */
  kasa: boolean;
  /** F8 geçiş günü (PARCA-F8 §5.1; FIN_KASA + FIN_PARTNERSHIP + FIN_CANCEL): açıksa 'YYYY-AA-GG', değilse null. */
  cutover: string | null;
  /** En az bir dilim açık: /functions/v1/fin/* rotaları ve FN_RULES['fin'] yalnız bu durumda kaydedilir. */
  any: boolean;
}

export interface FinSliceDef {
  /** .env anahtarı, ör. FIN_LEDGER */
  env: string;
  /** Sonuçtaki alan adı, ör. ledger */
  slice: string;
  /** Açık olması gereken diğer anahtarlar (env adlarıyla) */
  deps: readonly string[];
  /** F8: 'date' → değer on|off değil, YYYY-AA-GG tarihi (ya da tanımsız / `off`). */
  type?: 'date';
}

/** SPEC-FIN §2.2 tablosu; sıra bağımlılık sırasıdır (bağımlılık her zaman önce gelir). */
export const FIN_SLICES: readonly FinSliceDef[] = [
  { env: 'FIN_LEDGER', slice: 'ledger', deps: [] },
  { env: 'FIN_CONFLICT', slice: 'conflict', deps: [] },
  { env: 'FIN_CANCEL', slice: 'cancel', deps: ['FIN_LEDGER'] },
  { env: 'FIN_FX', slice: 'fx', deps: ['FIN_LEDGER'] },
  { env: 'FIN_KASA', slice: 'kasa', deps: ['FIN_LEDGER', 'FIN_FX'] },
  { env: 'FIN_PARTNERSHIP', slice: 'partnership', deps: [] },
  { env: 'FIN_CUTOVER_DATE', slice: 'cutover', deps: ['FIN_KASA', 'FIN_PARTNERSHIP', 'FIN_CANCEL'], type: 'date' },
];

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Tarih türlü dilimin ham değeri: tanımsız / `off` → null; gerçek takvim günü YYYY-AA-GG → dize; başka her şey → throw. */
export function parseFinDate(name: string, v: string | undefined): string | null {
  if (v === undefined || v === 'off') return null;
  if (YMD_RE.test(v)) {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    const back = `${String(t.getUTCFullYear()).padStart(4, '0')}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
    if (back === v) return v;
  }
  throw new Error(`[fin] ${name} YYYY-AA-GG olmalı`);
}

type Env = Record<string, string | undefined>;
type Log = Pick<Console, 'warn' | 'error'>;

/**
 * Grafiğe göre çözülmüş dilim durumları (env adı → açık mı). Test ve sonraki dilimler için dışa açık;
 * uygulama parseFinFlags kullanır.
 */
export function resolveFinSlices(env: Env, graph: readonly FinSliceDef[] = FIN_SLICES, log: Log | null = console): Record<string, boolean> {
  const known = new Set(graph.map((d) => d.env));
  if (log) {
    for (const k of Object.keys(env).sort()) {
      if (k.startsWith('FIN_') && !known.has(k)) log.warn(`[fin] bilinmeyen anahtar ${k}`);
    }
  }
  const raw: Record<string, boolean> = {};
  for (const d of graph) {
    const v = env[d.env];
    if (d.type === 'date') raw[d.env] = parseFinDate(d.env, v) !== null;
    else if (v === undefined || v === 'off') raw[d.env] = false;
    else if (v === 'on') raw[d.env] = true;
    else throw new Error(`[fin] ${d.env} yalnız on|off olabilir`);
  }
  const out: Record<string, boolean> = {};
  for (const d of graph) {
    if (!raw[d.env]) { out[d.env] = false; continue; }
    const missing = d.deps.filter((dep) => !out[dep]);
    if (missing.length > 0) {
      out[d.env] = false;
      if (log) log.error(`[fin] ${d.env}=on ama ${missing.join(', ')} kapalı → ${d.env} kapalı sayıldı`);
    } else {
      out[d.env] = true;
    }
  }
  return out;
}

export function parseFinFlags(env: Env = process.env, log: Log | null = console): FinFlags {
  const s = resolveFinSlices(env, FIN_SLICES, log);
  const ledger = s.FIN_LEDGER === true;
  const conflict = s.FIN_CONFLICT === true;
  const cancel = s.FIN_CANCEL === true;
  const partnership = s.FIN_PARTNERSHIP === true;
  const fx = s.FIN_FX === true;
  const kasa = s.FIN_KASA === true;
  const cutover = s.FIN_CUTOVER_DATE === true ? parseFinDate('FIN_CUTOVER_DATE', env.FIN_CUTOVER_DATE) : null;
  return {
    ledger, conflict, cancel, partnership, fx, kasa, cutover,
    any: ledger || conflict || cancel || partnership || fx || kasa || cutover !== null,
  };
}

/** En az bir dilim açık mı (FN_RULES ve rota kaydı için). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finAny(env: Env = process.env): boolean {
  return parseFinFlags(env, null).any;
}

/** F3 açık mı (google-calendar.ts içe aktarma işareti için). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finConflictOn(env: Env = process.env): boolean {
  return parseFinFlags(env, null).conflict;
}

/** FIN_PARTNERSHIP açık mı (fn-authz ve hesaplaşma rota seçimi için). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finPartnership(env: Env = process.env): boolean {
  return parseFinFlags(env, null).partnership;
}

/** FIN_CANCEL açık mı (bağımlılığı çözülmüş; hesaplaşma iadesiz kapora okuması için). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finCancelOn(env: Env = process.env): boolean {
  return parseFinFlags(env, null).cancel;
}

/** FIN_FX açık mı (bağımlılık FIN_LEDGER dahil). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finFx(env: Env = process.env): boolean {
  return parseFinFlags(env, null).fx;
}

/** FIN_KASA açık mı (bağımlılıklar FIN_LEDGER + FIN_FX dahil; daily-digest Merkez süzgeci). Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finKasaOn(env: Env = process.env): boolean {
  return parseFinFlags(env, null).kasa;
}

/** F8 geçiş günü (bağımlılıkları çözülmüş): 'YYYY-AA-GG' ya da null. Log yazmaz; ayrıştırma hatası yine throw eder. */
export function finCutover(env: Env = process.env): string | null {
  return parseFinFlags(env, null).cutover;
}
