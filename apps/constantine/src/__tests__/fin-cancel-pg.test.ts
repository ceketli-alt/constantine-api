/**
 * SPEC-FIN F4, PARCA-F4 §7.3 — iptal / iade / iadesiz kapora / onaylar / değişiklik talebi / bekçiler (gerçek PG).
 * Kurulum: F1 (0029 + 0030) + F4 (0034 + 0035); "F3 ile" bölümü 0032/0033'ü de kurar ve kaldırır. Dosya sonunda fin kaldırılır.
 * Rezervasyonlar TRY, P = 1000 (aksi yazılmadıkça), koşu başına rastgele uzak günde (farDay). Kişiler: betiğin fx-* kişileri +
 * bu dosyanın açtığı ikinci ALPHA ortağı (p2; afterAll'da ataması silinir, profili pasife alınır).
 * Paralı kalıp (§7.3 #4): A 300 (kaptan, nakit, D−2), B 700 (ortak, havale, D−1) → paid.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, asClaim, inTx, setOwner, clearOwner, commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, loadFinFx, newBooking, collect, finCall, cols, movements, driftOf, ledgerCols, istDay, type FinFx,
} from './fin-pg-helpers.js';
import { installConflict, uninstallConflict, insertAs } from './fin-conflict-helpers.js';
import {
  installCancel, uninstallCancel, farDay, execAs, cxCall, openCancel, decide, revert, changeReq, okR, errOf,
} from './fin-cancel-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F4 iptal, iade ve onaylar (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let p2 = '';

  beforeAll(async () => {
    if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) uninstallCancel(true);
    installCancel(true);
    sql = await openPg(6);
    fx = await loadFinFx(sql);
    p2 = randomUUID();
    await sql`insert into auth.users(id, email) values (${p2}::uuid, ${`fin4-p2-${p2.slice(0, 8)}@test.invalid`})`;
    await sql`update public.profiles set role = 'partner', active = true, full_name = 'FX Ortak 2' where id = ${p2}::uuid`;
    await sql`insert into public.boat_assignments(user_id, boat_id, role) values (${p2}::uuid, ${fx.alpha}::uuid, 'partner')`;
  });
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await sql`delete from public.boat_assignments where user_id = ${p2}::uuid`;
      await sql`update public.profiles set active = false where id = ${p2}::uuid`;
    } finally {
      await sql?.end({ timeout: 5 });
      uninstallCancel(true);
    }
  });

  const D = (n: number) => istDay(n);
  const err = (o: any) => errOf(o);
  const expectDeny = (o: any, constraint: string) => {
    expect(o.ok, `beklenen ret ${constraint}`).toBe(false);
    expect(err(o).code, err(o).message).toBe('42501');
    expect(err(o).constraint, err(o).message).toBe(constraint);
  };
  const expectFail = (o: any, code: string) => {
    expect(o.ok, `beklenen ret ${code}`).toBe(false);
    expect(err(o).code, err(o).message).toBe('P0001');
    expect(err(o).message).toBe(code);
  };

  /** Paralı kalıp: P = 1000 TRY; A 300 kaptan nakit D−2; B 700 ortak havale D−1. */
  async function paid(n: number, o: { price?: number; boat?: string } = {}): Promise<{ b: string; A: string; B: string }> {
    const b = await newBooking(sql, { boat: o.boat ?? fx.alpha, price: o.price ?? 1000, our_share: o.price ?? 1000, date: farDay(n) });
    const a = await collect(sql, fx.u.captain, b, 300, { business_date: D(-2) });
    expect(a.ok, String((a as any).error?.message)).toBe(true);
    const bb = await collect(sql, fx.u.partner, b, 700, { business_date: D(-1), method: 'transfer' });
    expect(bb.ok, String((bb as any).error?.message)).toBe(true);
    return { b, A: (a as any).r.movement.id, B: (bb as any).r.movement.id };
  }
  /** iade / iadesiz satırları; sıra: tür, tutar, tahsil eden (eşit tutarda belirleyici). */
  const moneyRows = async (b: string) => sortRows(Array.from(await sql`select kind, amount_minor::int8::text as amt, holder_profile_id::text as holder, method,
      cash_effect, reverses_id::text as rev from fin.movement where booking_id = ${b}::uuid and kind in ('refund','forfeit')
      order by kind, amount_minor`)) as any[];
  const sortRows = (rows: any[]) => [...rows].sort((x, y) => (x.kind + String(Number(x.amt) + 1e12).padStart(16, '0') + (x.holder ?? ''))
    .localeCompare(y.kind + String(Number(y.amt) + 1e12).padStart(16, '0') + (y.holder ?? '')));
  const reqRow = async (id: string) => (await sql`select * from fin.cancel_request where id = ${id}::uuid`)[0] as any;
  const status = async (b: string) => (await cols(sql, b)).status;

  describe('rol × parasız / paralı', () => {
    for (const t of ['sa', 'partner', 'captain'] as const) {
      it(`1: parasız, ${t} → doğrudan iptal; talep approved + direct + none`, async () => {
        const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(1) });
        const r = okR(await openCancel(sql, fx.u[t], b, { reason_code: 'weather' }));
        expect(r.mode).toBe('cancelled');
        expect(r.calendar_booking).toBe(b);
        expect(await status(b)).toBe('cancelled');
        const q = await reqRow(r.request.id);
        expect(q).toMatchObject({ status: 'approved', direct: true, refund_type: 'none', prev_status: 'confirmed' });
        expect(q.decided_by).toBe(q.requested_by);
        expect(q.decided_by).toBe(fx.u[t]);
      });
    }
    for (const t of ['accountant', 'crew'] as const) {
      it(`2: parasız, ${t} → talep (pending); rezervasyon onaylı kalır`, async () => {
        const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(2) });
        const r = okR(await openCancel(sql, fx.u[t], b));
        expect(r.mode).toBe('requested');
        expect(await status(b)).toBe('confirmed');
        expect((await reqRow(r.request.id)).status).toBe('pending');
      });
    }
    it('3: member (app_role yok) / pasif → crm_guard_fin_auth; BETA ortağı ALPHA rezervasyonunda → crm_guard_fin_role', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(3) });
      expectDeny(await openCancel(sql, fx.u.member, b), 'crm_guard_fin_auth');
      expectDeny(await openCancel(sql, fx.u.inactive, b), 'crm_guard_fin_auth');
      expectDeny(await openCancel(sql, fx.u.mixed, b), 'crm_guard_fin_role');
      expect(await status(b)).toBe('confirmed');
    });
    for (const t of ['sa', 'partner', 'captain', 'accountant', 'crew'] as const) {
      it(`4: paralı, ${t} tam iade → talep; bildirim SA + teknenin ortakları − talep eden; misafir adı yok`, async () => {
        const { b } = await paid(4);
        const r = okR(await openCancel(sql, fx.u[t], b, { refund_type: 'full' }));
        expect(r.mode).toBe('requested');
        expect(await status(b)).not.toBe('cancelled');
        const q = await reqRow(r.request.id);
        expect(q).toMatchObject({ status: 'pending', refund_type: 'full', s_cash_minor: '100000', refund_minor: '100000' });
        const expected = suJson<number>(`select count(*) from (select p.id from profiles p where p.role = 'super_admin' and p.active
            union select ba.user_id from boat_assignments ba join profiles p on p.id = ba.user_id
             where ba.boat_id = '${fx.alpha}' and ba.role = 'partner' and p.active) s where s.id <> '${fx.u[t]}'`);
        const n = Array.from(await sql`select user_id::text, type, title, body, link from notifications where dedupe_key = ${'fin_request:' + q.id}`) as any[];
        expect(n.length).toBe(expected);
        expect(n.every((x) => x.type === 'fin_request' && x.link === '/finans/onaylar' && x.user_id !== fx.u[t])).toBe(true);
        expect(n.every((x) => !/FX FIN/.test(`${x.title} ${x.body}`))).toBe(true);
        expect(n[0].title).toMatch(/^İptal talebi: FX-ALPHA \d{2}\.\d{2}\.\d{4}$/);
        expect(n[0].body).toBe('Misafir iptali · Tam iade');
      });
    }
  });

  describe('onay: iade / iadesiz / kayıt hatası', () => {
    it('5: tam iade onayı (ikinci ortak): iade B −70000 (ortak, havale), A −30000 (kaptan, nakit); S 0; pending; iptal', async () => {
      const { b } = await paid(5);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      const r = okR(await decide(sql, p2, q.id, 'approve'));
      expect(r.summary.S).toBe(0);
      expect(await moneyRows(b)).toEqual(sortRows([
        { kind: 'refund', amt: '-70000', holder: fx.u.partner, method: 'transfer', cash_effect: true, rev: null },
        { kind: 'refund', amt: '-30000', holder: fx.u.captain, method: 'cash', cash_effect: true, rev: null },
      ]));
      const c = await cols(sql, b);
      expect(c).toMatchObject({ status: 'cancelled', payment_status: 'pending', deposit_amount: 0, deposit_collector_id: null,
        payment_collector_id: null, deposit_method: null, payment_method: null, remaining_collector: null });
      const qq = await reqRow(q.id);
      expect(qq).toMatchObject({ status: 'approved', s_cash_minor: '100000', refund_minor: '100000', forfeit_minor: '0', decided_by: p2 });
      expect(qq.movement_ids.length).toBe(2);
      expect(await driftOf(sql, b)).toBeNull();
      // talep edene bildirim
      expect(suJson<number>(`select count(*) from notifications where dedupe_key = 'fin_request_decided:${q.id}' and user_id = '${fx.u.crew}'`)).toBe(1);
    });

    it('6: kısmi 400: B iade −40000 + iadesiz 30000; A iadesiz 30000; S 60000 → deposit 600, kaptan (A), nakit', async () => {
      const { b } = await paid(6);
      const q = okR(await openCancel(sql, fx.u.captain, b, { refund_type: 'partial', refund_amount: '400' })).request;
      okR(await decide(sql, fx.u.partner, q.id, 'approve'));
      expect(await moneyRows(b)).toEqual(sortRows([
        { kind: 'forfeit', amt: '30000', holder: fx.u.captain, method: null, cash_effect: false, rev: null },
        { kind: 'forfeit', amt: '30000', holder: fx.u.partner, method: null, cash_effect: false, rev: null },
        { kind: 'refund', amt: '-40000', holder: fx.u.partner, method: 'transfer', cash_effect: true, rev: null },
      ]));
      expect(await cols(sql, b)).toMatchObject({ status: 'cancelled', payment_status: 'deposit', deposit_amount: 600,
        deposit_collector_id: fx.u.captain, deposit_method: 'cash' });
      expect(await reqRow(q.id)).toMatchObject({ refund_minor: '40000', forfeit_minor: '60000', s_cash_minor: '100000' });
      expect(await driftOf(sql, b)).toBeNull();
    });

    it('7: iadesiz: iadesiz B 70000, A 30000; S 100000; ödeme sütunları değişmez (paid)', async () => {
      const { b } = await paid(7);
      const before = ledgerCols(await cols(sql, b));
      const q = okR(await openCancel(sql, fx.u.partner, b, { refund_type: 'none' })).request;
      const r = okR(await decide(sql, fx.u.sa, q.id, 'approve'));
      expect(r.summary.S).toBe(100000);
      expect(await moneyRows(b)).toEqual(sortRows([
        { kind: 'forfeit', amt: '30000', holder: fx.u.captain, method: null, cash_effect: false, rev: null },
        { kind: 'forfeit', amt: '70000', holder: fx.u.partner, method: null, cash_effect: false, rev: null },
      ]));
      expect(ledgerCols(await cols(sql, b))).toEqual(before);
      expect(await status(b)).toBe('cancelled');
    });

    it('8: kayıt hatası (void, çift kayıt): A ve B ters kaydedilir; iade/iadesiz yok; S 0; void + misafir → bad_request', async () => {
      const { b, A, B } = await paid(8);
      expectFail(await openCancel(sql, fx.u.partner, b, { refund_type: 'void', reason_code: 'guest' }), 'bad_request');
      const q = okR(await openCancel(sql, fx.u.partner, b, { refund_type: 'void', reason_code: 'duplicate' })).request;
      okR(await decide(sql, fx.u.sa, q.id, 'approve'));
      expect(await moneyRows(b)).toEqual([]);
      const rev = Array.from(await sql`select reverses_id::text as r from fin.movement where booking_id = ${b}::uuid and kind = 'reversal' order by 1`).map((x: any) => x.r);
      expect(rev.sort()).toEqual([A, B].sort());
      expect(await cols(sql, b)).toMatchObject({ status: 'cancelled', payment_status: 'pending', deposit_amount: 0 });
      expect(await reqRow(q.id)).toMatchObject({ forfeit_minor: '0', refund_minor: '0' });
    });

    it('9: EUR (kur 35), 3500 TL tahsilat (bc 10000) tam iade → iade EUR −10000, TL −350000; S 0', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 100, our_share: 100, currency: 'EUR', rate: 35, date: farDay(9) });
      expect((await collect(sql, fx.u.captain, b, 3500, { currency: 'TRY' })).ok).toBe(true);
      const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'full', approve_now: true }));
      expect(q.mode).toBe('approved');
      const [m] = Array.from(await sql`select currency, amount_minor::int8::text a, amount_try_minor::int8::text t, amount_bc_minor::int8::text bc
        from fin.movement where booking_id = ${b}::uuid and kind = 'refund'`) as any[];
      expect(m).toEqual({ currency: 'EUR', a: '-10000', t: '-350000', bc: '-10000' });
      expect(q.summary.S).toBe(0);
    });

    it('10: eski kapora (hareketsiz; deposit 200 nakit kaptan): talepte legacy_deposit türetilir; kısmi 50 → iade −5000, iadesiz 15000', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(10), payment_status: 'deposit',
        deposit_amount: 200, deposit_method: 'cash', deposit_collector_id: fx.u.captain, deposit_date: D(-3) });
      const st = okR(await cxCall(sql, fx.u.partner, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st).toMatchObject({ money: true, legacy: true, legacy_no_price: false, s_cash_minor: 20000, allocation: [] });
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'partial', refund_amount: '50' })).request;
      expect((await movements(sql, b)).map((m) => m.kind)).toEqual(['legacy_deposit']);
      okR(await decide(sql, fx.u.partner, q.id, 'approve'));
      expect(await moneyRows(b)).toEqual(sortRows([
        { kind: 'forfeit', amt: '15000', holder: fx.u.captain, method: null, cash_effect: false, rev: null },
        { kind: 'refund', amt: '-5000', holder: fx.u.captain, method: 'cash', cash_effect: true, rev: null },
      ]));
    });

    it('11: fiyatsız eski "ödendi" → crm_guard_fin_legacy_no_price; cancel_state legacy_no_price', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 0, date: farDay(11), payment_status: 'paid', payment_method: 'cash',
        payment_collector_id: fx.u.crew, payment_date: D(-1) });
      const st = okR(await cxCall(sql, fx.u.captain, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st).toMatchObject({ money: true, legacy: true, legacy_no_price: true });
      expectDeny(await openCancel(sql, fx.u.captain, b, { refund_type: 'full' }), 'crm_guard_fin_legacy_no_price');
    });

    it('12: yalnız acente: full → bad_refund (s_cash_minor 0); none onayı → hareket yazılmaz, iptal', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(12) });
      expect((await finCall(sql, fx.u.captain, 'mark_agency', { booking_id: b, client_key: randomUUID() })).ok).toBe(true);
      const o = await openCancel(sql, fx.u.captain, b, { refund_type: 'full' });
      expectFail(o, 'bad_refund');
      expect(err(o).detail).toEqual({ s_cash_minor: 0 });
      const q = okR(await openCancel(sql, fx.u.captain, b, { refund_type: 'none' })).request;
      okR(await decide(sql, fx.u.partner, q.id, 'approve'));
      expect(await moneyRows(b)).toEqual([]);
      expect(await status(b)).toBe('cancelled');
    });

    it('kısmi tutar ≥ alınan → bad_refund; kısmi tutarsız → bad_request; diğer + boş not → bad_request', async () => {
      const { b } = await paid(13);
      expectFail(await openCancel(sql, fx.u.captain, b, { refund_type: 'partial', refund_amount: '1000' }), 'bad_refund');
      expectFail(await openCancel(sql, fx.u.captain, b, { refund_type: 'partial' }), 'bad_request');
      expectFail(await openCancel(sql, fx.u.captain, b, { refund_type: 'full', reason_code: 'other' }), 'bad_request');
      expect(okR(await openCancel(sql, fx.u.captain, b, { refund_type: 'full', reason_code: 'other', note: 'misafir hastalandı' })).mode).toBe('requested');
    });
  });

  describe('yetki, tekrar ve bayatlık', () => {
    it('13: kendi talebi: ortak açar + onaylar → self_approve; ikinci ortak geçer; SA açar + onaylar geçer', async () => {
      const { b } = await paid(14);
      const q = okR(await openCancel(sql, fx.u.partner, b, { refund_type: 'none' })).request;
      expectDeny(await decide(sql, fx.u.partner, q.id, 'approve'), 'crm_guard_fin_self_approve');
      expect(okR(await decide(sql, p2, q.id, 'approve')).ok).toBe(true);
      const { b: b2 } = await paid(15);
      const q2 = okR(await openCancel(sql, fx.u.sa, b2, { refund_type: 'none' })).request;
      expect(okR(await decide(sql, fx.u.sa, q2.id, 'approve')).ok).toBe(true);
    });

    it('14: onaycı yetkisi: kaptan / tayfa / muhasebeci / BETA ortağı → crm_guard_fin_role', async () => {
      const { b } = await paid(16);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      for (const t of ['captain', 'crew', 'accountant', 'mixed'] as const) {
        expectDeny(await decide(sql, fx.u[t], q.id, 'approve'), 'crm_guard_fin_role');
      }
      expect((await reqRow(q.id)).status).toBe('pending');
    });

    it('15: ikinci talep → request_pending (detail); bekleyen iptal varken değişiklik talebi → request_pending; çift bekleyen INSERT → unique', async () => {
      const { b } = await paid(17);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      const o = await openCancel(sql, fx.u.captain, b, { refund_type: 'none' });
      expectFail(o, 'request_pending');
      expect(err(o).detail).toMatchObject({ request_id: q.id, kind: 'cancel' });
      expectFail(await changeReq(sql, fx.u.captain, b, { total_price: '1200' }), 'request_pending');
      const r = su(['-c', `insert into fin.cancel_request(target_kind, target_id, refund_type, currency, reason_code, prev_status, requested_by, client_key)
        values ('booking', '${b}', 'none', 'TRY', 'guest', 'confirmed', '${fx.u.sa}', gen_random_uuid())`], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('cancel_request_one_pending');
    });

    it('client_key tekrarı: aynı kişi + hedef → replay; başka hedef → crm_guard_fin_client_key', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(18) });
      const k = randomUUID();
      const r1 = okR(await openCancel(sql, fx.u.crew, b, { client_key: k }));
      const r2 = okR(await openCancel(sql, fx.u.crew, b, { client_key: k }));
      expect(r2).toMatchObject({ replay: true, mode: 'requested' });
      expect(r2.request.id).toBe(r1.request.id);
      const b2 = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(18) });
      expectDeny(await openCancel(sql, fx.u.crew, b2, { client_key: k }), 'crm_guard_fin_client_key');
    });

    it('16: bayat talep (A 300 → deposit; kısmi 200; sonra tayfa 100 tahsilat) → request_stale money_changed; bekliyor kalır; ret geçer', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(19) });
      expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
      const q = okR(await openCancel(sql, fx.u.captain, b, { refund_type: 'partial', refund_amount: '200' })).request;
      expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
      const o = await decide(sql, fx.u.partner, q.id, 'approve');
      expectFail(o, 'request_stale');
      expect(err(o).detail).toMatchObject({ reason: 'money_changed' });
      expect((await reqRow(q.id)).status).toBe('pending');
      expect(await moneyRows(b)).toEqual([]);
      expect(okR(await decide(sql, fx.u.partner, q.id, 'reject', 'tahsilat değişti')).request.status).toBe('rejected');
    });

    it('17: bayat: rezervasyon arada eşitlemeyle iptal edildi → request_stale already_cancelled', async () => {
      const { b } = await paid(20);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      await sql`update public.bookings set status = 'cancelled' where id = ${b}::uuid`;   // claim'siz (eşitleme)
      const o = await decide(sql, fx.u.partner, q.id, 'approve');
      expectFail(o, 'request_stale');
      expect(err(o).detail).toMatchObject({ reason: 'already_cancelled' });
    });

    it('18: geri çekme: talep eden → withdrawn; başkası → crm_guard_fin_role; ikinci kez → request_closed', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(21) });
      const q = okR(await openCancel(sql, fx.u.crew, b)).request;
      expectDeny(await decide(sql, fx.u.partner, q.id, 'withdraw'), 'crm_guard_fin_role');
      const r = okR(await decide(sql, fx.u.crew, q.id, 'withdraw'));
      expect(r.request.status).toBe('withdrawn');
      expect(r.request.decided_by).toBeNull();
      expectFail(await decide(sql, fx.u.crew, q.id, 'withdraw'), 'request_closed');
      expectFail(await decide(sql, fx.u.partner, q.id, 'approve'), 'request_closed');
    });

    it('19: ret: not 4 harf → bad_reason; 5+ → rejected; talep edene bildirim', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(22) });
      const q = okR(await openCancel(sql, fx.u.accountant, b)).request;
      expectFail(await decide(sql, fx.u.partner, q.id, 'reject', 'kısa'), 'bad_reason');
      expectDeny(await decide(sql, fx.u.accountant, q.id, 'reject', 'kendi talebim'), 'crm_guard_fin_role');
      expect(okR(await decide(sql, fx.u.partner, q.id, 'reject', 'tur yapılacak')).request.status).toBe('rejected');
      expect(suJson<number>(`select count(*) from notifications where dedupe_key = 'fin_request_decided:${q.id}' and user_id = '${fx.u.accountant}'`)).toBe(1);
      expect(await status(b)).toBe('confirmed');
      // ortak kendi talebini reddedemez (geri çeker)
      const q2 = okR(await openCancel(sql, fx.u.partner, (await paid(22)).b, { refund_type: 'none' })).request;
      expectDeny(await decide(sql, fx.u.partner, q2.id, 'reject', 'kendi talebim'), 'crm_guard_fin_self_approve');
      expect(okR(await decide(sql, fx.u.partner, q2.id, 'withdraw')).request.status).toBe('withdrawn');
    });
  });

  describe('Geri al', () => {
    it('20: kısmi iptalin Geri alı (ortak): 3 satır ters, onaylı, S 100000 → paid, sütunlar iptal öncesi; ikinci → request_closed; kaptan → role', async () => {
      const { b } = await paid(23);
      const before = ledgerCols(await cols(sql, b));
      const q = okR(await openCancel(sql, fx.u.captain, b, { refund_type: 'partial', refund_amount: '400' })).request;
      okR(await decide(sql, fx.u.partner, q.id, 'approve'));
      expectDeny(await revert(sql, fx.u.captain, q.id), 'crm_guard_fin_role');
      const st = okR(await cxCall(sql, fx.u.partner, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st.last_cancel).toMatchObject({ id: q.id, status: 'approved', can_revert: true, refund_type: 'partial' });
      const r = okR(await revert(sql, fx.u.partner, q.id));
      expect(r.calendar_booking).toBe(b);
      expect(r.summary.S).toBe(100000);
      const c = await cols(sql, b);
      expect(c.status).toBe('confirmed');
      expect(ledgerCols(c)).toEqual(before);
      const qq = await reqRow(q.id);
      expect(qq).toMatchObject({ status: 'reverted', reverted_by: fx.u.partner, revert_reason: 'yanlışlıkla iptal' });
      expect(qq.revert_movement_ids.length).toBe(3);
      expect(suJson<number>(`select count(*) from fin.movement m where m.booking_id = '${b}' and m.kind in ('refund','forfeit')
        and not exists (select 1 from fin.movement r where r.reverses_id = m.id)`)).toBe(0);
      expectFail(await revert(sql, fx.u.partner, q.id), 'request_closed');
      expect(await driftOf(sql, b)).toBeNull();
      // yeni iptal açılabilir
      expect(okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'none' })).mode).toBe('requested');
    });

    it('22: Geri al (void): durum döner, hareket değişmez (ters kaydın tersi alınmaz), void_note', async () => {
      const { b } = await paid(24);
      const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'void', reason_code: 'wrong_entry', approve_now: true })).request;
      const n0 = (await movements(sql, b)).length;
      const r = okR(await revert(sql, fx.u.sa, q.id));
      expect(r.void_note).toBe('Tahsilatlar yeniden girilmeli');
      expect((await movements(sql, b)).length).toBe(n0);
      expect(await cols(sql, b)).toMatchObject({ status: 'confirmed', payment_status: 'pending' });
    });

    it('parasız doğrudan iptalin Geri alı: önceki duruma (completed) döner', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(25), status: 'completed' });
      const q = okR(await openCancel(sql, fx.u.captain, b)).request;
      expect(q.prev_status).toBe('completed');
      okR(await revert(sql, fx.u.partner, q.id));
      expect(await status(b)).toBe('completed');
    });
  });

  describe('0035 bekçileri', () => {
    it('23: eşitleme iptali (claim yok) geçer', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(26) });
      await sql`update public.bookings set status = 'cancelled' where id = ${b}::uuid`;
      expect(await status(b)).toBe('cancelled');
    });

    it('24: REST status=cancelled (claim\'li ortak / SA) → crm_guard_fin_cancel', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(27) });
      for (const u of [fx.u.partner, fx.u.sa, fx.u.crew]) {
        const o = await execAs(sql, u, `update bookings set status = 'cancelled' where id = $1::uuid`, [b]);
        expectDeny(o, 'crm_guard_fin_cancel');
        expect(err(o).message).toBe("Rezervasyon yalnız 'İptal et' düğmesiyle iptal edilir.");
      }
      expect(await status(b)).toBe('confirmed');
    });

    it('25: REST cancelled → confirmed (claim\'li SA) → crm_guard_fin_cancel (Geri al mesajı)', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(28) });
      okR(await openCancel(sql, fx.u.captain, b));
      const o = await execAs(sql, fx.u.sa, `update bookings set status = 'confirmed' where id = $1::uuid`, [b]);
      expectDeny(o, 'crm_guard_fin_cancel');
      expect(err(o).message).toBe("İptal edilmiş rezervasyon formdan açılamaz; 'Geri al'ı kullanın.");
    });

    it('26: değişmeyen tutar alanlarıyla kayıt (hareketli, kaptan) geçer', async () => {
      const { b } = await paid(29);
      const [r] = await sql`select total_price, our_share, currency, exchange_rate, boat_id from bookings where id = ${b}::uuid`;
      const o = await execAs(sql, fx.u.captain, `update bookings set total_price = $2, our_share = $3, currency = $4, exchange_rate = $5,
        boat_id = $6::uuid, notes = 'not değişti', status = status where id = $1::uuid`,
        [b, r!.total_price, r!.our_share, r!.currency, r!.exchange_rate, r!.boat_id]);
      expect(o.ok, err(o).message).toBe(true);
    });

    it('27: tutar değişikliği kaptan / muhasebeci → crm_guard_fin_change (total_price); SA geçer ve özet yenilenir', async () => {
      const { b } = await paid(30);
      for (const u of [fx.u.captain, fx.u.accountant, fx.u.partner]) {
        const o = await execAs(sql, u, `update bookings set total_price = 1200 where id = $1::uuid`, [b]);
        expectDeny(o, 'crm_guard_fin_change');
        expect((o as any).error?.column_name).toBe('total_price');
      }
      expectDeny(await execAs(sql, fx.u.captain, `update bookings set boat_id = $2::uuid where id = $1::uuid`, [b, fx.beta]), 'crm_guard_fin_change');
      const o = await execAs(sql, fx.u.sa, `update bookings set total_price = 1200, total_price_try = 1200 where id = $1::uuid`, [b]);
      expect(o.ok, err(o).message).toBe(true);
      expect(await cols(sql, b)).toMatchObject({ total_price: 1200, payment_status: 'deposit', deposit_amount: 1000 });
    });

    it('28: ilk fiyat muafiyeti: fiyat 0 + tayfa 200 → kaptan fiyat girer (deposit 200); muhasebeci → change; fiyat varken kaptan → change', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 0, date: farDay(31) });
      expect((await collect(sql, fx.u.crew, b, 200)).ok).toBe(true);
      expectDeny(await execAs(sql, fx.u.accountant, `update bookings set total_price = 1000, our_share = 1000 where id = $1::uuid`, [b]), 'crm_guard_fin_change');
      const o = await execAs(sql, fx.u.captain, `update bookings set total_price = 1000, our_share = 1000, total_price_try = 1000, our_share_try = 1000 where id = $1::uuid`, [b]);
      expect(o.ok, err(o).message).toBe(true);
      expect(await cols(sql, b)).toMatchObject({ total_price: 1000, payment_status: 'deposit', deposit_amount: 200 });
      expectDeny(await execAs(sql, fx.u.captain, `update bookings set total_price = 1100 where id = $1::uuid`, [b]), 'crm_guard_fin_change');
    });

    it('33: silme: ortak parasız → crm_guard_fin_delete; SA parasız geçer (arşiv +1); SA hareketli / eski "ödendi" → delete_money', async () => {
      const b1 = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(32) });
      expectDeny(await execAs(sql, fx.u.partner, `delete from bookings where id = $1::uuid`, [b1]), 'crm_guard_fin_delete');
      const n0 = suJson<number>(`select count(*) from deleted_records where table_name = 'bookings' and record_id = '${b1}'`);
      const o = await execAs(sql, fx.u.sa, `delete from bookings where id = $1::uuid`, [b1]);
      expect(o.ok, err(o).message).toBe(true);
      expect(suJson<number>(`select count(*) from deleted_records where table_name = 'bookings' and record_id = '${b1}'`)).toBe(n0 + 1);
      const { b: b2 } = await paid(33);
      expectDeny(await execAs(sql, fx.u.sa, `delete from bookings where id = $1::uuid`, [b2]), 'crm_guard_fin_delete_money');
      const b3 = await newBooking(sql, { boat: fx.alpha, price: 500, date: farDay(33), payment_status: 'paid', payment_method: 'cash' });
      expectDeny(await execAs(sql, fx.u.sa, `delete from bookings where id = $1::uuid`, [b3]), 'crm_guard_fin_delete_money');
      expect(suJson<number>(`select count(*) from deleted_records where table_name = 'bookings' and record_id = '${b2}'`)).toBe(0);
    });

    it('37: hareket bekçileri: ortak iade satırını ters kaydedemez; iptaldeki tahsilatı ters kaydedemez; collect → inactive; doğrudan refund INSERT → cancel_rows', async () => {
      const { b, A } = await paid(34);
      const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'partial', refund_amount: '100', approve_now: true })).request;
      const [ref] = Array.from(await sql`select id::text from fin.movement where booking_id = ${b}::uuid and kind = 'refund'`) as any[];
      expectDeny(await finCall(sql, fx.u.partner, 'reverse', { movement_id: ref.id, reason: 'düzeltme deneme', client_key: randomUUID() }) as any, 'crm_guard_fin_cancel_rows');
      expectDeny(await finCall(sql, fx.u.partner, 'reverse', { movement_id: A, reason: 'düzeltme deneme', client_key: randomUUID() }) as any, 'crm_guard_fin_cancelled');
      expectDeny(await collect(sql, fx.u.captain, b, 50) as any, 'crm_guard_fin_inactive');
      const o = await execAs(sql, fx.u.sa, `insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor,
          amount_bc_minor, method, cash_effect, reason, business_date, created_by, client_key)
        values ('refund', $1::uuid, -100, 'TRY', 1, 'booking', -100, -100, 'cash', true, 'x', current_date, $2::uuid, gen_random_uuid())`,
        [b, fx.u.sa], { 'cy.fin_api': '1' });
      expectDeny(o, 'crm_guard_fin_cancel_rows');
      expect(q.status).toBe('approved');
    });

    it('38: talep tablosu bekçisi: cy.fin_api yok → direct; DELETE → immutable; approved → pending → request_state', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(35) });
      const q = okR(await openCancel(sql, fx.u.captain, b)).request;
      expectDeny(await execAs(sql, fx.u.sa, `insert into fin.cancel_request(target_kind, target_id, refund_type, currency, reason_code, prev_status, requested_by, client_key)
        values ('booking', $1::uuid, 'none', 'TRY', 'guest', 'confirmed', $2::uuid, gen_random_uuid())`, [b, fx.u.sa]), 'crm_guard_fin_direct');
      expectDeny(await execAs(sql, fx.u.sa, `update fin.cancel_request set note = 'x' where id = $1::uuid`, [q.id]), 'crm_guard_fin_direct');
      expectDeny(await execAs(sql, fx.u.sa, `delete from fin.cancel_request where id = $1::uuid`, [q.id], { 'cy.fin_api': '1' }), 'crm_guard_fin_immutable');
      expectDeny(await execAs(sql, fx.u.sa, `update fin.cancel_request set status = 'pending', decided_by = null, decided_at = null where id = $1::uuid`,
        [q.id], { 'cy.fin_api': '1' }), 'crm_guard_fin_request_state');
      expectDeny(await execAs(sql, fx.u.sa, `update fin.cancel_request set target_id = gen_random_uuid() where id = $1::uuid`,
        [q.id], { 'cy.fin_api': '1' }), 'crm_guard_fin_request_state');
    });

    it('39: crm_rest rolüyle: hareketli rezervasyonda not PATCH ve gider notu geçer (fin yetki hatası yok); status=cancelled → crm_guard_fin_cancel', async () => {
      const { b } = await paid(36);
      const e = randomUUID();
      await sql`insert into expenses(id, date, category, amount, currency, status, created_by, boat_id)
                values (${e}::uuid, ${farDay(36)}::date, 'Yakıt', 100, 'TRY', 'approved', ${fx.u.partner}::uuid, ${fx.alpha}::uuid)`;
      for (const t of ['partner', 'captain'] as const) {
        await inTx(sql, async (tx) => {
          const n = await asClaim(tx, fx.u[t], `update bookings set notes = 'crm_rest not' where id = $1::uuid`, [b], { crmRest: true });
          expect(n.ok, String((n as any).error?.message)).toBe(true);
          const x = await asClaim(tx, fx.u[t], `update expenses set description = 'not' where id = $1::uuid`, [e], { crmRest: true });
          expect(String((x as any).error?.message ?? '')).not.toMatch(/permission denied|schema fin/);
          if (t === 'partner') expect(x.ok, String((x as any).error?.message)).toBe(true);
          const c = await asClaim(tx, fx.u[t], `update bookings set status = 'cancelled' where id = $1::uuid`, [b], { crmRest: true });
          expect(c.ok).toBe(false);
          expect((c as any).error?.code).toBe('42501');
          expect((c as any).error?.constraint_name).toBe('crm_guard_fin_cancel');
        });
      }
    });
  });

  describe('değişiklik talebi', () => {
    it('29: kaptan {total_price: 1200.00} → ortak onay: fiyat 1200, TL karşılığı SQL ile, özet deposit; from = to_jsonb metni', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(37) });
      expect((await collect(sql, fx.u.captain, b, 1000)).ok).toBe(true);
      const r = okR(await changeReq(sql, fx.u.captain, b, { total_price: '1200.00' }, 'ekstra saat'));
      expect(r.request.field_changes.total_price).toEqual({ from: '1000.00', to: '1200.00' });
      expect(r.warnings).toEqual([]);
      const n = Array.from(await sql`select body from notifications where dedupe_key = ${'fin_request:' + r.request.id}`) as any[];
      expect(n[0].body).toBe('Fiyat 1000,00 → 1200,00 TRY');
      expectDeny(await decide(sql, fx.u.captain, r.request.id, 'approve'), 'crm_guard_fin_role');
      okR(await decide(sql, fx.u.partner, r.request.id, 'approve'));
      expect(await cols(sql, b)).toMatchObject({ total_price: 1200, total_price_try: 1200, payment_status: 'deposit', deposit_amount: 1000 });
      expect((await sql`select status from fin.change_request where id = ${r.request.id}::uuid`)[0]!.status).toBe('approved');
      // fiyat alınanın altına → uyarı
      const r2 = okR(await changeReq(sql, fx.u.captain, b, { total_price: '500' }));
      expect(r2.warnings).toEqual(['below_collected']);
    });

    it('30: değişiklik bayat: talep sonrası SA fiyatı değiştirdi → request_stale', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(38) });
      expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
      const r = okR(await changeReq(sql, fx.u.accountant, b, { our_share: '800' }));
      okR(await execAs(sql, fx.u.sa, `update bookings set total_price = 1100 where id = $1::uuid`, [b]) as any);
      // our_share değişmedi → onay geçer (yalnız talepteki alanlar karşılaştırılır)
      expect(okR(await decide(sql, fx.u.partner, r.request.id, 'approve')).ok).toBe(true);
      const r2 = okR(await changeReq(sql, fx.u.accountant, b, { total_price: '1500' }));
      okR(await execAs(sql, fx.u.sa, `update bookings set total_price = 1150 where id = $1::uuid`, [b]) as any);
      const o = await decide(sql, fx.u.partner, r2.request.id, 'approve');
      expectFail(o, 'request_stale');
    });

    it('31: para birimi talebi (canlı hareket) → currency_locked; hareketsiz → not_needed; SA → not_needed; aynı değer → nothing_to_change', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(39) });
      expectFail(await changeReq(sql, fx.u.captain, b, { total_price: '1200' }), 'not_needed');
      expect((await collect(sql, fx.u.captain, b, 100)).ok).toBe(true);
      expectFail(await changeReq(sql, fx.u.captain, b, { currency: 'EUR' }), 'currency_locked');
      expectFail(await changeReq(sql, fx.u.sa, b, { total_price: '1200' }), 'not_needed');
      expectFail(await changeReq(sql, fx.u.captain, b, { total_price: '1000.00' }), 'nothing_to_change');
      expectDeny(await changeReq(sql, fx.u.crew, b, { total_price: '1200' }), 'crm_guard_fin_role');
      expectFail(await changeReq(sql, fx.u.captain, b, { total_price: '12.345' }), 'bad_request');
    });
  });

  describe('giderler', () => {
    const newExpense = async (status: string, createdBy: string) => {
      const id = randomUUID();
      await sql`insert into expenses(id, date, category, amount, currency, status, created_by, boat_id, approved_by, approved_at)
                values (${id}::uuid, ${farDay(40)}::date, 'Yakıt', 250, 'TRY', ${status}::public.expense_status, ${createdBy}::uuid,
                        ${fx.alpha}::uuid, ${status === 'approved' ? fx.u.partner : null}::uuid, ${status === 'approved' ? new Date() : null})`;
      return id;
    };
    const exStatus = async (id: string) => (await sql`select status::text s, approved_by::text a from expenses where id = ${id}::uuid`)[0] as any;

    it('34: bekleyen gider → oluşturan doğrudan iptal; onaylı gider → tayfa talep, ortak onay (approved_by korunur), Geri al → onaylı', async () => {
      const e1 = await newExpense('pending', fx.u.crew);
      const r1 = okR(await openCancel(sql, fx.u.crew, e1, { target_kind: 'expense', reason_code: 'duplicate' }));
      expect(r1.mode).toBe('cancelled');
      expect((await exStatus(e1)).s).toBe('rejected');
      expect(await reqRow(r1.request.id)).toMatchObject({ status: 'approved', direct: true, refund_type: 'none' });
      const e2 = await newExpense('approved', fx.u.crew);
      expectFail(await openCancel(sql, fx.u.crew, e2, { target_kind: 'expense', reason_code: 'guest' }), 'bad_request');
      const r2 = okR(await openCancel(sql, fx.u.crew, e2, { target_kind: 'expense', reason_code: 'wrong_entry' }));
      expect(r2.mode).toBe('requested');
      expect((await exStatus(e2)).s).toBe('approved');
      okR(await decide(sql, fx.u.partner, r2.request.id, 'approve'));
      expect(await exStatus(e2)).toEqual({ s: 'rejected', a: fx.u.partner });
      const st = okR(await cxCall(sql, fx.u.partner, 'cancel_state', { target_kind: 'expense', target_id: e2 }));
      expect(st.last_cancel).toMatchObject({ can_revert: true });
      okR(await revert(sql, fx.u.partner, r2.request.id));
      expect((await exStatus(e2)).s).toBe('approved');
      expect((await reqRow(r2.request.id)).status).toBe('reverted');
    });

    it('35: gider REST: ortak approved → rejected / pending → crm_guard_fin_cancel; pending → rejected geçer; DELETE kuralları; claim\'siz geçer', async () => {
      const e = await newExpense('approved', fx.u.crew);
      expectDeny(await execAs(sql, fx.u.partner, `update expenses set status = 'rejected' where id = $1::uuid`, [e]), 'crm_guard_fin_cancel');
      expectDeny(await execAs(sql, fx.u.partner, `update expenses set status = 'pending' where id = $1::uuid`, [e]), 'crm_guard_fin_cancel');
      const p = await newExpense('pending', fx.u.crew);
      expect((await execAs(sql, fx.u.partner, `update expenses set status = 'rejected' where id = $1::uuid`, [p])).ok).toBe(true);
      expectDeny(await execAs(sql, fx.u.partner, `delete from expenses where id = $1::uuid`, [e]), 'crm_guard_fin_delete');
      expect((await execAs(sql, fx.u.sa, `delete from expenses where id = $1::uuid`, [e])).ok).toBe(true);
      const g = await newExpense('approved', fx.u.crew);
      await sql`update expenses set status = 'rejected' where id = ${g}::uuid`;     // üretici / gece işi (claim yok)
      expect((await exStatus(g)).s).toBe('rejected');
    });
  });

  describe('sahip geri alması (36), denetim (40)', () => {
    const lastChange = (where: string) => suJson<any>(`select to_json(c) from audit.change c where ${where} order by c.id desc limit 1`);
    const ownerAs = (q: string, p: unknown[]) => commitAs(sql, fx.u.sa, (tx) => tx.unsafe(q, p) as Promise<any[]>);
    const preview = async (t: object) => (await ownerAs(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify(t)]))[0].r;
    const apply = async (t: object) => {
      const p = await preview(t);
      if (!p.ok) return { ok: false, preview: p };
      try {
        return (await ownerAs(`select audit.undo_apply($1::text::jsonb, $2, true, true, 'test') as r`, [JSON.stringify(t), p.preview_token]))[0].r;
      } catch (e: any) { return { ok: false, error: e, text: `${e?.message} ${e?.constraint_name ?? ''} ${e?.detail ?? ''}` }; }
    };
    beforeAll(() => setOwner(fx.u.sa));
    afterAll(() => clearOwner());

    it('36a: parasız rezervasyonun oluşturulması geri alınır (eşitleme takvimli → iptal eylemi) → cancelled (talep satırı yok)', async () => {
      const id = randomUUID();
      okR(await execAs(sql, fx.u.partner, `insert into bookings(id, boat_id, date, guest_name, total_price, status, sync_calendar_event_id, sync_origin)
        values ($1::uuid, $2::uuid, $3::date, 'FX FIN', 100, 'confirmed', 'fx-sync-ev', 'crm')`, [id, fx.alpha, farDay(41)]) as any);
      const ch = lastChange(`table_name = 'bookings' and row_key = '${id}' and op = 'I'`);
      const r = await apply({ change_id: ch.id });
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(await status(id)).toBe('cancelled');
      expect(suJson<number>(`select count(*) from fin.cancel_request where target_id = '${id}'`)).toBe(0);
    });

    it('36b: paralı rezervasyonun oluşturulması geri alınamaz (0030 crm_guard_fin_undo_cancel)', async () => {
      const id = randomUUID();
      okR(await execAs(sql, fx.u.partner, `insert into bookings(id, boat_id, date, guest_name, total_price, status, sync_calendar_event_id, sync_origin)
        values ($1::uuid, $2::uuid, $3::date, 'FX FIN', 100, 'confirmed', 'fx-sync-ev', 'crm')`, [id, fx.alpha, farDay(42)]) as any);
      expect((await collect(sql, fx.u.captain, id, 50)).ok).toBe(true);
      const ch = lastChange(`table_name = 'bookings' and row_key = '${id}' and op = 'I'`);
      const r: any = await apply({ change_id: ch.id });
      expect(r.ok).toBe(false);
      expect(String(r.error?.constraint_name ?? JSON.stringify(r)), r.text).toContain('crm_guard_fin_undo_cancel');
      expect(await status(id)).toBe('confirmed');
    });

    it('36c/d/e: onaylı kısmi iptalin yalnız durum değişikliği → undo_revert; onay toplu işi ve talep satırı → not_undoable', async () => {
      const { b } = await paid(43);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'partial', refund_amount: '200' })).request;
      okR(await decide(sql, fx.u.partner, q.id, 'approve'));
      const st = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U' and 'status' = any(changed_cols)`);
      const r1: any = await apply({ change_id: st.id });
      expect(r1.ok).toBe(false);
      expect(String(r1.error?.constraint_name ?? JSON.stringify(r1)), r1.text).toMatch(/crm_guard_fin_undo_revert/);
      expect(await status(b)).toBe('cancelled');
      const r2: any = await apply({ txid: Number(st.txid) });
      expect(r2.ok).toBe(false);
      expect(JSON.stringify(r2.preview ?? r2) + (r2.text ?? '')).toContain('not_undoable');
      const rq = lastChange(`table_schema = 'fin' and table_name = 'cancel_request' and row_key = '${q.id}' and op = 'U'`);
      const r3: any = await apply({ change_id: rq.id });
      expect(r3.ok).toBe(false);
      expect(JSON.stringify(r3.preview ?? r3) + (r3.text ?? '')).toContain('not_undoable');
      // 40: denetim aktörü
      const ins = lastChange(`table_schema = 'fin' and table_name = 'cancel_request' and row_key = '${q.id}' and op = 'I'`);
      expect(ins.actor_id).toBe(fx.u.crew);
      expect(rq.actor_id).toBe(fx.u.partner);
    });
  });

  describe('eşzamanlılık (41), milat (42), rapor', () => {
    it('41: iki onaycı aynı talebi aynı anda onaylar → biri approved, diğeri request_closed', async () => {
      const { b } = await paid(44);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      const slow = sql.begin(async (tx: any) => {
        await tx`select set_config('request.jwt.claim.sub', ${fx.u.partner}, true)`;
        await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
        const r = await tx.unsafe(`select fin.request_decide($1::text::jsonb) as r`, [JSON.stringify({ id: q.id, action: 'approve' })]);
        await tx`select pg_sleep(1)`;
        return r[0].r;
      });
      await new Promise((res) => setTimeout(res, 200));
      const fast = await decide(sql, p2, q.id, 'approve');
      const s = await slow;
      expect(s.ok).toBe(true);
      expectFail(fast, 'request_closed');
      expect(suJson<number>(`select count(*) from fin.movement where booking_id = '${b}' and kind = 'refund'`)).toBe(2);
    });

    it('41b: onay ile tahsilat aynı anda → sıralı; ikinci ya request_stale ya crm_guard_fin_inactive', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: farDay(45) });
      expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
      const q = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'full' })).request;
      const slow = sql.begin(async (tx: any) => {
        await tx`select set_config('request.jwt.claim.sub', ${fx.u.partner}, true)`;
        await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
        const r = await tx.unsafe(`select fin.request_decide($1::text::jsonb) as r`, [JSON.stringify({ id: q.id, action: 'approve' })]);
        await tx`select pg_sleep(1)`;
        return r[0].r;
      });
      await new Promise((res) => setTimeout(res, 200));
      const c = await collect(sql, fx.u.captain, b, 100);
      await slow;
      expectDeny(c as any, 'crm_guard_fin_inactive');
    });

    it('42: milat öncesi (2026-11-20) paralı talep: ortak onayı → role; SA geçer; rapor satırı var; hesaplaşma yükleyicisi almaz', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: '2026-11-20' });
      expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
      const o = okR(await openCancel(sql, fx.u.crew, b, { refund_type: 'none' }));
      expect(o.detail).toEqual({ closed_period: true });
      const st = okR(await cxCall(sql, fx.u.partner, 'cancel_state', { target_kind: 'booking', target_id: b }));
      expect(st.closed_period).toBe(true);
      expectDeny(await decide(sql, fx.u.partner, o.request.id, 'approve'), 'crm_guard_fin_role');
      okR(await decide(sql, fx.u.sa, o.request.id, 'approve'));
      const rep = okR(await cxCall(sql, fx.u.partner, 'cancel_report', { from: '2026-11-01', to: '2026-11-30', boat_id: fx.alpha }));
      const g = rep.rows.find((x: any) => x.reason_code === 'guest');
      expect(g.count).toBeGreaterThanOrEqual(1);
      expect(g.forfeit_try_minor).toBeGreaterThanOrEqual(30000);
      expect(rep.forfeit_total_try_minor).toBe(0);   // milat öncesi: kart 0
      expectDeny(await cxCall(sql, fx.u.crew, 'cancel_report', { from: '2026-11-01', to: '2026-11-30' }), 'crm_guard_fin_role');
    });

    it('requests_list: SA hepsi; tayfa yalnız kendi teknesi / kendi talebi; misafir adı yetkiyle; pending_count; mismatch', async () => {
      const b = await newBooking(sql, { boat: fx.beta, price: 1000, date: farDay(46) });
      const q = okR(await openCancel(sql, fx.u.sa, b)).request;        // parasız doğrudan (BETA)
      const sa = okR(await cxCall(sql, fx.u.sa, 'requests_list', { status: 'all', target_id: b }));
      expect(sa.rows.map((x: any) => x.id)).toEqual([q.id]);
      expect(sa.rows[0]).toMatchObject({ kind: 'cancel', boat_name: 'FX-BETA', guest_name: 'FX FIN', direct: true, can_revert: true, mismatch: false });
      const crew = okR(await cxCall(sql, fx.u.crew, 'requests_list', { status: 'all', target_id: b }));
      expect(crew.rows).toEqual([]);
      const mixed = okR(await cxCall(sql, fx.u.mixed, 'requests_list', { status: 'all', target_id: b }));
      expect(mixed.rows.length).toBe(1);
      // eşitleme yeniden açtı (claim yok) → onaylı talep ama hedef iptal değil → mismatch
      await sql`update public.bookings set status = 'confirmed' where id = ${b}::uuid`;
      const sa2 = okR(await cxCall(sql, fx.u.sa, 'requests_list', { status: 'decided', target_id: b }));
      expect(sa2.rows[0]).toMatchObject({ mismatch: true, can_revert: false });
      // pending_count: ALPHA'da tayfanın bekleyen talebi ortağın sayısına girer, tayfanın kendisininkine girmez
      const b2 = await newBooking(sql, { boat: fx.alpha, price: 1000, date: farDay(47) });
      okR(await openCancel(sql, fx.u.crew, b2));
      const pc = okR(await cxCall(sql, fx.u.partner, 'requests_list', { status: 'pending', mine: true }));
      expect(pc.pending_count).toBeGreaterThanOrEqual(1);
      const mine = okR(await cxCall(sql, fx.u.crew, 'requests_list', { status: 'pending', mine: true }));
      expect(mine.rows.every((x: any) => x.requested_by === fx.u.crew && x.can_withdraw && !x.can_approve)).toBe(true);
    });
  });

  describe('F3 ile (0032 / 0033 kurulu)', () => {
    beforeAll(() => installConflict(true));
    afterAll(() => uninstallConflict());

    it('21: Geri al + çakışma: X iptal; Y aynı saate; X Geri al → crm_guard_fin_conflict (X iptal kalır, iade ters kaydedilmez); izinle geçer', async () => {
      const day = farDay(48);
      const x = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: day });
      expect((await collect(sql, fx.u.captain, x, 300)).ok).toBe(true);
      const q = okR(await openCancel(sql, fx.u.sa, x, { refund_type: 'full', approve_now: true })).request;
      const y = await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: day, start: '10:00', dur: 2 });
      expect(y.ok, String((y as any).error?.message)).toBe(true);
      const o = await revert(sql, fx.u.partner, q.id);
      expect(o.ok).toBe(false);
      expect(err(o).code).toBe('23P01');
      expect(err(o).constraint).toBe('crm_guard_fin_conflict');
      expect(await status(x)).toBe('cancelled');
      expect(suJson<number>(`select count(*) from fin.movement m where m.booking_id = '${x}' and m.kind = 'refund'
        and not exists (select 1 from fin.movement r where r.reverses_id = m.id)`)).toBe(1);
      okR(await cxCall(sql, fx.u.sa, 'conflict_grant_override', { boat_id: fx.alpha, date: day, start_time: '10:00', duration_hours: 2, reason: 'ikisi de yapılacak' }));
      okR(await revert(sql, fx.u.sa, q.id));
      expect(await status(x)).toBe('confirmed');
      expect(suJson<number>(`select count(*) from fin.booking_conflict where booking_id = '${x}' and source = 'override'`)).toBe(1);
    });

    it('25 (F3 ile): REST cancelled → confirmed iptal bekçisine çakışmadan önce takılır', async () => {
      const day = farDay(49);
      const x = await newBooking(sql, { boat: fx.alpha, price: 1000, date: day });
      okR(await openCancel(sql, fx.u.captain, x));
      okR(await insertAs(sql, fx.u.partner, { boat: fx.alpha, date: day, start: '10:00', dur: 2 }) as any);
      expectDeny(await execAs(sql, fx.u.sa, `update bookings set status = 'confirmed' where id = $1::uuid`, [x]), 'crm_guard_fin_cancel');
    });

    it('32: tekne değişikliği onayı dolu saate → crm_guard_fin_conflict; onaycı yeni teknede ortak değil → role', async () => {
      const day = farDay(50);
      const b = await newBooking(sql, { boat: fx.alpha, price: 1000, our_share: 1000, date: day });
      expect((await collect(sql, fx.u.captain, b, 300)).ok).toBe(true);
      await newBooking(sql, { boat: fx.constantine, price: 100, date: day });
      const r = okR(await changeReq(sql, fx.u.captain, b, { boat_id: fx.constantine }));
      const o = await decide(sql, fx.u.partner, r.request.id, 'approve');
      expect(err(o).code).toBe('23P01');
      expect(err(o).constraint).toBe('crm_guard_fin_conflict');
      okR(await decide(sql, fx.u.captain, r.request.id, 'withdraw'));
      const r2 = okR(await changeReq(sql, fx.u.captain, b, { boat_id: fx.beta }));
      expectDeny(await decide(sql, fx.u.partner, r2.request.id, 'approve'), 'crm_guard_fin_role');
    });
  });
});
