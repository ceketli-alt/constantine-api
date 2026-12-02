/**
 * PARCA-F5 §8.3 (fin-fx-rates-pg) — tek çevirme noktası, TCMB bülteni yazımı, kur bekçisi, kur yönü tablosu, bayatlık matrisi.
 *   X-1 convert_minor üslü = F1 (2→2, 200 örnek); R-10 (üs 0), R-11 (üs 3); _amount_minor_exp.
 *   I-1 örnek dosya ingest (22 satır, JPY 1 birim başına), tekrar, değişmiş aynı bülten, hata yükü. I-2 bekçi.
 *   P-1 fx_pick: EUR 2 kanal × 3 yön; efektif boş (RON) → döviz kuru; TRY → 1.
 *   H-1…H-7 fx_health (uzakta rastgele bir hafta; farYear).
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, asClaim, inTx, expectGuard } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, loadFinFx, ingestBulletin, logFetch, farYear, finCall, expectErr, type FinFx,
} from './fin-pg-helpers.js';

const clearRates = () => su(['-c', 'delete from fin.fx_rate; delete from fin.fx_fetch_log;']);

describe.skipIf(!FIN_PG_ENABLED)('F5 kurlar (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let mon = '';
  const d = (n: number) => suJson<string>(`select to_json(('${mon}'::date + ${n})::text)`);
  /** İstanbul yerel saat → timestamptz metni */
  const at = (day: string, hm: string) => suJson<string>(`select to_json((('${day} ${hm}')::timestamp at time zone 'Europe/Istanbul')::text)`);
  const health = (day: string, now: string) => suJson<any>(`select fin.fx_health('${day}'::date, '${now}'::timestamptz)`);

  beforeAll(async () => {
    installFx();
    sql = await openPg(3);
    fx = await loadFinFx(sql);
    const y = farYear();
    mon = suJson<string>(`select to_json((make_date(${y}, 6, 1) + ((8 - extract(isodow from make_date(${y}, 6, 1))::int) % 7))::text)`);
    expect(suJson<number>(`select extract(isodow from '${mon}'::date)::int`)).toBe(1);
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    uninstallFx();
  }, 120_000);

  it('X-1: convert_minor(a, f, d, 2, 2) = F1 convert_minor(a, f, d) (200 örnek, iki yön); R-10, R-11; _amount_minor_exp', () => {
    expect(suJson<number>(`select count(*) from (
      select a, f, dv from (select (random() * 1e9)::bigint * (case when random() < 0.2 then -1 else 1 end) a,
                                   round((random() * 200 + 0.0001)::numeric, (1 + floor(random() * 8))::int) f,
                                   (i % 2 = 0) dv from generate_series(1, 200) i) s) x
      where fin.convert_minor(a, f, dv, 2, 2) is distinct from fin.convert_minor(a, f, dv)`)).toBe(0);
    expect(suJson<number>(`select fin.convert_minor(1500, 0.314298, false, 0, 2)`)).toBe(47145);
    expect(suJson<number>(`select fin.convert_minor(1500, 0.314298 * 0.99, false, 0, 2)`)).toBe(46673);
    expect(suJson<number>(`select fin.convert_minor(1234, 163.1911, false, 3, 2)`)).toBe(20138);
    expect(suJson<number>(`select fin._amount_minor_exp('1.234', 'amount', 3)`)).toBe(1234);
    expect(suJson<number>(`select fin._amount_minor_exp('1500', 'amount', 0)`)).toBe(1500);
    expect(su(['-c', `select fin._amount_minor_exp('1.5', 'amount', 0)`], true).stderr).toContain('bad_amount');
    expect(su(['-c', `select fin._amount_minor_exp('1.234', 'amount', 2)`], true).stderr).toContain('bad_amount');
    expect(suJson<number>(`select fin._iso_exponent('JPY')`)).toBe(0);
    expect(suJson<number>(`select fin._iso_exponent('KWD')`)).toBe(3);
    expect(suJson(`select to_json(fin._iso_exponent('XDR'))`)).toBeNull();
    expect(suJson<boolean>(`select to_json(fin._exponent_enabled(0::smallint))`)).toBe(false);
  });

  it('I-1: örnek dosya ingest; tekrar → inserted 0; aynı bülten farklı değer → changed 1, ilk değer kalır; hata yükü → günlük satırı', async () => {
    clearRates();
    const day = d(-7);
    const r1 = await ingestBulletin(sql, { date: day });
    expect(r1).toMatchObject({ ok: true, inserted: 22, changed: 0, currencies: 22 });
    expect(suJson<string>(`select to_json(forex_buy::text) from fin.fx_rate where bulletin_date = '${day}' and currency = 'JPY'`)).toBe('0.314298');
    expect(suJson<number>(`select unit from fin.fx_rate where bulletin_date = '${day}' and currency = 'JPY'`)).toBe(100);
    expect(suJson(`select to_json(banknote_buy) from fin.fx_rate where bulletin_date = '${day}' and currency = 'RON'`)).toBeNull();
    expect(suJson(`select to_json(forex_sell) from fin.fx_rate where bulletin_date = '${day}' and currency = 'XDR'`)).toBeNull();
    expect(suJson<string>(`select to_json(forex_buy::text) from fin.fx_rate where bulletin_date = '${day}' and currency = 'EUR'`)).toBe('55.1439');
    expect((await ingestBulletin(sql, { date: day })).inserted).toBe(0);
    const r3 = await ingestBulletin(sql, { date: day, override: { EUR: { forex_buy: '56.0000' } } });
    expect(r3).toMatchObject({ inserted: 0, changed: 1 });
    expect(suJson<string>(`select to_json(forex_buy::text) from fin.fx_rate where bulletin_date = '${day}' and currency = 'EUR'`)).toBe('55.1439');
    const [e] = await sql`select fin.fx_ingest(${JSON.stringify({ ok: false, trigger: 'cron', http_status: 503, error_code: 'http_503' })}::text::jsonb) as r`;
    expect(e!.r).toEqual({ ok: false, error_code: 'http_503' });
    expect(suJson<any>(`select to_json(g) from (select ok, error_code, http_status, bulletin_date from fin.fx_fetch_log order by attempted_at desc limit 1) g`))
      .toEqual({ ok: false, error_code: 'http_503', http_status: 503, bulletin_date: null });
    expect(suJson<number>(`select count(*) from fin.fx_rate`)).toBe(22);
    // istek kimliksiz bilinmeyen hata kodu temizlenir
    const [e2] = await sql`select fin.fx_ingest(${JSON.stringify({ ok: false, trigger: 'cron', error_code: 'Bad Code!' })}::text::jsonb) as r`;
    expect(e2!.r.error_code).toBe('unknown');
  });

  it('I-2: bekçi — claim\'li doğrudan INSERT crm_guard_fin_direct; UPDATE/DELETE crm_guard_fin_immutable; yönetici dışı fx_ingest reddi; postgres geçer', async () => {
    const day = d(-7);
    await inTx(sql, async (tx) => {
      expectGuard(await asClaim(tx, fx.u.sa, `insert into fin.fx_rate(bulletin_date, currency, unit, forex_buy, fetched_at) values ('${d(-30)}', 'EUR', 1, 1, now())`), 'crm_guard_fin_direct', expect);
      expectGuard(await asClaim(tx, fx.u.sa, `update fin.fx_rate set forex_buy = 1 where bulletin_date = '${day}'`), 'crm_guard_fin_immutable', expect);
      expectGuard(await asClaim(tx, fx.u.sa, `delete from fin.fx_rate where bulletin_date = '${day}'`), 'crm_guard_fin_immutable', expect);
      expectGuard(await asClaim(tx, fx.u.sa, `insert into fin.fx_fetch_log(trigger, ok, error_code) values ('cron', false, 'x')`), 'crm_guard_fin_direct', expect);
      expectGuard(await asClaim(tx, fx.u.sa, `update fin.setting set value = '3' where key = 'fx_margin_pct'`), 'crm_guard_fin_direct', expect);
      expectGuard(await asClaim(tx, fx.u.partner, `insert into fin.currency(code, name, minor_exponent) values ('CHF', 'x', 2)`), 'crm_guard_fin_direct', expect);
      expectGuard(await asClaim(tx, fx.u.captain, `select fin.fx_ingest('{"ok":false,"trigger":"manual","error_code":"x"}'::jsonb)`), 'crm_guard_fin_role', expect);
    });
    su(['-c', `update fin.fx_rate set name_en = name_en where bulletin_date = '${day}' and currency = 'EUR'`]);
    // yönetici claim'iyle elle çekim sonucu yazılır (requested_by)
    const r = await finCall(sql, fx.u.sa, 'fx_ingest', { ok: false, trigger: 'manual', error_code: 'timeout' });
    expect(r.ok, JSON.stringify((r as any).error?.message)).toBe(true);
    expect(suJson<string>(`select to_json(requested_by::text) from fin.fx_fetch_log order by attempted_at desc limit 1`)).toBe(fx.u.sa);
  });

  it('P-1: kur yönü tablosu — EUR 2 kanal × 3 yön (marj %1); efektif boş (RON) → döviz kuru; TRY → 1', () => {
    clearRates();
    const day = d(-7);
    const dd = d(0);
    return ingestBulletin(sql, { date: day }).then(() => {
      const pick = (c: string, ch: string, side: string) => suJson<any>(`select fin.fx_pick('${dd}', '${c}', '${ch}', '${side}', 1)`);
      const row = (c: string, ch: string, side: string) => { const p = pick(c, ch, side); return p && [String(p.rate), String(p.base), p.source, p.margin_pct]; };
      expect(row('EUR', 'cash', 'in')).toEqual(['54.554247', '55.1053', 'tcmb_cash_buy', 1]);
      expect(row('EUR', 'cash', 'out')).toEqual(['55.879361', '55.3261', 'tcmb_cash_sell', 1]);
      expect(row('EUR', 'cash', 'value')).toEqual(['55.1053', '55.1053', 'tcmb_cash_buy', 0]);
      expect(row('EUR', 'bank', 'in')).toEqual(['54.592461', '55.1439', 'tcmb_fx_buy', 1]);
      expect(row('EUR', 'bank', 'out')).toEqual(['55.795632', '55.2432', 'tcmb_fx_sell', 1]);
      expect(row('EUR', 'bank', 'value')).toEqual(['55.1439', '55.1439', 'tcmb_fx_buy', 0]);
      expect(row('RON', 'cash', 'in')).toEqual(['10.168587', '10.2713', 'tcmb_fx_buy', 1]);
      expect(row('RON', 'cash', 'out')).toEqual(['10.509757', '10.4057', 'tcmb_fx_sell', 1]);
      expect(row('XDR', 'bank', 'out')).toBeNull();
      expect(pick('TRY', 'cash', 'in')).toMatchObject({ rate: 1, source: 'booking' });
      // bülten tarihi < gün: aynı gün bülteni kullanılmaz
      expect(pick('EUR', 'cash', 'in').bulletin_date).toBe(day);
      expect(suJson(`select to_json(fin.fx_pick('${day}', 'EUR', 'cash', 'in', 1))`)).toBeNull();
      expect(suJson<string>(`select to_json(fin.fx_value_rate('EUR', '${dd}')::text)`)).toBe('55.1439');
    });
  });

  it('H-1/H-2: Salı + Pazartesi bülteni; Cumartesi/Pazar/Pazartesi + Cuma bülteni → uyarı yok', async () => {
    clearRates();
    await ingestBulletin(sql, { date: d(0), only: ['EUR'] });     // Pazartesi
    expect(health(d(1), at(d(1), '09:00'))).toMatchObject({ bulletin_date: d(0), expected_bulletin: d(0), stale: false, holiday: false, warning: false });
    clearRates();
    await ingestBulletin(sql, { date: d(4), only: ['EUR'] });     // Cuma
    for (const n of [5, 6, 7]) {
      expect(health(d(n), at(d(n), '12:00'))).toMatchObject({ bulletin_date: d(4), expected_bulletin: d(4), stale: false, warning: false });
    }
  });

  it('H-3: Çarşamba, son bülten Pazartesi; Salı 15:45 sonrası başarılı çekim Pazartesi bültenini döndürmüş → tatil, uyarı yok', async () => {
    clearRates();
    await ingestBulletin(sql, { date: d(0), only: ['EUR'] });
    su(['-c', 'delete from fin.fx_fetch_log']);
    logFetch({ at: at(d(1), '16:00'), ok: true, bulletin_date: d(0) });
    expect(health(d(2), at(d(2), '09:00'))).toMatchObject({ expected_bulletin: d(1), holiday: true, stale: false, source_down: false, warning: false });
  });

  it('H-4: aynı, Salı 15:45 denemesi başarısız ve sonrası yok → bayat + kaynak kesik', async () => {
    su(['-c', 'delete from fin.fx_fetch_log']);
    logFetch({ at: at(d(1), '10:00'), ok: true, bulletin_date: d(0) });
    logFetch({ at: at(d(1), '15:45'), ok: false, error_code: 'timeout' });
    expect(health(d(2), at(d(2), '09:00'))).toMatchObject({ holiday: false, stale: true, source_down: true, warning: true, last_error: 'timeout' });
  });

  it('H-5: aynı, Salı 15:45\'ten sonra hiç deneme yok → bayat, kaynak kesik değil', async () => {
    su(['-c', 'delete from fin.fx_fetch_log']);
    logFetch({ at: at(d(1), '10:00'), ok: true, bulletin_date: d(0) });
    expect(health(d(2), at(d(2), '09:00'))).toMatchObject({ holiday: false, stale: true, source_down: false, warning: true });
  });

  it('H-6: bülten yok → bayat; fx_quote → rate_unavailable (detay health)', async () => {
    clearRates();
    expect(health(d(2), at(d(2), '09:00'))).toMatchObject({ bulletin_date: null, stale: true, warning: true });
    const q = await finCall(sql, fx.u.crew, 'fx_quote', { currency: 'EUR', channel: 'bank', direction: 'value' });
    expectErr(q, 'P0001', 'rate_unavailable', expect);
    expect(JSON.parse((q as any).error.detail).health.stale).toBe(true);
  });

  it('H-7: p_now öncesindeki son deneme başarısız → kaynak kesik (bülten güncel olsa da)', async () => {
    clearRates();
    await ingestBulletin(sql, { date: d(0), only: ['EUR'] });
    su(['-c', 'delete from fin.fx_fetch_log']);
    logFetch({ at: at(d(0), '15:50'), ok: true, bulletin_date: d(0) });
    logFetch({ at: at(d(1), '10:00'), ok: false, error_code: 'http_503' });
    expect(health(d(1), at(d(1), '11:00'))).toMatchObject({ stale: false, source_down: true, warning: true });
    // p_now denemeden önceyse kaynak kesik değil
    expect(health(d(1), at(d(1), '09:00'))).toMatchObject({ stale: false, source_down: false, warning: false });
  });
});
