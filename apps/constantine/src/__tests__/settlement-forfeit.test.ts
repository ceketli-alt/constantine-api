/**
 * SPEC-FIN §7.2 (S5), PARCA-F4 §5.4, §7.2 — F0 altın testine YENİ koşul: "iptal + iadesiz kapora → bakiye toplamı 0".
 * Mevcut altın dosyalarına dokunulmaz; girdi fin-golden-fixture.ts'ten alt küme (bütün tahsilatların tahsil edeni dolu).
 *
 * Temel: G01, G02, G04, G06, G14 + gider 1, 2, 3, 4, 6 + iki transfer.
 *   brüt 8000 + 14000 + 5000 + 12000 + 10000 = 49000; gider 3000 + 4500 + 2500 + 1800 + 3600 = 15400; net 33600
 *   kâr 13440 / 10080 / 10080; cebe M 12800 (G01 8000 + G06 kalan 4800), H 10000 (G02 kapora 2800 + G06 kapora 7200),
 *   C 26200 (G02 kalan 11200 + G04 kaptan 5000 + G14 10000); bakiyeler M 2240 / H 6080.5 / C −8320.5 → toplam 0.
 * İadesiz kapora: F1 = 3000 TL, tutan kaptan (→ Caner), fiyat 10000 / pay 8000 (oran 0,8) → 2400;
 *                 F2 = 1000 TL, tutan H, oran 1 → 1000. Σ pay 3400.
 *   net 37000 → kâr 14800 / 11100 / 11100; cebe M 12800 / H 11000 / C 28600 (forfeit_to_pocket H 1000, C 2400);
 *   bakiyeler M 3600 / H 6100.5 / C −9700.5 → toplam 0; brüt değişmez (49000; "gelir"e girmez).
 */
import { describe, it, expect } from 'vitest';
import { computeSettlement, type ForfeitRow } from '../settlement.js';
import { buildSettlementConfig, type PartnershipRow, type RuleRow } from '../fin/partnership-config.js';
import {
  GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_START, GOLDEN_END, GOLDEN_BOAT, P_M, P_H, P_C, X_CAPT,
  SETTLEMENT_GOLDEN_EXPECTED,
} from './fin-golden-fixture.js';

const only = (...n: number[]) => GOLDEN_BOOKINGS.filter((b) => n.includes(Number(b.id.slice(-2))));
const exps = (...n: number[]) => GOLDEN_EXPENSES.filter((e) => n.includes(Number(e.id.slice(-2))));
const base = () => ({ start: GOLDEN_START, end: GOLDEN_END, bookings: only(1, 2, 4, 6, 14) as any[], expenses: exps(1, 2, 3, 4, 6) as any[],
  transactions: GOLDEN_TRANSACTIONS as any[] });
const F1: ForfeitRow = { booking_id: '9c000000-0000-4000-8000-000000000001', date: '2026-10-10', holder_id: X_CAPT, amount_try: 3000,
  total_price_try: 10000, our_share_try: 8000 };
const F2: ForfeitRow = { booking_id: '9c000000-0000-4000-8000-000000000002', date: '2026-11-12', holder_id: P_H, amount_try: 1000,
  total_price_try: 5000, our_share_try: 5000 };
const by = (r: any, k: string) => Object.fromEntries(r.partners.map((p: any) => [p.partner_id, p[k]]));
const sum = (o: Record<string, number>) => Math.round(Object.values(o).reduce((s, v) => s + v, 0) * 100) / 100;

