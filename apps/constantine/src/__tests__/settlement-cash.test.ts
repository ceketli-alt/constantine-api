/**
 * PARCA-F8 §9.1 T-CS — geçiş sonrası hesaplaşma (fin/settlement-cash.ts), saf (DB yok). Sentetik satırlar; tutarlar TL kuruş.
 * Ortaklar A %40, B %30, C %30 (C = eski absorb kişisi); K = ortak olmayan tayfa/kaptan.
 */
import { describe, it, expect } from 'vitest';
import {
  computeCashSettlement, combineSettlementParts, splitPeriod, suggestTransfers, roundHalfAway, type SettlementLine,
} from '../fin/settlement-cash.js';
import { computeSettlement } from '../settlement.js';
import type { SettlementConfig } from '../fin/partnership-config.js';

const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const Cc = 'cccccccc-0000-4000-8000-00000000000c';
const K = 'dddddddd-0000-4000-8000-00000000000d';
const BOAT = '222a10f8-6d66-41ec-9162-198d26d84cde';

const cfg1: SettlementConfig = {
  boatId: BOAT, boatName: 'CONSTANTINE', meta: true,
  segments: [{ from: '2026-12-01', to: '2026-12-31', partners: [{ id: A, name: 'A', pct: 40 }, { id: B, name: 'B', pct: 30 }, { id: Cc, name: 'C', pct: 30 }], absorbTo: Cc }],
};

let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const L = (kind: SettlementLine['kind'], o: Partial<SettlementLine>): SettlementLine => ({
  kind, ref_id: id(), booking_id: null, line_date: '2026-12-05', holder_id: null, pool: true, amount_minor: 0, base_minor: null, meta: null, ...o,
});
const paid = { booking_state: 'paid' };

/** T-CS tablosu (b2 EUR: €150 TCMB 37, rezervasyon kuru 36). `tryB2` → T-CS-2 TRY'li ikiz. */
function tcsLines(tryB2 = false): SettlementLine[] {
  const b1 = id(), b2 = id(), b3 = id();
  return [
    L('rev', { booking_id: b1, holder_id: K, pool: false, amount_minor: 600000, base_minor: 600000, meta: paid }),
    L('rev', { booking_id: b1, holder_id: A, pool: false, amount_minor: 400000, base_minor: 400000, meta: paid }),
    L('gap', { booking_id: b1, amount_minor: 0, base_minor: 1000000, meta: paid }),
    L('rev', { booking_id: b2, line_date: '2026-12-06', holder_id: B, pool: false, amount_minor: tryB2 ? 540000 : 555000, base_minor: 540000, meta: paid }),
    L('gap', { booking_id: b2, line_date: '2026-12-06', amount_minor: 0, base_minor: 540000, meta: paid }),
    L('rev', { booking_id: b3, line_date: '2026-12-07', amount_minor: 180000, base_minor: 180000, meta: paid }),
    L('gap', { booking_id: b3, line_date: '2026-12-07', amount_minor: 20000, base_minor: 200000, meta: paid }),
    L('card_fee', { booking_id: b3, line_date: '2026-12-07', amount_minor: 18000 }),
    L('exp', { amount_minor: 150000 }),
    L('exp', { holder_id: B, pool: false, amount_minor: 30000 }),
    L('exp', { holder_id: A, pool: false, amount_minor: 70000 }),
    L('merkez', { amount_minor: 100000 }),
    L('flow', { holder_id: A, pool: false, amount_minor: 300000 }),
    L('flow', { holder_id: A, pool: false, amount_minor: -100000 }),
    L('adjust', { amount_minor: -5000 }),
  ];
}
const input = (lines: SettlementLine[], extra: Partial<Parameters<typeof computeCashSettlement>[0]> = {}) =>
  ({ start: '2026-12-01', end: '2026-12-31', cutover: '2026-12-01', bookings: [], transactions: [], forfeits: [], lines, ...extra });
const bal = (body: any, pid: string) => body.partners.find((p: any) => p.partner_id === pid).balance_try;

/** Net + Σpos + pool (kuruş) — her parçada 0 olmalı. */
function zeroSum(lines: SettlementLine[], partners: string[]): number {
  let net = 0, pos = 0, pool = 0;
  for (const l of lines) {
    const who = !l.pool && l.holder_id && partners.includes(l.holder_id) ? l.holder_id : null;
    const a = l.amount_minor; const base = l.base_minor ?? 0;
    switch (l.kind) {
      case 'rev': net += a - base; if (who) pos -= a; else pool -= a; break;
      case 'gap': net += base - a; break;
      case 'agency_cash': case 'card_fee': net += a; if (who) pos -= a; else pool -= a; break;
      case 'adjust': if (who) break; net += a; pool -= a; break;
      case 'exp': net -= a; if (who) pos += a; else pool += a; break;
      case 'merkez': net -= a; pool += a; break;
      case 'flow': if (!who) break; pos += a; pool -= a; break;
    }
  }
  return net + pos + pool;
}

