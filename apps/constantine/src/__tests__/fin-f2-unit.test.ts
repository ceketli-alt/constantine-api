/**
 * SPEC-FIN Sürüm 2 §5 (F2) — PG'siz birim testleri.
 *   - Kanonik kategori eşlemesi (salary = Personel, şablon türleri Türkçe) ve özetin "en çok 3 kategori" birleştirmesi.
 *   - Günlük özetin aylık gider sorgusu yalnız onaylı giderleri sayar (sahte sql ile sorgu metni + sonuç).
 *   - "Geciken ödeme" toplamı: kapora × kur; TL rezervasyonda eski formülle birebir aynı (değişmeyen davranış kanıtı).
 * Gerçek PG ile aynı sorgular: fin-f2-pg.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// daily-digest'in sorgularını yakalamak için sahte sql (tagged template + sql(array) IN yardımcısı).
const Q = vi.hoisted(() => ({ calls: [] as string[], replies: [] as unknown[][] }));
vi.mock('../db.js', async (orig) => {
  const real = await orig<object>();
  const fake: any = (first: any, ...rest: unknown[]) => {
    if (Array.isArray(first) && 'raw' in (first as object)) {
      Q.calls.push((first as unknown as string[]).join('?').replace(/\s+/g, ' ').trim());
      void rest;
      return Promise.resolve(Q.replies.shift() ?? []);
    }
    return { __in: first };
  };
  return { ...real, sql: fake };
});

import { canonicalExpenseCategory, topCanonicalCategories, EXPENSE_CATEGORIES } from '../expense-categories.js';
import { overdueUnpaidTotalTry, renderDigestByRole, type DigestBookingRow } from '../digest-render.js';
import { fetchMonthlyFinancials } from '../daily-digest.js';

describe('F2 kanonik kategori', () => {
  it('şablon türleri ve eski İngilizce adlar Türkçe kanonik ada; salary = Personel', () => {
    expect(canonicalExpenseCategory('salary')).toBe('Personel');
    expect(canonicalExpenseCategory('Personel')).toBe('Personel');
    expect(canonicalExpenseCategory('other')).toBe('Diğer');
    expect(canonicalExpenseCategory('utility')).toBe('Faturalar');
    expect(canonicalExpenseCategory('accounting')).toBe('Muhasebe');
    expect(canonicalExpenseCategory('insurance')).toBe('Sigorta');
    expect(canonicalExpenseCategory('rent')).toBe('Kira');
    expect(canonicalExpenseCategory('tax')).toBe('Vergi & Resmi');
    expect(canonicalExpenseCategory(' SALARY ')).toBe('Personel');
  });

  it('formdaki Türkçe adlar ve bilinmeyen değerler olduğu gibi kalır; boş → Diğer', () => {
    for (const c of EXPENSE_CATEGORIES) expect(canonicalExpenseCategory(c)).toBe(c);
    expect(canonicalExpenseCategory('Teknik Kontrol')).toBe('Teknik Kontrol');
    expect(canonicalExpenseCategory(null)).toBe('Diğer');
    expect(canonicalExpenseCategory('')).toBe('Diğer');
  });

  it('yeni seçenekler: Faturalar, Muhasebe, Sigorta, Kira formda; Diğer en sonda', () => {
    for (const c of ['Faturalar', 'Muhasebe', 'Sigorta', 'Kira']) expect(EXPENSE_CATEGORIES).toContain(c);
    expect(EXPENSE_CATEGORIES[EXPENSE_CATEGORIES.length - 1]).toBe('Diğer');
    expect(EXPENSE_CATEGORIES[0]).toBe('Yakıt');
  });

  it('en çok 3: kanonik ada göre birleşir, sıralanır, kırpılır; toplam korunur', () => {
    const rows = [
      { category: 'Yakıt', total: 120 },
      { category: 'salary', total: 50 },
      { category: 'Personel', total: 100 },
      { category: 'utility', total: 30 },
      { category: 'Pazarlama', total: 10 },
    ];
    expect(topCanonicalCategories(rows, 3)).toEqual([
      { category: 'Personel', amount_try: 150 },
      { category: 'Yakıt', amount_try: 120 },
      { category: 'Faturalar', amount_try: 30 },
    ]);
    const all = topCanonicalCategories(rows, 99);
    expect(all.reduce((s, r) => s + r.amount_try, 0)).toBe(310);
    expect(topCanonicalCategories([{ category: 'Personel', total: 0.1 }, { category: 'salary', total: 0.2 }], 3))
      .toEqual([{ category: 'Personel', amount_try: 0.3 }]);
  });

  it('eş anlamlı yoksa çıktı eski "GROUP BY category ORDER BY total DESC LIMIT 3" ile aynı', () => {
    const rows = [{ category: 'Yakıt', total: 500 }, { category: 'Bakım & Onarım', total: 300 }, { category: 'Diğer', total: 200 }, { category: 'Pazarlama', total: 100 }];
    const old = [...rows].sort((a, b) => b.total - a.total).slice(0, 3).map((c) => ({ category: c.category ?? 'Diğer', amount_try: c.total }));
    expect(topCanonicalCategories(rows, 3)).toEqual(old);
  });
});

describe('F2 günlük özet aylık gider: yalnız onaylı', () => {
  beforeEach(() => { Q.calls.length = 0; Q.replies.length = 0; });

  it('iki gider sorgusu da status = approved süzer; kategoriler kanonik birleşir; brüt kar = ciro − onaylı', async () => {
    Q.replies.push([{ total: 1000 }]);                                   // ciro
    Q.replies.push([{ total: 310 }]);                                    // onaylı gider toplamı
    Q.replies.push([
      { category: 'Yakıt', total: 120 }, { category: 'salary', total: 50 }, { category: 'Personel', total: 100 },
      { category: 'utility', total: 30 }, { category: 'Pazarlama', total: 10 },
    ]);
    const r = await fetchMonthlyFinancials(['b1'], '2031-03-15');
    expect(r).toEqual({
      revenueTryMTD: 1000, expenseTryMTD: 310, grossProfitTryMTD: 690,
      topExpenseCategories: [
        { category: 'Personel', amount_try: 150 }, { category: 'Yakıt', amount_try: 120 }, { category: 'Faturalar', amount_try: 30 },
      ],
    });
    expect(Q.calls).toHaveLength(3);
    const [rev, total, cats] = Q.calls;
    expect(rev).toContain('FROM bookings');
    expect(rev).not.toContain("status = 'approved'");                    // ciro sorgusu değişmedi
    for (const q of [total!, cats!]) {
      expect(q).toContain('FROM expenses');
      expect(q).toContain("AND status = 'approved'");
    }
    expect(cats).toContain('GROUP BY category');
    expect(cats).not.toContain('LIMIT');                                 // kırpma kanonik birleşmeden sonra
  });
});

const row = (o: Partial<DigestBookingRow>): DigestBookingRow => ({
  id: 'x', boat_id: 'b1', start_time: '10:00', guest_name: 'Misafir', adult: 2, child: 0, infant: 0,
  total_price: 0, total_price_try: 0, currency: 'TRY', payment_status: 'pending', deposit_amount: 0,
  contact: null, notes: null, duration_hours: 2, channel_name: null, channel_type: null, package_name: null,
  date: '2026-11-20', ...o,
});
/** Eski (F2 öncesi) formül, karşılaştırma için. */
const oldTotal = (items: DigestBookingRow[]) =>
  items.reduce((s, b) => s + (b.total_price_try || 0) - (b.payment_status === 'deposit' ? b.deposit_amount : 0), 0);

