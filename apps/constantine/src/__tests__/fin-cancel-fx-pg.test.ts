/**
 * F4 (iptal / iade, 0034/0035) × F5 (döviz, 0036) akışları — gerçek PG (atılabilir küme). Kurulum canlıya alma sırasıyla:
 * 0034 → 0036 → 0035 (iki sıranın şema eşitliği fin-cancel-fx-migration-pg'de).
 *   X-1  Para üstü bacaklı döviz tahsilatında iade S_cash'i para üstü düşülmüş tutardan hesaplar (aşırı iade yok).
 *   X-2  Farklı para birimli döviz tahsilatının iadesi tahsilatın para biriminde ve ASIL kuruyla (kur alanları kopyalanır);
 *        tam iadede kur farkı toplamı 0; Geri al iade satırını F5 bekçisinden geçirerek ters kaydeder.
 *   X-3  "Kayıt hatası" (void) çok bacaklı döviz tahsilatını bütün grup olarak ters kaydeder (para üstü, kart farkı, bahşiş);
 *        bahşiş dağıtılmışsa escrow_would_go_negative ile durur (talep bekliyor kalır), dağıtım ters kaydından sonra geçer.
 *   X-4  İptal edilmiş rezervasyonda F5 yolları: collect_fx ve grup "Düzelt" reddedilir (0029 / 0035), bahşiş dağıtımı serbest.
 *   X-5  Kart farkı ve bahşiş iadeye girmez (S dışı); kısmi iade + iadesiz kapora; Geri al ilk özete döner; drift yok.
 *   X-6  GBP (F5'in eklediği para birimi) rezervasyon iptal edilebilir (cancel_request.currency 3 harfli kod).
 *   X-7  Hesaplaşma: döviz kaporasının iadesiz kısmı rezervasyon kuruyla TL'ye çevrilir; ortak bakiyelerinin toplamı 0.
 * Dosya sonunda 0035, 0034, 0036, 0030, 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import type postgres from 'postgres';
import { MIG, PG_URL, openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, installFx, uninstallFx, loadFinFx, newBooking, finCall, key, istDay, ingestBulletin,
  expectErr, type FinFx, type FinOut,
} from './fin-pg-helpers.js';
import { farDay, openCancel, decide, revert, okR, errOf } from './fin-cancel-helpers.js';

const f = (n: string) => path.join(MIG, n);
const up34 = () => su(['-f', f('0034_fin_cancel.sql')]);
const up35 = () => su(['-f', f('0035_fin_cancel_on.sql')]);
const down35 = () => su(['-f', f('0035_fin_cancel_on.down.sql')]);
const down34 = () => su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')]);

const F1_COUNTED = ['collection', 'legacy_deposit', 'legacy_paid', 'legacy_adjust', 'agency', 'discount'];

const counted = () => suJson<string[]>('select to_json(fin._counted_kinds())');

/** temiz F1 tabanı (0029 + 0030; F4/F5 yok) */
function toF1Base(): void {
  if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) {
    down35();
    if (suJson<boolean>(`select to_json(to_regclass('fin.movement') is not null)`)) {
      su(['-c', `alter table fin.movement disable trigger user;
        delete from fin.movement where reverses_id is not null; delete from fin.movement;
        alter table fin.movement enable trigger user;`]);
    }
    down34();
  }
  if (suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)) uninstallFx();
  else uninstallFin();
  installFin(true);
}

