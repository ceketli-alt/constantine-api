/**
 * PARCA-F6 §8 adım 2 — prova karşılaştırma betiği (YALNIZ atılabilir küme / canlı dökümün kopyası; canlıya YAZMAZ, okur).
 *   cd apps/constantine && DATABASE_URL=<prova kopyası> npx tsx scripts/fin-partnership-compare.ts [--from 2026-03] [--to 2027-06] [--ignore-names]
 * CONSTANTINE için her ay + 2026-06-01..2026-11-30 tek aralık: sabit yol × tablo yolu fark sayısı. Çıktı yalnız
 * "aralık → fark sayısı" (kişisel veri yok). Fark varsa çıkış kodu 1.
 */
// settlement.ts → middleware → auth.ts modül yüklenirken JWT_SECRET ister; betik belirteç doğrulamaz (yalnız okuma).
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) process.env.JWT_SECRET = 'fin-partnership-compare-yalniz-okuma-000000';
const { sql } = await import('../src/db.js');
const { compareRange, monthRanges, otherBoatTransfers } = await import('../src/fin/partnership-compare.js');

const arg = (k: string, d: string) => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : d; };
const ignoreNames = process.argv.includes('--ignore-names');

async function main(): Promise<number> {
  const [{ db, sid }] = await sql`SELECT current_database() AS db, (SELECT system_identifier::text FROM pg_control_system()) AS sid`;
  console.log(`[compare] db=${db} sysid=${sid}`);
  const ranges = [...monthRanges(arg('--from', '2026-03'), arg('--to', '2027-06')), { start: '2026-06-01', end: '2026-11-30' }];
  let total = 0;
  for (const r of ranges) {
    const c = await compareRange(sql, r.start, r.end, ignoreNames);
    total += c.diff;
    console.log(`${r.start}..${r.end} fark=${c.diff}${c.uncovered ? ' kapsam_dışı_kalem=var' : ''}${c.diff ? ` alanlar=${[...new Set(c.paths.map((p) => p.replace(/\[\d+\]/g, '[]')))].join(',')}` : ''}`);
  }
  console.log(`başka_tekne_transferi=${await otherBoatTransfers(sql)}`);
  console.log(`TOPLAM fark=${total}`);
  return total === 0 ? 0 : 1;
}

main().then(async (code) => { await sql.end({ timeout: 5 }); process.exit(code); },
  async (e) => { console.error('[compare] hata', e?.code ?? e?.message ?? e); await sql.end({ timeout: 5 }); process.exit(2); });
