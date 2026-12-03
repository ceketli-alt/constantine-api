/**
 * PARCA-F8 §9.3 T-REM (gerçek PG) — hatırlatıcılar (fin.remind_*), bugün = 2026-12-10 (p_today / p_now sabit).
 * Kümede başka rezervasyonlar da olabileceği için beklentiler bu dosyanın rezervasyonlarının bildirimleri (dedupe anahtarı) üzerinden.
 *   (1) kapora: pending 12-14, 4.000 TL → alıcılar CONSTANTINE'in AKTİF ortak/muhasebeci atamaları + aktif SA'lar; pasif atama hariç;
 *       gövde "4.000,00 TRY"; kuru yazmaz; gerçek yazar; ikinci gerçek 0 yeni; geçiş 12-15 verilince 12-14 turu kapsam dışı.
 *   (2) kalan: confirmed 12-05 fiyat 3.000, 1.000 tahsil → "Kalan: 2.000,00 TRY"; tamamı tahsil → yok; 11-25 (geçiş öncesi) → yok;
 *       EUR €500, €300 tahsil → "Kalan: 200,00 EUR"; hareketsiz eski deposit (kapora 500, fiyat 1.500) → "1.000,00 TRY".
 *   (3) tur uyarısı: deposit bugün 14:00 (2 sa) → 14:05 tour_start_collect (kaptan/tayfa/ortak/muhasebeci + SA); 15:40 tour_end_warning;
 *       tekrar → dedupe. (4) yalnız notifications'a yazılır: e-posta / WhatsApp / kuyruk tablolarına satır yok.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, finCall, key } from './fin-pg-helpers.js';
import { setupCutover, teardownCutover, cBooking, okR, CONSTANTINE, type CutoverFx } from './fin-cutover-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F8 hatırlatıcılar (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: CutoverFx;
  const TODAY = '2026-12-10';
  const pasif = randomUUID();
  const notes = (b: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('u', user_id, 'type', type, 'body', body, 'link', link,
      'key', dedupe_key, 'boat', boat_id) order by user_id), '[]') from public.notifications where dedupe_key like '%${b}%'`);
  const activeSAs = () => suJson<string[]>(`select coalesce(json_agg(id order by id), '[]') from public.profiles where role = 'super_admin' and active`);
  const remind = (fn: string, cut: string, dry: boolean, at: string) =>
    suJson<any>(`select to_json(fin.${fn}('${cut}'::date, ${dry}, '${at}'))`);
  const sideTables = () => suJson<Record<string, number>>(`select coalesce(json_object_agg(t.relname, t.n), '{}') from (
      select c.relname, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::int n
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind = 'r' and n.nspname = 'public' and c.relname ~ '(mail|whatsapp|outbox|queue|sms|push|digest)') t`);

  beforeAll(async () => {
    sql = await openPg(4);
    fx = await setupCutover(sql);
    await sql`insert into auth.users(id, email) values (${pasif}::uuid, ${`cut-pasif-${randomUUID().slice(0, 8)}@test.invalid`})`;
    await sql`update public.profiles set role = 'partner', active = false, full_name = 'Cut Pasif' where id = ${pasif}::uuid`;
    await sql`insert into public.boat_assignments(user_id, boat_id, role) values (${pasif}::uuid, ${CONSTANTINE}::uuid, 'partner')`;
    fx.people.push(pasif);
  }, 240_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    for (const b of fx?.bookings ?? []) su(['-c', `delete from public.notifications where dedupe_key like '%${b}%'`], true);
    await sql?.end({ timeout: 5 });
    teardownCutover(fx);
  }, 240_000);

  it('(1) kapora: alıcılar, tutar, kuru/gerçek/dedupe, geçiş kapsamı', async () => {
    const b = await cBooking(sql, fx, { price: 4000, date: '2026-12-14' });
    const dry = remind('remind_unpaid_kapora', '2026-12-01', true, TODAY);
    expect(dry.candidates).toBeGreaterThanOrEqual(1);
    expect(dry.inserted).toBeUndefined();
    expect(notes(b)).toEqual([]);
    const real = remind('remind_unpaid_kapora', '2026-12-01', false, TODAY);
    expect(real.inserted).toBeGreaterThanOrEqual(2 + activeSAs().length);
    const n = notes(b);
    const expected = [...new Set([fx.B, fx.C, ...activeSAs()])].sort();
    expect(n.map((x) => x.u).sort()).toEqual(expected);
    expect(n.map((x) => x.u)).not.toContain(pasif);
    expect(n.map((x) => x.u)).not.toContain(fx.KC);
    expect(n[0]).toMatchObject({ type: 'kapora_reminder', link: '/bookings', key: `kapora_${b}_20261210`, boat: CONSTANTINE });
    expect(n[0].body).toBe('FX FIN — 14.12.2026 tarihinde kapora alınmamış. Tutar: 4.000,00 TRY');
    remind('remind_unpaid_kapora', '2026-12-01', false, TODAY);
    expect(notes(b)).toHaveLength(expected.length);
    su(['-c', `delete from public.notifications where dedupe_key like '%${b}%'`]);
    remind('remind_unpaid_kapora', '2026-12-15', false, TODAY);
    expect(notes(b)).toEqual([]);
    // kapora alınınca yok
    okR(await finCall(sql, fx.B, 'collect_fx', { booking_id: b, amount: '1000', method: 'cash', client_key: key() }));
    remind('remind_unpaid_kapora', '2026-12-01', false, TODAY);
    expect(notes(b)).toEqual([]);
  });

  it('(1b) kapora: fiyatı girilmemiş turda "Tutar: 0,00" yazmaz, fiyat girilmesini ister', async () => {
    const b = await cBooking(sql, fx, { price: 0, date: '2026-12-13' });
    remind('remind_unpaid_kapora', '2026-12-01', false, TODAY);
    const n = notes(b);
    expect(n.length).toBeGreaterThan(0);
    for (const x of n) {
      expect(x.body).toBe('FX FIN — 13.12.2026 tarihinde kapora alınmamış; fiyat girilmemiş.');
      expect(x.body).not.toContain('0,00');
    }
    su(['-c', `delete from public.notifications where dedupe_key like '%${b}%'`]);
  });

  it('(2) kalan: hareketten okunur; tamamı tahsil → yok; geçiş öncesi tur → yok; EUR; hareketsiz eski deposit', async () => {
    const b1 = await cBooking(sql, fx, { price: 3000, date: '2026-12-05' });
    okR(await finCall(sql, fx.A, 'collect_fx', { booking_id: b1, amount: '1000', method: 'cash', client_key: key() }));
    const b2 = await cBooking(sql, fx, { price: 2000, date: '2026-12-06' });
    okR(await finCall(sql, fx.A, 'collect_fx', { booking_id: b2, amount: '2000', method: 'cash', client_key: key() }));
    const b3 = await cBooking(sql, fx, { price: 2000, date: '2026-11-25' });
    const b4 = await cBooking(sql, fx, { price: 500, currency: 'EUR', rate: 36, date: '2026-12-07' });
    okR(await finCall(sql, fx.A, 'collect_fx', { booking_id: b4, amount: '300', currency: 'EUR', method: 'cash', client_key: key() }));
    const b5 = await cBooking(sql, fx, { price: 1500, date: '2026-12-08', payment_status: 'deposit', deposit_amount: 500, deposit_method: 'cash',
      deposit_collector_id: fx.A, deposit_date: '2026-11-28' });
    const dry = remind('remind_outstanding', '2026-12-01', true, TODAY);
    expect(dry.candidates).toBeGreaterThanOrEqual(3);
    remind('remind_outstanding', '2026-12-01', false, TODAY);
    const one = (b: string) => notes(b).find((x) => x.u === fx.B);
    expect(one(b1)).toMatchObject({ type: 'outstanding_balance', link: '/collections', key: `outstanding_${b1}_20261210`,
      body: 'FX FIN — 05.12.2026 turunun bakiyesi alınmadı. Kalan: 2.000,00 TRY' });
    expect(notes(b2)).toEqual([]);
    expect(notes(b3)).toEqual([]);
    expect(one(b4)!.body).toBe('FX FIN — 07.12.2026 turunun bakiyesi alınmadı. Kalan: 200,00 EUR');
    expect(one(b5)!.body).toBe('FX FIN — 08.12.2026 turunun bakiyesi alınmadı. Kalan: 1.000,00 TRY');
    expect(suJson<string>(`select to_json(fin._fmt_money(123456789, 'TRY'))`)).toBe('1.234.567,89 TRY');
    expect(suJson<string>(`select to_json(fin._fmt_money(-5, 'EUR'))`)).toBe('-0,05 EUR');
  });

  it('(3) tur uyarısı: başlangıç penceresi + bitişe yakın; alıcılar kaptan/tayfa dahil; dedupe', async () => {
    const b = await cBooking(sql, fx, { price: 1500, date: TODAY });
    okR(await finCall(sql, fx.KC, 'collect_fx', { booking_id: b, amount: '500', method: 'cash', client_key: key() }));
    su(['-c', `update public.bookings set start_time = '14:00', duration_hours = 2 where id = '${b}'`]);
    expect(remind('remind_collection_alerts', '2026-12-01', true, `${TODAY} 14:05+03`).candidates).toBeGreaterThanOrEqual(1);
    expect(notes(b)).toEqual([]);
    remind('remind_collection_alerts', '2026-12-01', false, `${TODAY} 14:05+03`);
    const s = notes(b);
    const expected = [...new Set([fx.B, fx.C, fx.KC, fx.TC, ...activeSAs()])].sort();
    expect(s.map((x) => x.u).sort()).toEqual(expected);
    expect(s[0]).toMatchObject({ type: 'tour_start_collect', key: `tour_start_${b}`, link: '/manifest',
      body: 'FX FIN turu basladi. Tahsil edilecek: 1.000,00 TRY' });
    remind('remind_collection_alerts', '2026-12-01', false, `${TODAY} 14:05+03`);
    expect(notes(b)).toHaveLength(expected.length);
    remind('remind_collection_alerts', '2026-12-01', false, `${TODAY} 15:40+03`);
    const e = notes(b).filter((x) => x.type === 'tour_end_warning');
    expect(e).toHaveLength(expected.length);
    expect(e[0]).toMatchObject({ key: `tour_end_${b}`, body: 'FX FIN turu 30 dk icinde bitiyor. Tahsil edilecek: 1.000,00 TRY' });
    // pencere dışı → yok
    expect(remind('remind_collection_alerts', '2026-12-01', true, `${TODAY} 12:00+03`).candidates).toBe(0);
  });

  it('(4) reminders_run (yönetici) üçünü çağırır; yönetici değil → crm_guard_fin_role; yalnız notifications yazılır', async () => {
    const side0 = sideTables();
    const r = okR(await finCall(sql, fx.sa, 'reminders_run', { cutover: '2026-12-01', dry_run: false }));
    expect(Object.keys(r).sort()).toEqual(['alerts', 'cutover', 'dry_run', 'kapora', 'outstanding']);
    expect(sideTables()).toEqual(side0);
    const e = await finCall(sql, fx.p, 'reminders_run', { cutover: '2026-12-01' });
    expect((e as any).error?.constraint_name).toBe('crm_guard_fin_role');
  });
});
