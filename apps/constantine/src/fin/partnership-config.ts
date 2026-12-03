/**
 * SPEC-FIN §9 (F6), PARCA-F6 §4.2 — hesaplaşma ortaklık yapılandırması. settlement.ts'i IMPORT ETMEZ (döngü olmasın).
 *
 * Yapılandırma = [start, end] aralığını bölen, birbirine değmeyen, sıralı parçalar. Her parça: ortaklar (sıra + yüzde) ve
 * "ortak dışı tahsilat/gider kime yazılır" (absorbTo). Parçası olmayan gün "kapsam dışı"dır (kimseye yazılmaz).
 * Dönem sınırı KALEM TARİHİ bazındadır (PARCA-F6 §10 S-8): rezervasyon bookings.date, gider expenses.date; tarih
 * karşılaştırmaları 'YYYY-MM-DD' dizesiyle (saat dilimi yok; gece yarısını geçen tur kendi date'ine göre).
 *
 * buildSettlementConfig saf (birim testli); loadSettlementConfig DB'den okur (global sql, claim'siz; bugünkü hesaplaşma
 * sorguları gibi — yetki işleyicide).
 */

export interface PartnerShare { id: string; name: string; pct: number }
export interface PartnershipSegment {
  /** null = sınırsız (yalnız sabit yapılandırma: tarihsiz kalemi de kapsar) */
  from: string | null;
  to: string | null;
  partners: PartnerShare[];
  /** Ortak dışı kişinin kalemi kime yazılır; null = kimseye (DB değişmezi gereği tablo yolunda olmaz). */
  absorbTo: string | null;
}
export interface SettlementConfig {
  /** null = sabit yol (settlement.ts LEGACY) */
  boatId: string | null;
  boatName: string;
  segments: PartnershipSegment[];
  /** true → yanıtın sonuna `partnership` anahtarı (yalnız tablo yolu) */
  meta: boolean;
}
export interface PartnershipRow { id: string; name: string; pct: number; valid_from: string; valid_to: string | null; sort_order: number }
export interface RuleRow { valid_from: string; valid_to: string | null; absorb_to: string }

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' + n gün (UTC takvimi; saat dilimi yok). */
export function addDays(ymd: string, n: number): string {
  if (!YMD.test(ymd)) throw new Error('addDays: YYYY-MM-DD bekleniyor');
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

const covers = (from: string, to: string | null, d: string) => from <= d && (to === null || to >= d);

function segKey(s: Pick<PartnershipSegment, 'partners' | 'absorbTo'>): string {
  return JSON.stringify([s.partners.map((p) => [p.id, p.pct]), s.absorbTo]);
}

/**
 * Saf. Satırları [start, end] aralığına kırpılmış, sıralı, birbirine değmeyen parçalara çevirir. Aynı (ortak, pct, sıra,
 * absorb) kümesine sahip BİTİŞİK parçalar birleşir: iki özdeş dönem tek parça sayılır (kâr payı tek çarpımla, kayan
 * noktada sabit yolla aynı). Ortaklık satırı olmayan gün parçaya girmez (kapsam dışı).
 * Parça içindeki ortak sırası: sort_order, sonra kimlik (yükleyici aynı sırayla verir).
 */
export function buildSettlementConfig(
  boat: { id: string; name: string }, rows: PartnershipRow[], rules: RuleRow[], start: string, end: string,
): SettlementConfig {
  const out: SettlementConfig = { boatId: boat.id, boatName: boat.name, segments: [], meta: true };
  if (!YMD.test(start) || !YMD.test(end) || start > end) return out;
  const cuts = new Set<string>([start]);
  const add = (d: string) => { if (d > start && d <= end) cuts.add(d); };
  for (const r of rows) { add(r.valid_from); if (r.valid_to) add(addDays(r.valid_to, 1)); }
  for (const r of rules) { add(r.valid_from); if (r.valid_to) add(addDays(r.valid_to, 1)); }
  const points = [...cuts].sort();
  for (let i = 0; i < points.length; i++) {
    const from = points[i]!;
    const to = i + 1 < points.length ? addDays(points[i + 1]!, -1) : end;
    const partners = rows
      .filter((r) => covers(r.valid_from, r.valid_to, from))
      .sort((a, b) => a.sort_order - b.sort_order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => ({ id: r.id, name: r.name, pct: r.pct }));
    if (partners.length === 0) continue;
    const rule = rules.find((r) => covers(r.valid_from, r.valid_to, from));
    const seg: PartnershipSegment = { from, to, partners, absorbTo: rule ? rule.absorb_to : null };
    const prev = out.segments[out.segments.length - 1];
    if (prev && prev.to !== null && addDays(prev.to, 1) === from && segKey(prev) === segKey(seg)) {
      prev.to = to;
    } else {
      out.segments.push(seg);
    }
  }
  return out;
}

/** Kalemin parçası: from/to null = sınırsız (tarihsiz kalemi de kapsar); tarihli parça tarihsiz kalemi kapsamaz. */
export function segmentOf(segments: readonly PartnershipSegment[], date: string | null): PartnershipSegment | null {
  for (const s of segments) {
    if ((s.from === null || (date !== null && date >= s.from)) && (s.to === null || (date !== null && date <= s.to))) return s;
  }
  return null;
}

/**
 * Tahsil eden / gideri giren kişi → hesaplaşmada kime yazılır (eski normalizeToPartner'ın tarihli hali; FE
 * partnershipRule.absorbTarget ile aynı tablo): boş → null; o gün parça yok → null (kapsam dışı); o günün ortağıysa
 * kendisi; değilse o günün absorb kişisi.
 */
export function remapTo(segments: readonly PartnershipSegment[], id: string | null | undefined, date: string | null): string | null {
  if (!id) return null;
  const s = segmentOf(segments, date);
  if (!s) return null;
  return s.partners.some((p) => p.id === id) ? id : s.absorbTo;
}

/** Minimal tagged-template arayüzü (db.ts sql ya da test sahtesi). */
export type ConfigDb = (strings: TemplateStringsArray, ...values: any[]) => any;

/**
 * F8 (PARCA-F8 §5.2): kural okuması coalesce(absorb, legacy_absorb_to) — geçiş kuralı (absorb boş) varken de F6 yolu (geçiş
 * öncesi dönemler, pilot karşılaştırması, bayrak kapatılınca geri dönüş) eski kişiyi görür. 0040'sız tabanda `to_jsonb(r) ->>
 * 'legacy_absorb_to'` null'dır (sütun yok) → sonuç birebir.
 *
 * DB'den yapılandırma. Tekne yoksa ya da teknenin HİÇ ortaklık satırı yoksa null (uç 404 no_partnership).
 * Aralıkla kesişen satır yoksa boş segments (her kalem kapsam dışı). pct numeric(5,2) → db.ts parseFloat ('40.00' → 40).
 */
export async function loadSettlementConfig(db: ConfigDb, boatId: string, start: string, end: string): Promise<SettlementConfig | null> {
  const [boat] = await db`SELECT b.id::text AS id, b.name,
      EXISTS (SELECT 1 FROM fin.partnership p WHERE p.boat_id = b.id) AS has_rows
    FROM public.boats b WHERE b.id = ${boatId}::uuid`;
  if (!boat || boat.has_rows !== true) return null;
  const rows = await db`SELECT p.partner_profile_id::text AS id, coalesce(pr.full_name, '') AS name, p.pct,
      to_char(p.valid_from, 'YYYY-MM-DD') AS valid_from, to_char(p.valid_to, 'YYYY-MM-DD') AS valid_to, p.sort_order
    FROM fin.partnership p LEFT JOIN public.profiles pr ON pr.id = p.partner_profile_id
    WHERE p.boat_id = ${boatId}::uuid AND p.valid_from <= ${end}::date AND (p.valid_to IS NULL OR p.valid_to >= ${start}::date)
    ORDER BY p.valid_from, p.sort_order, p.partner_profile_id`;
  const rules = await db`SELECT to_char(r.valid_from, 'YYYY-MM-DD') AS valid_from, to_char(r.valid_to, 'YYYY-MM-DD') AS valid_to,
      coalesce(r.absorb_to_profile_id::text, to_jsonb(r) ->> 'legacy_absorb_to') AS absorb_to
    FROM fin.settlement_rule r
    WHERE r.boat_id = ${boatId}::uuid AND r.valid_from <= ${end}::date AND (r.valid_to IS NULL OR r.valid_to >= ${start}::date)
    ORDER BY r.valid_from`;
  return buildSettlementConfig(
    { id: String(boat.id), name: String(boat.name) },
    Array.from(rows as any[]).map((r) => ({
      id: String(r.id), name: String(r.name ?? ''), pct: Number(r.pct), valid_from: String(r.valid_from),
      valid_to: r.valid_to == null ? null : String(r.valid_to), sort_order: Number(r.sort_order),
    })),
    Array.from(rules as any[]).map((r) => ({
      valid_from: String(r.valid_from), valid_to: r.valid_to == null ? null : String(r.valid_to), absorb_to: String(r.absorb_to),
    })),
    start, end,
  );
}
