/**
 * SPEC-FIN §3 (F0) — günlük özet (digest-render.ts) para formüllerinin ALTIN testi, kısmi tahsilat girdileriyle.
 * Sabitlenen bugünkü formüller (snapshot değil, beklenen metin bu dosyada):
 *   tur satırı "kalan"        = deposit ise max(fiyat − kapora, 0), değilse gösterilmez        (digest-render.ts:293/312)
 *   geçmiş ödenmemiş satırı   = deposit ise fiyat − kapora (eksi olabilir), değilse fiyat        (:395)
 *   geçmiş ödenmemiş TOPLAM   = Σ (total_price_try − (deposit ise deposit_amount × kur)) — F2 (0031 ile birlikte, 2 Ara)
 *     kaporayı rezervasyon kuruyla TL'ye çevirir: EUR satırı 10800 − 50×36 = 9000 (kur yoksa 1).
 * Bilinen tutarsızlık (duruyor): fiyatsız deposit satırı ₺-2.500 basılır.
 * Kısmi girdi: F1 yansıtma kuralında 3 × 3000 kapora → deposit_amount = S = 9000, fiyat 15000 → kalan 6000.
 */
import { describe, it, expect } from 'vitest';
import { renderDigestByRole, type DigestBookingRow, type DigestData } from '../digest-render.js';

const row = (o: Partial<DigestBookingRow> & Pick<DigestBookingRow, 'id' | 'date' | 'guest_name' | 'total_price' | 'total_price_try' | 'payment_status' | 'deposit_amount'>): DigestBookingRow => ({
  boat_id: 'b1', start_time: '18:00:00', adult: 4, child: 0, infant: 0, contact: null, notes: null, duration_hours: 2,
  channel_name: null, channel_type: null, package_name: 'Gün batımı', currency: 'TRY', ...o,
});

const OVERDUE: DigestBookingRow[] = [
  row({ id: 'o1', date: '2026-11-28', guest_name: 'Golden O1', total_price: 15000, total_price_try: 15000, payment_status: 'deposit', deposit_amount: 9000 }),
  row({ id: 'o2', date: '2026-11-27', guest_name: 'Golden O2', currency: 'EUR', total_price: 300, total_price_try: 10800, exchange_rate: 36, payment_status: 'deposit', deposit_amount: 50 }),
  row({ id: 'o3', date: '2026-11-26', guest_name: 'Golden O3', total_price: 8000, total_price_try: 8000, payment_status: 'pending', deposit_amount: 0 }),
  row({ id: 'o4', date: '2026-11-25', guest_name: 'Golden O4', total_price: 0, total_price_try: 0, payment_status: 'deposit', deposit_amount: 2500 }),
];
const TODAY: DigestBookingRow[] = [
  row({ id: 't1', date: '2026-12-02', guest_name: 'Golden T1', total_price: 15000, total_price_try: 15000, payment_status: 'deposit', deposit_amount: 9000 }),
  row({ id: 't2', date: '2026-12-02', guest_name: 'Golden T2', start_time: '20:00:00', total_price: 0, total_price_try: 0, payment_status: 'deposit', deposit_amount: 2500 }),
  row({ id: 't3', date: '2026-12-02', guest_name: 'Golden T3', start_time: '16:00:00', currency: 'EUR', total_price: 500, total_price_try: 17500, payment_status: 'deposit', deposit_amount: 300 }),
];

function render(role: 'partner' | 'super_admin') {
  const data: DigestData = {
    user: { id: 'u', email: 'golden@test.invalid', full_name: 'Golden', role } as DigestData['user'],
    boatsById: { b1: { id: 'b1', name: 'FX-CONSTANTINE' } },
    todayBookings: TODAY, todayTasks: [], overdueTasks: [], openBreakdowns: [], upcomingMaintenance: [],
    overdueUnpaidBookings: OVERDUE,
  };
  return renderDigestByRole({ data, weather: null, dateIso: '2026-12-02', tomorrowIso: '2026-12-03', variant: 'morning' });
}

const OVERDUE_TEXT = [
  '--- GECMIS ODENMEMIS (4) ---',
  '  28 Kas Cmt · FX-CONSTANTINE · Golden O1 · ₺6.000 (4 gun)',
  '  27 Kas Cum · FX-CONSTANTINE · Golden O2 · €250 (5 gun)',
  '  26 Kas Per · FX-CONSTANTINE · Golden O3 · ₺8.000 (6 gun)',
  '  25 Kas Çar · FX-CONSTANTINE · Golden O4 · ₺-2.500 (7 gun)',
  '  TOPLAM: ₺20.500',
].join('\n');

const TOUR_MONEY_LINES = [
  '          · €500 (kalan €200)',
  '          · ₺15.000 (kalan ₺6.000)',
  '          · ₺0',
];

describe.each(['partner', 'super_admin'] as const)('F0 günlük özet altın testi (%s, sabah)', (role) => {
  it('geçmiş ödenmemiş bölümü ve toplamı birebir', () => {
    const r = render(role);
    expect(r.text).toContain(OVERDUE_TEXT);
    expect(r.html).toContain('Toplam: ₺20.500');
  });

  it('bugünkü turlarda "kalan" = max(fiyat − kapora, 0); tahmini ciro Σ total_price_try', () => {
    const r = render(role);
    const lines = r.text.split('\n').filter((l) => l.startsWith('          · '));
    expect(lines).toEqual(TOUR_MONEY_LINES);
    expect(r.text).toContain('(3, 12 misafir, ₺32.500)');
    expect(r.html).toContain(' (kalan ₺6.000)');
    expect(r.html).toContain(' (kalan €200)');
  });
});
