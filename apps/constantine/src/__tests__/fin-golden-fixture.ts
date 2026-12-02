/**
 * SPEC-FIN §3 (F0) — hesaplaşma altın testlerinin SABİT verisi. Test dosyası DEĞİL (vitest toplamaz);
 * settlement-golden.test.ts (saf) ve settlement-golden-pg.test.ts (gerçek sorgu + PG) ikisi de bunu kullanır.
 *
 * CONSTANTINE, Haz–Kas 2026'yı taklit eden SENTETİK veri (kişi adları, telefonlar uydurma; @test.invalid).
 * Kısmi tahsilat girdileri (F1 yansıtma kuralının bugünkü tüketicilerde vereceği satırlar):
 *   G05: `deposit` + deposit_amount = S (3 parça × 3000 = 9000), fiyat 15000 → Manifest kalan 6000.
 *   G06: aynı rezervasyon 4. tahsilatla `paid`: kapora yuvası 9000 ilk kişide, kalan yuvası son kişide.
 *   G13: fiyat 0 + tayfa tahsilatı → `deposit`, deposit_amount = S.
 * Diğer satırlar bugünkü kodun uç davranışlarını sabitler (acente, ortak dışı tahsil eden → Caner payına,
 * tahsil edeni boş kapora/kalan, acente kaporası, sahipsiz gider). Değerler uydurma ama tutarlı.
 */

export const GOLDEN_BOAT = '222a10f8-6d66-41ec-9162-198d26d84cde'; // settlement.ts CONSTANTINE_BOAT_ID
/** settlement.ts'teki üç ortak (yüzde 40 / 30 / 30). PG testinde bu id'lerle sentetik profil açılır. */
export const P_M = '07fb3763-e2ce-4fde-ae29-398b586cdd6f';
export const P_H = '910ef3f9-c2e2-458f-a9b6-640191e599c8';
export const P_C = 'da35626e-4fb6-4515-81be-777e2ea66b49';
/** Ortak olmayan iki kişi (kaptan, tayfa): hesaplaşmada Caner'e (P_C) yazılır. */
export const X_CAPT = 'f0000000-0000-4000-8000-00000000ca01';
export const X_CREW = 'f0000000-0000-4000-8000-00000000c201';

export const GOLDEN_PEOPLE: Array<{ id: string; name: string }> = [
  { id: P_M, name: 'Golden Ortak M' },
  { id: P_H, name: 'Golden Ortak H' },
  { id: P_C, name: 'Golden Ortak C' },
  { id: X_CAPT, name: 'Golden Kaptan' },
  { id: X_CREW, name: 'Golden Tayfa' },
];

export const GOLDEN_START = '2026-06-01';
export const GOLDEN_END = '2026-11-30';

/** handleSettlementSnapshot bookings sorgusunun döndürdüğü satır biçimi (db.ts: numeric → number, date → 'YYYY-MM-DD'). */
export interface GoldenBooking {
  id: string; date: string; guest_name: string; contact: string | null;
  adult: number; child: number; infant: number;
  total_price: number; total_price_try: number; our_share: number; our_share_try: number;
  currency: 'TRY' | 'EUR' | 'USD'; exchange_rate: number;
  payment_status: 'pending' | 'deposit' | 'paid';
  payment_method: string | null; payment_date: string | null; payment_collector_id: string | null;
  deposit_amount: number; deposit_method: string | null; deposit_date: string | null; deposit_collector_id: string | null;
  remaining_due_date: string | null; remaining_method: string | null; remaining_collector: string | null;
  status: 'confirmed' | 'completed';
  notes: string | null;
}

