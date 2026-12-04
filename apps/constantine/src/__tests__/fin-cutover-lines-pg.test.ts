/**
 * PARCA-F8 §9.3 T-LINES / T-COLL / T-CASHIN / KF-S1 (gerçek PG) — T-CS-2 gerçek akışla (F1/F5/F7 uçları):
 *   b1 (10.000, 12-05) KC nakit 6.000 + A nakit 4.000; b2 (5.400, 12-06) B nakit; b3 (2.000, 12-07) kart 1.800 + kart farkı 180,
 *   indirim 200; e1 1.500 tekne nakdinden (B onaylar), e2 300 (giren B, kaynaksız onay), e3 700 A'nın avansından (önce tekne nakdi →
 *   A avansı 1.000); Merkez gideri 1.000 (Merkez Banka) → CONSTANTINE'e dağıtım 1.000; KC teslim 6.000 (havuz içi); A teslim 3.000
 *   (A açar, KC onaylar); tekne nakdi düzeltme −50 (B açar, SA onaylar).
 *   Beklenen: A +1.260,00, B −3.180,00, C +1.920,00; kart farkı 180, indirim 200, Merkez payı 1.000, sayım farkı −50.
 *   Ek senaryolar FX-ALPHA'da (P %50 + SA %50, kesik uygulanmış): üç tutan, Kasım'da alınmış Aralık kaporası (H2), iptal + kısmi
 *   iade + iadesiz kapora, acenteye ödenmiş turda elden nakit.
 * Dosya sonunda bütün katmanlar ve test satırları KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, accountOf, balanceOf, finCall, key, istDay, settlementLines, cutoverApply, type FinOut } from './fin-pg-helpers.js';
import { openCancel } from './fin-cancel-helpers.js';
import { setupCutover, teardownCutover, cBooking, cExpense, okR, CONSTANTINE, CUT, type CutoverFx } from './fin-cutover-fixture.js';
import { computeCashSettlement, type SettlementLine } from '../fin/settlement-cash.js';
import { loadSettlementConfig } from '../fin/partnership-config.js';

describe.skipIf(!FIN_PG_ENABLED)('F8 hesaplaşma satırları (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: CutoverFx;
  // beforeAll'da: describe gövdesi PG'siz koşuda da (atlanırken) toplanır; istDay psql çağırır (PG'siz koşuyu düşürüyordu).
  let END = '2026-12-31';
  const err = (o: FinOut) => ({ code: (o as any).error?.code, message: (o as any).error?.message, constraint: (o as any).error?.constraint_name });
  const call = (uid: string, fn: string, arg: Record<string, unknown>) => finCall(sql, uid, fn, arg);
  const lines = async (boat: string): Promise<SettlementLine[]> => (await settlementLines(sql, boat, CUT, END)).map((l) => ({
    ...l, amount_minor: Number(l.amount_minor), base_minor: l.base_minor == null ? null : Number(l.base_minor),
  }));
  const settle = async (boat: string) => {
    const cfg = (await loadSettlementConfig(sql as any, boat, CUT, END))!;
    return computeCashSettlement({ start: CUT, end: END, cutover: CUT, bookings: [], transactions: [], lines: await lines(boat) }, cfg);
  };
  const bal = (body: any, pid: string) => body.partners.find((p: any) => p.partner_id === pid)?.balance_try;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    END = istDay(1) > '2026-12-31' ? istDay(1) : '2026-12-31';
    sql = await openPg(6);
    fx = await setupCutover(sql);
    const cash = accountOf({ owner_kind: 'boat', boat: CONSTANTINE, kind: 'cash' })!;
    const mzBank = accountOf({ owner_kind: 'merkez', kind: 'bank' })!;
    // tahsilatlar
    ids.b1 = await cBooking(sql, fx, { price: 10000, date: '2026-12-05' });
    okR(await call(fx.KC, 'collect_fx', { booking_id: ids.b1, amount: '6000', method: 'cash', client_key: key() }));
    okR(await call(fx.A, 'collect_fx', { booking_id: ids.b1, amount: '4000', method: 'cash', client_key: key() }));
    ids.b2 = await cBooking(sql, fx, { price: 5400, date: '2026-12-06' });
    okR(await call(fx.B, 'collect_fx', { booking_id: ids.b2, amount: '5400', method: 'cash', client_key: key() }));
    ids.b3 = await cBooking(sql, fx, { price: 2000, date: '2026-12-07' });
    okR(await call(fx.sa, 'collect_fx', { booking_id: ids.b3, amount: '1800', method: 'card', card_fee: { apply: true, segment: 'individual' }, client_key: key() }));
    okR(await call(fx.sa, 'close_remaining', { booking_id: ids.b3, reason: 'indirim', client_key: key() }));
    // teslimler: KC 6.000 (havuz içi), A 3.000 (A açar, KC onaylar)
    const h1 = okR(await call(fx.KC, 'kasa_handover_open', { boat_id: CONSTANTINE, holder_id: fx.KC, lines: [{ currency: 'TRY', amount: '6000' }], client_key: key() }));
    okR(await call(fx.A, 'kasa_handover_decide', { id: h1.handover.id, action: 'confirm' }));
    const h2 = okR(await call(fx.A, 'kasa_handover_open', { boat_id: CONSTANTINE, holder_id: fx.A, lines: [{ currency: 'TRY', amount: '3000' }], client_key: key() }));
    okR(await call(fx.KC, 'kasa_handover_decide', { id: h2.handover.id, action: 'confirm' }));
    // tekne nakdi → A avansı 1.000
    okR(await call(fx.sa, 'kasa_transfer', { from_account_id: cash, to_advance_holder_id: fx.A, amount: '1000', client_key: key() }));
    const adv = accountOf({ owner_kind: 'advance', boat: CONSTANTINE, holder: fx.A, kind: 'cash' })!;
    // giderler
    ids.e1 = await cExpense(sql, fx, { amount: 1500, created_by: fx.KC, date: '2026-12-05' });
    okR(await call(fx.B, 'expense_approve', { expense_id: ids.e1, account_id: cash, client_key: key() }));
    ids.e2 = await cExpense(sql, fx, { amount: 300, created_by: fx.B, date: '2026-12-06' });
    okR(await call(fx.sa, 'expense_approve', { expense_id: ids.e2, client_key: key() }));
    ids.e3 = await cExpense(sql, fx, { amount: 700, created_by: fx.A, date: '2026-12-07' });
    okR(await call(fx.sa, 'expense_approve', { expense_id: ids.e3, account_id: adv, client_key: key() }));
    ids.m = await cExpense(sql, fx, { boat: null, amount: 1000, created_by: fx.sa, date: '2026-12-05', category: 'Muhasebe' });
    okR(await call(fx.sa, 'expense_approve', { expense_id: ids.m, account_id: mzBank, allow_negative: true, client_key: key() }));
    okR(await call(fx.sa, 'merkez_allocate', { expense_id: ids.m, lines: [{ boat_id: CONSTANTINE, amount: '1000' }], client_key: key() }));
    // tekne nakdi sayım farkı −50 (B açar, SA onaylar)
    const target = (balanceOf(cash) - 5000) / 100;
    const a = okR(await call(fx.B, 'kasa_adjust_open', { account_id: cash, target: String(target), reason: 'sayım farkı', client_key: key() }));
    okR(await call(fx.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve' }));
  }, 240_000);

  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownCutover(fx);
  }, 240_000);

  it('T-LINES: satır türleri ve tutarları T-CS-2 tablosuyla', async () => {
    const ls = await lines(CONSTANTINE);
    const pick = (kind: string) => ls.filter((l) => l.kind === kind).map((l) => [l.holder_id, l.pool, l.amount_minor, l.base_minor]);
    const rev = pick('rev');
    expect(rev).toHaveLength(4);
    expect(rev).toEqual(expect.arrayContaining([[fx.KC, false, 600000, 600000], [fx.A, false, 400000, 400000], [fx.B, false, 540000, 540000],
      [null, true, 180000, 180000]]));
    expect(pick('gap')).toEqual(expect.arrayContaining([[null, true, 0, 1000000], [null, true, 0, 540000], [null, true, 20000, 200000]]));
    expect(pick('card_fee')).toEqual([[null, true, 18000, null]]);
    expect(pick('exp')).toEqual(expect.arrayContaining([[null, true, 150000, null], [fx.B, false, 30000, null], [fx.A, false, 70000, null]]));
    expect(pick('merkez')).toEqual([[null, true, 100000, null]]);
    expect(pick('flow').filter((x) => x[0] === fx.A)).toEqual(expect.arrayContaining([[fx.A, false, 300000, null], [fx.A, false, -100000, null]]));
    expect(pick('flow').filter((x) => x[0] === fx.KC)).toEqual([[fx.KC, false, 600000, null]]);
    expect(pick('adjust')).toEqual([[null, true, -5000, null]]);
    // meta: kişisel veri yok, kart satırı banka hesabında
    const card = ls.find((l) => l.kind === 'rev' && l.pool)!;
    expect(card.meta).toMatchObject({ m_kind: 'collection', method: 'card', owner_kind: 'boat', account_kind: 'bank', booking_state: 'paid' });
    expect(JSON.stringify(ls)).not.toMatch(/FX FIN|Cut |@/);
  });

  it('T-LINES: computeCashSettlement → A +1.260,00, B −3.180,00, C +1.920,00; özet satırları; KF-S1 sıfır toplam', async () => {
    const body = await settle(CONSTANTINE);
    expect([bal(body, fx.A), bal(body, fx.B), bal(body, fx.C)]).toEqual([1260, -3180, 1920]);
    expect(body.summary).toMatchObject({ card_fee_try: 180, discount_gap_try: 200, merkez_share_try: 1000, count_diff_try: -50, fx_diff_try: 0,
      net_profit_try: 13830, gross_revenue_try: 17400, expense_try: 2500 });
    expect(Math.round(body.partners.reduce((s: number, p: any) => s + p.balance_try * 100, 0))).toBe(0);
  });

  it('T-LINES ek (FX-ALPHA): üç tutan, Kasım kaporası (H2), iptal + kısmi iade, acentede elden nakit; her birinde sıfır toplam', async () => {
    const B1 = fx.b1;
    okR(await finCall(sql, fx.sa, 'partnership_set', { boat_id: B1, valid_from: '2026-01-01', absorb_to_profile_id: fx.p,
      partners: [{ profile_id: fx.p, pct: '50' }, { profile_id: fx.sa, pct: '50' }] }));
    okR(await cutoverApply(sql, fx.sa, { boat: B1 }));
    // (a) üç tutan
    const b4 = await cBooking(sql, fx, { boat: B1, price: 900, date: '2026-12-09' });
    okR(await call(fx.p, 'collect_fx', { booking_id: b4, amount: '300', method: 'cash', client_key: key() }));
    okR(await call(fx.k, 'collect_fx', { booking_id: b4, amount: '300', method: 'cash', client_key: key() }));
    okR(await call(fx.c, 'collect_fx', { booking_id: b4, amount: '300', method: 'cash', client_key: key() }));
    const rec = okR(await finCall(sql, fx.sa, 'reconcile', null));
    expect((rec.three_plus as any[]).map((x) => x.booking_id)).toContain(b4);
    // (b) Kasım'da alınmış Aralık kaporası: iş günü 2026-11-28, P tahsil etti, hesap yok (milat öncesi)
    const b5 = await cBooking(sql, fx, { boat: B1, price: 2000, date: '2026-12-10' });
    okR(await call(fx.sa, 'collect_fx', { booking_id: b5, amount: '500', method: 'cash', holder_id: fx.p, business_date: '2026-11-28', client_key: key() }));
    expect(suJson<number>(`select to_json(count(*)) from fin.movement where booking_id = '${b5}' and account_id is not null`)).toBe(0);
    okR(await call(fx.sa, 'collect_fx', { booking_id: b5, amount: '1500', method: 'transfer', client_key: key() }));
    // (c) iptal: kapora 1.000 P nakit; kısmi iade 400 → iadesiz 600
    const b6 = await cBooking(sql, fx, { boat: B1, price: 3000, date: '2026-12-08' });
    okR(await call(fx.p, 'collect_fx', { booking_id: b6, amount: '1000', method: 'cash', client_key: key() }));
    okR(await openCancel(sql, fx.sa, b6, { refund_type: 'partial', refund_amount: '400', approve_now: true }) as FinOut);
    // (d) acente: P 500 nakit + kalan acentede
    const b7 = await cBooking(sql, fx, { boat: B1, price: 1500, date: '2026-12-11' });
    okR(await call(fx.p, 'collect_fx', { booking_id: b7, amount: '500', method: 'cash', client_key: key() }));
    okR(await call(fx.p, 'mark_agency', { booking_id: b7, client_key: key() }));

    const ls = await lines(B1);
    const of = (b: string, kind: string) => ls.filter((l) => l.booking_id === b && l.kind === kind);
    expect(of(b4, 'rev').map((l) => [l.holder_id, l.pool, l.amount_minor]).sort()).toEqual([[fx.c, false, 30000], [fx.k, false, 30000], [fx.p, false, 30000]].sort());
    expect(of(b5, 'rev').map((l) => [l.holder_id, l.pool, l.amount_minor, (l.meta as any).account_id])).toEqual(
      expect.arrayContaining([[fx.p, false, 50000, null], [null, true, 150000, accountOf({ owner_kind: 'boat', boat: B1, kind: 'bank' })]]));
    expect(of(b6, 'gap')[0]).toMatchObject({ base_minor: 60000, amount_minor: 0, meta: { booking_state: 'cancelled' } });
    expect(of(b6, 'rev').reduce((s, l) => s + l.amount_minor, 0)).toBe(60000);
    expect(of(b7, 'agency_cash').map((l) => [l.holder_id, l.amount_minor])).toEqual([[fx.p, 50000]]);
    expect(of(b7, 'rev')).toEqual([]);
    expect(of(b7, 'gap')).toEqual([]);

    const body = await settle(B1);
    const pP = body.partners.find((p: any) => p.partner_id === fx.p)!;
    // P'nin cebine: b4 300 + b5 500 (H2) + b6 600 (1.000 − 400 iade, kendi emanetinden) + b7 acente 500
    expect(pP.collected_to_pocket_try).toBe(300 + 500 + 600 + 500);
    expect(pP.forfeit_to_pocket_try).toBe(600);
    expect(body.summary.forfeit_try).toBe(600);
    expect(body.summary.agency_cash_try).toBe(500);
    expect(Math.round(body.partners.reduce((s: number, p: any) => s + p.balance_try * 100, 0))).toBe(0);
  });

  it('T-COLL: fin.collection_rows — b1 iki satır ayrı kişi; kart satırı boat_bank; Σ bizim pay = cebine giren (rev); from < C → before_cutover; tayfa 403', async () => {
    const r = okR(await call(fx.B, 'collection_rows', { from: CUT, to: END, boat_id: CONSTANTINE, cutover: CUT }));
    const rows = r.rows as any[];
    expect(rows.filter((x) => x.booking_id === ids.b1).map((x) => [x.pocket_holder_id, x.pocket_kind, x.our_share_try_minor]).sort())
      .toEqual([[fx.A, 'escrow', 400000], [fx.KC, 'escrow', 600000]].sort());
    const card = rows.find((x) => x.booking_id === ids.b3)!;
    expect(card).toMatchObject({ pocket_kind: 'boat_bank', pocket_holder_id: null, collector_id: fx.sa, kind: 'collection', method: 'card',
      amount_minor: 180000, amount_try_minor: 180000, guest_name: 'FX FIN' });
    const body = await settle(CONSTANTINE);
    for (const pid of [fx.A, fx.B, fx.C]) {
      const fromRows = rows.filter((x) => x.pocket_holder_id === pid).reduce((s, x) => s + Number(x.our_share_try_minor), 0);
      expect(fromRows, pid).toBe(Math.round(body.partners.find((p: any) => p.partner_id === pid)!.collected_to_pocket_try * 100));
    }
    expect(err(await call(fx.B, 'collection_rows', { from: '2026-11-30', to: END, boat_id: CONSTANTINE, cutover: CUT })).message).toBe('before_cutover');
    expect(err(await call(fx.TC, 'collection_rows', { from: CUT, to: END, boat_id: CONSTANTINE, cutover: CUT })).constraint).toBe('crm_guard_fin_role');
    expect(err(await call(fx.p2, 'collection_rows', { from: CUT, to: END, boat_id: CONSTANTINE, cutover: CUT })).constraint).toBe('crm_guard_fin_role');
  });

  it('T-CASHIN: fin.cash_in — etkin başlangıç milat; yalnız rezervasyon parası (teslim/transfer/düzeltme/gider yok); nakit/banka; roller', async () => {
    const r = okR(await call(fx.sa, 'cash_in', { from: '2026-11-01', to: END, boat_id: CONSTANTINE }));
    expect(r.effective_from).toBe('2026-12-01');
    expect(r.before_milat).toBe(false);
    // b1 10.000 + b2 5.400 + b3 1.800 + kart farkı 180
    expect(r.total_try_minor).toBe(1000000 + 540000 + 180000 + 18000);
    expect(r.bank_try_minor).toBe(180000 + 18000);
    expect(r.cash_try_minor).toBe(1000000 + 540000);
    expect(r.by_currency).toEqual([{ currency: 'TRY', amount_minor: 1738000, try_minor: 1738000 }]);
    const pr = okR(await call(fx.B, 'cash_in', { from: CUT, to: END, boat_id: CONSTANTINE }));
    expect(pr.total_try_minor).toBe(r.total_try_minor);
    expect(err(await call(fx.TC, 'cash_in', { from: CUT, to: END, boat_id: CONSTANTINE })).constraint).toBe('crm_guard_fin_role');
    expect(err(await call(fx.p2, 'cash_in', { from: CUT, to: END, boat_id: CONSTANTINE })).constraint).toBe('crm_guard_fin_role');
    const old = okR(await call(fx.sa, 'cash_in', { from: '2026-11-01', to: '2026-11-30', boat_id: CONSTANTINE }));
    expect(old).toMatchObject({ total_try_minor: 0, before_milat: true, count: 0 });
  });

  it('fin.expense_payers: exp satırları (ödeyen/havuz/kaynak); kaptan teknesinde görür, başka teknenin ortağı boş', async () => {
    const r = okR(await call(fx.KC, 'expense_payers', { from: CUT, to: END, boat_id: CONSTANTINE }));
    const by = Object.fromEntries((r.rows as any[]).map((x) => [x.expense_id, [x.payer_id, x.pool, x.source]]));
    expect(by[ids.e1!]).toEqual([null, true, 'account']);
    expect(by[ids.e2!]).toEqual([fx.B, false, 'creator']);
    expect(by[ids.e3!]).toEqual([fx.A, false, 'account']);
    expect(okR(await call(fx.p2, 'expense_payers', { from: CUT, to: END, boat_id: CONSTANTINE })).rows).toEqual([]);
    expect(err(await call(fx.inactive, 'expense_payers', { from: CUT, to: END, boat_id: CONSTANTINE })).constraint).toBe('crm_guard_fin_auth');
  });
});
