/**
 * PARCA-F5 §5.2, §5.3, §5.5, §5.6, §8.1 — saf birimler (DB ve ağ yok):
 *   TCMB ayrıştırıcı (örnek dosya + bozuk girdiler); çekim (sahte fetch: URL, başlıklar, hata kodları, log satırları);
 *   cron (sahte node-cron: kapalıyken bugünkü 11 iş ve log satırları birebir; açıkken +2 iş İstanbul saatiyle, açılış zamanlayıcısı);
 *   parseCollectFx, parseMovementsQuery(q, KINDS_FX), fx.ts ayrıştırıcıları, mapFinDbError yeni kodlar, movementsCsv F5.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const cronMock = vi.hoisted(() => ({ schedules: [] as Array<{ expr: string; opts: any; stopped: boolean }> }));
vi.mock('node-cron', () => ({
  default: {
    schedule: (expr: string, _fn: () => void, opts: any) => {
      const t = { expr, opts, stopped: false };
      cronMock.schedules.push(t);
      return { stop: () => { t.stopped = true; } };
    },
  },
}));

const { parseTcmbXml, istanbulToday } = await import('../fin/fx-parse.js');
const { fetchTcmb, runFxFetch, TCMB_URL } = await import('../fin/fx-fetch.js');
const { startCronScheduler, stopCronScheduler, FX_STARTUP_DELAY_MS } = await import('../cron-scheduler.js');
const { parseCollectFx, parseMovementsQuery, KINDS_FX } = await import('../fin/ledger.js');
const { parseFxQuery, parseCurrencySet, parseSettingsSet, parseEscrowQuery, parseEscrowPayout } = await import('../fin/fx.js');
const { mapFinDbError } = await import('../fin/errors.js');
const { movementsCsv, KIND_LABEL } = await import('../fin/csv.js');

const XML = fs.readFileSync(path.join(__dirname, 'fixtures', 'tcmb', 'today-2026-12-02.xml'), 'utf8');
const B = '11111111-1111-4111-8111-111111111111';
const K = '22222222-2222-4222-8222-222222222222';

describe('TCMB ayrıştırıcı', () => {
  it('örnek dosya: 2026-12-02, 2026/227, 22 satır; EUR, JPY Unit=100, RON efektif boş, XDR satış boş; kurlar dize', () => {
    const p = parseTcmbXml(XML, '2026-12-03');
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.bulletinDate).toBe('2026-12-02');
    expect(p.bulletinNo).toBe('2026/227');
    expect(p.rows).toHaveLength(22);
    const by = Object.fromEntries(p.rows.map((r) => [r.code, r]));
    expect(by.EUR).toEqual({ code: 'EUR', unit: 1, forex_buy: '55.1439', forex_sell: '55.2432', banknote_buy: '55.1053', banknote_sell: '55.3261',
      name_tr: 'EURO', name_en: 'EURO' });
    expect(by.JPY).toMatchObject({ unit: 100, forex_buy: '31.4298' });
    expect(by.RON).toMatchObject({ banknote_buy: null, banknote_sell: null, forex_buy: '10.2713' });
    expect(by.XDR).toMatchObject({ forex_sell: null, banknote_buy: null, forex_buy: '67.9868', name_tr: 'ÖZEL ÇEKME HAKKI (SDR)' });
  });

  it('bozuk girdiler → hata kodu', () => {
    expect(parseTcmbXml(XML.replace('<ForexBuying>55.1439', '<ForexBuying>55,1439'), '2026-12-03')).toEqual({ ok: false, error: 'parse' });
    expect(parseTcmbXml(XML.replace('Tarih="02.12.2026"', 'Tarihx="02.12.2026"'), '2026-12-03')).toEqual({ ok: false, error: 'date' });
    expect(parseTcmbXml(XML.replace('Tarih="02.12.2026"', 'Tarih="31.02.2026"'), '2026-12-03')).toEqual({ ok: false, error: 'date' });
    expect(parseTcmbXml(XML, '2026-12-01')).toEqual({ ok: false, error: 'date' });          // gelecek tarih
    expect(parseTcmbXml('<!DOCTYPE html><html><body>bakım</body></html>', '2026-12-03')).toEqual({ ok: false, error: 'parse' });
    expect(parseTcmbXml('   ', '2026-12-03')).toEqual({ ok: false, error: 'empty' });
    expect(parseTcmbXml(XML + ' '.repeat(1 << 20), '2026-12-03')).toEqual({ ok: false, error: 'parse' });
    expect(parseTcmbXml('<Tarih_Date Tarih="02.12.2026" Bulten_No="2026/227"></Tarih_Date>', '2026-12-03')).toEqual({ ok: false, error: 'empty' });
    expect(parseTcmbXml(XML.replace('<Unit>100</Unit>', '<Unit>0</Unit>'), '2026-12-03')).toEqual({ ok: false, error: 'parse' });
    expect(istanbulToday(new Date('2026-12-02T21:30:00Z'))).toBe('2026-12-03');
  });
});

describe('TCMB çekimi (sahte fetch)', () => {
  let logs: string[] = [];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.join(' ')); });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const res = (body: string, status = 200, url = TCMB_URL) => ({ ok: status >= 200 && status < 300, status, url, text: async () => body });

  it('URL birebir; yalnız Accept + User-Agent (çerez/yetki yok); signal; başarı → fx_ingest yükü ve log', async () => {
    const f = vi.fn(async () => res(XML));
    const ing = vi.fn(async () => ({ ok: true, inserted: 22, changed: 0 }));
    const out = await runFxFetch(ing, { trigger: 'cron', fetchImpl: f as any });
    expect(out).toEqual({ ok: true, http_status: 200, bulletin_date: '2026-12-02', inserted: 22, changed: 0 });
    const [url, init] = (f.mock.calls[0] as any[]) as [string, any];
    expect(url).toBe('https://www.tcmb.gov.tr/kurlar/today.xml');
    expect(Object.keys(init.headers).sort()).toEqual(['Accept', 'User-Agent']);
    expect(init.headers['User-Agent']).toBe('Mozilla/5.0');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const payload = (ing.mock.calls[0] as any[])[0];
    expect(payload).toMatchObject({ ok: true, trigger: 'cron', http_status: 200, bulletin_date: '2026-12-02', bulletin_no: '2026/227' });
    expect(payload.rows).toHaveLength(22);
    expect(logs).toEqual(['[fin] fx fetch ok trigger=cron bulletin=2026-12-02 inserted=22 changed=0']);
  });

  it('hatalar: 503 → http_503; zaman aşımı → timeout; ağ → network; başka host → redirect; ayrıştırma → parse; DB → db_error (throw etmez)', async () => {
    const ing = vi.fn(async (p: any) => ({ ok: p.ok }));
    expect(await runFxFetch(ing, { trigger: 'cron', fetchImpl: (async () => res('x', 503)) as any })).toEqual({ ok: false, error_code: 'http_503', http_status: 503 });
    const te = Object.assign(new Error('t'), { name: 'TimeoutError' });
    expect(await runFxFetch(ing, { trigger: 'cron', fetchImpl: (async () => { throw te; }) as any })).toEqual({ ok: false, error_code: 'timeout' });
    expect(await runFxFetch(ing, { trigger: 'startup', fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as any })).toEqual({ ok: false, error_code: 'network' });
    expect(await runFxFetch(ing, { trigger: 'cron', fetchImpl: (async () => res(XML, 200, 'https://evil.example/today.xml')) as any }))
      .toEqual({ ok: false, error_code: 'redirect', http_status: 200 });
    expect(await runFxFetch(ing, { trigger: 'cron', fetchImpl: (async () => res('<html>bakım</html>')) as any })).toEqual({ ok: false, error_code: 'parse', http_status: 200 });
    expect(ing.mock.calls.map((c: any[]) => c[0].error_code)).toEqual(['http_503', 'timeout', 'network', 'redirect', 'parse']);
    expect(ing.mock.calls.every((c: any[]) => c[0].ok === false)).toBe(true);
    const bad = await runFxFetch(async () => { throw Object.assign(new Error('x'), { code: '42501' }); }, { trigger: 'cron', fetchImpl: (async () => res(XML)) as any });
    expect(bad).toEqual({ ok: false, error_code: 'db_error' });
    expect(logs).toContain('[fin] fx fetch error trigger=cron code=http_503');
    expect(logs).toContain('[fin] fx fetch db_error trigger=cron code=42501');
    for (const l of logs) expect(l).not.toMatch(/@|evil|Bearer/);
    expect((await fetchTcmb((async () => res(XML)) as any)).ok).toBe(true);
  });
});

describe('cron (sahte node-cron)', () => {
  const TODAY = [
    ['0 0 * * *', 'UTC'], ['*/15 * * * *', 'UTC'], ['0 0 * * *', 'UTC'], ['0 0 * * *', 'UTC'], ['0 5 * * *', 'UTC'], ['0 6 * * 1', 'UTC'],
    ['0 6 * * *', 'UTC'], ['0 20 * * *', 'UTC'], ['0 1 * * *', 'UTC'], ['*/10 * * * *', 'UTC'], ['5-59/10 * * * *', 'UTC'],
  ];
  const LOG_LINES = [
    '[cron-scheduler] scheduled:',
    '  - warmup-tick: cron("0 0 * * *", UTC)',
    '  - recompute-scores: cron("*/15 * * * *", UTC)',
    '  - task-overdue: cron("0 0 * * *", UTC)',
    '  - recurring (tasks+expenses): cron("0 0 * * *", UTC)',
    '  - sales daily digest: cron("0 5 * * *", UTC = TR 08:00)',
    '  - weekly trend digest: cron("0 6 * * 1", UTC = TR Pazartesi 09:00, super_admin)',
    '  - ops daily digest [morning]: cron("0 6 * * *", UTC = TR 09:00)',
    '  - ops daily digest [evening]: cron("0 20 * * *", UTC = TR 23:00)',
    '  - notifications cleanup: cron("0 1 * * *", UTC = TR 04:00) — 90g okunmuş + 180g okunmamış sil',
    '  - lead_scores cleanup: cron("0 1 * * *", UTC = TR 04:00) — lead başına son 20 snapshot tut',
    '  - partner-calendar-sync: cron("*/10 * * * *", UTC) — agency_only tekneler freeBusy → boat_busy_slots',
    '  - constantine-sync: cron("5-59/10 * * * *", UTC) — sync_enabled tekneler çift-yön (Simon)',
  ];
  let logs: string[] = [];
  beforeEach(() => {
    cronMock.schedules.length = 0; logs = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('opsiyonsuz ve finFx:false → bugünkü 11 iş ve log satırları birebir; zamanlayıcı yok', () => {
    for (const o of [undefined, { finFx: false }]) {
      vi.useFakeTimers();
      cronMock.schedules.length = 0; logs = [];
      startCronScheduler(o as any);
      expect(cronMock.schedules.map((s) => [s.expr, s.opts.timezone])).toEqual(TODAY);
      expect(logs).toEqual(LOG_LINES);
      expect(vi.getTimerCount()).toBe(0);
      stopCronScheduler();
      expect(cronMock.schedules.every((s) => s.stopped)).toBe(true);
      vi.useRealTimers();
    }
  });

  it('finFx:true → +2 iş (10:00, 15:45 Europe/Istanbul), +2 log satırı, açılış zamanlayıcısı; stop hepsini durdurur', () => {
    vi.useFakeTimers();
    startCronScheduler({ finFx: true });
    expect(cronMock.schedules.map((s) => [s.expr, s.opts.timezone])).toEqual([...TODAY, ['0 10 * * *', 'Europe/Istanbul'], ['45 15 * * *', 'Europe/Istanbul']]);
    expect(logs).toEqual([...LOG_LINES, '  - fx-morning (TCMB kur): cron("0 10 * * *", Europe/Istanbul)',
      '  - fx-afternoon (TCMB kur): cron("45 15 * * *", Europe/Istanbul)']);
    expect(vi.getTimerCount()).toBe(1);
    expect(FX_STARTUP_DELAY_MS).toBe(30_000);
    stopCronScheduler();
    expect(cronMock.schedules.every((s) => s.stopped)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ayrıştırıcılar', () => {
  it('parseCollectFx: kod biçimi, bahşiş/para üstü/kart farkı/elle kur/expect; quote\'ta client_key isteğe bağlı', () => {
    const base = { booking_id: B, amount: '100', method: 'cash', client_key: K };
    expect(parseCollectFx({ ...base, currency: 'GBP' })).toEqual({ ok: true, value: { booking_id: B, amount: '100', method: 'cash', client_key: K, dup_ok: false, currency: 'GBP' } });
    expect(parseCollectFx({ ...base, currency: 'gbp' })).toEqual({ ok: false, field: 'currency' });
    expect(parseCollectFx({ ...base, tip: { amount: '10.5', currency: 'EUR' }, change: { amount: 5 } }))
      .toMatchObject({ ok: true, value: { tip: { amount: '10.5', currency: 'EUR' }, change: { amount: '5' } } });
    expect(parseCollectFx({ ...base, tip: { amount: '0' } })).toEqual({ ok: false, field: 'tip' });
    expect(parseCollectFx({ ...base, change: { amount: '1', currency: 'x' } })).toEqual({ ok: false, field: 'change' });
    expect(parseCollectFx({ ...base, card_fee: { apply: true, segment: 'individual' } })).toMatchObject({ ok: true, value: { card_fee: { apply: true, segment: 'individual' } } });
    expect(parseCollectFx({ ...base, card_fee: { apply: 'yes' } })).toEqual({ ok: false, field: 'card_fee' });
    expect(parseCollectFx({ ...base, card_fee: { apply: true, segment: 'vip' } })).toEqual({ ok: false, field: 'card_fee' });
    expect(parseCollectFx({ ...base, manual_rates: { EUR: '55.123456' } })).toMatchObject({ ok: true, value: { manual_rates: { EUR: '55.123456' } } });
    for (const m of [{ EUR: '0' }, { EUR: '55.1234567' }, { TRY: '1' }, { eur: '5' }, { A: '1', B: '1', C: '1', D: '1' }, ['x']]) {
      expect(parseCollectFx({ ...base, manual_rates: m })).toEqual({ ok: false, field: 'manual_rates' });
    }
    expect(parseCollectFx({ ...base, manual_confirm: 'true' })).toEqual({ ok: false, field: 'manual_confirm' });
    expect(parseCollectFx({ ...base, expect: { rate: 54.554247, bc_rate: '55.795632' } })).toMatchObject({ ok: true, value: { expect: { rate: '54.554247', bc_rate: '55.795632' } } });
    expect(parseCollectFx({ ...base, expect: { rate: 'x' } })).toEqual({ ok: false, field: 'expect' });
    expect(parseCollectFx({ booking_id: B, amount: '1', method: 'cash' })).toEqual({ ok: false, field: 'client_key' });
    expect(parseCollectFx({ booking_id: B, amount: '1', method: 'cash' }, { quote: true })).toEqual({ ok: true, value: { booking_id: B, amount: '1', method: 'cash', dup_ok: false } });
  });

  it('parseCollectFx: change_currency (para üstü tutarı yazılmadan önerinin para birimi) geçer; biçim denetlenir', () => {
    const base = { booking_id: B, amount: '500', method: 'cash' };
    expect(parseCollectFx({ ...base, change_currency: 'EUR' }, { quote: true }))
      .toEqual({ ok: true, value: { booking_id: B, amount: '500', method: 'cash', dup_ok: false, change_currency: 'EUR' } });
    expect(parseCollectFx({ ...base, change_currency: 'eur' }, { quote: true })).toEqual({ ok: false, field: 'change_currency' });
    expect(parseCollectFx({ ...base, change_currency: 5 }, { quote: true })).toEqual({ ok: false, field: 'change_currency' });
  });

  it('parseMovementsQuery: F1 listesi aynen; KINDS_FX ile yeni türler', () => {
    expect(parseMovementsQuery({ kind: 'tip' })).toEqual({ ok: false, field: 'kind' });
    for (const k of ['tip', 'tip_payout', 'change', 'card_fee', 'collection']) expect(parseMovementsQuery({ kind: k }, KINDS_FX)).toEqual({ ok: true, value: { kind: k } });
  });

  it('fx.ts ayrıştırıcıları', () => {
    expect(parseFxQuery({ currency: 'EUR' })).toEqual({ ok: true, value: { currency: 'EUR', channel: 'bank', direction: 'value' } });
    expect(parseFxQuery({ currency: 'EUR', date: '2026-02-30' })).toEqual({ ok: false, field: 'date' });
    expect(parseFxQuery({})).toEqual({ ok: false, field: 'currency' });
    expect(parseCurrencySet({ code: 'CHF', active: false })).toEqual({ ok: true, value: { code: 'CHF', active: false } });
    expect(parseCurrencySet({ code: 'CHF', active: 'no' })).toEqual({ ok: false, field: 'active' });
    expect(parseSettingsSet({ fx_margin_pct: 1, card_fee_corporate_pct: '5.25' })).toEqual({ ok: true, value: { fx_margin_pct: '1', card_fee_corporate_pct: '5.25' } });
    expect(parseSettingsSet({ card_fee_individual_channels: [B.toUpperCase(), B] })).toEqual({ ok: true, value: { card_fee_individual_channels: [B] } });
    expect(parseSettingsSet({ card_fee_individual_channels: ['x'] })).toEqual({ ok: false, field: 'card_fee_individual_channels' });
    expect(parseEscrowQuery({ holder_id: K })).toEqual({ ok: true, value: { holder_id: K } });
    expect(parseEscrowPayout({ boat_id: B, holder_id: K, currency: 'EUR', amount: '5', note: ' dağıtıldı ', client_key: K, date: '2026-12-01' }))
      .toEqual({ ok: true, value: { boat_id: B, holder_id: K, currency: 'EUR', amount: '5', note: 'dağıtıldı', client_key: K, business_date: '2026-12-01' } });
    expect(parseEscrowPayout({ boat_id: B, holder_id: K, currency: 'EUR', amount: '-5', note: 'abc', client_key: K })).toEqual({ ok: false, field: 'amount' });
  });

  it('mapFinDbError: yeni kodlar', () => {
    const p = (message: string, detail?: string) => mapFinDbError({ code: 'P0001', message, detail });
    expect(p('rate_unavailable', '{"needs_manual":["EUR"]}')).toEqual({ status: 422, body: { error: 'unprocessable', code: 'rate_unavailable', detail: { needs_manual: ['EUR'] } } });
    expect(p('rate_changed').status).toBe(409);
    expect(p('escrow_would_go_negative').status).toBe(409);
    for (const c of ['manual_rate_far', 'bad_manual_rate', 'bad_change', 'change_not_cash', 'card_fee_not_card', 'bad_tip', 'not_in_tcmb',
      'exponent_not_supported', 'bad_setting', 'escrow_insufficient', 'bad_note']) expect(p(c).status, c).toBe(422);
    const g = (constraint: string) => mapFinDbError({ code: '42501', constraint_name: constraint, message: 'x', routine: 'exec_stmt_raise' });
    expect(g('crm_guard_fin_manual_rate').status).toBe(403);
    expect(g('crm_guard_fin_card_fee').status).toBe(403);
    expect(g('crm_guard_fin_pair')).toMatchObject({ status: 409, body: { code: 'pair_reverse_required' } });
  });

  it('movementsCsv: F5 tür etiketleri her zaman; kur sütunları yalnız fx: true; kapalıyken başlık F1 ile aynı', () => {
    expect(KIND_LABEL).toMatchObject({ tip: 'Bahşiş (emanet)', tip_payout: 'Bahşiş dağıtıldı', change: 'Para üstü', card_fee: 'Kart farkı' });
    const rows = [{ kind: 'change', amount_minor: -245542, currency: 'TRY', rate: 1, rate_source: 'booking', exchange_rate: '54.0000', fx_diff_try_minor: 33616, fee_pct: null }];
    const off = movementsCsv(rows as any);
    const on = movementsCsv(rows as any, { fx: true });
    expect(off.split('\r\n')[0]!.split(';')).toHaveLength(21);
    expect(on.split('\r\n')[0]!.split(';')).toHaveLength(26);
    expect(off.split('\r\n')[1]).toContain('Para üstü;-2455,42;TRY');
    expect(on.split('\r\n')[1]!.endsWith(';1;Rezervasyon kuru;54,0000;336,16;')).toBe(true);
    expect(on.startsWith(off.split('\r\n')[0]!)).toBe(true);
  });
});