const gid = (n: number) => `9f000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

function bk(n: number, o: Partial<GoldenBooking> & Pick<GoldenBooking, 'date' | 'total_price' | 'our_share' | 'payment_status'>): GoldenBooking {
  const currency = o.currency ?? 'TRY';
  const rate = o.exchange_rate ?? 1;
  return {
    id: gid(n),
    guest_name: `Golden Misafir ${n}`,
    contact: `+90 555 000 00${String(n).padStart(2, '0')}`,
    adult: 4, child: 1, infant: 0,
    currency,
    exchange_rate: rate,
    total_price_try: Math.round(o.total_price * rate * 100) / 100,
    our_share_try: Math.round(o.our_share * rate * 100) / 100,
    payment_method: null, payment_date: null, payment_collector_id: null,
    deposit_amount: 0, deposit_method: null, deposit_date: null, deposit_collector_id: null,
    remaining_due_date: null, remaining_method: null, remaining_collector: null,
    status: 'completed',
    notes: null,
    ...o,
  };
}

/** Sorgunun döndürdüğü sıra: date ASC (tarihler tekil). */
export const GOLDEN_BOOKINGS: GoldenBooking[] = [
  // G01 TL, tek seferde ödendi (ortak M)
  bk(1, { date: '2026-06-05', total_price: 10000, our_share: 8000, payment_status: 'paid',
    payment_method: 'cash', payment_date: '2026-06-05', payment_collector_id: P_M }),
  // G02 EUR, kapora H + kalan C (kur 35)
  bk(2, { date: '2026-06-12', currency: 'EUR', exchange_rate: 35, total_price: 500, our_share: 400, payment_status: 'paid',
    deposit_amount: 100, deposit_method: 'cash', deposit_date: '2026-05-20', deposit_collector_id: P_H,
    payment_method: 'transfer', payment_date: '2026-06-12', payment_collector_id: P_C,
    remaining_method: 'transfer', remaining_collector: P_C }),
  // G03 acente tahsil etti (ödendi): hesaplaşmaya girmez, acente hacmine girer
  bk(3, { date: '2026-07-03', total_price: 6000, our_share: 4500, payment_status: 'paid',
    payment_method: 'agency_collected', payment_date: '2026-07-03' }),
  // G04 ortak dışı (kaptan) tahsil etti → Caner'e
  bk(4, { date: '2026-07-10', total_price: 5000, our_share: 5000, payment_status: 'paid',
    payment_method: 'cash', payment_date: '2026-07-10', payment_collector_id: X_CAPT }),
  // G05 KISMİ: 3 × 3000 kapora (S = 9000), fiyat 15000, durum deposit
  bk(5, { date: '2026-07-20', total_price: 15000, our_share: 12000, payment_status: 'deposit', status: 'confirmed',
    deposit_amount: 9000, deposit_method: 'cash', deposit_date: '2026-07-18', deposit_collector_id: P_H }),
  // G06 KISMİ → ödendi: kapora yuvası 9000 (ilk kişi H), kalan yuvası son kişi M
  bk(6, { date: '2026-08-02', total_price: 15000, our_share: 12000, payment_status: 'paid',
    deposit_amount: 9000, deposit_method: 'cash', deposit_date: '2026-07-25', deposit_collector_id: P_H,
    payment_method: 'transfer', payment_date: '2026-08-02', payment_collector_id: P_M,
    remaining_method: 'transfer', remaining_collector: P_M }),
  // G07 EUR, acente kaporası (50) + kalan bekleniyor
  bk(7, { date: '2026-08-15', currency: 'EUR', exchange_rate: 36, total_price: 300, our_share: 240, payment_status: 'deposit', status: 'confirmed',
    deposit_amount: 50, deposit_method: 'agency_collected', deposit_date: '2026-08-01' }),
  // G08 bekliyor
  bk(8, { date: '2026-08-20', total_price: 8000, our_share: 8000, payment_status: 'pending', status: 'confirmed',
    remaining_due_date: '2026-08-20' }),
  // G09 fiyatsız ama ödendi (tayfa): sayılır, tutar 0
  bk(9, { date: '2026-09-05', total_price: 0, our_share: 0, payment_status: 'paid',
    payment_method: 'cash', payment_date: '2026-09-05', payment_collector_id: X_CREW }),
  // G10 USD: kapora kaptanda (→ Caner), kalanın tahsil edeni boş → kalan parçası hiç yazılmaz
  bk(10, { date: '2026-09-18', currency: 'USD', exchange_rate: 32, total_price: 1000, our_share: 800, payment_status: 'paid',
    deposit_amount: 200, deposit_method: 'cash', deposit_date: '2026-09-01', deposit_collector_id: X_CAPT,
    payment_method: 'cash', payment_date: '2026-09-18' }),
  // G11 kapora var ama kapora tahsil edeni boş → kapora parçası yok, kalan = pay − kapora × oran
  bk(11, { date: '2026-10-04', total_price: 10000, our_share: 7000, payment_status: 'paid',
    deposit_amount: 2000, deposit_method: 'cash', deposit_date: '2026-09-20',
    payment_method: 'cash', payment_date: '2026-10-04', payment_collector_id: P_M }),
  // G12 acente kaporası (1000) + kalan H
  bk(12, { date: '2026-10-22', total_price: 9000, our_share: 9000, payment_status: 'paid',
    deposit_amount: 1000, deposit_method: 'agency_collected', deposit_date: '2026-10-01',
    payment_method: 'cash', payment_date: '2026-10-22', payment_collector_id: P_H,
    remaining_method: 'cash', remaining_collector: P_H }),
  // G13 KISMİ: fiyat 0 + tayfa tahsilatı (S = 2500) → deposit
  bk(13, { date: '2026-11-08', total_price: 0, our_share: 0, payment_status: 'deposit', status: 'confirmed',
    deposit_amount: 2500, deposit_method: 'cash', deposit_date: '2026-11-08', deposit_collector_id: X_CREW }),
  // G14 kart, ortak C; satış fiyatı > tur bedeli (eski "tamamı" ezmesi)
  bk(14, { date: '2026-11-25', total_price: 12000, our_share: 10000, payment_status: 'paid',
    payment_method: 'card', payment_date: '2026-11-25', payment_collector_id: P_C }),
];

/** expenses sorgusunun satırları (onaylı, date ASC). */
export interface GoldenExpense {
  id: string; date: string; category: string; amount: number; amount_try: number; currency: 'TRY' | 'EUR' | 'USD';
  description: string | null; status: 'approved'; created_by: string | null; approved_by: string | null;
  recurring_template_id: string | null;
  /** Yalnız PG eklemesi için (sorgu seçmez). */
  exchange_rate: number;
}
const eid = (n: number) => `9e000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
function ex(n: number, date: string, category: string, amount: number, created_by: string | null, currency: 'TRY' | 'EUR' = 'TRY', rate = 1): GoldenExpense {
  return { id: eid(n), date, category, amount, amount_try: Math.round(amount * rate * 100) / 100, currency,
    description: `Golden gider ${n}`, status: 'approved', created_by, approved_by: P_M, recurring_template_id: null, exchange_rate: rate };
}
export const GOLDEN_EXPENSES: GoldenExpense[] = [
  ex(1, '2026-06-10', 'Yakıt', 3000, P_M),
  ex(2, '2026-07-15', 'Personel', 4500, P_H),
  ex(3, '2026-08-01', 'Marina', 2500, P_C),
  ex(4, '2026-09-12', 'Tamir', 1800, X_CAPT),        // ortak dışı → Caner
  ex(5, '2026-10-05', 'Diğer', 700, null),           // sahipsiz: toplamda var, kimsenin cebinde yok
  ex(6, '2026-11-20', 'Yakıt', 100, P_M, 'EUR', 36), // 3600 TL
];

