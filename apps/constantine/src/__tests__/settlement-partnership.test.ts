/**
 * SPEC-FIN §9.3, PARCA-F6 §4.2–4.3, §7.1 T-3 — hesaplaşmanın ortaklık yapılandırmasıyla (tablo yolu) saf testi.
 *   - F0 altın girdisi + tohum yapılandırması (2026-01-01 ya da 2026-06-01; iki özdeş bitişik dönem) → `partnership`
 *     anahtarı dışında SETTLEMENT_GOLDEN_EXPECTED ile BİREBİR (toStrictEqual): bayrak açık/kapalı aynı hesap.
 *   - FX-ALPHA tarihli oran değişimi (kalem tarihi bazında parça; kâr payı parça neti × o parçanın oranı).
 *   - Kapsam dışı kalemler; remap durum tablosu (FE partnershipRule ile aynı); buildSettlementConfig / addDays.
 */
import { describe, it, expect } from 'vitest';
import { computeSettlement, LEGACY_SETTLEMENT_CONFIG } from '../settlement.js';
import {
  buildSettlementConfig, addDays, remapTo, segmentOf, type PartnershipRow, type RuleRow, type SettlementConfig,
} from '../fin/partnership-config.js';
import {
  GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_START, GOLDEN_END, GOLDEN_BOAT, P_M, P_H, P_C, X_CREW,
  SETTLEMENT_GOLDEN_EXPECTED,
} from './fin-golden-fixture.js';
import { alphaData, alphaBooking, ALPHA_START, ALPHA_END, ALPHA_EXPECTED, ALPHA_NAMES } from './fin-partnership-fixture.js';

const NAME = Object.fromEntries(SETTLEMENT_GOLDEN_EXPECTED.profit_share.map((p) => [p.partner_id, p.name])) as Record<string, string>;
const seedRows = (from: string, to: string | null = null): PartnershipRow[] => [
  { id: P_M, name: NAME[P_M]!, pct: 40, valid_from: from, valid_to: to, sort_order: 1 },
  { id: P_H, name: NAME[P_H]!, pct: 30, valid_from: from, valid_to: to, sort_order: 2 },
  { id: P_C, name: NAME[P_C]!, pct: 30, valid_from: from, valid_to: to, sort_order: 3 },
];
const seedRule = (from: string, to: string | null = null): RuleRow => ({ valid_from: from, valid_to: to, absorb_to: P_C });
const goldenInput = () => ({ start: GOLDEN_START, end: GOLDEN_END, bookings: GOLDEN_BOOKINGS as any[], expenses: GOLDEN_EXPENSES as any[],
  transactions: GOLDEN_TRANSACTIONS as any[] });
const BOAT = { id: GOLDEN_BOAT, name: 'CONSTANTINE' };