describe('T-CS-1 tek parça (b2 EUR)', () => {
  const body = computeCashSettlement(input(tcsLines()), cfg1);
  it('özet', () => {
    expect(body.summary.gross_revenue_try).toBe(17400);
    expect(body.summary.net_profit_try).toBe(13980);
    expect(body.summary.fx_diff_try).toBe(150);
    expect(body.summary.discount_gap_try).toBe(200);
    expect(body.summary.card_fee_try).toBe(180);
    expect(body.summary.merkez_share_try).toBe(1000);
    expect(body.summary.count_diff_try).toBe(-50);
    expect(body.summary.expense_try).toBe(2500);
    expect(body.summary.stock_try).toBe(0);
    expect(body.summary.pool.position_try).toBe(-7430);
  });
  it('bakiyeler A +1.320,00, B −3.285,00, C +1.965,00 (Σ = 0)', () => {
    expect(bal(body, A)).toBe(1320);
    expect(bal(body, B)).toBe(-3285);
    expect(bal(body, Cc)).toBe(1965);
  });
  it('uzun biçim: kâr payı ve teknede duran payı', () => {
    const pA = body.partners.find((p) => p.partner_id === A)!;
    expect(body.profit_share.map((p) => p.amount_try)).toEqual([5592, 4194, 4194]);
    expect(body.partners.map((p) => p.pool_share_try)).toEqual([-2972, -2229, -2229]);
    expect(pA.kasa_given_try).toBe(3000);
    expect(pA.kasa_received_try).toBe(1000);
    expect(pA.expense_paid_from_pocket_try).toBe(700);
    expect(pA.collected_to_pocket_try).toBe(4000);
    expect(pA.absorbs_unassigned).toBe(false);
    // kart: earned − collected − received + paid_to + verdiği − aldığı + teknede duran payı = bakiye
    for (const p of body.partners) {
      const sum = p.earned_try - p.collected_to_pocket_try - p.received_from_partners_try + p.paid_to_partners_try
        + p.kasa_given_try - p.kasa_received_try + p.pool_share_try;
      expect(Math.round(sum * 100)).toBe(Math.round(p.balance_try * 100));
    }
  });
  it('önerilen transferler: B→C 1.965,00, B→A 1.320,00', () => {
    expect(body.suggested_transfers.map((t) => [t.from, t.to, t.amount_try])).toEqual([[B, Cc, 1965], [B, A, 1320]]);
  });
  it('anahtar sırası F6 gövdesiyle aynı, ekler sonda', () => {
    expect(Object.keys(body)).toEqual(['period', 'summary', 'profit_share', 'partners', 'suggested_transfers', 'unpaid_bookings',
      'transactions', 'forfeits', 'partnership', 'cutover']);
    expect(body.cutover).toEqual({ date: '2026-12-01', path: 'cash', lines_count: 15, stock_pending: true });
  });
  it('sıfır toplam kesin', () => {
    expect(zeroSum(tcsLines(), [A, B, Cc])).toBe(0);
  });
});

describe('T-CS-2 TRY ikizi', () => {
  it('FX 0, Net 13.830,00; A +1.260,00, B −3.180,00, C +1.920,00', () => {
    const body = computeCashSettlement(input(tcsLines(true)), cfg1);
    expect(body.summary.fx_diff_try).toBe(0);
    expect(body.summary.net_profit_try).toBe(13830);
    expect([bal(body, A), bal(body, B), bal(body, Cc)]).toEqual([1260, -3180, 1920]);
  });
});

describe('T-CS-3 iki parça (16 Ara\'dan A %50 / B %50)', () => {
  const cfg2: SettlementConfig = {
    ...cfg1,
    segments: [
      { from: '2026-12-01', to: '2026-12-15', partners: cfg1.segments[0]!.partners, absorbTo: Cc },
      { from: '2026-12-16', to: '2026-12-31', partners: [{ id: A, name: 'A', pct: 50 }, { id: B, name: 'B', pct: 50 }], absorbTo: B },
    ],
  };
  const lines = [...tcsLines(), ...tcsLines().map((l) => ({ ...l, ref_id: id(), line_date: '2026-12-20' }))];
  const body = computeCashSettlement(input(lines), cfg2);
  it('pct null (dönem içinde değişti); her parçada Σ bakiye = 0', () => {
    expect(body.partners.every((p) => p.pct === null)).toBe(true);
    const total = body.partners.reduce((s, p) => s + Math.round(p.balance_try * 100), 0);
    expect(Math.abs(total)).toBeLessThanOrEqual(3);
    expect(zeroSum(lines.filter((l) => l.line_date <= '2026-12-15'), [A, B, Cc])).toBe(0);
    expect(zeroSum(lines.filter((l) => l.line_date > '2026-12-15'), [A, B])).toBe(0);
  });
  it('ikinci parçada C ortak değil: C\'nin bakiyesi yalnız ilk parçadan', () => {
    const one = computeCashSettlement(input(tcsLines()), cfg1);
    expect(bal(body, Cc)).toBe(bal(one, Cc));
  });
});