describe('F2 geciken ödeme toplamı: kapora × kur', () => {
  it('EUR kaporası TL karşılığından kurla çevrilerek düşer', () => {
    const eur = row({ currency: 'EUR', total_price: 500, total_price_try: 20000, exchange_rate: 40, payment_status: 'deposit', deposit_amount: 100 });
    expect(overdueUnpaidTotalTry([eur])).toBe(16000);                    // eski: 20000 − 100 = 19900
    expect(oldTotal([eur])).toBe(19900);
    const usd = row({ currency: 'USD', total_price: 300, total_price_try: 10500, exchange_rate: 35, payment_status: 'deposit', deposit_amount: 50 });
    const tl = row({ total_price: 3000, total_price_try: 3000, exchange_rate: 1, payment_status: 'pending' });
    expect(overdueUnpaidTotalTry([eur, usd, tl])).toBe(16000 + 8750 + 3000);
  });

  it('TL rezervasyonlarda (kur 1) ve kur verilmeyen satırda sonuç eski formülle birebir', () => {
    const items = [
      row({ total_price: 3000, total_price_try: 3000, exchange_rate: 1, payment_status: 'deposit', deposit_amount: 1000 }),
      row({ total_price: 4500.5, total_price_try: 4500.5, exchange_rate: 1, payment_status: 'pending', deposit_amount: 0 }),
      row({ total_price: 2000, total_price_try: 2000, payment_status: 'deposit', deposit_amount: 250.25 }),   // kur yok → 1
      row({ total_price: 0, total_price_try: 0, payment_status: 'pending' }),
    ];
    expect(overdueUnpaidTotalTry(items)).toBe(oldTotal(items));
    expect(overdueUnpaidTotalTry([])).toBe(0);
  });

  it('render: yabancı kaporada "Toplam" düzelir; satırdaki kalan (rezervasyon para biriminde) değişmez', () => {
    const base = {
      user: { id: 'u1', email: 'p@example.invalid', full_name: 'Test Ortak', role: 'partner' as const },
      boatsById: { b1: { id: 'b1', name: 'FX' } }, todayBookings: [], tomorrowBookings: [], todayTasks: [], overdueTasks: [],
      openBreakdowns: [], upcomingMaintenance: [], pendingApprovals: [],
    };
    const eur = row({ currency: 'EUR', total_price: 500, total_price_try: 20000, exchange_rate: 40, payment_status: 'deposit', deposit_amount: 100 });
    const r = renderDigestByRole({ data: { ...base, overdueUnpaidBookings: [eur] } as any, weather: null, dateIso: '2026-12-02', tomorrowIso: '2026-12-03', variant: 'morning' });
    expect(r.text).toContain('TOPLAM: ₺16.000');
    expect(r.text).toContain('€400');                                    // 500 − 100, € (eskisiyle aynı)
    expect(r.html).toContain('Toplam: ₺16.000');

    // TL-only: kur alanı olsa da olmasa da çıktı aynı (eski satır şekli)
    const tl = row({ total_price: 3000, total_price_try: 3000, payment_status: 'deposit', deposit_amount: 1000 });
    const a = renderDigestByRole({ data: { ...base, overdueUnpaidBookings: [tl] } as any, weather: null, dateIso: '2026-12-02', tomorrowIso: '2026-12-03', variant: 'morning' });
    const b = renderDigestByRole({ data: { ...base, overdueUnpaidBookings: [{ ...tl, exchange_rate: 1 }] } as any, weather: null, dateIso: '2026-12-02', tomorrowIso: '2026-12-03', variant: 'morning' });
    expect(b.html).toBe(a.html);
    expect(b.text).toBe(a.text);
    expect(a.text).toContain('TOPLAM: ₺2.000');
  });
});