describe('F6 altın eşitliği: tablo yapılandırması = sabit yol (CONSTANTINE Haz–Kas 2026)', () => {
  it('tohum 2026-01-01: partnership hariç gövde SETTLEMENT_GOLDEN_EXPECTED ile birebir; tek parça, kapsam dışı yok', () => {
    const cfg = buildSettlementConfig(BOAT, seedRows('2026-01-01'), [seedRule('2026-01-01')], GOLDEN_START, GOLDEN_END);
    const { partnership, ...rest } = computeSettlement(goldenInput(), cfg) as any;
    expect(rest).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
    expect(partnership).toStrictEqual({
      boat_id: GOLDEN_BOAT,
      segments: [{ from: GOLDEN_START, to: GOLDEN_END, partners: [{ id: P_M, pct: 40 }, { id: P_H, pct: 30 }, { id: P_C, pct: 30 }], absorb_to: P_C }],
      uncovered: null,
    });
  });

  it('tohum spec tarihiyle (2026-06-01): aynı (altın aralık 06-01\'de başlıyor)', () => {
    const cfg = buildSettlementConfig(BOAT, seedRows('2026-06-01'), [seedRule('2026-06-01')], GOLDEN_START, GOLDEN_END);
    const { partnership, ...rest } = computeSettlement(goldenInput(), cfg) as any;
    expect(rest).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
    expect(partnership.uncovered).toBeNull();
  });

  it('iki özdeş bitişik dönem (01-01 → 07-31 ve 08-01 →): tek parçaya birleşir, çıktı yine altınla aynı', () => {
    const rows = [...seedRows('2026-01-01', '2026-07-31'), ...seedRows('2026-08-01')];
    const cfg = buildSettlementConfig(BOAT, rows, [seedRule('2026-01-01', '2026-07-31'), seedRule('2026-08-01')], GOLDEN_START, GOLDEN_END);
    expect(cfg.segments).toHaveLength(1);
    const { partnership: _p, ...rest } = computeSettlement(goldenInput(), cfg) as any;
    expect(rest).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });

  it('meta:false ile tablo yapılandırması = varsayılan çağrı (ek anahtar yok)', () => {
    const cfg = buildSettlementConfig(BOAT, seedRows('2026-01-01'), [seedRule('2026-01-01')], GOLDEN_START, GOLDEN_END);
    expect(computeSettlement(goldenInput(), { ...cfg, meta: false })).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
    expect(computeSettlement(goldenInput(), LEGACY_SETTLEMENT_CONFIG)).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });
});

describe('F6 tarihli oran değişimi (FX-ALPHA, Temmuz 2026)', () => {
  const A = 'a0000000-0000-4000-8000-00000000000a';
  const B = 'b0000000-0000-4000-8000-00000000000b';
  const ALPHA = { id: 'c0000000-0000-4000-8000-00000000000c', name: 'FX-ALPHA' };
  const d = alphaData({ A, B, X: X_CREW });
  const cfgOf = (start: string, end: string): SettlementConfig => buildSettlementConfig(ALPHA, d.rows, d.rules, start, end);

  it('kalem tarihi bazında parça: özet, kâr payı, cepler, bakiye, önerilen transfer', () => {
    const r = computeSettlement({ start: ALPHA_START, end: ALPHA_END, bookings: d.bookings, expenses: d.expenses, transactions: d.transactions },
      cfgOf(ALPHA_START, ALPHA_END)) as any;
    expect(r.period).toEqual({ start: ALPHA_START, end: ALPHA_END, boat: 'FX-ALPHA' });
    expect(r.summary).toStrictEqual(ALPHA_EXPECTED.summary);
    expect(r.profit_share).toStrictEqual([
      { partner_id: A, name: ALPHA_NAMES.A, pct: null, amount_try: 15300 },
      { partner_id: B, name: ALPHA_NAMES.B, pct: null, amount_try: 11700 },
    ]);
    expect(r.partners).toStrictEqual([
      { partner_id: A, name: ALPHA_NAMES.A, ...ALPHA_EXPECTED.A },
      { partner_id: B, name: ALPHA_NAMES.B, ...ALPHA_EXPECTED.B },
    ].map(({ pct, ...x }) => ({ partner_id: x.partner_id, name: x.name, pct, profit_share_try: x.profit_share_try,
      expense_paid_from_pocket_try: x.expense_paid_from_pocket_try, collected_to_pocket_try: x.collected_to_pocket_try, earned_try: x.earned_try,
      received_from_partners_try: x.received_from_partners_try, paid_to_partners_try: x.paid_to_partners_try, balance_try: x.balance_try,
      absorbs_unassigned: x.absorbs_unassigned })));
    expect(r.partners[0].balance_try + r.partners[1].balance_try).toBe(0);
    expect(r.suggested_transfers).toStrictEqual([{ from: A, from_name: ALPHA_NAMES.A, to: B, to_name: ALPHA_NAMES.B, amount_try: ALPHA_EXPECTED.suggested }]);
    expect(r.partnership.segments).toStrictEqual([
      { from: '2026-07-01', to: '2026-07-14', partners: [{ id: A, pct: 50 }, { id: B, pct: 50 }], absorb_to: B },
      { from: '2026-07-15', to: '2026-07-31', partners: [{ id: A, pct: 60 }, { id: B, pct: 40 }], absorb_to: A },
    ]);
    expect(r.partnership.uncovered).toBeNull();
  });

  it('kapsam dışı: aralık 06-01..07-31 + A4 (06-30 ödendi 3000, toplayan A) → özette var, paylarda ve cepte yok', () => {
    const extra = alphaBooking(4, '2026-06-30', 3000, true, A);
    const r = computeSettlement({ start: '2026-06-01', end: ALPHA_END, bookings: [extra, ...d.bookings], expenses: d.expenses,
      transactions: d.transactions }, cfgOf('2026-06-01', ALPHA_END)) as any;
    expect(r.summary.gross_revenue_try).toBe(33000);
    expect(r.profit_share.map((p: any) => p.amount_try)).toEqual([15300, 11700]);
    expect(r.partners[0].collected_to_pocket_try).toBe(30000);
    expect(r.partnership.uncovered).toStrictEqual({ booking_count: 1, expense_count: 0, gross_try: 3000, expense_try: 0 });
  });

  it('tek ortak bir parçada yok → pct null; absorbs_unassigned herhangi bir parçada absorb ise true', () => {
    const rows: PartnershipRow[] = [
      { id: A, name: 'a', pct: 100, valid_from: '2026-07-01', valid_to: '2026-07-14', sort_order: 1 },
      { id: A, name: 'a', pct: 50, valid_from: '2026-07-15', valid_to: null, sort_order: 1 },
      { id: B, name: 'b', pct: 50, valid_from: '2026-07-15', valid_to: null, sort_order: 2 },
    ];
    const cfg = buildSettlementConfig(ALPHA, rows, [{ valid_from: '2026-07-01', valid_to: null, absorb_to: A }], ALPHA_START, ALPHA_END);
    const r = computeSettlement({ start: ALPHA_START, end: ALPHA_END, bookings: d.bookings, expenses: d.expenses, transactions: [] }, cfg) as any;
    expect(r.profit_share.map((p: any) => [p.partner_id, p.pct])).toEqual([[A, null], [B, null]]);
    // parça 1: A %100 × 9000; parça 2: A %50 × 18000, B %50 × 18000
    expect(r.profit_share.map((p: any) => p.amount_try)).toEqual([18000, 9000]);
    expect(r.partners.map((p: any) => p.absorbs_unassigned)).toEqual([true, false]);
  });
});

