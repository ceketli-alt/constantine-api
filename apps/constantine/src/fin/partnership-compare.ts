/**
 * PARCA-F6 §8 adım 2 — prova karşılaştırması: CONSTANTINE hesaplaşması sabit yol (computeSettlement(input)) ile tablo yolu
 * (computeSettlement(input, fin.partnership yapılandırması)) arasında yaprak düzeyinde fark sayısı. Aynı girdi iki yola
 * verilir (sorgu farkı değil hesap farkı ölçülür). `partnership` anahtarı karşılaştırılmaz (yalnız tablo yolunda var).
 * ÇIKTIDA KİŞİSEL VERİ YOK: yalnız aralık + fark sayısı (+ istenirse fark yollarının adları, değerleri değil).
 * Çağıran: scripts/fin-partnership-compare.ts (prova kopyası) ve settlement-golden-partnership-pg.test.ts.
 */
import { computeSettlement, loadSettlementInput } from '../settlement.js';
import { addDays, loadSettlementConfig, type ConfigDb } from './partnership-config.js';

export const CONSTANTINE_ID = '222a10f8-6d66-41ec-9162-198d26d84cde';

/** 'YYYY-MM' .. 'YYYY-MM' (dahil) ayları → [{start, end}]. */
export function monthRanges(from: string, to: string): Array<{ start: string; end: string }> {
  const out: Array<{ start: string; end: string }> = [];
  let [y, m] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    out.push({ start, end: addDays(next, -1) });
    m++;
    if (m === 13) { m = 1; y++; }
  }
  return out;
}

const NAME_KEYS = new Set(['name', 'from_name', 'to_name']);

/**
 * Yaprak düzeyinde farklı yolların listesi (değer yok). ignoreNames: ad alanları ve period.boat karşılaştırılmaz (test
 * kümesinde tekne FX-CONSTANTINE, ortak adları profilden; canlıda ikisi de sabitlerle aynı — PARCA-F6 §0 olgular).
 */
export function diffPaths(a: unknown, b: unknown, ignoreNames = false, path = ''): string[] {
  if (Object.is(a, b)) return [];
  if (Array.isArray(a) && Array.isArray(b)) {
    const out: string[] = a.length === b.length ? [] : [`${path}.length`];
    for (let i = 0; i < Math.min(a.length, b.length); i++) out.push(...diffPaths(a[i], b[i], ignoreNames, `${path}[${i}]`));
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    const out: string[] = [];
    for (const k of [...keys].sort()) {
      if (ignoreNames && (NAME_KEYS.has(k) || `${path}.${k}` === '.period.boat')) continue;
      out.push(...diffPaths((a as any)[k], (b as any)[k], ignoreNames, `${path}.${k}`));
    }
    return out;
  }
  return [path || '.'];
}

export interface CompareResult { start: string; end: string; diff: number; paths: string[]; uncovered: boolean }

/** Bir aralık için sabit yol × tablo yolu. Tablo yolu yoksa (0037 / tohum yok) throw. */
export async function compareRange(db: ConfigDb, start: string, end: string, ignoreNames = false): Promise<CompareResult> {
  const cfg = await loadSettlementConfig(db, CONSTANTINE_ID, start, end);
  if (!cfg) throw new Error('CONSTANTINE için fin.partnership satırı yok (0037 tohumu?)');
  const input = await loadSettlementInput(CONSTANTINE_ID, start, end);
  const legacy = computeSettlement(input);
  const table = computeSettlement(input, { ...cfg, meta: true }) as Record<string, unknown> & { partnership?: { uncovered: unknown } };
  const { partnership, ...rest } = table;
  const paths = diffPaths(legacy, rest, ignoreNames);
  return { start, end, diff: paths.length, paths, uncovered: partnership?.uncovered != null };
}

/** Geri dönüşte sabit yolun CONSTANTINE ekranında görünecek başka tekne transferi sayısı (PARCA-F6 §8 geri dönüş 1). */
export async function otherBoatTransfers(db: ConfigDb): Promise<number> {
  const [r] = await db`SELECT count(*)::int AS n FROM public.partner_transactions
    WHERE boat_id IS NOT NULL AND boat_id <> ${CONSTANTINE_ID}::uuid`;
  return Number(r?.n ?? 0);
}
