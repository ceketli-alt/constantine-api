/**
 * PARCA-F8 §10 adım 2 — prova karşılaştırma betiği (YALNIZ atılabilir küme / canlı dökümün kopyası; YAZMAZ, okur).
 *   cd apps/constantine
 *   # 1) geçiş kuralı UYGULANMADAN önce (0040 kurulu ya da değil): F6 gövdelerinin özetleri dosyaya
 *   DATABASE_URL=<prova kopyası> npx tsx scripts/fin-cutover-compare.ts --save /root/arsiv/f8-prova/once.json [--from 2026-03] [--to 2026-11]
 *   # 2) sahip geçişi uyguladıktan sonra: aynı aralıklarda geçiş işleyicisinin gövdesi = kaydedilen F6 gövdesi mi; Aralık özeti
 *   DATABASE_URL=<prova kopyası> npx tsx scripts/fin-cutover-compare.ts --check /root/arsiv/f8-prova/once.json --cutover 2026-12-01
 * Ortaklığı olan her tekne için her ay + 2026-06-01..2026-11-30. Dosyada yalnız SHA-256 özetleri (kişisel veri yok); çıktı yalnız
 * "tekne kimliğinin ilk 8 hanesi · aralık → fark" ve Aralık için satır türü × sayı, TL toplamları, sıfır toplam sapması.
 * Fark varsa çıkış kodu 1.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';

// settlement.ts → middleware → auth.ts modül yüklenirken JWT_SECRET ister; betik belirteç doğrulamaz (yalnız okuma).
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) process.env.JWT_SECRET = 'fin-cutover-compare-yalniz-okuma-0000000000';
const { sql } = await import('../src/db.js');
const { computeSettlement, loadSettlementInput } = await import('../src/settlement.js');
const { loadSettlementConfig } = await import('../src/fin/partnership-config.js');
const { monthRanges } = await import('../src/fin/partnership-compare.js');
const { computeBoatSettlement } = await import('../src/fin/cutover.js');

const arg = (k: string, d: string) => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d; };
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

async function boats(): Promise<string[]> {
  return Array.from(await sql`SELECT DISTINCT boat_id::text AS id FROM fin.partnership ORDER BY 1` as any[]).map((r) => String(r.id));
}

async function main(): Promise<number> {
  const [{ db, sid }] = await sql`SELECT current_database() AS db, (SELECT system_identifier::text FROM pg_control_system()) AS sid`;
  console.log(`[compare] db=${db} sysid=${sid}`);
  const ranges = [...monthRanges(arg('--from', '2026-03'), arg('--to', '2026-11')), { start: '2026-06-01', end: '2026-11-30' }];
  const save = arg('--save', '');
  const check = arg('--check', '');
  if (save) {
    const out: Record<string, string> = {};
    for (const b of await boats()) {
      for (const r of ranges) {
        const cfg = await loadSettlementConfig(sql, b, r.start, r.end);
        if (!cfg) continue;
        out[`${b}|${r.start}|${r.end}`] = sha(computeSettlement(await loadSettlementInput(b, r.start, r.end), { ...cfg, meta: true }));
      }
    }
    fs.writeFileSync(save, JSON.stringify(out, null, 1), { mode: 0o600 });
    console.log(`kaydedildi aralık=${Object.keys(out).length}`);
    return 0;
  }
  if (!check) { console.error('--save <dosya> ya da --check <dosya> gerekli'); return 2; }
  const cutover = arg('--cutover', '2026-12-01');
  const saved = JSON.parse(fs.readFileSync(check, 'utf8')) as Record<string, string>;
  let diff = 0;
  for (const [k, h] of Object.entries(saved)) {
    const [b, s, e] = k.split('|') as [string, string, string];
    const body = await computeBoatSettlement(b, s, e, cutover);
    const ok = sha(body) === h;
    if (!ok) diff++;
    console.log(`${b.slice(0, 8)} ${s}..${e} fark=${ok ? 0 : 1}`);
  }
  // Aralık özeti (geçiş ayı): satır türü × sayı, TL toplamları, sıfır toplam sapması
  const end = `${cutover.slice(0, 7)}-${String(new Date(Date.UTC(Number(cutover.slice(0, 4)), Number(cutover.slice(5, 7)), 0)).getUTCDate()).padStart(2, '0')}`;
  for (const b of await boats()) {
    const rows = await sql`SELECT kind, count(*)::int AS n, coalesce(sum(amount_minor), 0)::text AS amt, coalesce(sum(base_minor), 0)::text AS base
      FROM fin._settlement_lines(${b}::uuid, ${cutover}::date, ${end}::date) GROUP BY kind ORDER BY kind`;
    for (const r of rows as any[]) console.log(`${b.slice(0, 8)} ${cutover}..${end} ${r.kind} sayı=${r.n} tutar_kuruş=${r.amt} taban_kuruş=${r.base}`);
    const [z] = await sql`SELECT coalesce(sum(CASE kind WHEN 'gap' THEN base_minor - amount_minor WHEN 'rev' THEN -base_minor ELSE 0 END), 0)::text AS dev
      FROM fin._settlement_lines(${b}::uuid, ${cutover}::date, ${end}::date)`;
    console.log(`${b.slice(0, 8)} sıfır_toplam_sapması=${z!.dev}`);
    if (z!.dev !== '0') diff++;
  }
  console.log(`TOPLAM fark=${diff}`);
  return diff === 0 ? 0 : 1;
}

main().then(async (code) => { await sql.end({ timeout: 5 }); process.exit(code); },
  async (e) => { console.error('[compare] hata', e?.code ?? e?.message ?? e); await sql.end({ timeout: 5 }); process.exit(2); });
