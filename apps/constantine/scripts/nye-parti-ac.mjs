#!/usr/bin/env node
/**
 * Yılbaşı (9c3b248f) — geri açılan 20 lead'i günde 5'er gönderir (Mert 2 Ara 2026: "bounce olursa patlarız").
 * Partiler lead etiketiyle: yilbasi-parti-1..4. Her parti kendi gününün 09:30'una (06:30Z) kilitli bekler;
 * worker kuyruğu scheduled_at'e göre sıraladığı için o sabah bu betik partiyi kuyruğun BAŞINA alır
 * (A grubunun arkası, açmayanların önü: 25 Kas 06:30:00.501Z). Betik çalışmazsa parti yine kendi
 * gününden önce gitmez — yalnız kuyruğun sonuna düşer (toplu çıkış olmaz).
 * node nye-parti-ac.mjs <parti_no 1-4>
 */
import postgres from 'postgres'; import fs from 'node:fs';
const NYE = '9c3b248f-a7ae-4afb-992f-4471c267c749', BAS = '2026-11-25T06:30:00.501Z';
const n = Number(process.argv[2]);
if (![1, 2, 3, 4].includes(n)) { console.error('kullanım: <parti 1-4>'); process.exit(1); }
const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env', 'utf8').split('\n')
  .filter(l => l.includes('=') && !l.trim().startsWith('#'))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const sql = postgres(env.DATABASE_URL);
const r = await sql`UPDATE campaign_targets ct SET scheduled_at = ${BAS}::timestamptz
  FROM leads l WHERE l.id = ct.lead_id AND ct.campaign_id = ${NYE} AND ct.status = 'queued'
    AND ${'yilbasi-parti-' + n} = ANY(l.tags) RETURNING ct.id`;
console.log(new Date().toISOString(), `parti ${n}: ${r.length} hedef kuyruğun başına alındı`);
await sql.end();