/** partner_transactions sorgusunun satırları (occurred_at ASC; ad alanları profiles'tan). */
export interface GoldenTransaction {
  id: string; payer_id: string; payee_id: string; amount_try: number; occurred_at: string; note: string | null;
  created_by: string; payer_name: string; payee_name: string;
}
const tid = (n: number) => `9d000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const nameOf = (id: string) => GOLDEN_PEOPLE.find((p) => p.id === id)!.name;
function tx(n: number, occurred_at: string, payer_id: string, payee_id: string, amount_try: number): GoldenTransaction {
  return { id: tid(n), payer_id, payee_id, amount_try, occurred_at, note: `Golden transfer ${n}`, created_by: P_M,
    payer_name: nameOf(payer_id), payee_name: nameOf(payee_id) };
}
export const GOLDEN_TRANSACTIONS: GoldenTransaction[] = [
  tx(1, '2026-07-01', P_C, P_M, 5000),
  tx(2, '2026-10-15', P_H, P_C, 1500.5),
];

/**
 * computeSettlement(GOLDEN_*) beklenen çıktısı — elle doğrulama settlement-golden.test.ts başlığında.
 * Ad alanları settlement.ts'teki sabit ortak adlarıdır (kod içeriği; kişisel veri eklenmedi).
 */
export const SETTLEMENT_GOLDEN_EXPECTED = {
  period: {
    start: '2026-06-01',
    end: '2026-11-30',
    boat: 'CONSTANTINE'
  },
  summary: {
    gross_revenue_try: 90600,
    expense_try: 16100,
    net_profit_try: 74500,
    agency_volume_try: 6000,
    paid_booking_count: 9,
    unpaid_booking_count: 4,
    total_booking_count: 14,
    expense_count: 6
  },
  profit_share: [
    {
      partner_id: P_M,
      name: 'Mert Ödemiş',
      pct: 40,
      amount_try: 29800
    },
    {
      partner_id: P_H,
      name: 'Hasan Erol',
      pct: 30,
      amount_try: 22350
    },
    {
      partner_id: P_C,
      name: 'Caner Çetin',
      pct: 30,
      amount_try: 22350
    }
  ],
  partners: [
    {
      partner_id: P_M,
      name: 'Mert Ödemiş',
      pct: 40,
      profit_share_try: 29800,
      expense_paid_from_pocket_try: 6600,
      collected_to_pocket_try: 18400,
      earned_try: 36400,
      received_from_partners_try: 5000,
      paid_to_partners_try: 0,
      balance_try: 13000,
      absorbs_unassigned: false
    },
    {
      partner_id: P_H,
      name: 'Hasan Erol',
      pct: 30,
      profit_share_try: 22350,
      expense_paid_from_pocket_try: 4500,
      collected_to_pocket_try: 18000,
      earned_try: 26850,
      received_from_partners_try: 0,
      paid_to_partners_try: 1500.5,
      balance_try: 10350.5,
      absorbs_unassigned: false
    },
    {
      partner_id: P_C,
      name: 'Caner Çetin',
      pct: 30,
      profit_share_try: 22350,
      expense_paid_from_pocket_try: 4300,
      collected_to_pocket_try: 31320,
      earned_try: 26650,
      received_from_partners_try: 1500.5,
      paid_to_partners_try: 5000,
      balance_try: -1170.5,
      absorbs_unassigned: true
    }
  ],
  suggested_transfers: [
    {
      from: P_C,
      from_name: 'Caner Çetin',
      to: P_M,
      to_name: 'Mert Ödemiş',
      amount_try: 1170.5
    }
  ],
  unpaid_bookings: [
    {
      id: '9f000000-0000-4000-8000-000000000005',
      date: '2026-07-20',
      guest_name: 'Golden Misafir 5',
      contact: '+90 555 000 0005',
      pax: 5,
      currency: 'TRY',
      total_original: 15000,
      total_try: 15000,
      our_share_try: 12000,
      deposit_amount_original: 9000,
      deposit_try: 9000,
      deposit_our_share_try: 7200,
      remaining_try: 4800,
      payment_status: 'deposit',
      payment_method: null,
      deposit_method: 'cash',
      remaining_due_date: null,
      remaining_method: null,
      notes: null
    },
    {
      id: '9f000000-0000-4000-8000-000000000007',
      date: '2026-08-15',
      guest_name: 'Golden Misafir 7',
      contact: '+90 555 000 0007',
      pax: 5,
      currency: 'EUR',
      total_original: 300,
      total_try: 10800,
      our_share_try: 8640,
      deposit_amount_original: 50,
      deposit_try: 1800,
      deposit_our_share_try: 0,
      remaining_try: 8640,
      payment_status: 'deposit',
      payment_method: null,
      deposit_method: 'agency_collected',
      remaining_due_date: null,
      remaining_method: null,
      notes: null
    },
    {
      id: '9f000000-0000-4000-8000-000000000008',
      date: '2026-08-20',
      guest_name: 'Golden Misafir 8',
      contact: '+90 555 000 0008',
      pax: 5,
      currency: 'TRY',
      total_original: 8000,
      total_try: 8000,
      our_share_try: 8000,
      deposit_amount_original: 0,
      deposit_try: 0,
      deposit_our_share_try: 0,
      remaining_try: 8000,
      payment_status: 'pending',
      payment_method: null,
      deposit_method: null,
      remaining_due_date: '2026-08-20',
      remaining_method: null,
      notes: null
    },
    {
      id: '9f000000-0000-4000-8000-000000000013',
      date: '2026-11-08',
      guest_name: 'Golden Misafir 13',
      contact: '+90 555 000 0013',
      pax: 5,
      currency: 'TRY',
      total_original: 0,
      total_try: 0,
      our_share_try: 0,
      deposit_amount_original: 2500,
      deposit_try: 2500,
      deposit_our_share_try: 2500,
      remaining_try: 0,
      payment_status: 'deposit',
      payment_method: null,
      deposit_method: 'cash',
      remaining_due_date: null,
      remaining_method: null,
      notes: null
    }
  ],
  transactions: [
    {
      id: '9d000000-0000-4000-8000-000000000001',
      payer_id: P_C,
      payer_name: 'Golden Ortak C',
      payee_id: P_M,
      payee_name: 'Golden Ortak M',
      amount_try: 5000,
      occurred_at: '2026-07-01',
      note: 'Golden transfer 1'
    },
    {
      id: '9d000000-0000-4000-8000-000000000002',
      payer_id: P_H,
      payer_name: 'Golden Ortak H',
      payee_id: P_C,
      payee_name: 'Golden Ortak C',
      amount_try: 1500.5,
      occurred_at: '2026-10-15',
      note: 'Golden transfer 2'
    }
  ]
};