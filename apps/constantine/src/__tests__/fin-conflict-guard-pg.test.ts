/**
 * SPEC-FIN §6.3, PARCA-F3 §4.6, §7.3 — 0033 tetikleyicisi fin_bookings_conflict_guard (gerçek PG, 0032 + 0033).
 * Geçmiş tarih, iptal/ret, değişmeyen düzenleme geçer; iptalden/retten çıkış ve onay (pending → approved) kontrol edilir;
 * eşitleme / içe aktarma / sahip geri alması / arşivden geri yükleme işaretlenir ve geçer; tek kullanımlık 10 dk'lık izin
 * (kişi + tekne + aralık); aksi halde 23P01 crm_guard_fin_conflict + Türkçe mesaj (misafir adı yok). Acente onayı (talep
 * GUC'u), crm_rest gölge oynatması, F1 ile birlikte, eşzamanlılık, geçmiş çiftler, tampon ayarı, liste/çözüm, doğrudan yazma.
 * Dosya sonunda F3 (ve F1) kaldırılır, sahip satırı temizlenir.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, setOwner, clearOwner, commitAs, asClaim, inTx } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, installFin, uninstallFin, collect, type FinFx } from './fin-pg-helpers.js';
import {
  installConflict, uninstallConflict, conflictOn, conflictOff, cfDay, farDay, newBk, insertAs, execAs, cfCall, setBuffer, clearBuffers,
  newProduct, pgErr,
} from './fin-conflict-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F3 çakışma bekçisi 0033 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let p1: string;
  let agency: string;
  beforeAll(async () => {
    uninstallConflict();
    uninstallFin();
    installConflict(true);
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    p1 = await newProduct(sql, 'FX CF Özel tur');
    const [ag] = await sql`select id::text from agencies where name = 'FX CF Acente' limit 1`;
    agency = (ag?.id as string | undefined) ?? randomUUID();
    if (!ag) await sql`insert into agencies(id, name) values (${agency}::uuid, 'FX CF Acente')`;
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (FIN_PG_ENABLED) { clearOwner(); uninstallConflict(); uninstallFin(); }
  });
  beforeEach(() => clearBuffers());

  const expectConflict = (o: any) => {
    expect(o.ok, 'beklenen çakışma reddi, gelen başarı').toBe(false);
    const e = pgErr(o);
    expect([e.code, e.constraint], e.message).toEqual(['23P01', 'crm_guard_fin_conflict']);
    return e;
  };
  const okOf = (o: any) => expect(o.ok, String(o.error?.message)).toBe(true);
  const openFlags = (booking: string) => suJson<any[]>(`select coalesce(json_agg(to_json(c)), '[]') from fin.booking_conflict c
    where c.booking_id = '${booking}' and c.resolved_at is null`);
  const activeSA = () => suJson<number>(`select count(*) from profiles where role = 'super_admin' and active`);
  const override = (uid: string, boat: string, date: string, start: string | null, dur: number | null, reason = 'müşteri iki tur istedi') =>
    cfCall(sql, uid, 'conflict_grant_override', { boat_id: boat, date, start_time: start, duration_hours: dur, reason });

  it('1: kaptan çakışan INSERT → 23P01, tam Türkçe mesaj (misafir adı yok), detail.hits', async () => {
    const D = farDay(601);
    const a = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, product: p1, guest: 'FX GİZLİ' });
    const o = await insertAs(sql, fx.u.captain, { boat: fx.alpha, date: D, start: '11:00', dur: 2 });
    const e = expectConflict(o);
    const dd = `${D.slice(8, 10)}.${D.slice(5, 7)}`;
    expect(e.message).toBe(`Çakışma: bu teknede ${dd} 10:00–12:00 dolu (FX CF Özel tur). Tur arası tampon 15 dk. En yakın boş saat: 12:15. Yönetici ya da teknenin ortağı gerekçe yazarak yine de kaydedebilir.`);
    expect(e.message).not.toContain('GİZLİ');
    expect(e.detail.hits[0].id).toBe(a);
    expect(e.detail).toMatchObject({ buffer_min: 15, nearest: `${D}T12:15` });
    expect((await sql`select count(*)::int as n from bookings where id = ${o.id}::uuid`)[0]!.n).toBe(0);
  });

  it('2–3: dün geçer; bugün reddedilir', async () => {
    const Y = cfDay(-1);
    await newBk(sql, { boat: fx.beta, date: Y, start: '05:00', dur: 1 });
    okOf(await insertAs(sql, fx.u.mixed, { boat: fx.beta, date: Y, start: '05:00', dur: 1 }));
    const T = cfDay(0);
    // claim'siz kurulum (çakışırsa yalnız işaretlenir)
    await newBk(sql, { boat: fx.beta, date: T, start: '23:00', dur: 0.5 });
    expectConflict(await insertAs(sql, fx.u.mixed, { boat: fx.beta, date: T, start: '23:10', dur: 0.5 }));
  });

  it('4–5: iptal/ret INSERT geçer; iptalden ve retten çıkış yeniden kontrol edilir', async () => {
    const D = farDay(604);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const c = await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: D, start: '10:00', dur: 2, status: 'cancelled' });
    okOf(c);
    expectConflict(await execAs(sql, fx.u.partner, `update bookings set status = 'confirmed' where id = $1::uuid`, [c.id]));
    const r = await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '11:00', dur: 1, approval: 'rejected' });
    okOf(r);
    expectConflict(await execAs(sql, fx.u.sa, `update bookings set approval_status = 'approved' where id = $1::uuid`, [r.id]));
  });

  it('6–7: 0033 öncesi çakışan gelecek çift: not/fiyat/taslak→onay geçer; saat ve tekne değişikliği reddedilir', async () => {
    const D = farDay(606);
    conflictOff();
    let y: string;
    try {
      await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
      y = await newBk(sql, { boat: fx.alpha, date: D, start: '10:30', dur: 2, status: 'draft' });
    } finally { conflictOn(); }
    okOf(await execAs(sql, fx.u.captain, `update bookings set notes = 'not', total_price = 250 where id = $1::uuid`, [y!]));
    okOf(await execAs(sql, fx.u.captain, `update bookings set status = 'confirmed' where id = $1::uuid`, [y!]));
    okOf(await execAs(sql, fx.u.captain, `update bookings set status = 'completed' where id = $1::uuid`, [y!]));
    expectConflict(await execAs(sql, fx.u.captain, `update bookings set start_time = '10:45' where id = $1::uuid`, [y!]));
    expect(openFlags(y!)).toEqual([]);
    // tekne değişikliği dolu tekneye
    const E = farDay(607);
    await newBk(sql, { boat: fx.alpha, date: E, start: '10:00', dur: 2 });
    const b = await newBk(sql, { boat: fx.beta, date: E, start: '10:00', dur: 2 });
    expectConflict(await execAs(sql, fx.u.sa, `update bookings set boat_id = $2::uuid where id = $1::uuid`, [b, fx.alpha]));
  });

  it('8: talep satırı (pending) alınır; approve_booking durur; ortağın izniyle geçer ve izin tüketilir', async () => {
    const D = farDay(608);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const req = await insertAs(sql, fx.u.crew, { boat: fx.alpha, date: D, start: '11:00', dur: 1, approval: 'pending', status: 'draft' });
    okOf(req);
    expectConflict(await execAs(sql, fx.u.partner, `select public.approve_booking($1::uuid)`, [req.id]));
    const ov = await override(fx.u.partner, fx.alpha, D, '11:00', 1);
    okOf(ov);
    okOf(await execAs(sql, fx.u.partner, `select public.approve_booking($1::uuid)`, [req.id]));
    const o = suJson<any>(`select to_json(o) from fin.conflict_override o where id = '${ov.r.id}'`);
    expect(o.consumed_booking_id).toBe(req.id);
    const bc = suJson<any>(`select to_json(c) from fin.booking_conflict c where c.override_id = '${ov.r.id}'`);
    expect(bc).toMatchObject({ source: 'override', booking_id: req.id, flagged_by: fx.u.partner, resolved_by: fx.u.partner, note: 'müşteri iki tur istedi' });
    expect(bc.resolved_at).not.toBeNull();
  });

  it('9–12: izin tek kullanımlık, kişiye özel, süreli ve aralığı kapsamalı', async () => {
    const D = farDay(609);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    okOf(await override(fx.u.sa, fx.alpha, D, '10:00', 2));
    okOf(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    expectConflict(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    // 10: ortağın izni SA'yı geçirmez
    okOf(await override(fx.u.partner, fx.alpha, D, '10:00', 2));
    expectConflict(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    // 11: süresi geçmiş
    const ov = await override(fx.u.sa, fx.alpha, D, '10:00', 2);
    su(['-c', `update fin.conflict_override set expires_at = now() - interval '1 second' where id = '${ov.r.id}'`]);
    expectConflict(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    // 12: kapsam (10:00–11:00 izni 10:00–12:00 kaydını kapsamaz) ve başka tekne
    okOf(await override(fx.u.sa, fx.alpha, D, '10:00', 1));
    expectConflict(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    const E = farDay(610);
    await newBk(sql, { boat: fx.beta, date: E, start: '10:00', dur: 2 });
    okOf(await override(fx.u.sa, fx.alpha, E, '10:00', 2));
    expectConflict(await insertAs(sql, fx.u.sa, { boat: fx.beta, date: E, start: '10:00', dur: 2 }));
  });

  it('13: izin yetkisi ve doğrulama', async () => {
    const D = farDay(611);
    for (const u of [fx.u.captain, fx.u.crew, fx.u.mixed, fx.u.accountant]) {
      const o = await override(u, fx.alpha, D, '10:00', 2);
      expect([o.ok, pgErr(o).code, pgErr(o).constraint]).toEqual([false, '42501', 'crm_guard_fin_role']);
    }
    okOf(await override(fx.u.partner, fx.alpha, D, '10:00', 2));
    okOf(await override(fx.u.sa, fx.alpha, D, '10:00', 2));
    okOf(await override(fx.u.mixed, fx.beta, D, '10:00', 2));
    const past = await override(fx.u.sa, fx.alpha, cfDay(-2), '10:00', 2);
    expect([pgErr(past).code, pgErr(past).message]).toEqual(['P0001', 'bad_date']);
    const short = await override(fx.u.sa, fx.alpha, D, '10:00', 2, 'kısa');
    expect([pgErr(short).code, pgErr(short).message]).toEqual(['P0001', 'bad_reason']);
    const ov = await override(fx.u.sa, fx.alpha, D, null, null);
    expect(ov.r).toMatchObject({ starts_at: `${D}T00:00` });
  });

  it('14: eşitleme (claim yok) çakışan INSERT geçer; işaret + her aktif yöneticiye bir bildirim; yeniden kaydırmada tek satır', async () => {
    const D = farDay(614);
    const a = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const s = await newBk(sql, { boat: fx.alpha, date: D, start: '11:00', dur: 2, status: 'draft', approval: 'pending', guest: 'FX CF SYNC GİZLİ' });
    const fl = openFlags(s);
    expect(fl).toHaveLength(1);
    expect(fl[0]).toMatchObject({ source: 'sync', flagged_by: null });
    expect(fl[0].other_ids).toContain(a);
    const key = `fin_conflict:${fl[0].id}`;
    const notes = suJson<any[]>(`select json_agg(to_json(n)) from notifications n where dedupe_key = '${key}'`);
    expect(notes).toHaveLength(activeSA());
    expect(notes.every((n) => n.type === 'fin_conflict' && n.link === '/finans/cakismalar')).toBe(true);
    expect(JSON.stringify(notes)).not.toContain('GİZLİ');
    await sql`update bookings set start_time = '11:30' where id = ${s}::uuid`;
    const fl2 = openFlags(s);
    expect(fl2).toHaveLength(1);
    expect(fl2[0].id).toBe(fl[0].id);
    expect(fl2[0].starts_at).toContain('11:30');
    expect(suJson<number>(`select count(*) from notifications where dedupe_key like 'fin_conflict:%' and dedupe_key = '${key}'`)).toBe(activeSA());
  });

  it('15: Google içe aktarma (cy.sync_import + claim) → işaret, source import', async () => {
    const D = farDay(615);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const o = await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }, { 'cy.sync_import': '1' });
    okOf(o);
    expect(openFlags(o.id).map((x) => x.source)).toEqual(['import']);
  });

  it('16: sahip geri alması çakışmaya düşürürse geçer; source undo; bildirim yok', async () => {
    const D = farDay(616);
    setOwner(fx.u.sa);
    try {
      const x = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
      okOf(await execAs(sql, fx.u.partner, `update bookings set start_time = '14:00' where id = $1::uuid`, [x]));
      const ch = suJson<any>(`select to_json(c) from audit.change c where table_name = 'bookings' and row_key = '${x}' and op = 'U' order by id desc limit 1`);
      okOf(await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
      const as = (q: string, p: unknown[]) => commitAs(sql, fx.u.sa, (tx) => tx.unsafe(q, p) as Promise<any[]>);
      const p = (await as(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ change_id: ch.id })]))[0].r;
      expect(p.ok, JSON.stringify(p)).toBe(true);
      const r = (await as(`select audit.undo_apply($1::text::jsonb, $2, $3, $4, 'test') as r`,
        [JSON.stringify({ change_id: ch.id }), p.preview_token, true, true]))[0].r;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect((await sql`select to_char(start_time, 'HH24:MI') as t from bookings where id = ${x}::uuid`)[0]!.t).toBe('10:00');
      const fl = openFlags(x);
      expect(fl.map((f) => f.source)).toEqual(['undo']);
      expect(suJson<number>(`select count(*) from notifications where dedupe_key = 'fin_conflict:${fl[0].id}'`)).toBe(0);
    } finally { clearOwner(); }
  });

  it('17: arşivden geri yükleme (cy.restoring) dolu saate düşse de geçer; source restore', async () => {
    const D = farDay(617);
    const z = await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    okOf(await execAs(sql, fx.u.sa, `delete from bookings where id = $1::uuid`, [z]));
    okOf(await insertAs(sql, fx.u.sa, { boat: fx.alpha, date: D, start: '10:00', dur: 2 }));
    const [dr] = await sql`select id from deleted_records where table_name = 'bookings' and record_id = ${z}::uuid order by id desc limit 1`;
    okOf(await execAs(sql, fx.u.sa, `select public.restore_deleted_record($1::bigint)`, [dr!.id]));
    expect(openFlags(z).map((f) => f.source)).toEqual(['restore']);
  });

  describe('acente onayı', () => {
    const newReq = async (date: string, start = '18:00', dur = 2) => {
      const id = randomUUID();
      await sql`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count)
                values (${id}::uuid, ${agency}::uuid, ${fx.alpha}::uuid, ${date}::date, ${start}::time, ${dur}, 4)`;
      return id;
    };
    const approve = (uid: string, req: string, guc: boolean) =>
      execAs(sql, uid, `select public.approve_agency_request($1::uuid, 700, null, $2::uuid)::text as id`, [req, uid],
        guc ? { 'cy.fin_conflict_request': req } : {});

    it('18: GUC\'suz onay kendi talebiyle çakışır (S-5 kanıtı); GUC ile geçer, talep converted', async () => {
      const D = farDay(618);
      const r = await newReq(D);
      expectConflict(await approve(fx.u.partner, r, false));
      const ok = await approve(fx.u.partner, r, true);
      okOf(ok);
      expect((await sql`select status, converted_booking_id::text as b from agency_requests where id = ${r}::uuid`)[0])
        .toMatchObject({ status: 'converted', b: (ok as any).rows[0].id });
    });

    it('19: başka onaylı rezervasyon varken GUC\'lu onay durur; SA izniyle geçer', async () => {
      const D = farDay(619);
      await newBk(sql, { boat: fx.alpha, date: D, start: '18:30', dur: 2 });
      const r = await newReq(D);
      expectConflict(await approve(fx.u.sa, r, true));
      okOf(await override(fx.u.sa, fx.alpha, D, '18:00', 2));
      okOf(await approve(fx.u.sa, r, true));
    });

    it('20: acente talebi INSERT (portal, claim yok) dolu saate her zaman alınır', async () => {
      const D = farDay(620);
      await newBk(sql, { boat: fx.alpha, date: D, start: '18:00', dur: 2 });
      const r = await newReq(D);
      expect((await sql`select status from agency_requests where id = ${r}::uuid`)[0]!.status).toBe('pending');
    });
  });

  it('21: crm_rest gölge oynatma: fin yetki hatası yok; çakışma 23P01 (yetki hatası değil)', async () => {
    const D = farDay(621);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const mine = await newBk(sql, { boat: fx.alpha, date: D, start: '14:00', dur: 2 });
    const noFinPerm = (o: any) => expect(String(o.error?.message ?? '')).not.toMatch(/permission denied/);
    for (const t of ['partner', 'captain', 'crew'] as const) {
      await inTx(sql, async (tx) => {
        const n = await asClaim(tx, fx.u[t], `update bookings set notes = 'crm_rest not' where id = $1::uuid`, [mine], { crmRest: true });
        noFinPerm(n);
        if (t !== 'crew') expect(n.ok, String((n as any).error?.message)).toBe(true);
        const c = await asClaim(tx, fx.u[t], `update bookings set start_time = '11:00' where id = $1::uuid`, [mine], { crmRest: true });
        noFinPerm(c);
        if (t !== 'crew') expect([(c as any).error?.code, (c as any).error?.constraint_name]).toEqual(['23P01', 'crm_guard_fin_conflict']);
        if (t === 'partner') {
          const i = await asClaim(tx, fx.u[t], `insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status)
            values ($1::uuid, $2::uuid, $3::date, '18:00', 2, 'FX CF rest', 100, 'confirmed')`, [randomUUID(), fx.alpha, D], { crmRest: true });
          expect(i.ok, String((i as any).error?.message)).toBe(true);
        }
      });
    }
  });

  it('23: eşzamanlılık: aynı teknede çakışan iki INSERT → tam biri başarılı, diğeri 23P01', async () => {
    const D = farDay(623);
    const b2 = await openPg(2);
    try {
      const ins = (db: postgres.Sql, hold: boolean) => commitAs(db, fx.u.sa, async (tx) => {
        await tx`insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status)
                 values (${randomUUID()}::uuid, ${fx.beta}::uuid, ${D}::date, '10:00', 2, 'FX CF eş', 100, 'confirmed')`;
        if (hold) await tx`select pg_sleep(1)`;
        return [];
      }).then(() => 'ok', (e) => String(e?.code));
      const first = ins(sql, true);
      await new Promise((r) => setTimeout(r, 200));
      const second = ins(b2, false);
      const out = await Promise.all([first, second]);
      expect(out.sort()).toEqual(['23P01', 'ok']);
    } finally { await b2.end({ timeout: 5 }); }
  }, 20_000);

  it('24: geçmiş çakışan çiftler (gece yarısı ve saatsiz dahil) 0033 ile değişmez; düzenlemeleri kontrol edilmez', async () => {
    conflictOff();
    const ids: string[] = [];
    try {
      for (let i = 0; i < 4; i++) {
        const P = cfDay(-700 - i);
        ids.push(await newBk(sql, { boat: fx.alpha, date: P, start: '10:00', dur: 2 }), await newBk(sql, { boat: fx.alpha, date: P, start: '11:00', dur: 2 }));
      }
      const M = cfDay(-710);
      ids.push(await newBk(sql, { boat: fx.alpha, date: M, start: '23:00', dur: 3 }), await newBk(sql, { boat: fx.alpha, date: cfDay(-709), start: '01:00', dur: 1 }));
      const W = cfDay(-711);
      ids.push(await newBk(sql, { boat: fx.alpha, date: W, start: null, dur: null }), await newBk(sql, { boat: fx.alpha, date: W, start: '12:00', dur: 1 }));
    } finally { conflictOn(); }
    const list = `'{${ids.join(',')}}'::uuid[]`;
    const md5 = () => suJson<string>(`select to_json(md5(string_agg(b::text, '' order by id))) from bookings b where id = any(${list})`);
    const before = md5();
    conflictOff(); conflictOn();
    expect(md5()).toBe(before);
    expect(suJson<number>(`select count(*) from fin.booking_conflict where booking_id = any(${list})`)).toBe(0);
    for (const id of ids.slice(0, 4)) {
      okOf(await execAs(sql, fx.u.captain, `update bookings set notes = 'geçmiş not', start_time = '10:30' where id = $1::uuid`, [id]));
    }
  });

  it('25: tampon ayarı: SA yazar (geçmişte aktör SA); ortak/kaptan reddedilir; 241 bad_buffer; sahip geri alması eski değere döner', async () => {
    await setBuffer(sql, fx.u.sa, fx.alpha, null, 30);
    const ch = suJson<any>(`select to_json(c) from audit.change c where table_schema = 'fin' and table_name = 'conflict_setting' order by id desc limit 1`);
    expect(ch).toMatchObject({ actor_id: fx.u.sa });
    for (const u of [fx.u.partner, fx.u.captain]) {
      const o = await cfCall(sql, u, 'conflict_set_setting', { boat_id: fx.alpha, product_id: null, buffer_min: 5 });
      expect([pgErr(o).code, pgErr(o).constraint]).toEqual(['42501', 'crm_guard_fin_role']);
      const g = await cfCall(sql, u, 'conflict_settings');
      expect(pgErr(g).constraint).toBe('crm_guard_fin_role');
    }
    const bad = await cfCall(sql, fx.u.sa, 'conflict_set_setting', { boat_id: fx.alpha, product_id: null, buffer_min: 241 });
    expect([pgErr(bad).code, pgErr(bad).message]).toEqual(['P0001', 'bad_buffer']);
    await setBuffer(sql, fx.u.sa, fx.alpha, null, 45);
    const ch2 = suJson<any>(`select to_json(c) from audit.change c where table_schema = 'fin' and table_name = 'conflict_setting' and op = 'U' order by id desc limit 1`);
    // doğrudan yazma (Ayarlar dışı) reddedilir
    const direct = await execAs(sql, fx.u.sa, `update fin.conflict_setting set buffer_min = 1`);
    expect(pgErr(direct).constraint).toBe('crm_guard_fin_direct');
    setOwner(fx.u.sa);
    try {
      const as = (q: string, p: unknown[]) => commitAs(sql, fx.u.sa, (tx) => tx.unsafe(q, p) as Promise<any[]>);
      const p = (await as(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ change_id: ch2.id })]))[0].r;
      expect(p.ok, JSON.stringify(p)).toBe(true);
      const r = (await as(`select audit.undo_apply($1::text::jsonb, $2, $3, $4, 'test') as r`,
        [JSON.stringify({ change_id: ch2.id }), p.preview_token, false, false]))[0].r;
      expect(r.ok, JSON.stringify(r)).toBe(true);
    } finally { clearOwner(); }
    expect(suJson<number>(`select fin.conflict_buffer('${fx.alpha}', null)`)).toBe(30);
  });

  it('26: liste ve çözüm: SA hepsi; ALPHA ortağı yalnız ALPHA; kaptan red; çözüm tek sefer; BETA ortağı ALPHA satırını çözemez', async () => {
    const D = farDay(626);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const sa = await newBk(sql, { boat: fx.alpha, date: D, start: '11:00', dur: 2, guest: 'FX CF LİSTE' });
    await newBk(sql, { boat: fx.beta, date: D, start: '10:00', dur: 2 });
    const sb = await newBk(sql, { boat: fx.beta, date: D, start: '11:00', dur: 2 });
    const rowA = openFlags(sa)[0];
    const rowB = openFlags(sb)[0];
    const all = await cfCall(sql, fx.u.sa, 'conflicts_list', { status: 'open', limit: 200 });
    okOf(all);
    const ids = all.r.rows.map((r: any) => r.id);
    expect(ids).toEqual(expect.arrayContaining([rowA.id, rowB.id]));
    const mine = all.r.rows.find((r: any) => r.id === rowA.id);
    expect(mine).toMatchObject({ booking_id: sa, booking_exists: true, boat_name: 'FX-ALPHA', guest_name: 'FX CF LİSTE', source: 'sync' });
    expect(mine.others[0]).toMatchObject({ source: 'booking', label: 'tur' });
    const p = await cfCall(sql, fx.u.partner, 'conflicts_list', { status: 'open', limit: 200 });
    expect(p.r.rows.map((r: any) => r.id)).toContain(rowA.id);
    expect(p.r.rows.map((r: any) => r.id)).not.toContain(rowB.id);
    const cap = await cfCall(sql, fx.u.captain, 'conflicts_list', {});
    expect(pgErr(cap).constraint).toBe('crm_guard_fin_role');
    const m = await cfCall(sql, fx.u.mixed, 'conflict_resolve', { id: rowA.id, note: 'deneme' });
    expect(pgErr(m).constraint).toBe('crm_guard_fin_role');
    const r1 = await cfCall(sql, fx.u.partner, 'conflict_resolve', { id: rowA.id, note: 'müşteriyle konuşuldu' });
    okOf(r1);
    expect(r1.r.row).toMatchObject({ resolved_by: fx.u.partner, note: 'müşteriyle konuşuldu' });
    const r2 = await cfCall(sql, fx.u.sa, 'conflict_resolve', { id: rowA.id });
    expect([pgErr(r2).code, pgErr(r2).message]).toEqual(['P0001', 'already_resolved']);
    const nf = await cfCall(sql, fx.u.sa, 'conflict_resolve', { id: randomUUID() });
    expect(pgErr(nf).code).toBe('P0002');
    // sayfalama: limit 1 → next_cursor; ikinci sayfa ilkini içermez
    const pg1 = await cfCall(sql, fx.u.sa, 'conflicts_list', { status: 'all', limit: 1 });
    expect(pg1.r.rows).toHaveLength(1);
    expect(typeof pg1.r.next_cursor).toBe('string');
    const pg2 = await cfCall(sql, fx.u.sa, 'conflicts_list', { status: 'all', limit: 1, cursor: pg1.r.next_cursor });
    expect(pg2.r.rows[0].id).not.toBe(pg1.r.rows[0].id);
  });

  it('27: fin.booking_conflict / conflict_override\'a doğrudan yazma ve silme reddedilir', async () => {
    const ins = await execAs(sql, fx.u.sa, `insert into fin.booking_conflict(booking_id, source) values ($1::uuid, 'sync')`, [randomUUID()]);
    expect(pgErr(ins).constraint).toBe('crm_guard_fin_direct');
    const del = await execAs(sql, fx.u.sa, `delete from fin.booking_conflict`);
    expect(pgErr(del).constraint).toBe('crm_guard_fin_immutable');
    const del2 = await execAs(sql, fx.u.sa, `delete from fin.conflict_override`);
    expect(pgErr(del2).constraint).toBe('crm_guard_fin_immutable');
  });

  it('22: F1 ile birlikte: eşitlemeyle açılmış çakışan taslağa fin.collect geçer (taslak → onaylı değişiklik değil)', async () => {
    installFin(true);   // son test: afterAll önce F3'ü sonra F1'i kaldırır (0029 down F3 kuruluyken durur)
    const D = farDay(622);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const d = await newBk(sql, { boat: fx.alpha, date: D, start: '11:00', dur: 2, status: 'draft' });
    expect(openFlags(d)).toHaveLength(1);
    const c = await collect(sql, fx.u.captain, d, 50);
    expect(c.ok, String((c as any).error?.message)).toBe(true);
    expect((await sql`select status::text from bookings where id = ${d}::uuid`)[0]!.status).toBe('confirmed');
  });
});
