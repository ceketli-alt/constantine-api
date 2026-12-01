#!/usr/bin/env node
/**
 * Türk yılbaşı kampanyasının (9c3b248f) daily_cap'ini değiştirir — yalnız mevcut değer <beklenen> ise.
 * <yabanci_kampanya_id> verilirse ve o kampanyada hâlâ gitmemiş (queued) hedef varsa o kampanya
 * 'paused' yapılır, ki ertesi gün iki kampanya birlikte 150'yi aşmasın.
 * yilbasi-yabanci-kur.mjs'in kurduğu `at` işi çağırır (2 Ara 06:00).
 * node nye-cap-ayarla.mjs <yeni> <beklenen> [yabanci_kampanya_id]
 * Çıkış: 0 değişti · 3 değişmedi (beklenen değer tutmadı) · 1 hata
 */
import postgres from 'postgres'; import fs from 'node:fs';
const NYE = '9c3b248f-a7ae-4afb-992f-4471c267c749';
const [a, b, yabanci] = process.argv.slice(2);
const yeni = Number(a), beklenen = Number(b);
if (!Number.isInteger(yeni) || !Number.isInteger(beklenen) || yeni < 1 || yeni > 150) { console.error('kullanım: <yeni 1-150> <beklenen> [yabanci_kampanya_id]'); process.exit(1); }
const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env', 'utf8').split('\n')
  .filter(l => l.includes('=') && !l.trim().startsWith('#'))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const sql = postgres(env.DATABASE_URL);
const ts = new Date().toISOString();
if (yabanci) {
  const [{ n }] = await sql`SELECT count(*)::int n FROM campaign_targets WHERE campaign_id=${yabanci} AND status='queued'`;
  if (n > 0) {
    const p = await sql`UPDATE campaigns SET status='paused' WHERE id=${yabanci} AND status='running' RETURNING id`;
    console.log(ts, `yabancı kampanyada ${n} hedef gitmemiş → ${p.length ? 'DURAKLATILDI' : 'zaten koşmuyor'}`);
  } else console.log(ts, 'yabancı kampanya tamam (kalan 0)');
}
const r = await sql`UPDATE campaigns SET daily_cap=${yeni} WHERE id=${NYE} AND daily_cap=${beklenen} RETURNING daily_cap`;
const [simdi] = await sql`SELECT daily_cap FROM campaigns WHERE id=${NYE}`;
console.log(ts, r.length ? `NYE cap ${beklenen} → ${yeni}` : `!!! DEĞİŞMEDİ: beklenen ${beklenen}, mevcut ${simdi.daily_cap}`);
await sql.end();
process.exit(r.length ? 0 : 3);