describe.skipIf(!FIN_PG_ENABLED)('F4 × F5 akışları (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  const constantineRows: string[] = [];

  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const cfx = (uid: string, booking: string, amount: string, extra: Record<string, unknown> = {}): Promise<FinOut> =>
    finCall(sql, uid, 'collect_fx', { booking_id: booking, amount, method: 'cash', client_key: key(), ...extra });
  const nb = (o: { price: number; currency?: string; rate?: number; boat?: string; our_share?: number }) =>
    newBooking(sql, { boat: o.boat ?? fx.alpha, price: o.price, our_share: o.our_share ?? o.price, currency: (o.currency ?? 'TRY') as any,
      rate: o.rate ?? 1, date: farDay(Math.floor(Math.random() * 300)) });
  const S = (b: string) => suJson<number>(`select (fin.expected_summary('${b}') ->> 'S')::bigint`);
  const status = (b: string) => suJson<string>(`select to_json(status::text) from public.bookings where id = '${b}'`);
  const rows = async (b: string) => Array.from(await sql`select m.id::text, m.kind, m.currency, m.amount_minor::int8 as a,
      m.amount_try_minor::int8 as t, m.amount_bc_minor::int8 as bc, m.rate::text as rate, m.rate_source, m.method, m.pair_id::text as pair,
      m.reverses_id::text as rev, m.holder_profile_id::text as holder,
      exists (select 1 from fin.movement r where r.reverses_id = m.id) as reversed
    from fin.movement m where m.booking_id = ${b}::uuid order by m.created_at, m.id`) as any[];
  const live = async (b: string, kind: string) => (await rows(b)).filter((m) => m.kind === kind && !m.reversed);
  const escrow = (holder: string, boat: string, cur: string) =>
    suJson<number>(`select fin._escrow_balance('${holder}', '${boat}', '${cur}')`);
  const fxDiffTotal = async (b: string) => {
    const r = await sql.begin(async (tx: any) => {
      await tx`select set_config('request.jwt.claim.sub', ${fx.u.sa}, true)`;
      await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
      return (await tx`select fin.ledger_fx(${b}::uuid) as r`)[0]!.r;
    });
    return Number(r.fx.fx_diff_try_minor ?? 0);
  };
  const drift = () => suJson<number>('select count(*) from fin.drift()');

  beforeAll(async () => {
    toF1Base();
    // canlıya alma sırası: 0034 → 0036 → 0035 (X-M iki sırayı da ayrıca sınar)
    up34();
    installFx(true);
    up35();
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    await ingestBulletin(sql, { date: istDay(-1) });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await sql?.end({ timeout: 5 });
    } finally {
      down35();
      su(['-c', `alter table fin.movement disable trigger user;
        delete from fin.movement where reverses_id is not null; delete from fin.movement;
        alter table fin.movement enable trigger user;`]);
      down34();
      uninstallFx();
      if (constantineRows.length) su(['-c', `delete from public.bookings where id in (${constantineRows.map((x) => `'${x}'`).join(',')})`]);
    }
  }, 180_000);

  it('X-1: TRY rez. ₺3.000, €100 nakit + ₺2.455,42 para üstü → tam iade S_cash = 300000 (para üstü düşülür), S 0', async () => {
    const b = await nb({ price: 3000 });
    ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', change: { amount: '2455.42', currency: 'TRY' } }));
    expect(S(b)).toBe(300000);
    const st = okR(await finCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b }) as any);
    expect(st.s_cash_minor).toBe(300000);
    const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'full', approve_now: true }));
    expect(q.request).toMatchObject({ s_cash_minor: 300000, refund_minor: 300000, forfeit_minor: 0 });
    expect(q.summary.S).toBe(0);
    const [rf] = await live(b, 'refund');
    expect(Number(rf.bc)).toBe(-300000);
    expect(status(b)).toBe('cancelled');
    expect(drift()).toBe(0);
  });

  it('X-2: EUR rez. (kur 54), ₺10.000 nakit (bc 17896, TCMB satış) → iade TL olarak ve asıl kurla; tam iadede kur farkı 0; Geri al', async () => {
    const b = await nb({ price: 200, currency: 'EUR', rate: 54 });
    const r = ok(await cfx(fx.u.sa, b, '10000', { currency: 'TRY' }));
    const c = (r.legs as any[]).find((x) => x.kind === 'collection');
    expect([c.amount_bc_minor, c.rate_source, String(c.rate)]).toEqual([17896, 'tcmb_cash_sell', '55.879361']);
    expect(await fxDiffTotal(b)).toBe(33616);
    // önizleme (cancel_state): iadenin yazılacağı para birimi ve tutar
    const st = okR(await finCall(sql, fx.u.sa, 'cancel_state', { target_kind: 'booking', target_id: b, refund_amount: '100' }) as any);
    expect(st.allocation).toEqual([expect.objectContaining({ refund_minor: 10000, forfeit_minor: 7896, refund_currency: 'TRY',
      refund_in_currency_minor: 558784 })]);
    // kısmi €100 → TL −558784 (asıl kurla), iadesiz €78,96 (rezervasyon para biriminde, nakit değil)
    const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'partial', refund_amount: '100', approve_now: true }));
    expect(q.request).toMatchObject({ refund_minor: 10000, forfeit_minor: 7896 });
    const [rf] = await live(b, 'refund');
    expect({ cur: rf.currency, a: Number(rf.a), t: Number(rf.t), bc: Number(rf.bc), rate: rf.rate, src: rf.rate_source, method: rf.method })
      .toEqual({ cur: 'TRY', a: -558784, t: -558784, bc: -10000, rate: '55.879361', src: 'tcmb_cash_sell', method: 'cash' });
    const [ff] = await live(b, 'forfeit');
    expect({ cur: ff.currency, bc: Number(ff.bc), t: Number(ff.t), src: ff.rate_source }).toEqual({ cur: 'EUR', bc: 7896, t: 426384, src: 'booking' });
    expect(S(b)).toBe(7896);
    expect(drift()).toBe(0);
    // Geri al: iade ve iadesiz ters kaydedilir (iade satırının F5 kur alanları birebir kopyalanır)
    const rv = okR(await revert(sql, fx.u.sa, q.request.id));
    expect(rv.summary.S).toBe(17896);
    expect(await fxDiffTotal(b)).toBe(33616);
    // tam iade: TL tam tutar geri; kur farkı toplamı 0
    const q2 = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'full', approve_now: true }));
    expect(q2.summary.S).toBe(0);
    const rf2 = (await live(b, 'refund'))[0];
    expect([rf2.currency, Number(rf2.a), Number(rf2.bc)]).toEqual(['TRY', -1000000, -17896]);
    expect(await fxDiffTotal(b)).toBe(0);
    expect(drift()).toBe(0);
  });

  it('X-3: void çok bacaklı tahsilatı grup olarak ters kaydeder; dağıtılmış bahşişte escrow_would_go_negative, talep bekler', async () => {
    const b = await nb({ price: 3000 });
    const r = ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', change: { amount: '2455.42', currency: 'TRY' }, tip: { amount: '10', currency: 'EUR' } }));
    expect((r.legs as any[]).map((x) => x.kind).sort()).toEqual(['change', 'collection', 'tip']);
    expect(escrow(fx.u.sa, fx.alpha, 'EUR')).toBeGreaterThanOrEqual(1000);
    const before = escrow(fx.u.sa, fx.alpha, 'EUR');
    // bahşiş dağıtıldı → void reddedilir (okunur hata), talep bekliyor kalır, rezervasyon iptal değil
    const pay = ok(await finCall(sql, fx.u.sa, 'tip_payout', { boat_id: fx.alpha, holder_id: fx.u.sa, currency: 'EUR', amount: String(before / 100),
      note: 'dağıtıldı', client_key: key() }));
    const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'void', reason_code: 'duplicate', approve_now: false }));
    const x = await decide(sql, fx.u.sa, q.request.id, 'approve');
    expect(errOf(x)).toMatchObject({ code: 'P0001', message: 'escrow_would_go_negative' });
    expect(status(b)).toBe('confirmed');
    expect(suJson<string>(`select to_json(status) from fin.cancel_request where id = '${q.request.id}'`)).toBe('pending');
    // dağıtımı ters kaydet → onay geçer: bütün grup (tahsilat, para üstü, bahşiş) ters kaydedilir
    ok(await finCall(sql, fx.u.sa, 'reverse_fx', { movement_id: pay.movement.id, reason: 'yanlış dağıtım', client_key: key() }));
    const a = okR(await decide(sql, fx.u.sa, q.request.id, 'approve'));
    expect(a.summary.S).toBe(0);
    expect(status(b)).toBe('cancelled');
    const all = await rows(b);
    expect(all.filter((m) => m.kind !== 'reversal').every((m) => m.reversed)).toBe(true);
    expect(all.filter((m) => m.kind === 'reversal')).toHaveLength(3);
    expect((a.request.movement_ids as string[]).length).toBe(3);
    expect(all.filter((m) => m.kind === 'refund' || m.kind === 'forfeit')).toHaveLength(0);
    expect(escrow(fx.u.sa, fx.alpha, 'EUR')).toBe(before - 1000);
    // Geri al: void ters kayıtların tersi alınmaz; yalnız durum döner
    const rv = okR(await revert(sql, fx.u.sa, a.request.id));
    expect(rv.void_note).toBeTruthy();
    expect(status(b)).toBe('confirmed');
    expect(drift()).toBe(0);
  });

  it('X-3b: void tek bacaklı döviz tahsilatı + kart farklı grup: hepsi ters kaydedilir (kart farkı dahil)', async () => {
    const b = await nb({ price: 500, currency: 'EUR', rate: 54 });
    ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR' }));
    const r = ok(await cfx(fx.u.sa, b, '400', { currency: 'EUR', method: 'card' }));
    expect((r.legs as any[]).map((x) => x.kind).sort()).toEqual(['card_fee', 'collection']);
    const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'void', reason_code: 'wrong_entry', approve_now: true }));
    expect(q.summary.S).toBe(0);
    const all = await rows(b);
    expect(all.filter((m) => m.kind !== 'reversal').every((m) => m.reversed)).toBe(true);
    expect(all.filter((m) => m.kind === 'reversal')).toHaveLength(3);
    expect(drift()).toBe(0);
  });

  it('X-4: iptal edilmiş rezervasyonda collect_fx ve grup Düzelt reddedilir; bahşiş dağıtımı serbest', async () => {
    const b = await nb({ price: 3000 });
    const r = ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', change: { amount: '2455.42', currency: 'TRY' }, tip: { amount: '5', currency: 'EUR' } }));
    okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'none', approve_now: true }));
    expect(status(b)).toBe('cancelled');
    expectErr(await cfx(fx.u.sa, b, '10', { currency: 'EUR' }), '42501', 'crm_guard_fin_inactive', expect);
    const coll = (r.legs as any[]).find((x) => x.kind === 'collection');
    expectErr(await finCall(sql, fx.u.sa, 'reverse_fx', { movement_id: coll.id, reason: 'yanlış giriş', client_key: key() }),
      '42501', 'crm_guard_fin_cancelled', expect);
    // F1 yolu da (grup bacağı) reddedilir
    expect(((await finCall(sql, fx.u.sa, 'reverse', { movement_id: coll.id, reason: 'yanlış giriş', client_key: key() })) as any).error?.code).toBe('42501');
    ok(await finCall(sql, fx.u.sa, 'tip_payout', { boat_id: fx.alpha, holder_id: fx.u.sa, currency: 'EUR', amount: '5', note: 'iptal sonrası', client_key: key() }));
    expect(drift()).toBe(0);
  });

  it('X-5: kart farkı ve bahşiş iadeye girmez; kısmi iade + iadesiz; Geri al ilk özete döner', async () => {
    const b = await nb({ price: 500, currency: 'EUR', rate: 54 });
    ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR' }));
    ok(await cfx(fx.u.sa, b, '400', { currency: 'EUR', method: 'card', tip: { amount: '10', currency: 'EUR' } }));
    expect(S(b)).toBe(50000);
    const sumBefore = suJson<any>(`select fin.expected_summary('${b}')`);
    const q = okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'partial', refund_amount: '450', approve_now: true }));
    expect(q.request).toMatchObject({ s_cash_minor: 50000, refund_minor: 45000, forfeit_minor: 5000 });
    expect((await live(b, 'refund')).reduce((s, m) => s + Number(m.bc), 0)).toBe(-45000);
    expect((await live(b, 'refund')).every((m) => m.currency === 'EUR')).toBe(true);
    expect(await live(b, 'card_fee')).toHaveLength(1);
    expect(await live(b, 'tip')).toHaveLength(1);
    expect(S(b)).toBe(5000);
    // sayılan türler: refund S'ye girer; forfeit / tip / card_fee girmez; change girer
    expect(counted().sort()).toEqual([...F1_COUNTED, 'refund', 'change'].sort());
    okR(await revert(sql, fx.u.sa, q.request.id));
    expect(suJson<any>(`select fin.expected_summary('${b}')`)).toEqual(sumBefore);
    expect(drift()).toBe(0);
  });

  it('X-6: GBP rezervasyon (F5) parasız doğrudan ve paralı iptal edilir', async () => {
    const b = await nb({ price: 100, currency: 'GBP', rate: 66 });
    okR(await openCancel(sql, fx.u.sa, b, { approve_now: true }));
    expect(status(b)).toBe('cancelled');
    const b2 = await nb({ price: 100, currency: 'GBP', rate: 66 });
    ok(await cfx(fx.u.sa, b2, '50', { currency: 'GBP' }));
    const q = okR(await openCancel(sql, fx.u.sa, b2, { refund_type: 'full', approve_now: true }));
    expect(q.request.currency).toBe('GBP');
    expect(q.summary.S).toBe(0);
  });

  it('X-7: hesaplaşma — döviz kaporasının iadesiz kısmı rezervasyon kuruyla; ortak bakiyeleri toplamı 0', async () => {
    const saved = { db: process.env.DATABASE_URL, l: process.env.FIN_LEDGER, c: process.env.FIN_CANCEL };
    process.env.DATABASE_URL = PG_URL; process.env.FIN_LEDGER = 'on'; process.env.FIN_CANCEL = 'on';
    const st = await import('../settlement.js');
    const dbm = await import('../db.js');
    try {
      const D = farDay(400 + Math.floor(Math.random() * 100));
      const b = await newBooking(sql, { boat: fx.constantine, price: 100, our_share: 80, currency: 'EUR', rate: 50, date: D });
      constantineRows.push(b);
      // kapora ₺3.000 nakit (TCMB satış + %1 → bc 5369), iadesiz (none) → forfeit bc 5369, TL = 5369 × 50 (rezervasyon kuru)
      const r = ok(await cfx(fx.u.partner, b, '3000', { currency: 'TRY' }));
      const bc = (r.legs as any[]).find((x) => x.kind === 'collection').amount_bc_minor as number;
      okR(await openCancel(sql, fx.u.sa, b, { refund_type: 'none', approve_now: true }));
      // hesaplaşma girdisi: iptal edilmiş tur bookings sorgusuna girmez (status != 'cancelled'); gider / transfer yok (uzak gün)
      const forfeits = await st.loadForfeits(fx.constantine, D, D);
      expect(forfeits).toHaveLength(1);
      expect(forfeits![0]).toMatchObject({ booking_id: b, holder_id: fx.u.partner });
      expect(Number(forfeits![0]!.amount_try)).toBe(Math.round(bc * 50) / 100);
      expect(Number(forfeits![0]!.amount_try)).not.toBe(3000);   // alınan TL (₺3.000) değil: rezervasyon kuruyla (spec §8.2)
      const s = st.computeSettlement({ start: D, end: D, bookings: [], expenses: [], transactions: [],
        forfeits: forfeits!.map((x) => ({ ...x, amount_try: Number(x.amount_try), total_price_try: Number(x.total_price_try),
          our_share_try: Number(x.our_share_try) })) });
      expect(s.summary).toMatchObject({ forfeit_count: 1, gross_revenue_try: 0 });
      const sum = s.partners.reduce((t: number, p: any) => t + p.balance_try, 0);
      expect(Math.round(sum * 100) / 100).toBe(0);
    } finally {
      await dbm.sql.end({ timeout: 5 });
      process.env.DATABASE_URL = saved.db; process.env.FIN_LEDGER = saved.l; process.env.FIN_CANCEL = saved.c;
      if (saved.db === undefined) delete process.env.DATABASE_URL;
      if (saved.l === undefined) delete process.env.FIN_LEDGER;
      if (saved.c === undefined) delete process.env.FIN_CANCEL;
    }
  });
});

