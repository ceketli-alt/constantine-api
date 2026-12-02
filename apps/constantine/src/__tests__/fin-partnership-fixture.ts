/**
 * SPEC-FIN §9.3, PARCA-F6 §7.1 — F6 "tarihli oran değişimi" sabit verisi (FX-ALPHA, Temmuz 2026). Test dosyası DEĞİL.
 * settlement-partnership.test.ts (saf, T-3) ve settlement-golden-partnership-pg.test.ts (gerçek sorgu, T-13) kullanır.
 * fin-golden-fixture.ts'e DOKUNULMAZ. Kişiler sentetik (çağıran kimlikleri verir); adlar uydurma.
 *
 *   Dönem 1: 2026-07-01'den, A %50 (sıra 1), B %50 (sıra 2), absorb B.
 *   Dönem 2: 2026-07-15'ten, A %60, B %40, absorb A.
 *   Rezervasyon (TRY, total = pay, kapora 0, nakit): A1 07-10 ödendi 10000 toplayan A; A2 07-20 ödendi 20000 toplayan
 *     ortak dışı (X); A3 07-22 bekliyor 5000.
 *   Gider (onaylı): E1 07-12 1000 giren B; E2 07-25 2000 giren X.
 *   Transfer: ALPHA'da A→B 1000 (07-28); boat_id null M→H 500 (07-05) → ALPHA'da görünmez, CONSTANTINE'de görünür.
 *   Hesap: parça 1 net 10000 − 1000 = 9000 → A 4500 / B 4500; parça 2 net 20000 − 2000 = 18000 → A 10800 / B 7200.
 */
import type { PartnershipRow, RuleRow } from '../fin/partnership-config.js';

export const ALPHA_START = '2026-07-01';
export const ALPHA_END = '2026-07-31';
export const ALPHA_NAMES = { A: 'FX6 Ortak A', B: 'FX6 Ortak B' } as const;

export interface AlphaIds { A: string; B: string; X: string }

const bid = (n: number) => `9c000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const eid = (n: number) => `9b000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
export const ALPHA_TX_ID = '9a000000-0000-4000-8000-000000000001';
export const NULLBOAT_TX_ID = '9a000000-0000-4000-8000-000000000002';

export function alphaBooking(n: number, date: string, amount: number, paid: boolean, collector: string | null) {
  return {
    id: bid(n), date, guest_name: `FX6 Misafir ${n}`, contact: null, adult: 2, child: 0, infant: 0,
    total_price: amount, total_price_try: amount, our_share: amount, our_share_try: amount, currency: 'TRY' as const, exchange_rate: 1,
    payment_status: paid ? ('paid' as const) : ('pending' as const), payment_method: 'cash', payment_date: paid ? date : null,
    payment_collector_id: paid ? collector : null,
    deposit_amount: 0, deposit_method: null, deposit_date: null, deposit_collector_id: null,
    remaining_due_date: null, remaining_method: null, remaining_collector: null,
    status: paid ? ('completed' as const) : ('confirmed' as const), notes: null,
  };
}

export function alphaExpense(n: number, date: string, amount: number, by: string | null) {
  return { id: eid(n), date, category: 'Yakıt', amount, amount_try: amount, currency: 'TRY' as const, description: `FX6 gider ${n}`,
    status: 'approved' as const, created_by: by, approved_by: by, recurring_template_id: null };
}

export function alphaData(ids: AlphaIds) {
  const { A, B, X } = ids;
  const bookings = [
    alphaBooking(1, '2026-07-10', 10000, true, A),
    alphaBooking(2, '2026-07-20', 20000, true, X),
    alphaBooking(3, '2026-07-22', 5000, false, null),
  ];
  const expenses = [alphaExpense(1, '2026-07-12', 1000, B), alphaExpense(2, '2026-07-25', 2000, X)];
  const transactions = [{ id: ALPHA_TX_ID, payer_id: A, payee_id: B, amount_try: 1000, occurred_at: '2026-07-28', note: 'FX6 transfer',
    created_by: A, payer_name: ALPHA_NAMES.A, payee_name: ALPHA_NAMES.B }];
  const rows: PartnershipRow[] = [
    { id: A, name: ALPHA_NAMES.A, pct: 50, valid_from: '2026-07-01', valid_to: '2026-07-14', sort_order: 1 },
    { id: B, name: ALPHA_NAMES.B, pct: 50, valid_from: '2026-07-01', valid_to: '2026-07-14', sort_order: 2 },
    { id: A, name: ALPHA_NAMES.A, pct: 60, valid_from: '2026-07-15', valid_to: null, sort_order: 1 },
    { id: B, name: ALPHA_NAMES.B, pct: 40, valid_from: '2026-07-15', valid_to: null, sort_order: 2 },
  ];
  const rules: RuleRow[] = [
    { valid_from: '2026-07-01', valid_to: '2026-07-14', absorb_to: B },
    { valid_from: '2026-07-15', valid_to: null, absorb_to: A },
  ];
  return { bookings, expenses, transactions, rows, rules };
}

/** Beklenen değerler (yalnız sayılar; ad ve kimlik çağıranda). */
export const ALPHA_EXPECTED = {
  summary: { gross_revenue_try: 30000, expense_try: 3000, net_profit_try: 27000, agency_volume_try: 0,
    paid_booking_count: 2, unpaid_booking_count: 1, total_booking_count: 3, expense_count: 2 },
  A: { pct: null, profit_share_try: 15300, expense_paid_from_pocket_try: 2000, collected_to_pocket_try: 30000, earned_try: 17300,
    received_from_partners_try: 0, paid_to_partners_try: 1000, balance_try: -11700, absorbs_unassigned: true },
  B: { pct: null, profit_share_try: 11700, expense_paid_from_pocket_try: 1000, collected_to_pocket_try: 0, earned_try: 12700,
    received_from_partners_try: 1000, paid_to_partners_try: 0, balance_try: 11700, absorbs_unassigned: true },
  suggested: 11700,
} as const;
