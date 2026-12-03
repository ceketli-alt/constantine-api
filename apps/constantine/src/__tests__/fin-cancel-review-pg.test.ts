/**
 * SPEC-FIN F4 inceleme düzeltmeleri (PARCA-F4 §12.5) — gerçek PG. Her blok eski kodda kırılır:
 *  R1 "kayda bağla": hareketsiz eski paralı + iptal edilmiş kayıt 0035 açıkken bağlanır (tembel taşıma cy.fin_cancel altında).
 *  R2 başka teknede talep açan kişi (teknede rolü yok) kendi BEKLEYEN talebini iptal ederek geri çekebilir (0020 v3 yolu).
 *  R3 bekleyen talebi olan rezervasyon silinmez; hedefi yine de silinmiş talep reddedilir / geri çekilir (sonsuza dek "bekliyor" yok).
 *  R4 cancel_state.deletable = 0035 silme bekçisinin kendi koşulu (ters kaydedilmiş hareket "parasız" ama silinemez).
 *  R5 F4 ile iptal edilmiş (reddedilmiş + onaylı talepli) gider formdan yeniden onaylanamaz; yalnız "Geri al".
 * Kurulum: F1 (0029 + 0030) + F4 (0034 + 0035); dosya sonunda kaldırılır. Rezervasyonlar ALPHA, koşu başına uzak günde.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, newBooking, collect, finCall, cols, istDay, type FinFx } from './fin-pg-helpers.js';
import {
  installCancel, uninstallCancel, farDay, execAs, cxCall, openCancel, decide, revert, okR, errOf,
} from './fin-cancel-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F4 inceleme düzeltmeleri (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;

  beforeAll(async () => {
    if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) uninstallCancel(true);
    installCancel(true);
    sql = await openPg(4);
    fx = await loadFinFx(sql);
  });
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try { await sql?.end({ timeout: 5 }); } finally { uninstallCancel(true); }
  });

  const expectDeny = (o: any, constraint: string) => {
    expect(o.ok, `beklenen ret ${constraint}`).toBe(false);
    expect(errOf(o).code, errOf(o).message).toBe('42501');
    expect(errOf(o).constraint, errOf(o).message).toBe(constraint);
  };
  const expectOk = (o: any) => expect(o.ok, String(o.error?.message ?? '') + ' ' + String(o.error?.constraint_name ?? '')).toBe(true);
  const status = async (b: string) => (await cols(sql, b)).status;
  const reqRow = async (id: string) => (await sql`select * from fin.cancel_request where id = ${id}::uuid`)[0] as any;

  describe('R1 kayda bağla (hareketsiz eski paralı kayıt, 0035 açık)', () => {
    it('SA approve_now: tembel taşıma + iadesiz kapora; linked; Geri al çalışır', async () => {
      const b = await newBooking(sql, {
        boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(1), status: 'cancelled',
        payment_status: 'deposit', deposit_amount: 200, deposit_method: 'cash', deposit_collector_id: fx.u.captain,
        deposit_date: istDay(-3),
      });
      expect(suJson<number>(`select count(*) from fin.movement where booking_id = '${b}'`)).toBe(0);
      const st = okR(await cxCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st).toMatchObject({ status: 'cancelled', money: true, legacy: true, s_cash_minor: 20000 });
      const r = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'none', approve_now: true }));
      expect(r).toMatchObject({ mode: 'approved', linked: true });
      expect(await reqRow(r.request.id)).toMatchObject({ status: 'approved', prev_status: 'confirmed', forfeit_minor: '20000' });
      const rows = Array.from(await sql`select kind, amount_minor::int8::text amt, holder_profile_id::text holder
                                          from fin.movement where booking_id = ${b}::uuid order by kind`);
      expect(rows).toEqual([
        { kind: 'forfeit', amt: '20000', holder: fx.u.captain },
        { kind: 'legacy_deposit', amt: '20000', holder: fx.u.captain },
      ]);
      expect(await status(b)).toBe('cancelled');
      // Kayıt bağlandığı için Geri al artık mümkün (iadesiz satır ters kaydedilir, durum onaylıya döner).
      okR(await revert(sql, fx.u.sa, r.request.id));
      expect(await status(b)).toBe('confirmed');
      // Bağlama yalnız taşımaya izin verir: iptal edilmiş kayıtta elle ters kayıt hâlâ kapalı.
      const b2 = await newBooking(sql, {
        boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(2), status: 'cancelled',
        payment_status: 'deposit', deposit_amount: 100, deposit_method: 'cash', deposit_collector_id: fx.u.captain, deposit_date: istDay(-3),
      });
      okR(await openCancel(sql, fx.u.sa, b2, { refund_type: 'full', approve_now: true }));
      const leg = (await sql`select id::text from fin.movement where booking_id = ${b2}::uuid and kind = 'legacy_deposit'`)[0] as any;
      expectDeny(await finCall(sql, fx.u.partner, 'reverse', { movement_id: leg.id, reason: 'düzeltme deneme', client_key: randomUUID() }) as any,
        'crm_guard_fin_cancelled');
    });
  });

  describe('R2 başka teknedeki talebin sahibi', () => {
    const request = async (n: number, requester: string, approval = 'pending') => {
      const b = await newBooking(sql, { boat: fx.alpha, date: farDay(n), approval });
      await sql`update public.bookings set requested_by = ${requester}::uuid, created_by = ${requester}::uuid where id = ${b}::uuid`;
      return b;
    };
    it('teknede rolü olmayan talep eden kendi bekleyen talebini REST\'ten iptal eder (bugünkü 0020 v3 yolu)', async () => {
      const b = await request(10, fx.u.mixed);   // mixed: yalnız BETA ortağı, ALPHA'da rolü yok
      expectOk(await execAs(sql, fx.u.mixed, `update public.bookings set status = 'cancelled' where id = $1::uuid`, [b]));
      expect(await status(b)).toBe('cancelled');
    });
    it('başkasının talebi, onaylanmış talep ve iptalden çıkış hâlâ bekçide', async () => {
      const other = await request(11, fx.u.sa);
      expectDeny(await execAs(sql, fx.u.mixed, `update public.bookings set status = 'cancelled' where id = $1::uuid`, [other]), 'crm_guard_fin_cancel');
      const approved = await request(12, fx.u.mixed, 'approved');
      expectDeny(await execAs(sql, fx.u.mixed, `update public.bookings set status = 'cancelled' where id = $1::uuid`, [approved]), 'crm_guard_fin_cancel');
      const back = await request(13, fx.u.mixed);
      expectOk(await execAs(sql, fx.u.mixed, `update public.bookings set status = 'cancelled' where id = $1::uuid`, [back]));
      const o = await execAs(sql, fx.u.mixed, `update public.bookings set status = 'confirmed' where id = $1::uuid`, [back]);
      expect(o.ok).toBe(false);
    });
  });

  describe('R3 bekleyen talep ve silme', () => {
    it('bekleyen iptal talebi olan parasız rezervasyonu SA silemez', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, date: farDay(20) });
      const q = okR(await openCancel(sql, fx.u.crew, b)).request;
      expect(q.status).toBe('pending');
      expectDeny(await execAs(sql, fx.u.sa, `delete from public.bookings where id = $1::uuid`, [b]), 'crm_guard_fin_delete_pending');
      const st = okR(await cxCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st.deletable).toBe(false);
      // talep sonuçlanınca silinebilir
      okR(await decide(sql, fx.u.partner, q.id, 'reject', 'gerek yok, tur yapılacak'));
      expectOk(await execAs(sql, fx.u.sa, `delete from public.bookings where id = $1::uuid`, [b]));
    });
    it('hedefi yine de silinmiş (sahip / sistem yolu) talep reddedilir ve geri çekilir; listede target_missing', async () => {
      const b1 = await newBooking(sql, { boat: fx.alpha, date: farDay(21) });
      const b2 = await newBooking(sql, { boat: fx.alpha, date: farDay(22) });
      const q1 = okR(await openCancel(sql, fx.u.crew, b1)).request;
      const q2 = okR(await openCancel(sql, fx.u.crew, b2)).request;
      su(['-c', `delete from public.bookings where id in ('${b1}', '${b2}')`]);
      const list = okR(await cxCall(sql, fx.u.partner, 'requests_list', { status: 'pending', target_id: b1 }));
      expect(list.rows[0]).toMatchObject({ id: q1.id, target_missing: true });
      const ap = await decide(sql, fx.u.partner, q1.id, 'approve');
      expect(ap.ok).toBe(false);
      expect(okR(await decide(sql, fx.u.partner, q1.id, 'reject', 'kayıt silinmiş')).request.status).toBe('rejected');
      expect(okR(await decide(sql, fx.u.crew, q2.id, 'withdraw')).request.status).toBe('withdrawn');
      const after = okR(await cxCall(sql, fx.u.partner, 'requests_list', { status: 'pending', boat_id: fx.alpha }));
      expect(after.rows.map((r: any) => r.id)).not.toContain(q1.id);
    });
  });

  describe('R4 cancel_state.deletable = silme bekçisi', () => {
    it('ters kaydedilmiş tek tahsilat: money=false ama deletable=false; SA DELETE bekçide', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(30) });
      const c = await collect(sql, fx.u.partner, b, 300, { business_date: istDay(-1) });
      expect(c.ok).toBe(true);
      const rev = await finCall(sql, fx.u.partner, 'reverse', { movement_id: (c as any).r.movement.id, reason: 'yanlış tahsilat', client_key: randomUUID() });
      expect(rev.ok, String((rev as any).error?.message)).toBe(true);
      const st = okR(await cxCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st.money).toBe(false);
      expect(st.deletable).toBe(false);
      expectDeny(await execAs(sql, fx.u.sa, `delete from public.bookings where id = $1::uuid`, [b]), 'crm_guard_fin_delete_money');
    });
    it('temiz parasız kayıt: SA için deletable=true, ortak için false; eski ödeme sütunu → false', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, date: farDay(31) });
      expect(okR(await cxCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b })).deletable).toBe(true);
      expect(okR(await cxCall(sql, fx.u.partner, 'cancel_state', { target_kind: 'booking', target_id: b })).deletable).toBe(false);
      const l = await newBooking(sql, { boat: fx.alpha, date: farDay(32), payment_status: 'deposit', deposit_amount: 50, deposit_method: 'cash' });
      expect(okR(await cxCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: l })).deletable).toBe(false);
      expectOk(await execAs(sql, fx.u.sa, `delete from public.bookings where id = $1::uuid`, [b]));
    });
  });

  describe('R5 F4 ile iptal edilmiş gider', () => {
    const newExpense = async (st: string) => {
      const id = randomUUID();
      await sql`insert into expenses(id, date, category, amount, currency, status, created_by, boat_id, approved_by, approved_at)
                values (${id}::uuid, ${farDay(40)}::date, 'Yakıt', 250, 'TRY', ${st}::public.expense_status, ${fx.u.crew}::uuid,
                        ${fx.alpha}::uuid, ${st === 'approved' ? fx.u.partner : null}::uuid, ${st === 'approved' ? new Date() : null})`;
      return id;
    };
    const exStatus = async (id: string) => ((await sql`select status::text s from expenses where id = ${id}::uuid`)[0] as any).s;
    it('rejected → approved/pending formdan reddedilir; Geri al çalışır; düz reddedilmiş gider serbest', async () => {
      const e = await newExpense('approved');
      const r = okR(await openCancel(sql, fx.u.sa, e, { target_kind: 'expense', reason_code: 'duplicate', approve_now: true }));
      expect(await exStatus(e)).toBe('rejected');
      expectDeny(await execAs(sql, fx.u.partner, `update expenses set status = 'approved' where id = $1::uuid`, [e]), 'crm_guard_fin_cancel');
      expectDeny(await execAs(sql, fx.u.sa, `update expenses set status = 'pending' where id = $1::uuid`, [e]), 'crm_guard_fin_cancel');
      expectOk(await execAs(sql, fx.u.partner, `update expenses set description = 'not' where id = $1::uuid`, [e]));
      okR(await revert(sql, fx.u.partner, r.request.id));
      expect(await exStatus(e)).toBe('approved');
      const plain = await newExpense('rejected');
      expectOk(await execAs(sql, fx.u.partner, `update expenses set status = 'approved' where id = $1::uuid`, [plain]));
      // Bekleyenin doğrudan iptali (talep approved, direct) de aynı kural: reddedilmiş kalır, Geri al bekliyor'a döndürür.
      const p = await newExpense('pending');
      const rp = okR(await openCancel(sql, fx.u.crew, p, { target_kind: 'expense', reason_code: 'wrong_entry' }));
      expect(rp.mode).toBe('cancelled');
      expectDeny(await execAs(sql, fx.u.partner, `update expenses set status = 'approved' where id = $1::uuid`, [p]), 'crm_guard_fin_cancel');
    });
  });
});
