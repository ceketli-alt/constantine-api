/**
 * SPEC-FIN §8.3 (F5), PARCA-F5 §3.1–3.5, §8.3 M-1…M-8 — 0036 migration'ı (gerçek PG, süper kullanıcı).
 *   up×2 / down×2 ve pg_dump -s eşitliği; public tetikleyicileri değişmez; dört CHECK → FK (down aynı adla CHECK);
 *   denetim kaydı (+4 tablo, 55 korunan nesne, _counted_kinds '0036' ↔ '0029'); down korumaları; 0036 kuruluyken 0029 up/down durur;
 *   crm_rest (ortak/kaptan/tayfa) bookings/expenses/channel_settlements yazarken fin şeması yetki hatası yok; FK; tür listesi.
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema, asClaim, inTx } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, installFx, uninstallFx, loadFinFx, newBooking, collect, expectErr, type FinFx,
} from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const up = () => su(['-f', f('0036_fin_fx.sql')]);
const down = (ok = false) => su(ok ? ['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')] : ['-f', f('0036_fin_fx.down.sql')]);
const downFail = (ok = false) => su(ok ? ['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')] : ['-f', f('0036_fin_fx.down.sql')], true);

const publicTriggers = () => suJson<string[]>(`select coalesce(json_agg(c.relname || '.' || t.tgname order by c.relname, t.tgname), '[]') from pg_trigger t
  join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal`);
const curCons = () => suJson<Record<string, string>>(`select json_object_agg(conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid) order by 1)
  from pg_constraint where conname in ('bookings_currency_check','expenses_currency_check','channel_settlements_currency_check',
  'movement_currency_check','bookings_currency_fkey','expenses_currency_fkey','channel_settlements_currency_fkey','movement_currency_fkey')`);

describe.skipIf(!FIN_PG_ENABLED)('F5 migration 0036 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;

  beforeAll(async () => {
    if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
    if (suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)) uninstallFx();
    else uninstallFin();
    installFin(true);
    sql = await openPg(4);
    fx = await loadFinFx(sql);
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    uninstallFx();
  }, 120_000);

  it('M-1/M-2/M-3: up×2 / down×2, pg_dump -s eşitliği; public tetikleyicileri aynı; CHECK → FK; denetim kaydı', () => {
    const d0 = suDumpSchema();
    const trig0 = publicTriggers();
    const tracked0 = suJson<number>('select count(*) from audit.tracked_table');
    const cons0 = curCons();
    expect(Object.keys(cons0).sort()).toEqual(['bookings.bookings_currency_check', 'channel_settlements.channel_settlements_currency_check',
      'expenses.expenses_currency_check', 'fin.movement.movement_currency_check']);
    up();
    const d1 = suDumpSchema();
    up();
    expect(suDumpSchema()).toBe(d1);
    expect(publicTriggers()).toEqual(trig0);
    const cons1 = curCons();
    expect(Object.keys(cons1).sort()).toEqual(['bookings.bookings_currency_fkey', 'channel_settlements.channel_settlements_currency_fkey',
      'expenses.expenses_currency_fkey', 'fin.movement.movement_currency_fkey']);
    for (const v of Object.values(cons1)) expect(v).toBe('FOREIGN KEY (currency) REFERENCES fin.currency(code)');
    expect(suJson<number>(`select count(*) from pg_constraint where conname like '%currency_fkey' and not convalidated`)).toBe(0);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0 + 4);
    expect(suJson<any[]>(`select json_agg(json_build_object('t', table_name, 'u', undoable, 'e', enabled, 'pk', pk_cols) order by table_name)
      from audit.tracked_table where table_schema = 'fin' and table_name in ('currency','setting','fx_rate','fx_fetch_log')`)).toEqual([
      { t: 'currency', u: true, e: true, pk: ['code'] }, { t: 'fx_fetch_log', u: false, e: true, pk: ['id'] },
      { t: 'fx_rate', u: false, e: true, pk: ['bulletin_date', 'currency'] }, { t: 'setting', u: true, e: true, pk: ['key'] }]);
    expect(suJson<any>(`select json_object_agg(kind, n) from (select kind, count(*) n from audit.guarded_object where added_by = '0036' group by kind) x`))
      .toEqual({ table: 4, trigger: 13, function: 38 });
    expect(suJson<string>(`select to_json(added_by) from audit.guarded_object where name = 'fin._counted_kinds()'`)).toBe('0036');
    expect(suJson<string[]>(`select to_json(fin._counted_kinds())`)).toEqual(
      ['collection', 'legacy_deposit', 'legacy_paid', 'legacy_adjust', 'agency', 'discount', 'change']);
    // yeni fonksiyonlar security definer + sabit search_path; public'e kapalı
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace
      and (not prosecdef or not (proconfig @> array['search_path=pg_catalog, pg_temp']))`)).toBe(0);
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace and has_function_privilege('public', oid, 'execute')`)).toBe(0);
    // tohumlar
    expect(suJson<any[]>(`select json_agg(json_build_object('c', code, 'e', minor_exponent, 'a', active) order by code) from fin.currency`))
      .toEqual([{ c: 'EUR', e: 2, a: true }, { c: 'GBP', e: 2, a: true }, { c: 'TRY', e: 2, a: true }, { c: 'USD', e: 2, a: true }]);
    expect(suJson<Record<string, unknown>>(`select json_object_agg(key, value) from fin.setting`)).toEqual({
      fx_margin_pct: 1, card_fee_individual_pct: 10, card_fee_corporate_pct: 5, card_fee_individual_channels: [] });
    down();
    down();
    expect(suDumpSchema()).toBe(d0);
    expect(curCons()).toEqual(cons0);
    expect(suJson<string>(`select to_json(added_by) from audit.guarded_object where name = 'fin._counted_kinds()'`)).toBe('0029');
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0036'`)).toBe(0);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    up();
    expect(suDumpSchema()).toBe(d1);
  }, 240_000);

  it('M-4: down durur — eklenen para birimiyle kayıt / F5 hareketi (fin_drop_ok ile de); kur satırı / ayar farkı (fin_drop_ok\'suz)', async () => {
    installFx();
    // eklenen para biriminde rezervasyon
    const b = await newBooking(sql, { boat: fx.alpha, price: 100, currency: 'EUR', rate: 50 });
    su(['-c', `update public.bookings set currency = 'GBP' where id = '${b}'`]);
    for (const ok of [false, true]) {
      const r = downFail(ok);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('GBP/eklenen para birimiyle kayıt var');
    }
    su(['-c', `update public.bookings set currency = 'EUR' where id = '${b}'`]);
    // gider ve kanal hesaplaşması
    const e = randomUUID();
    su(['-c', `insert into public.expenses(id, boat_id, date, category, amount, currency, exchange_rate, amount_try, description)
      values ('${e}', '${fx.alpha}', current_date, 'Diğer', 10, 'GBP', 60, 600, 'FX F5 gider')`], true);
    if (suJson<number>(`select count(*) from public.expenses where id = '${e}'`) === 1) {
      expect(downFail(true).stderr).toContain('GBP/eklenen para birimiyle kayıt var');
      su(['-c', `delete from public.expenses where id = '${e}'`]);
    }
    // F5 hareketi (süper kullanıcıyla doğrudan; bekçi postgres'i geçirir)
    const tb = await newBooking(sql, { boat: fx.alpha, price: 100 });
    su(['-c', `insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
      cash_effect, holder_profile_id, pair_id, business_date, created_by, client_key, escrow_boat_id)
      values ('tip', '${tb}', 100, 'TRY', 1, 'booking', 100, 100, 'cash', true, '${fx.u.sa}', gen_random_uuid(), current_date, '${fx.u.sa}', gen_random_uuid(), '${fx.alpha}')`]);
    for (const ok of [false, true]) expect(downFail(ok).stderr).toContain('döviz hareketi (F5 satırı) var');
    su(['-c', `alter table fin.movement disable trigger user; delete from fin.movement where booking_id = '${tb}'; alter table fin.movement enable trigger user`]);
    // 4 Ara: yalnız emanet teknesi dolu TL tahsilatı ("bahşiş" sınıflı fazla; kur sütunları boş) da F5 satırıdır
    su(['-c', `insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
      cash_effect, holder_profile_id, overpay_class, overpay_minor, business_date, created_by, client_key, escrow_boat_id)
      values ('collection', '${tb}', 13000, 'TRY', 1, 'booking', 13000, 13000, 'cash', true, '${fx.u.sa}', 'tip', 3000, current_date, '${fx.u.sa}', gen_random_uuid(), '${fx.alpha}')`]);
    for (const ok of [false, true]) expect(downFail(ok).stderr).toContain('döviz hareketi (F5 satırı) var');
    su(['-c', `alter table fin.movement disable trigger user; delete from fin.movement where booking_id = '${tb}'; alter table fin.movement enable trigger user`]);
    // kur satırı → fin_drop_ok'suz durur, ile geçer
    su(['-c', `insert into fin.fx_rate(bulletin_date, currency, unit, forex_buy, fetched_at) values ('2026-12-01', 'EUR', 1, 50, now())`]);
    expect(downFail(false).stderr).toContain('fin_drop_ok=1');
    su(['-c', `delete from fin.fx_rate`]);
    // tohumdan farklı ayar
    su(['-c', `update fin.setting set value = '2' where key = 'fx_margin_pct'`]);
    expect(downFail(false).stderr).toContain('tohumdan farklı');
    su(['-c', `update fin.setting set value = '1' where key = 'fx_margin_pct'`]);
    // değer tohuma döndü ama geçmişte tohumdan sonraki işlem var → yine fin_drop_ok ister
    expect(downFail(false).stderr).toContain('tohumdan farklı');
    expect(down(true).status).toBe(0);
    installFx();
  }, 240_000);

  it('M-5: 0036 kuruluyken 0029 down ve 0029 yeniden çalıştırma durur', () => {
    installFx();
    const r1 = su(['-f', f('0029_fin_ledger.sql')], true);
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toContain('0036 kurulu');
    su(['-f', f('0030_fin_ledger_on.down.sql')]);
    const r2 = su(['-v', 'fin_drop_ok=1', '-f', f('0029_fin_ledger.down.sql')], true);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toContain('önce 0036 down');
    expect(suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)).toBe(true);
    su(['-f', f('0030_fin_ledger_on.sql')]);
  }, 120_000);

  it('M-6: crm_rest (ortak/kaptan/tayfa) bookings/expenses/channel_settlements yazarken fin şeması yetki hatası yok', async () => {
    installFx();
    const noFinPerm = (o: any) => expect(String(o.error?.message ?? '')).not.toMatch(/permission denied for (schema|table|function) .*fin|schema fin/);
    const ch = randomUUID();
    await sql`insert into channels(id, name) values (${ch}::uuid, ${'FX F5 kanal ' + ch.slice(0, 6)})`;
    for (const t of ['partner', 'captain', 'crew'] as const) {
      const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
      await inTx(sql, async (tx) => {
        const i = await asClaim(tx, fx.u[t], `insert into bookings(id, boat_id, date, guest_name, total_price, status, currency, exchange_rate)
          values ($1::uuid, $2::uuid, current_date + 40, 'FX FIN rest', 100, 'confirmed', 'EUR', 50)`, [randomUUID(), fx.alpha], { crmRest: true });
        noFinPerm(i);
        if (t === 'partner') expect(i.ok, String((i as any).error?.message)).toBe(true);
        const p = await asClaim(tx, fx.u[t], `update bookings set currency = 'EUR', exchange_rate = 50 where id = $1::uuid`, [b], { crmRest: true });
        noFinPerm(p);
        if (t === 'partner') expect(p.ok, String((p as any).error?.message)).toBe(true);
        const e = await asClaim(tx, fx.u[t], `insert into expenses(id, boat_id, date, category, amount, currency, exchange_rate, amount_try, description)
          values ($1::uuid, $2::uuid, current_date, 'Diğer', 10, 'EUR', 50, 500, 'FX F5 rest')`, [randomUUID(), fx.alpha], { crmRest: true });
        noFinPerm(e);
        const s = await asClaim(tx, fx.u[t], `insert into channel_settlements(channel_id, date, direction, amount, currency, exchange_rate, amount_try, boat_id)
          values ($1::uuid, current_date, 'received', 10, 'EUR', 50, 500, $2::uuid)`, [ch, fx.alpha], { crmRest: true });
        noFinPerm(s);
      });
    }
    await sql`delete from channels where id = ${ch}::uuid`;
  }, 120_000);

  it('M-7: FK — XYZ → 23503; GBP geçer; kullanılan para birimi silinemez', async () => {
    installFx();
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const bad = su(['-c', `update public.bookings set currency = 'XYZ' where id = '${b}'`], true);
    expect(bad.stderr).toMatch(/bookings_currency_fkey|foreign key/);
    su(['-c', `update public.bookings set currency = 'GBP', exchange_rate = 66 where id = '${b}'`]);
    const del = su(['-c', `delete from fin.currency where code = 'GBP'`], true);
    expect(del.status).not.toBe(0);
    expect(del.stderr).toMatch(/foreign key|violates/);
    su(['-c', `update public.bookings set currency = 'TRY', exchange_rate = 1 where id = '${b}'`]);
  }, 120_000);

  it('M-8: tür listesi F1 ∪ F5 (F4 kurulu değil); F1 türleri F1 kuralıyla aynı reddi verir', async () => {
    installFx();
    expect(suJson<string>(`select to_json(pg_get_constraintdef(oid)) from pg_constraint where conrelid = 'fin.movement'::regclass and conname = 'movement_kind_check'`))
      .toBe(`CHECK ((kind = ANY (ARRAY['collection'::text, 'legacy_deposit'::text, 'legacy_paid'::text, 'legacy_adjust'::text, 'agency'::text, 'discount'::text, 'reversal'::text, 'tip'::text, 'tip_payout'::text, 'change'::text, 'card_fee'::text])))`);
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const r = su(['-c', `insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
      cash_effect, business_date, created_by, client_key)
      values ('collection', '${b}', 0, 'TRY', 1, 'booking', 0, 0, 'cash', true, current_date, '${fx.u.sa}', gen_random_uuid())`], true);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('movement_kind_rules');
    // F1 tahsilatı 0036 kuruluyken F1 fonksiyonuyla çalışır
    const c = await collect(sql, fx.u.captain, b, 40);
    expect(c.ok, JSON.stringify((c as any).error?.message)).toBe(true);
    expect(suJson<string>(`select to_json(rate_source) from fin.movement where booking_id = '${b}' and kind = 'collection'`)).toBe('booking');
    expectErr(await collect(sql, fx.u.captain, b, 'x'), 'P0001', 'bad_amount', expect);
  }, 120_000);
});
