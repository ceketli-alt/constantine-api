/**
 * SPEC-FIN §3 (F0) — hesaplaşma (settlement.ts) ALTIN testi. Snapshot DEĞİL: beklenen değerler bu dosyada sabit;
 * değişirse test kırılır ve değişiklik bilinçli yapılır (F6 ve F8 "birebir aynı" sözünü bununla kanıtlar).
 *
 * Girdi: fin-golden-fixture.ts (CONSTANTINE Haz–Kas 2026 sentetik). Elle doğrulama (TL):
 *   brüt = ödendi ve acente olmayan 9 tur payı: 8000 + 14000 + 5000 + 12000 + 0 + 25600 + 7000 + 9000 + 10000 = 90600
 *   gider = 3000 + 4500 + 2500 + 1800 + 700 + 3600 = 16100; net 74500 → %40/%30/%30 = 29800 / 22350 / 22350
 *   cebine giren: M = 8000 (G01) + 4800 (G06 kalan) + 5600 (G11 kalan) = 18400
 *                 H = 2800 (G02 kapora) + 7200 (G06 kapora) + 8000 (G12 kalan) = 18000
 *                 C = 11200 (G02 kalan) + 5000 (G04 kaptan) + 5120 (G10 kaptan kaporası) + 10000 (G14) = 31320
 *   bakiyeler toplamı 0 DEĞİL (+22180): G10 kalanının (20480), G11 kaporasının (1400) ve G12 acente kaporasının (1000)
 *   tahsil edeni yok; 700'lük gider sahipsiz. Bugünkü kod böyle; F8'e kadar değişmez.
 */
import { describe, it, expect } from 'vitest';
import { computeSettlement } from '../settlement.js';
import {
  GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_START, GOLDEN_END, P_M, P_H, P_C, SETTLEMENT_GOLDEN_EXPECTED,
  type GoldenBooking,
} from './fin-golden-fixture.js';

const run = (bookings: GoldenBooking[] = GOLDEN_BOOKINGS, expenses: unknown[] = GOLDEN_EXPENSES, transactions: unknown[] = GOLDEN_TRANSACTIONS) =>
  computeSettlement({ start: GOLDEN_START, end: GOLDEN_END, bookings, expenses: expenses as any[], transactions: transactions as any[] });
const only = (...n: number[]) => GOLDEN_BOOKINGS.filter((b) => n.includes(Number(b.id.slice(-2))));
const pocket = (r: ReturnType<typeof run>) => Object.fromEntries(r.partners.map((p) => [p.partner_id, p.collected_to_pocket_try]));

describe('F0 hesaplaşma altın testi (CONSTANTINE Haz–Kas 2026, sentetik)', () => {
  it('çıktının tamamı sabit', () => {
    expect(run()).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });

  it('girdi sırası değişse de (aynı veri) toplamlar aynı', () => {
    const r = run([...GOLDEN_BOOKINGS].reverse(), [...GOLDEN_EXPENSES].reverse(), GOLDEN_TRANSACTIONS);
    expect(r.summary).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED.summary);
    expect(r.partners).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED.partners);
  });

  it('girdiyi değiştirmez', () => {
    const before = JSON.stringify([GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS]);
    run();
    expect(JSON.stringify([GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS])).toBe(before);
  });
});

describe('F0 kısmi tahsilat girdileri (F1 yansıtma kuralının bugünkü hesaplaşmada sonucu)', () => {
  it('deposit + deposit_amount = S (3 × 3000): tahsil edilmeyenlerde kalan = pay − S × oran; cebe yazılmaz', () => {
    const r = run(only(5), [], []);
    expect(r.summary).toMatchObject({ gross_revenue_try: 0, paid_booking_count: 0, unpaid_booking_count: 1 });
    expect(r.unpaid_bookings[0]).toMatchObject({ deposit_try: 9000, deposit_our_share_try: 7200, remaining_try: 4800 });
    expect(pocket(r)).toStrictEqual({ [P_M]: 0, [P_H]: 0, [P_C]: 0 });
  });

  it('4. tahsilatla ödendi: kapora yuvası (S − son) ilk kişiye, kalan son kişiye; iki parça = payımız', () => {
    const r = run(only(6), [], []);
    expect(pocket(r)).toStrictEqual({ [P_M]: 4800, [P_H]: 7200, [P_C]: 0 });
    expect(4800 + 7200).toBe(r.summary.gross_revenue_try);
  });

  it('fiyat 0 + tayfa tahsilatı (deposit, S = 2500): tahsil edilmeyenlerde kalan 0', () => {
    const r = run(only(13), [], []);
    expect(r.unpaid_bookings[0]).toMatchObject({ total_try: 0, deposit_try: 2500, deposit_our_share_try: 2500, remaining_try: 0 });
  });

  it('EUR rezervasyonda TL karşılığı kapora × kur × oran (G02: 100 × 35 × 0,8 = 2800)', () => {
    expect(pocket(run(only(2), [], []))).toStrictEqual({ [P_M]: 0, [P_H]: 2800, [P_C]: 11200 });
  });

  it('acente tahsil etti: brüte ve cebe girmez, acente hacmine girer', () => {
    const r = run(only(3), [], []);
    expect(r.summary).toMatchObject({ gross_revenue_try: 0, agency_volume_try: 6000, paid_booking_count: 0, total_booking_count: 1 });
  });
});