describe('T-CS-4 özellik testi (sabit tohum, 200 satır × 20)', () => {
  let seed = 20261201;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  it('her parçada |Σ bakiye| ≤ ortak sayısı kuruş; Net + Σpos + pool = 0 kesin', () => {
    const cfg: SettlementConfig = { ...cfg1, segments: [
      { from: '2026-12-01', to: '2026-12-14', partners: cfg1.segments[0]!.partners, absorbTo: Cc },
      { from: '2026-12-15', to: '2026-12-31', partners: [{ id: A, name: 'A', pct: 33.33 }, { id: B, name: 'B', pct: 66.67 }], absorbTo: A },
    ] };
    for (let run = 0; run < 20; run++) {
      // SQL sözleşmesi: rezervasyonun rev satırları ve tek gap satırı aynı tur gününde, gap.amount = gap.base − Σ rev.base
      const lines: SettlementLine[] = [];
      while (lines.length < 200) {
        const kind = pick(['booking', 'agency_cash', 'card_fee', 'exp', 'merkez', 'flow', 'adjust'] as const);
        const day = `2026-12-${String(1 + Math.floor(rnd() * 31)).padStart(2, '0')}`;
        const who = () => { const h = pick([A, B, Cc, K, null]); return { holder_id: h, pool: h === null || rnd() < 0.2 }; };
        if (kind === 'booking') {
          const bid = id();
          const state = rnd() < 0.1 ? 'cancelled' : 'paid';
          let sumBase = 0;
          for (let j = 0; j < 1 + Math.floor(rnd() * 3); j++) {
            const base = Math.round((rnd() - 0.1) * 500_000);
            sumBase += base;
            lines.push(L('rev', { booking_id: bid, line_date: day, ...who(), amount_minor: base + Math.round((rnd() - 0.5) * 20_000), base_minor: base, meta: { booking_state: state } }));
          }
          const gb = Math.round(rnd() * 1_000_000);
          lines.push(L('gap', { booking_id: bid, line_date: day, amount_minor: gb - sumBase, base_minor: gb, meta: { booking_state: state } }));
        } else {
          const amt = Math.round((rnd() - (kind === 'flow' || kind === 'adjust' ? 0.5 : 0.1)) * 1_000_000);
          lines.push(L(kind, { line_date: day, ...who(), amount_minor: amt }));
        }
      }
      const body = computeCashSettlement(input(lines), cfg);
      const total = body.partners.reduce((s, p) => s + Math.round(p.balance_try * 100), 0);
      expect(Math.abs(total)).toBeLessThanOrEqual(2 * 3);
      expect(zeroSum(lines.filter((l) => l.line_date <= '2026-12-14'), [A, B, Cc])).toBe(0);
      expect(zeroSum(lines.filter((l) => l.line_date >= '2026-12-15'), [A, B])).toBe(0);
    }
  });
});

describe('T-CS-5 kapsam dışı gün', () => {
  it('özet toplamında kalır, ortaklara yazılmaz; partnership.uncovered dolu', () => {
    const cfg: SettlementConfig = { ...cfg1, segments: [{ ...cfg1.segments[0]!, from: '2026-12-05' }] };
    const lines = [
      L('rev', { booking_id: 'x', line_date: '2026-12-02', holder_id: A, pool: false, amount_minor: 100000, base_minor: 100000, meta: paid }),
      L('gap', { booking_id: 'x', line_date: '2026-12-02', amount_minor: 0, base_minor: 100000, meta: paid }),
    ];
    const body = computeCashSettlement(input(lines), cfg);
    expect(body.summary.gross_revenue_try).toBe(1000);
    expect(body.partners.every((p) => p.balance_try === 0 && p.collected_to_pocket_try === 0)).toBe(true);
    expect(body.partnership.uncovered).toMatchObject({ line_count: 2, booking_count: 1 });
  });
});

