/**
 * SPEC-FIN §6.1/§6.3, PARCA-F3 §4.1 (fin._cf_busy "kendi Google kopyası") — F3 inceleme bulguları (gerçek PG, 0032 + 0033):
 *   K1  Gece yarısını aşan rezervasyonun kendi kopyasının ertesi gün parçası (eşitleme D [s, 23:59] + D+1 [00:00, e] böler)
 *       rezervasyonu kendine çarptırmaz: süre/saat düzenlemesi geçer, ön kontrol would_block=false; içe aktarma işaretlenmez.
 *   K2  Kendi kopyası sayılan Google satırı adayın aralığında KALMALI (app_busy_source'taki kapsama koşulu): freeBusy'nin
 *       birleştirdiği (rezervasyon + ortağın turu) blok, uzatmada atlanmaz.
 *   K3  Kullanıcı düzenlemesi (claim'li, sistem yazarı değil) kendi kopyasını adayın YENİ başlangıcında aramaz: kopya
 *       eski (kayıtlı) satırın push'udur ve app_busy_source onu eski satırla zaten atlar. Ortağın aynı dakikada başlayan
 *       turunun üstüne taşıma reddedilir; ön kontrol de dolu der.
 * Her senaryo kendi uzak gününde. Dosya sonunda F3 kaldırılır.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, uninstallFin, type FinFx } from './fin-pg-helpers.js';
import {
  installConflict, uninstallConflict, farDay, newBk, execAs, cfCall, clearBuffers, pgErr,
} from './fin-conflict-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F3 kendi Google kopyası (gerçek PG, 0032 + 0033)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => {
    uninstallConflict();
    uninstallFin();
    installConflict(true);
    sql = await openPg(3);
    fx = await loadFinFx(sql);
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallConflict(); });
  beforeEach(() => clearBuffers());

  const next = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const okOf = (o: any) => expect(o.ok, String(o.error?.message)).toBe(true);
  const expectConflict = (o: any) => {
    expect(o.ok, 'beklenen çakışma reddi, gelen başarı').toBe(false);
    const e = pgErr(o);
    expect([e.code, e.constraint], e.message).toEqual(['23P01', 'crm_guard_fin_conflict']);
    return e;
  };
  const slot = (boat: string, date: string, s: string, e: string) =>
    sql`insert into boat_busy_slots(boat_id, date, start_time, end_time, source) values (${boat}::uuid, ${date}::date, ${s}::time, ${e}::time, 'google')`;
  const openFlags = (booking: string) => suJson<any[]>(`select coalesce(json_agg(to_json(c)), '[]') from fin.booking_conflict c
    where c.booking_id = '${booking}' and c.resolved_at is null`);
  const upd = (uid: string, id: string, set: string) => execAs(sql, uid, `update bookings set ${set} where id = $1::uuid`, [id]);
  const check = (uid: string, arg: Record<string, unknown>) => cfCall(sql, uid, 'conflict_check', arg);
  /** Google içe aktarma: claim'li INSERT + cy.sync_import + google_event_id (google-calendar.ts handleCalendarImport gibi). */
  const importBk = async (uid: string, boat: string, date: string, start: string, dur: number) => {
    const id = randomUUID();
    const o = await execAs(sql, uid, `insert into public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price,
        status, approval_status, created_by, google_event_id, google_calendar_id, google_sync_source)
      values ($1::uuid, $2::uuid, $3::date, $4::time, $5, 'FX CF IMPORT', 0, 'confirmed', 'approved', $6::uuid, $7, 'fx-cf-cal', 'pulled')`,
      [id, boat, date, start, dur, uid, `fx-cf-${randomUUID()}`], { 'cy.sync_import': '1' });
    return { ...o, id };
  };

  it('K1: gece yarısını aşan turun kendi kopyası (D 23:00–23:59 + D+1 00:00–01:00) onu kendine çarptırmaz', async () => {
    const D = farDay(701);
    const D1 = next(D);
    const x = await newBk(sql, { boat: fx.alpha, date: D, start: '23:00', dur: 2, google_event_id: `fx-cf-${randomUUID()}` });
    await slot(fx.alpha, D, '23:00', '23:59');
    await slot(fx.alpha, D1, '00:00', '01:00');
    expect(openFlags(x)).toEqual([]);
    // ön kontrol (aynı düzenleme) dolu demez
    const c = await check(fx.u.sa, { boat_id: fx.alpha, date: D, start_time: '23:00', duration_hours: 2.5, exclude_booking_id: x });
    expect(c.ok, String((c as any).error?.message)).toBe(true);
    expect(c.r).toMatchObject({ hits: [], would_block: false });
    // süre uzatma geçer (bulguda 23P01 "14.03 00:00–01:00 dolu (Google takviminde dolu)")
    okOf(await upd(fx.u.sa, x, 'duration_hours = 2.5'));
    // gerçek doluluk yine tutar: ertesi gün 01:00'de yeni tur rezervasyonun kendisine çarpar; kopya ayrıca sayılmaz
    const n = await check(fx.u.sa, { boat_id: fx.alpha, date: D1, start_time: '01:00', duration_hours: 1 });
    expect(n.r.hits.map((h: any) => h.source)).toEqual(['booking']);
    // saati öne alma da geçer (kopya eski satırın; ertesi gün parçası artık aday aralığında değil)
    okOf(await upd(fx.u.sa, x, `start_time = '22:00', duration_hours = 2`));
    expect(openFlags(x)).toEqual([]);
  });

  it('K1: gece yarısını aşan Google etkinliğinin içe aktarılması kendi kopyasıyla işaretlenmez', async () => {
    const E = farDay(702);
    await slot(fx.alpha, E, '23:00', '23:59');
    await slot(fx.alpha, next(E), '00:00', '01:00');
    const o = await importBk(fx.u.sa, fx.alpha, E, '23:00', 2);
    okOf(o);
    expect(openFlags(o.id)).toEqual([]);
  });

  it('K2: freeBusy birleşik blok (kendi 10–12 + ortağın 12–14 → 10–14): uzatma reddedilir, ön kontrol dolu der', async () => {
    const D = farDay(703);
    const e = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, google_event_id: `fx-cf-${randomUUID()}` });
    await slot(fx.alpha, D, '10:00', '14:00');
    const c = await check(fx.u.sa, { boat_id: fx.alpha, date: D, start_time: '10:00', duration_hours: 3, exclude_booking_id: e });
    expect(c.r.would_block).toBe(true);
    expect(c.r.hits.map((h: any) => h.source)).toEqual(['google']);
    expectConflict(await upd(fx.u.sa, e, 'duration_hours = 3'));
    expectConflict(await upd(fx.u.sa, e, 'duration_hours = 4'));   // tam bloğun sonuna kadar da
    const n = await check(fx.u.sa, { boat_id: fx.alpha, date: D, start_time: '13:00', duration_hours: 1 });
    expect(n.r.hits.length).toBeGreaterThan(0);
  });

  it('K2: içe aktarılan etkinlik birleşik bloğun yalnız bir kısmıysa işaretlenir; tam kendi kopyasıysa işaretlenmez', async () => {
    const F = farDay(704);
    await slot(fx.alpha, F, '10:00', '14:00');
    const a = await importBk(fx.u.sa, fx.alpha, F, '10:00', 2);
    okOf(a);
    expect(openFlags(a.id).map((f) => f.source)).toEqual(['import']);
    const G = farDay(705);
    await slot(fx.alpha, G, '10:00', '12:00');
    const b = await importBk(fx.u.sa, fx.alpha, G, '10:00', 2);
    okOf(b);
    expect(openFlags(b.id)).toEqual([]);
  });

  it('K3: kopyası olan tur ortağın aynı dakikada başlayan Google turunun üstüne taşınamaz (uzun ve eşit uzunlukta)', async () => {
    const D = farDay(706);
    const x = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, google_event_id: `fx-cf-${randomUUID()}` });
    await slot(fx.alpha, D, '10:00', '12:00');   // kendi kopyası
    await slot(fx.alpha, D, '14:00', '18:00');   // ortağın turu
    const c = await check(fx.u.sa, { boat_id: fx.alpha, date: D, start_time: '14:00', duration_hours: 2, exclude_booking_id: x });
    expect(c.r.would_block).toBe(true);
    expect(c.r.hits.map((h: any) => `${h.source} ${h.starts_at.slice(11)}–${h.ends_at.slice(11)}`)).toEqual(['google 14:00–18:00']);
    expectConflict(await upd(fx.u.sa, x, `start_time = '14:00'`));
    expect(suJson<number>(`select count(*) from fin.booking_conflict where booking_id = '${x}'`)).toBe(0);
    // eşit uzunluk: ortağın 14:00–16:00 turu, aday 14:00–16:00
    const E = farDay(707);
    const y = await newBk(sql, { boat: fx.alpha, date: E, start: '10:00', dur: 2, google_event_id: `fx-cf-${randomUUID()}` });
    await slot(fx.alpha, E, '10:00', '12:00');
    await slot(fx.alpha, E, '14:00', '16:00');
    expectConflict(await upd(fx.u.sa, y, `start_time = '14:00'`));
    // kendi kopyası düzenlemeyi engellemez: başlangıç aynı, süre kısalır / not değişir
    okOf(await upd(fx.u.sa, y, 'duration_hours = 1.5'));
    okOf(await upd(fx.u.sa, y, `notes = 'not'`));
  });
});
