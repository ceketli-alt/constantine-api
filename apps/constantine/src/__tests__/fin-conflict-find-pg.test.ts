/**
 * SPEC-FIN §6.2, PARCA-F3 §4.2–§4.4, §6.4, §7.3 — 0032 fonksiyonları (gerçek PG; 0033 YOK): fin.find_conflicts,
 * fin.nearest_free, fin.conflict_check, fin._cf_calendar, fin.conflict_buffer. Sınır anlamı: çakışma ⇔ s < E+B ve
 * S < e+B (boşluk tam B geçer; B=0 uç uca geçer); B = iki turun tamponunun büyüğü; tam günde 0; gece yarısı D−1…D+1.
 * Her senaryo kendi uzak gününde (başka dosyaların rezervasyonlarıyla karışmaz). Dosya sonunda F3 kaldırılır.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, type FinFx } from './fin-pg-helpers.js';
import {
  installConflict, uninstallConflict, cfDay, newBk, cfCall, setBuffer, clearBuffers, newProduct,
} from './fin-conflict-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F3 find_conflicts / nearest_free / conflict_check (gerçek PG, 0032)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let p1: string, p2: string;
  beforeAll(async () => {
    uninstallConflict();
    installConflict(false);
    sql = await openPg(3);
    fx = await loadFinFx(sql);
    p1 = await newProduct(sql, 'FX CF Özel tur');
    p2 = await newProduct(sql, 'FX CF Gün batımı');
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); if (FIN_PG_ENABLED) uninstallConflict(); });
  beforeEach(() => clearBuffers());

  type Row = { source: string; source_id: string; starts_at: string; ends_at: string; tentative: boolean; all_day: boolean; buffer_min: number };
  const find = async (boat: string, date: string, start: string | null, dur: number | null, o: { exclude?: string; product?: string; req?: string; own?: boolean } = {}) =>
    Array.from(await sql`select source, source_id::text, to_char(starts_at, 'YYYY-MM-DD HH24:MI') as starts_at,
        to_char(ends_at, 'YYYY-MM-DD HH24:MI') as ends_at, tentative, all_day, buffer_min
      from fin.find_conflicts(${boat}::uuid, ${date}::date, ${start}::time, ${dur}::numeric, ${o.exclude ?? null}::uuid,
        ${o.product ?? null}::uuid, ${o.req ?? null}::uuid, ${o.own ?? false})`) as unknown as Row[];
  const nearest = async (boat: string, date: string, start: string, dur: number, product: string | null = null) =>
    (await sql`select to_char(fin.nearest_free(${boat}::uuid, ${date}::date, ${start}::time, ${dur}::numeric, null, ${product}::uuid), 'YYYY-MM-DD HH24:MI') as t`)[0]!.t as string | null;
  const next = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

  it('1–3: uç uca ve tampon sınırı (B=0 uç uca geçer; B=15: 12:14 engel, 12:15 serbest; önce 09:45 bitiş serbest)', async () => {
    const D = cfDay(501);
    const a = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    await setBuffer(sql, fx.u.sa, null, null, 0);
    expect(await find(fx.alpha, D, '12:00', 2)).toEqual([]);
    await setBuffer(sql, fx.u.sa, null, null, 15);
    expect((await find(fx.alpha, D, '12:00', 2)).map((r) => r.source_id)).toEqual([a]);
    expect((await find(fx.alpha, D, '12:14', 2)).length).toBe(1);
    expect(await find(fx.alpha, D, '12:15', 2)).toEqual([]);
    expect(await find(fx.alpha, D, '07:45', 2)).toEqual([]);
    expect((await find(fx.alpha, D, '08:00', 2)).length).toBe(1);
  });

  it('4–5: gece yarısını geçen tur (D 23:00 + 3 sa); ertesi gün ve önceki akşam, tampon 15', async () => {
    const D = cfDay(503);
    const D1 = next(D);
    await newBk(sql, { boat: fx.alpha, date: D, start: '23:00', dur: 3 });
    const h = await find(fx.alpha, D1, '01:00', 1);
    expect(h.map((r) => r.starts_at)).toEqual([`${D} 23:00`]);
    expect(h[0]!.ends_at).toBe(`${D1} 02:00`);
    expect(await find(fx.alpha, D1, '02:15', 1)).toEqual([]);
    expect((await find(fx.alpha, D1, '02:10', 1)).length).toBe(1);
    expect(await find(fx.alpha, D, '20:45', 2)).toEqual([]);
    expect((await find(fx.alpha, D, '21:00', 2)).length).toBe(1);
  });

  it('6–7: ürün tamponu (ALPHA,P2)=60; iki turun büyüğü (simetrik)', async () => {
    const D = cfDay(505);
    await setBuffer(sql, fx.u.sa, fx.alpha, p2, 60);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, product: p1 });
    const r1 = await find(fx.alpha, D, '12:30', 2, { product: p2 });
    expect(r1.map((r) => r.buffer_min)).toEqual([60]);
    expect(await find(fx.alpha, D, '12:30', 2, { product: p1 })).toEqual([]);
    const E = cfDay(506);
    await newBk(sql, { boat: fx.alpha, date: E, start: '10:00', dur: 2, product: p2 });
    expect((await find(fx.alpha, E, '12:30', 2, { product: p1 })).map((r) => r.buffer_min)).toEqual([60]);
  });

  it('8: boat_busy_slots (manual) → source manual, tentative false', async () => {
    const D = cfDay(507);
    const id = randomUUID();
    await sql`insert into boat_busy_slots(id, boat_id, date, start_time, end_time, source) values (${id}::uuid, ${fx.beta}::uuid, ${D}::date, '14:00', '16:00', 'manual')`;
    const h = await find(fx.beta, D, '15:00', 1);
    expect(h).toMatchObject([{ source: 'manual', source_id: id, tentative: false }]);
  });

  it('9: bekleyen acente talebi → agency_request (kesin değil); hariç tutulunca ve converted olunca yok', async () => {
    const D = cfDay(508);
    const [ag] = await sql`select id::text from agencies limit 1`;
    let agency = ag?.id as string | undefined;
    if (!agency) {
      agency = randomUUID();
      await sql`insert into agencies(id, name) values (${agency}::uuid, 'FX CF Acente')`;
    }
    const req = randomUUID();
    await sql`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count)
              values (${req}::uuid, ${agency}::uuid, ${fx.alpha}::uuid, ${D}::date, '18:00', 2, 4)`;
    expect(await find(fx.alpha, D, '19:00', 1)).toMatchObject([{ source: 'agency_request', source_id: req, tentative: true }]);
    expect(await find(fx.alpha, D, '19:00', 1, { req })).toEqual([]);
    await sql`update agency_requests set status = 'converted' where id = ${req}::uuid`;
    expect(await find(fx.alpha, D, '19:00', 1)).toEqual([]);
  });

  it('10: saatsiz (tam gün) rezervasyon: aynı gün çakışır; önceki günden taşan tur çakışır; tam günde B=0', async () => {
    const D = cfDay(510);
    await newBk(sql, { boat: fx.beta, date: D, start: null, dur: null });
    await setBuffer(sql, fx.u.sa, null, null, 15);
    expect((await find(fx.beta, D, '10:00', 2)).map((r) => r.all_day)).toEqual([true]);
    const prev = cfDay(509);
    expect((await find(fx.beta, prev, '22:00', 3)).length).toBe(1);
    expect(await find(fx.beta, prev, '21:00', 2)).toEqual([]);   // 23:00 biter; tam günde tampon 0
    // aday tam gün: aynı gün her şey çakışır
    expect((await find(fx.beta, D, null, null)).length).toBe(1);
  });

  it('11–12: taslak tentative; iptal ve reddedilmiş sayılmaz', async () => {
    const D = cfDay(512);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, status: 'draft' });
    expect(await find(fx.alpha, D, '11:00', 1)).toMatchObject([{ tentative: true }]);
    const E = cfDay(513);
    await newBk(sql, { boat: fx.alpha, date: E, start: '10:00', dur: 2, status: 'cancelled' });
    await newBk(sql, { boat: fx.alpha, date: E, start: '10:00', dur: 2, approval: 'rejected' });
    expect(await find(fx.alpha, E, '10:00', 2)).toEqual([]);
  });

  it('13: süre boş → teknenin varsayılanı (FX-ALPHA 4 sa) hem satırda hem adayda', async () => {
    const D = cfDay(514);
    const dflt = Number((await sql`select default_duration_hours::float8 as d from boats where id = ${fx.alpha}::uuid`)[0]!.d);
    expect(dflt).toBe(4);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: null });
    await setBuffer(sql, fx.u.sa, null, null, 0);
    const h = await find(fx.alpha, D, '13:00', 1);
    expect(h.map((r) => `${r.starts_at}–${r.ends_at}`)).toEqual([`${D} 10:00–${D} 14:00`]);
    expect((await find(fx.alpha, D, '07:00', null)).length).toBe(1);   // 07:00 + 4 sa = 11:00
  });

  it('14: Google kendi kopyası: eski satır kopyayı kapsıyor → kendisi yok; p_own_google adayın kopyasını atlar', async () => {
    const D = cfDay(515);
    const e = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, google_event_id: `fx-cf-${randomUUID()}` });
    await sql`insert into boat_busy_slots(boat_id, date, start_time, end_time, source) values (${fx.alpha}::uuid, ${D}::date, '10:00', '12:00', 'google')`;
    expect(await find(fx.alpha, D, '10:00', 3, { exclude: e })).toEqual([]);
    // Saat değişmiş aday (E 10:00 → 10:00, süre 1): app_busy_source E'yi (eski satır) hariç tutar ama slot kapsanıyor.
    const F = cfDay(516);
    await sql`insert into boat_busy_slots(boat_id, date, start_time, end_time, source) values (${fx.alpha}::uuid, ${F}::date, '09:00', '11:00', 'google')`;
    expect((await find(fx.alpha, F, '09:00', 2)).map((r) => r.source)).toEqual(['google']);
    expect(await find(fx.alpha, F, '09:00', 2, { own: true })).toEqual([]);
    expect((await find(fx.alpha, F, '09:30', 2, { own: true })).map((r) => r.source)).toEqual(['google']);
  });

  it('15–17: nearest_free: eşit uzaklıkta SONRAKİ; daha yakın önce; gün doluysa null', async () => {
    await setBuffer(sql, fx.u.sa, null, null, 15);
    const D = cfDay(517);
    await newBk(sql, { boat: fx.beta, date: D, start: '10:00', dur: 2 });
    await newBk(sql, { boat: fx.beta, date: D, start: '12:15', dur: 1.75 });
    expect(await nearest(fx.beta, D, '11:00', 2)).toBe(`${D} 14:15`);
    const E = cfDay(518);
    await newBk(sql, { boat: fx.beta, date: E, start: '10:00', dur: 2 });
    expect(await nearest(fx.beta, E, '11:30', 1)).toBe(`${E} 12:15`);
    const F = cfDay(519);
    await newBk(sql, { boat: fx.beta, date: F, start: null, dur: null });
    expect(await nearest(fx.beta, F, '11:30', 1)).toBeNull();
  });

  it('18: conflict_check yetki: başka teknede ad ve id yok; SA görür; can_override kuralı (teknedeki ortak ataması)', async () => {
    const D = cfDay(520);
    const b = await newBk(sql, { boat: fx.beta, date: D, start: '10:00', dur: 2, guest: 'FX CF GİZLİ' });
    const arg = { boat_id: fx.beta, date: D, start_time: '11:00', duration_hours: 1 };
    const crew = await cfCall(sql, fx.u.crew, 'conflict_check', arg);
    expect(crew.ok, String((crew as any).error?.message)).toBe(true);
    expect(crew.r.hits).toHaveLength(1);
    expect(crew.r.hits[0]).not.toHaveProperty('guest_name');
    expect(crew.r.hits[0]).not.toHaveProperty('booking_id');
    expect(crew.r).toMatchObject({ would_block: true, past: false, can_override: false, buffer_min: 15 });
    expect(crew.r.hits[0].label).toBe('tur');
    const sa = await cfCall(sql, fx.u.sa, 'conflict_check', arg);
    expect(sa.r.hits[0]).toMatchObject({ booking_id: b, guest_name: 'FX CF GİZLİ' });
    expect(sa.r.can_override).toBe(true);
    expect((await cfCall(sql, fx.u.partner, 'conflict_check', { ...arg, boat_id: fx.alpha })).r.can_override).toBe(true);
    expect((await cfCall(sql, fx.u.partner, 'conflict_check', arg)).r.can_override).toBe(false);
    expect((await cfCall(sql, fx.u.mixed, 'conflict_check', arg)).r.can_override).toBe(true);   // profil kaptan, teknede ortak
    expect((await cfCall(sql, fx.u.captain, 'conflict_check', { ...arg, boat_id: fx.alpha })).r.can_override).toBe(false);
    // talep satırı engellemez; geçmiş tarih engellemez
    expect((await cfCall(sql, fx.u.crew, 'conflict_check', { ...arg, as_request: true })).r.would_block).toBe(false);
    const inactive = await cfCall(sql, fx.u.inactive, 'conflict_check', arg);
    expect([inactive.ok, (inactive as any).error?.constraint_name]).toEqual([false, 'crm_guard_fin_auth']);
    // nearest
    expect(sa.r.nearest).toBe(`${D}T12:15`);
  });

  it('19: _cf_calendar: bağlı değil / bağlı + 5 gün / bağlı + 20 gün / sync_last_run_at 1 gün', async () => {
    const [orig] = await sql`select google_calendar_connected as g, google_last_sync_at as gl, sync_enabled as s, sync_last_run_at as sl
      from boats where id = ${fx.beta}::uuid`;
    const cal = async () => (await sql`select fin._cf_calendar(${fx.beta}::uuid) as c`)[0]!.c as { connected: boolean; stale: boolean };
    try {
      // boat_busy_slots.synced_at yukarıdaki senaryolardan taze olabilir; bu test için eski say
      await sql`update boat_busy_slots set synced_at = now() - interval '100 days' where boat_id = ${fx.beta}::uuid`;
      await sql`update boats set google_calendar_connected = false, sync_enabled = false, google_last_sync_at = null, sync_last_run_at = null where id = ${fx.beta}::uuid`;
      expect(await cal()).toMatchObject({ connected: false, stale: true });
      await sql`update boats set google_calendar_connected = true, google_last_sync_at = now() - interval '5 days' where id = ${fx.beta}::uuid`;
      expect(await cal()).toMatchObject({ connected: true, stale: false });
      await sql`update boats set google_last_sync_at = now() - interval '20 days' where id = ${fx.beta}::uuid`;
      expect(await cal()).toMatchObject({ connected: true, stale: true });
      await sql`update boats set google_calendar_connected = false, sync_enabled = true, sync_last_run_at = now() - interval '1 day' where id = ${fx.beta}::uuid`;
      expect(await cal()).toMatchObject({ connected: true, stale: false });
    } finally {
      await sql`update boats set google_calendar_connected = ${orig!.g}, google_last_sync_at = ${orig!.gl}, sync_enabled = ${orig!.s},
                  sync_last_run_at = ${orig!.sl} where id = ${fx.beta}::uuid`;
    }
  });

  it('20: conflict_buffer çözüm sırası (tekne,ürün) → tekne → ürün → genel → 15', async () => {
    const buf = async (boat: string | null, product: string | null) =>
      Number((await sql`select fin.conflict_buffer(${boat}::uuid, ${product}::uuid) as b`)[0]!.b);
    expect(await buf(fx.alpha, p1)).toBe(15);
    await setBuffer(sql, fx.u.sa, null, null, 10);
    await setBuffer(sql, fx.u.sa, null, p1, 25);
    await setBuffer(sql, fx.u.sa, fx.alpha, null, 20);
    await setBuffer(sql, fx.u.sa, fx.alpha, p1, 30);
    expect(await buf(fx.alpha, p1)).toBe(30);
    expect(await buf(fx.alpha, null)).toBe(20);
    expect(await buf(fx.alpha, p2)).toBe(20);
    expect(await buf(fx.beta, p1)).toBe(25);
    expect(await buf(fx.beta, p2)).toBe(10);
    expect(await buf(fx.beta, null)).toBe(10);
    await setBuffer(sql, fx.u.sa, null, null, null);   // genel satırı sil → varsayılan
    expect(await buf(fx.beta, null)).toBe(15);
    const s = await cfCall(sql, fx.u.sa, 'conflict_settings');
    expect(s.r.default).toBe(15);
    expect(s.r.rows).toHaveLength(3);
  });
});
