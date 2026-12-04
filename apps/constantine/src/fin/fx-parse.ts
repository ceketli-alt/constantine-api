/**
 * PARCA-F5 §5.2 — TCMB `today.xml` ayrıştırıcısı (saf, bağımlılıksız, birim testli).
 *
 * Kök: `<Tarih_Date Tarih="dd.mm.yyyy" Date="mm/dd/yyyy" Bulten_No="yyyy/nnn">`; her `<Currency ... CurrencyCode="XXX">…</Currency>`
 * bloğu ayrı ayrıştırılır. Kur alanları (ForexBuying, ForexSelling, BanknoteBuying, BanknoteSelling) `^\d{1,6}(\.\d{1,8})?$`
 * ya da boş (`<X/>`, `<X></X>`) → null; virgüllü ya da başka biçim → `parse`. Kurlar DİZE döner: Unit'e bölme fin.fx_ingest'te
 * `numeric` ile (tam kesinlik, S-9; JS sayısında 31.4298/100 tam değildir). Hiç kuru olmayan satır atlanır.
 * Tarih gerçek takvim günü olmalı ve `today`den (İstanbul günü) ileri olmamalı. HTML ya da 1 MB'tan büyük gövde → `parse`.
 */

export interface TcmbRow {
  code: string;
  unit: number;
  forex_buy: string | null;
  forex_sell: string | null;
  banknote_buy: string | null;
  banknote_sell: string | null;
  name_tr: string | null;
  name_en: string | null;
}

export type TcmbParse =
  | { ok: true; bulletinDate: string; bulletinNo: string; rows: TcmbRow[] }
  | { ok: false; error: 'parse' | 'empty' | 'date' };

export const TCMB_MAX_BYTES = 1 << 20;
const RATE_RE = /^\d{1,6}(\.\d{1,8})?$/;
const CODE_RE = /^[A-Z]{3}$/;

/** İstanbul günü (YYYY-MM-DD). */
export function istanbulToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function field(block: string, tag: string): { present: boolean; value: string | null } {
  const self = new RegExp(`<${tag}\\s*/>`).exec(block);
  const full = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(block);
  if (full) {
    const v = full[1]!.trim();
    return { present: true, value: v === '' ? null : v };
  }
  if (self) return { present: true, value: null };
  return { present: false, value: null };
}

function decodeText(s: string | null): string | null {
  if (s === null) return null;
  const t = s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/\s+/g, ' ').trim();
  return t === '' ? null : t.slice(0, 80);
}

export function parseTcmbXml(xml: string, today: string = istanbulToday()): TcmbParse {
  if (typeof xml !== 'string') return { ok: false, error: 'parse' };
  if (Buffer.byteLength(xml, 'utf8') > TCMB_MAX_BYTES) return { ok: false, error: 'parse' };
  if (xml.trim() === '') return { ok: false, error: 'empty' };
  if (/<html[\s>]/i.test(xml) || /<!doctype html/i.test(xml)) return { ok: false, error: 'parse' };
  const root = /<Tarih_Date\b([^>]*)>/.exec(xml);
  if (!root) return { ok: false, error: 'parse' };
  const attrs = root[1]!;
  const tarih = /\bTarih="([^"]*)"/.exec(attrs)?.[1];
  const no = /\bBulten_No="([^"]*)"/.exec(attrs)?.[1];
  if (!tarih) return { ok: false, error: 'date' };
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(tarih);
  if (!m) return { ok: false, error: 'date' };
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return { ok: false, error: 'date' };
  if (iso > today) return { ok: false, error: 'date' };
  const bulletinNo = (no ?? '').trim();
  if (!/^[0-9/]{1,20}$/.test(bulletinNo)) return { ok: false, error: 'parse' };

  const rows: TcmbRow[] = [];
  const re = /<Currency\b([^>]*)>([\s\S]*?)<\/Currency>/g;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(xml)) !== null) {
    const code = /\bCurrencyCode="([^"]*)"/.exec(mm[1]!)?.[1] ?? '';
    if (!CODE_RE.test(code)) return { ok: false, error: 'parse' };
    const block = mm[2]!;
    const unitF = field(block, 'Unit');
    if (!unitF.value || !/^\d{1,6}$/.test(unitF.value) || Number(unitF.value) <= 0) return { ok: false, error: 'parse' };
    const rates: Record<string, string | null> = {};
    for (const [tag, key] of [['ForexBuying', 'forex_buy'], ['ForexSelling', 'forex_sell'], ['BanknoteBuying', 'banknote_buy'],
      ['BanknoteSelling', 'banknote_sell']] as const) {
      const f = field(block, tag);
      if (f.value !== null && !RATE_RE.test(f.value)) return { ok: false, error: 'parse' };
      rates[key] = f.value;
    }
    if (Object.values(rates).every((v) => v === null)) continue;
    rows.push({
      code, unit: Number(unitF.value),
      forex_buy: rates.forex_buy ?? null, forex_sell: rates.forex_sell ?? null,
      banknote_buy: rates.banknote_buy ?? null, banknote_sell: rates.banknote_sell ?? null,
      name_tr: decodeText(field(block, 'Isim').value), name_en: decodeText(field(block, 'CurrencyName').value),
    });
  }
  if (rows.length === 0) return { ok: false, error: 'empty' };
  return { ok: true, bulletinDate: iso, bulletinNo, rows };
}