/** remap durum tablosu: FE src/lib/partnershipRule.test.ts F-1 ile AYNI satırlar (id/tarih/beklenen). */
export const REMAP_CASES: Array<[string, string | null, string, string | null]> = [
  // [açıklama, kişi, tarih, beklenen]
  ['ortak, parça 1', 'A', '2026-07-10', 'A'],
  ['ortak, parça 2', 'B', '2026-07-20', 'B'],
  ['ortak dışı, parça 1 → absorb B', 'X', '2026-07-10', 'B'],
  ['ortak dışı, parça 2 → absorb A', 'X', '2026-07-20', 'A'],
  ['ortak dışı, sınır günü 07-14 → B', 'X', '2026-07-14', 'B'],
  ['ortak dışı, sınır günü 07-15 → A', 'X', '2026-07-15', 'A'],
  ['boş kişi', null, '2026-07-10', null],
  ['kapsam dışı gün (dönemden önce)', 'A', '2026-06-30', null],
  ['kapsam dışı, ortak dışı', 'X', '2026-06-30', null],
];

describe('remap durum tablosu (API remapTo = FE absorbTarget)', () => {
  const ids: Record<string, string> = { A: 'a', B: 'b', X: 'x' };
  const segs = [
    { from: '2026-07-01', to: '2026-07-14', partners: [{ id: 'a', name: '', pct: 50 }, { id: 'b', name: '', pct: 50 }], absorbTo: 'b' },
    { from: '2026-07-15', to: null, partners: [{ id: 'a', name: '', pct: 60 }, { id: 'b', name: '', pct: 40 }], absorbTo: 'a' },
  ];
  it.each(REMAP_CASES)('%s', (_n, who, date, want) => {
    expect(remapTo(segs, who === null ? null : ids[who], date)).toBe(want === null ? null : ids[want]);
  });
  it('sabit yol: sınırsız parça tarihsiz kalemi de kapsar (bugünkü normalizeToPartner)', () => {
    const s = LEGACY_SETTLEMENT_CONFIG.segments;
    expect(remapTo(s, X_CREW, null)).toBe(P_C);
    expect(remapTo(s, P_H, null)).toBe(P_H);
    expect(remapTo(s, '', '2026-07-01')).toBeNull();
    expect(segmentOf(segs, null)).toBeNull();
  });
});