describe('F0 yeni koşul: iptal + iadesiz kapora → bakiye toplamı 0 (S5)', () => {
  it('temel (kaporasız): bakiye toplamı 0', () => {
    const r = computeSettlement(base());
    expect(r.summary).toMatchObject({ gross_revenue_try: 49000, expense_try: 15400, net_profit_try: 33600 });
    expect(by(r, 'profit_share_try')).toEqual({ [P_M]: 13440, [P_H]: 10080, [P_C]: 10080 });
    expect(by(r, 'collected_to_pocket_try')).toEqual({ [P_M]: 12800, [P_H]: 10000, [P_C]: 26200 });
    expect(by(r, 'balance_try')).toEqual({ [P_M]: 2240, [P_H]: 6080.5, [P_C]: -8320.5 });
    expect(sum(by(r, 'balance_try'))).toBe(0);
  });

  it('iadesiz kapora: ayrı satır, nete dahil, pay oranıyla tutanın cebine; brüt değişmez; toplam 0', () => {
    const r = computeSettlement({ ...base(), forfeits: [F1, F2] }) as any;
    expect(r.summary).toMatchObject({ gross_revenue_try: 49000, expense_try: 15400, net_profit_try: 37000, forfeit_try: 3400, forfeit_count: 2 });
    expect(by(r, 'profit_share_try')).toEqual({ [P_M]: 14800, [P_H]: 11100, [P_C]: 11100 });
    expect(by(r, 'collected_to_pocket_try')).toEqual({ [P_M]: 12800, [P_H]: 11000, [P_C]: 28600 });
    expect(by(r, 'forfeit_to_pocket_try')).toEqual({ [P_M]: 0, [P_H]: 1000, [P_C]: 2400 });
    expect(by(r, 'balance_try')).toEqual({ [P_M]: 3600, [P_H]: 6100.5, [P_C]: -9700.5 });
    expect(sum(by(r, 'balance_try'))).toBe(0);
    expect(r.profit_share.map((p: any) => p.amount_try)).toEqual([14800, 11100, 11100]);
    expect(r.forfeits).toEqual([
      { booking_id: F1.booking_id, date: '2026-10-10', holder_id: X_CAPT, amount_try: 2400, ratio: 0.8 },
      { booking_id: F2.booking_id, date: '2026-11-12', holder_id: P_H, amount_try: 1000, ratio: 1 },
    ]);
    // önerilen transferler bakiyelerden: borçlu C → M ve H
    const tr = r.suggested_transfers.map((t: any) => [t.from, t.to, t.amount_try]);
    expect(tr).toEqual([[P_C, P_H, 6100.5], [P_C, P_M, 3600]]);
  });

  it('boş liste ve anahtar yok → tam altın çıktısı birebir (toStrictEqual)', () => {
    const full = { start: GOLDEN_START, end: GOLDEN_END, bookings: GOLDEN_BOOKINGS as any[], expenses: GOLDEN_EXPENSES as any[], transactions: GOLDEN_TRANSACTIONS as any[] };
    expect(computeSettlement({ ...full, forfeits: [] })).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
    expect(computeSettlement(full)).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });

  it('boş tutan: nete girer, kimsenin cebine yazılmaz (bugünkü boş tahsil eden kuralı, S-13); toplam = −pay', () => {
    const r = computeSettlement({ ...base(), forfeits: [{ ...F2, holder_id: null }] }) as any;
    expect(r.summary.net_profit_try).toBe(34600);
    expect(by(r, 'forfeit_to_pocket_try')).toEqual({ [P_M]: 0, [P_H]: 0, [P_C]: 0 });
    expect(sum(by(r, 'balance_try'))).toBe(1000);
  });

  it('ortaklık parçaları (F6 yapılandırması): kapora yalnız kendi parçasının oranlarıyla bölünür; parça dışı → yalnız özet', () => {
    const rows: PartnershipRow[] = [
      { id: P_M, name: 'M', pct: 40, valid_from: '2026-01-01', valid_to: '2026-09-30', sort_order: 1 },
      { id: P_H, name: 'H', pct: 30, valid_from: '2026-01-01', valid_to: '2026-09-30', sort_order: 2 },
      { id: P_C, name: 'C', pct: 30, valid_from: '2026-01-01', valid_to: '2026-09-30', sort_order: 3 },
      { id: P_M, name: 'M', pct: 50, valid_from: '2026-10-01', valid_to: '2026-11-15', sort_order: 1 },
      { id: P_C, name: 'C', pct: 50, valid_from: '2026-10-01', valid_to: '2026-11-15', sort_order: 3 },
    ];
    const rules: RuleRow[] = [{ valid_from: '2026-01-01', valid_to: '2026-11-15', absorb_to: P_C }];
    const cfg = buildSettlementConfig({ id: GOLDEN_BOAT, name: 'CONSTANTINE' }, rows, rules, GOLDEN_START, GOLDEN_END);
    const noF = computeSettlement({ ...base(), bookings: only(1, 2, 4, 6), expenses: exps(1, 2, 3, 4) }, cfg) as any;
    const withF = computeSettlement({ ...base(), bookings: only(1, 2, 4, 6), expenses: exps(1, 2, 3, 4),
      forfeits: [F1, { ...F2, date: '2026-11-20' }] }, cfg) as any;
    // F1 (10-10, 2. parça M/C %50, kaptan → C): 2400 → M +1200, C +1200 kâr; C cebine 2400. F2 (11-20) parça dışı.
    expect(withF.summary.forfeit_try).toBe(3400);
    expect(withF.summary.net_profit_try).toBe(Math.round((noF.summary.net_profit_try + 3400) * 100) / 100);
    const d = (k: string) => Object.fromEntries(Object.keys(by(withF, k)).map((id) => [id, Math.round((by(withF, k)[id] - (by(noF, k)[id] ?? 0)) * 100) / 100]));
    expect(d('profit_share_try')).toEqual({ [P_M]: 1200, [P_H]: 0, [P_C]: 1200 });
    expect(d('collected_to_pocket_try')).toEqual({ [P_M]: 0, [P_H]: 0, [P_C]: 2400 });
    expect(by(withF, 'forfeit_to_pocket_try')).toEqual({ [P_M]: 0, [P_H]: 0, [P_C]: 2400 });
  });
});
