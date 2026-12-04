/**
 * SPEC-FIN §4.9 — Finans › Hareketler CSV'si (Excel TR): UTF-8 BOM, `;` ayırıcı, ondalık virgül, CRLF.
 * Saf; para çevirmez (tutarlar DB'nin en küçük birimdeki değerleri, yalnız biçimlenir).
 * Formül enjeksiyonu: =, +, -, @, sekme, CR ile başlayan METİN hücreleri tek tırnakla başlar (sayı hücreleri hariç).
 */

export interface FinCsvRow {
  business_date?: string | null; created_at?: string | null; kind?: string | null;
  amount_minor?: number | null; currency?: string | null; amount_try_minor?: number | null;
  amount_bc_minor?: number | null; booking_currency?: string | null;
  method?: string | null; holder_name?: string | null; holder_note?: string | null;
  created_by_name?: string | null; boat_name?: string | null; booking_date?: string | null;
  guest_name?: string | null; reason?: string | null; overpay_class?: string | null; overpay_minor?: number | null;
  reverses_id?: string | null; reversed_by?: string | null; booking_id?: string | null; id?: string | null;
  // F5 (yalnız movementsCsv(rows, { fx: true }) okur)
  rate?: number | string | null; rate_source?: string | null; exchange_rate?: number | string | null;
  fx_diff_try_minor?: number | null; fee_pct?: number | string | null;
}

export const KIND_LABEL: Readonly<Record<string, string>> = {
  collection: 'Tahsilat', legacy_deposit: 'Eski kapora', legacy_paid: 'Eski ödeme', legacy_adjust: 'Düzeltme',
  agency: 'Acente', discount: 'İndirim', reversal: 'Ters kayıt',
  // F5 (her zaman tanımlı: bayrak kapatılsa da F5 satırları adsız görünmesin)
  tip: 'Bahşiş (emanet)', tip_payout: 'Bahşiş dağıtıldı', change: 'Para üstü', card_fee: 'Kart farkı',
};
export const RATE_SOURCE_LABEL: Readonly<Record<string, string>> = {
  booking: 'Rezervasyon kuru', manual: 'Elle', tcmb_cash_buy: 'TCMB efektif alış', tcmb_cash_sell: 'TCMB efektif satış',
  tcmb_fx_buy: 'TCMB döviz alış', tcmb_fx_sell: 'TCMB döviz satış',
};
export const METHOD_LABEL: Readonly<Record<string, string>> = {
  cash: 'Nakit', transfer: 'Havale', card: 'Kart', other: 'Diğer', agency: 'Acente',
};
export const OVERPAY_LABEL: Readonly<Record<string, string>> = {
  price_update: 'Fiyat güncellemesi', tip: 'Bahşiş', extra: 'Ekstra', to_refund: 'İade edilecek',
};

const HEADER = [
  'İşlem tarihi', 'Tür', 'Tutar', 'Para birimi', 'TL karşılığı', 'Rezervasyon para biriminde', 'Rez. para birimi',
  'Yöntem', 'Tahsil eden', 'Not', 'Giren', 'Kayıt zamanı', 'Tekne', 'Tur tarihi', 'Misafir', 'Gerekçe',
  'Fazla tutar sınıfı', 'Fazla tutar', 'Durum', 'Rezervasyon', 'Hareket',
];

/** En küçük birim → "1234,56" (eksi işaretli). */
export function minorToTr(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const neg = v < 0;
  const a = Math.abs(Math.trunc(v));
  const s = `${Math.trunc(a / 100)},${String(a % 100).padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}

function cell(v: unknown, numeric = false): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (!numeric && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[";\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const HEADER_FX = ['Kur', 'Kur kaynağı', 'Rezervasyon kuru', 'Kur farkı (TL)', 'Kart farkı %'];

/** Kur değeri (numeric dize ya da sayı) → ondalık virgüllü metin. */
function rateTr(v: number | string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const t = String(v);
  return /^-?\d+(\.\d+)?$/.test(t) ? t.replace('.', ',') : '';
}

/** F5: `opts.fx` (FIN_FX açık) → sona kur sütunları eklenir; kapalıyken çıktı F1 ile birebir. */
export function movementsCsv(rows: readonly FinCsvRow[], opts: { fx?: boolean } = {}): string {
  const fx = opts.fx === true;
  const lines = [(fx ? [...HEADER, ...HEADER_FX] : HEADER).map((h) => cell(h)).join(';')];
  for (const r of rows) {
    const status = r.kind === 'reversal' ? 'ters kayıt' : r.reversed_by ? 'ters kaydedildi' : '';
    lines.push([
      cell(r.business_date), cell(KIND_LABEL[r.kind ?? ''] ?? r.kind), cell(minorToTr(r.amount_minor), true), cell(r.currency),
      cell(minorToTr(r.amount_try_minor), true), cell(minorToTr(r.amount_bc_minor), true), cell(r.booking_currency),
      cell(r.method ? METHOD_LABEL[r.method] ?? r.method : ''), cell(r.holder_name), cell(r.holder_note), cell(r.created_by_name),
      cell(r.created_at), cell(r.boat_name), cell(r.booking_date), cell(r.guest_name), cell(r.reason),
      cell(r.overpay_class ? OVERPAY_LABEL[r.overpay_class] ?? r.overpay_class : ''), cell(r.overpay_minor ? minorToTr(r.overpay_minor) : '', true),
      cell(status), cell(r.booking_id), cell(r.id),
      ...(fx ? [cell(rateTr(r.rate), true), cell(r.rate_source ? RATE_SOURCE_LABEL[r.rate_source] ?? r.rate_source : ''),
        cell(rateTr(r.exchange_rate), true), cell(minorToTr(r.fx_diff_try_minor), true), cell(rateTr(r.fee_pct), true)] : []),
    ].join(';'));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}