describe('T-CS-6 ortak dışı tek tahsil eden', () => {
  it('bütün tahsilat tayfa emanetinde, gider yok → herkes 0; F6 (absorb C) C\'yi −0,7×G gösterir', () => {
    const lines = [
      L('rev', { booking_id: 'x', holder_id: K, pool: false, amount_minor: 1000000, base_minor: 1000000, meta: paid }),
      L('gap', { booking_id: 'x', amount_minor: 0, base_minor: 1000000, meta: paid }),
    ];
    const body = computeCashSettlement(input(lines), cfg1);
    expect(body.partners.map((p) => p.balance_try)).toEqual([0, 0, 0]);
    expect(body.summary.pool.position_try).toBe(-10000);
    const f6 = computeSettlement({
      start: '2026-12-01', end: '2026-12-31', expenses: [], transactions: [],
      bookings: [{ id: 'x', date: '2026-12-05', payment_status: 'paid', payment_method: 'cash', our_share_try: 10000, total_price_try: 10000,
        payment_collector_id: K, deposit_amount: 0, exchange_rate: 1 }],
    }, cfg1);
    expect(f6.partners.find((p) => p.partner_id === Cc)!.balance_try).toBe(-7000);
  });
});

describe('suggestTransfers / roundHalfAway / splitPeriod', () => {
  it('greedy (settlement.ts ile aynı)', () => {
    expect(suggestTransfers([{ partner_id: 'a', name: 'a', balance_try: 10 }, { partner_id: 'b', name: 'b', balance_try: -10 }]))
      .toEqual([{ from: 'b', from_name: 'b', to: 'a', to_name: 'a', amount_try: 10 }]);
  });
  it('roundHalfAway(-0.5) = -1, (0.5) = 1, (2.4) = 2', () => {
    expect(roundHalfAway(-0.5)).toBe(-1);
    expect(roundHalfAway(0.5)).toBe(1);
    expect(roundHalfAway(2.4)).toBe(2);
  });
  it('splitPeriod', () => {
    expect(splitPeriod('2026-11-01', '2026-11-30', '2026-12-01')).toEqual({ legacy: ['2026-11-01', '2026-11-30'] });
    expect(splitPeriod('2026-12-01', '2026-12-31', '2026-12-01')).toEqual({ cash: ['2026-12-01', '2026-12-31'] });
    expect(splitPeriod('2026-11-15', '2026-12-15', '2026-12-01')).toEqual({ legacy: ['2026-11-15', '2026-11-30'], cash: ['2026-12-01', '2026-12-15'] });
    expect(splitPeriod('2026-12-10', '2026-12-01', '2026-12-01')).toEqual({});
  });
});

describe('combineSettlementParts (settlement-combine)', () => {
  it('Kasım (F6) + Aralık (yeni) → toplam alanlar parçaların toplamı; sıra; transferler birleşik bakiyeden; parçalar', () => {
    const legacy = computeSettlement({
      start: '2026-11-15', end: '2026-11-30', expenses: [{ id: 'e', date: '2026-11-20', amount_try: 500, created_by: B }], transactions: [],
      bookings: [{ id: 'y', date: '2026-11-20', payment_status: 'paid', payment_method: 'cash', our_share_try: 3000, total_price_try: 3000,
        payment_collector_id: K, deposit_amount: 0, exchange_rate: 1 }],
    }, { ...cfg1, segments: [{ ...cfg1.segments[0]!, from: '2026-11-15', to: '2026-11-30' }] }) as any;
    const cash = computeCashSettlement({ ...input(tcsLines()), end: '2026-12-15' }, { ...cfg1, segments: [{ ...cfg1.segments[0]!, to: '2026-12-15' }] }) as any;
    const out = combineSettlementParts(legacy, cash, { start: '2026-11-15', end: '2026-12-15', cutover: '2026-12-01',
      legacyRange: ['2026-11-15', '2026-11-30'], cashRange: ['2026-12-01', '2026-12-15'] });
    expect(out.summary.net_profit_try).toBe(Math.round((legacy.summary.net_profit_try + cash.summary.net_profit_try) * 100) / 100);
    expect(out.summary.gross_revenue_try).toBe(30 * 100 + 17400);
    expect(out.summary.pool).toEqual(cash.summary.pool);
    expect(out.partners.map((p: any) => p.partner_id)).toEqual([A, B, Cc]);
    for (const p of out.partners) {
      const l = legacy.partners.find((x: any) => x.partner_id === p.partner_id);
      const c = cash.partners.find((x: any) => x.partner_id === p.partner_id);
      expect(p.balance_try).toBe(Math.round((l.balance_try + c.balance_try) * 100) / 100);
      expect(p.pct).toBe(l.pct);
    }
    expect(out.suggested_transfers).toEqual(suggestTransfers(out.partners as any));
    expect(out.cutover.path).toBe('split');
    expect(out.cutover.parts.map((x: any) => [x.key, x.start, x.end])).toEqual([['legacy', '2026-11-15', '2026-11-30'], ['cash', '2026-12-01', '2026-12-15']]);
    expect(out.cutover.parts[0]!.body).toBe(legacy);
    expect(out.period).toEqual({ start: '2026-11-15', end: '2026-12-15', boat: 'CONSTANTINE' });
    expect(out.partnership.segments).toHaveLength(2);
  });
});
