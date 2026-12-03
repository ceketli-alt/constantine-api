/**
 * SPEC-FIN §5 (F2): gider kategorilerinin kanonik adı. FE `src/lib/expenseCategories.ts` ile aynı tablo.
 *
 * Geçmiş satırların `expenses.category` değeri DEĞİŞMEZ (UPDATE yok); yalnız gruplama ve gösterim kanonik ada göre
 * yapılır. Şablon türü anahtarları (recurring_expense_templates.category CHECK: salary, accounting, insurance, rent,
 * utility, tax, other) ve eski İngilizce değerler Türkçe kanonik ada eşlenir; eşlenmeyen değer olduğu gibi kalır.
 */

/** Gider formundaki kanonik liste (sıra = formdaki sıra). */
export const EXPENSE_CATEGORIES = [
  'Yakıt', 'Personel', 'Bakım & Onarım', 'Marina Ücreti',
  'Yemek & İçecek', 'Süsleme & Organizasyon', 'Pazarlama',
  'Komisyon', 'Vergi & Resmi', 'Faturalar', 'Muhasebe', 'Sigorta', 'Kira', 'Diğer',
] as const;

/** Eş anlamlılar (küçük harf, kırpılmış) → kanonik ad. */
const ALIASES: Record<string, string> = {
  salary: 'Personel',
  staff: 'Personel',
  other: 'Diğer',
  utility: 'Faturalar',
  utilities: 'Faturalar',
  accounting: 'Muhasebe',
  insurance: 'Sigorta',
  rent: 'Kira',
  tax: 'Vergi & Resmi',
  taxes: 'Vergi & Resmi',
  fuel: 'Yakıt',
  marketing: 'Pazarlama',
};

/** Ham kategori → kanonik ad. Bilinmeyen değer kırpılmış haliyle döner; boş → 'Diğer'. */
export function canonicalExpenseCategory(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  if (s === '') return 'Diğer';
  return ALIASES[s.toLowerCase()] ?? s;
}

/**
 * Ham kategori toplamlarını kanonik ada göre birleştirir, büyükten küçüğe sıralar, ilk `limit` taneyi döner.
 * Eşitlikte ad sırası (tr) — sonuç girdinin sırasına bağlı olmasın.
 */
export function topCanonicalCategories(
  rows: ReadonlyArray<{ category: string | null | undefined; total: number }>,
  limit = 3,
): Array<{ category: string; amount_try: number }> {
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = canonicalExpenseCategory(r.category);
    m.set(k, (m.get(k) ?? 0) + (Number(r.total) || 0));
  }
  return Array.from(m.entries())
    .map(([category, total]) => ({ category, amount_try: Math.round(total * 100) / 100 }))
    .sort((a, b) => b.amount_try - a.amount_try || a.category.localeCompare(b.category, 'tr'))
    .slice(0, limit);
}
