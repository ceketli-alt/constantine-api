#!/usr/bin/env node
/**
 * YILBAŞI — A grubunun kalanını yılbaşı kampanyasına ekle (Mert 26 Kas 2026: "senin hareketlerinle devam").
 * A = kendi alan adında, ad-alan eşleşmesi tam, NeverBounce 'unknown' (invalid DEĞİL), hiç mail almamış.
 * 23 Kas'taki 50'lik deneme: 50/50 teslim, 0 kalıcı bounce, 10 insan açması → kalan A güvenli.
 * Seçim kis-ek-havuz.mjs ile birebir aynı; ek olarak yılbaşı hariçleri (cold, deal, unsubscribes, opt-out).
 * Sıra: maili açanlardan SONRA, kış mailini açmamışlardan ÖNCE (25 Kas 06:30:00.5Z).
 *   Gerekçe: 15 Aralık'ta duracağız, kuyruğun kuyruğu gitmeyebilir; orada kalan grup
 *   bir maili zaten görmezden gelmiş olanlar olsun, hiç temas edilmemiş taze firmalar değil.
 * Toplam hız değişmez (kampanya 150/gün). Etiket: yilbasi-a.
 * node yilbasi-a-ekle.mjs [--uygula]
 */
import postgres from 'postgres'; import fs from 'node:fs';
import { adAlanEslesmesi } from './lib/kimlik.mjs';
import { gecerliMail } from './lib/mail.mjs';
const UYGULA = process.argv.includes('--uygula');
const KIS = '8b13f5cf-f383-47a4-ba80-e7cdbce8a31f', NYE = '9c3b248f-a7ae-4afb-992f-4471c267c749';
const SIRA = '2026-11-25T06:30:00.500Z';
const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env','utf8').split('\n').filter(l=>l.includes('=')&&!l.trim().startsWith('#')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i).trim(),l.slice(i+1).trim()]}));
const sql = postgres(env.DATABASE_URL);
const freemail = new Set((await sql`SELECT domain FROM free_email_domains`).map(r=>r.domain.toLowerCase()));
const mailli = new Set((await sql`SELECT DISTINCT lower(to_email) e FROM email_messages WHERE direction='outbound'`).map(x=>x.e));
const supp = new Set((await sql`SELECT lower(identifier) e FROM unsubscribes`).map(x=>x.e));
// Aynı firma alan adı: yılbaşı kuyruğunda/gönderilmişlerde ya da son 7 günde mail almışsa ekleme
// (worker'ın 7 gün kuralı lead bazlı, alan adı bazlı değil — inceleme 26 Kas: themarmarahotels.com).
const doluAlan = new Set((await sql`
  SELECT lower(split_part(l.primary_contact_email,'@',2)) d FROM campaign_targets ct JOIN leads l ON l.id=ct.lead_id
   WHERE ct.campaign_id=${NYE} AND ct.status IN ('queued','sent') AND l.primary_contact_email IS NOT NULL
  UNION SELECT lower(split_part(to_email,'@',2)) FROM email_messages
   WHERE direction='outbound' AND created_at > now() - interval '7 days'`).map(x=>x.d));
const pay = {}; for (const x of await sql`SELECT lower(primary_contact_email) e, count(*)::int n FROM leads WHERE primary_contact_email IS NOT NULL GROUP BY 1`) pay[x.e]=x.n;
const r = await sql`SELECT l.id, l.company_name, lower(l.primary_contact_email) mail, l.tags,
   EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.error='neverbounce:invalid') nb_invalid,
   EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.error='neverbounce:unknown') nb_unknown
  FROM leads l WHERE l.primary_contact_email IS NOT NULL AND l.status::text<>'opted_out' AND l.opted_out_at IS NULL
  AND coalesce(l.company_name,'') !~* 'Instantly Seed'
  AND l.temperature IS DISTINCT FROM 'cold'
  AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id=l.id)
  AND NOT EXISTS (SELECT 1 FROM email_threads th JOIN email_messages m ON m.thread_id=th.id WHERE th.lead_id=l.id)
  AND NOT EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.campaign_id IN (${KIS}, ${NYE}))
  ORDER BY md5(l.id::text)`;
const ENGEL = ['kimlik-dogrulanamadi','mx-riskli','coklu-atama','mail-sahte','seg-irrelevant','cikmis-liste','email-invalid'];
const A = [], gorulen = new Set();
for (const x of r) {
  const t = x.tags || [];
  if (!gecerliMail(x.mail) || mailli.has(x.mail) || supp.has(x.mail) || (pay[x.mail]||0) > 1 || gorulen.has(x.mail)) continue;
  if (ENGEL.some(e => t.includes(e))) continue;
  const d = x.mail.split('@')[1];
  if (freemail.has(d)) continue;
  if (doluAlan.has(d)) { console.log('  alan adı dolu, atlandı:', x.mail); continue; }
  if (t.includes('email-valid') && adAlanEslesmesi(x.company_name, d) === 'tam' && x.nb_unknown && !x.nb_invalid) { A.push(x); gorulen.add(x.mail); }
}
const [{ q }] = await sql`SELECT count(*)::int q FROM campaign_targets WHERE campaign_id=${NYE} AND status='queued'`;
console.log(`kalan A: ${A.length} · yılbaşı kuyruğu şu an ${q} → eklenince ${q + A.length} (~${Math.ceil((q + A.length)/150)} iş günü)`);
for (const x of A.slice(0, 6)) console.log('  ', (x.company_name||'').slice(0,36).padEnd(36), x.mail);
if (!UYGULA) { console.log('(--uygula ile eklenir)'); await sql.end(); process.exit(0); }
await sql.begin(async tx => {
  await tx`UPDATE leads SET tags = array_append(coalesce(tags,'{}'), 'yilbasi-a') WHERE id = ANY(${A.map(x=>x.id)}::uuid[]) AND NOT ('yilbasi-a' = ANY(coalesce(tags,'{}')))`;
  const ins = await tx`INSERT INTO campaign_targets (campaign_id, lead_id, status, sequence_step, scheduled_at)
    SELECT ${NYE}::uuid, x, 'queued', 0, ${SIRA}::timestamptz FROM unnest(${A.map(x=>x.id)}::uuid[]) x
    ON CONFLICT (campaign_id, lead_id) DO NOTHING`;
  await tx`UPDATE campaigns SET target_count = (SELECT count(*) FROM campaign_targets WHERE campaign_id=${NYE}) WHERE id=${NYE}`;
  console.log(`yılbaşı kuyruğuna eklendi: ${ins.count}`);
});
await sql.end();