describe('buildSettlementConfig / addDays', () => {
  const B0 = { id: 'boat', name: 'B' };
  const r = (id: string, pct: number, from: string, to: string | null, sort = 1): PartnershipRow => ({ id, name: id, pct, valid_from: from, valid_to: to, sort_order: sort });

  it('addDays ay / yıl sonu, artık yıl', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(() => addDays('2026-3-1', 1)).toThrow();
  });

  it('açık uçlu dönem aralığa kırpılır; aralıktan önce başlayan dönem start\'tan başlar', () => {
    const c = buildSettlementConfig(B0, [r('p', 100, '2025-01-01', null)], [{ valid_from: '2025-01-01', valid_to: null, absorb_to: 'p' }], '2026-02-01', '2026-02-28');
    expect(c.segments).toEqual([{ from: '2026-02-01', to: '2026-02-28', partners: [{ id: 'p', name: 'p', pct: 100 }], absorbTo: 'p' }]);
  });

  it('dönem aralığın ortasında biter → sonrası kapsam dışı (parça yok)', () => {
    const c = buildSettlementConfig(B0, [r('p', 100, '2026-01-01', '2026-02-10')], [{ valid_from: '2026-01-01', valid_to: '2026-02-10', absorb_to: 'p' }],
      '2026-02-01', '2026-02-28');
    expect(c.segments.map((s) => [s.from, s.to])).toEqual([['2026-02-01', '2026-02-10']]);
  });

  it('kural sınırı ortaklık sınırından farklı → ayrı parça; aynı ortaklık + aynı kural tekrar bitişikse birleşir', () => {
    const rows = [r('p', 50, '2026-01-01', null, 1), r('q', 50, '2026-01-01', null, 2)];
    const rules: RuleRow[] = [
      { valid_from: '2026-01-01', valid_to: '2026-01-09', absorb_to: 'p' },
      { valid_from: '2026-01-10', valid_to: '2026-01-19', absorb_to: 'q' },
      { valid_from: '2026-01-20', valid_to: null, absorb_to: 'q' },
    ];
    const c = buildSettlementConfig(B0, rows, rules, '2026-01-01', '2026-01-31');
    expect(c.segments.map((s) => [s.from, s.to, s.absorbTo])).toEqual([['2026-01-01', '2026-01-09', 'p'], ['2026-01-10', '2026-01-31', 'q']]);
  });

  it('ortak sırası sort_order (sonra kimlik); boş / ters aralık → parça yok', () => {
    const c = buildSettlementConfig(B0, [r('z', 50, '2026-01-01', null, 1), r('a', 50, '2026-01-01', null, 2)],
      [{ valid_from: '2026-01-01', valid_to: null, absorb_to: 'z' }], '2026-01-01', '2026-01-31');
    expect(c.segments[0]!.partners.map((p) => p.id)).toEqual(['z', 'a']);
    expect(buildSettlementConfig(B0, [r('p', 100, '2026-01-01', null)], [], '2026-02-01', '2026-01-01').segments).toEqual([]);
    expect(buildSettlementConfig(B0, [], [], '2026-01-01', '2026-01-31')).toEqual({ boatId: 'boat', boatName: 'B', segments: [], meta: true });
  });
});
