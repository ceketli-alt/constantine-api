#!/usr/bin/env node
/**
 * KIŞ %25 — ek havuz (Mert 23 Kas 2026: "76 ve 50 deneme gönder").
 * B: hotmail/gmail ama adres firma adını içeriyor + NB valid (76)  → etiket kis-ek-b
 * A: kendi alan adında, 1C'de neverbounce:unknown ile elenmiş, hiç gönderilmemiş → 50'lik deneme, etiket kis-deneme-a
 *    (neverbounce:invalid olanlar HARİÇ). Bounce <%3 ise kalan A'lar ayrıca gönderilir.
 * Seçim scripts/_temiz taramasıyla aynı kurallar; burada yeniden hesaplanır.
 * node kis-ek-havuz.mjs [--uygula]
 */
import postgres from 'postgres'; import fs from 'node:fs';
import { adAlanEslesmesi } from './lib/kimlik.mjs';
import { gecerliMail } from './lib/mail.mjs';
const UYGULA = process.argv.includes('--uygula');
const K = '8b13f5cf-f383-47a4-ba80-e7cdbce8a31f', DENEME = 50;
const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env','utf8').split('\n').filter(l=>l.includes('=')&&!l.trim().startsWith('#')).map(l=>{const i=l.indexOf('=');return [l.slice(0,i).trim(),l.slice(i+1).trim()]}));
const sql = postgres(env.DATABASE_URL);
const freemail = new Set((await sql`SELECT domain FROM free_email_domains`).map(r=>r.domain.toLowerCase()));
const mailli = new Set((await sql`SELECT DISTINCT lower(to_email) e FROM email_messages WHERE direction='outbound'`).map(x=>x.e));
const supp = new Set((await sql`SELECT lower(identifier) e FROM unsubscribes`).map(x=>x.e));
const pay = {}; for (const x of await sql`SELECT lower(primary_contact_email) e, count(*)::int n FROM leads WHERE primary_contact_email IS NOT NULL GROUP BY 1`) pay[x.e]=x.n;
const r = await sql`SELECT l.id, l.company_name, lower(l.primary_contact_email) mail, l.tags,
   EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.error='neverbounce:invalid') nb_invalid,
   EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.error='neverbounce:unknown') nb_unknown
  FROM leads l WHERE l.primary_contact_email IS NOT NULL AND l.status::text<>'opted_out' AND coalesce(l.company_name,'') !~* 'Instantly Seed'
  AND NOT EXISTS (SELECT 1 FROM email_threads th JOIN email_messages m ON m.thread_id=th.id WHERE th.lead_id=l.id AND m.direction='outbound')
  AND NOT EXISTS (SELECT 1 FROM campaign_targets ct WHERE ct.lead_id=l.id AND ct.campaign_id=${K})
  ORDER BY md5(l.id::text)`;
const ENGEL = ['kimlik-dogrulanamadi','mx-riskli','coklu-atama','mail-sahte','seg-irrelevant','cikmis-liste','email-invalid'];
const B = [], A = [];
for (const x of r) {
  const t = x.tags || [];
  if (!gecerliMail(x.mail) || mailli.has(x.mail) || supp.has(x.mail) || (pay[x.mail]||0) > 1) continue;
  if (ENGEL.some(e => t.includes(e))) continue;
  const d = x.mail.split('@')[1];
  if (freemail.has(d)) {
    if (!t.includes('email-valid')) continue;
    const yerel = x.mail.split('@')[0].replace(/[0-9._-]+/g,'');
    if (adAlanEslesmesi(x.company_name, yerel + '.com') === 'tam') B.push(x);
  } else if (t.includes('email-valid') && adAlanEslesmesi(x.company_name, d) === 'tam' && x.nb_unknown && !x.nb_invalid) A.push(x);
}
const Asec = A.slice(0, DENEME);
console.log(`B (gmail/hotmail, ad içeren): ${B.length} · A uygun: ${A.length} → deneme ${Asec.length}`);
for (const x of [...B.slice(0,4), ...Asec.slice(0,4)]) console.log('  ', (x.company_name||'').slice(0,34).padEnd(34), x.mail);
if (!UYGULA) { console.log('(--uygula ile kuyruğa eklenir)'); await sql.end(); process.exit(0); }
await sql`UPDATE leads SET tags = array_append(tags, 'kis-ek-b') WHERE id = ANY(${B.map(x=>x.id)}::uuid[]) AND NOT ('kis-ek-b' = ANY(tags))`;
await sql`UPDATE leads SET tags = array_append(tags, 'kis-deneme-a') WHERE id = ANY(${Asec.map(x=>x.id)}::uuid[]) AND NOT ('kis-deneme-a' = ANY(tags))`;
const ids = [...B, ...Asec].map(x => x.id);
const ins = await sql`INSERT INTO campaign_targets (campaign_id, lead_id, status, sequence_step, scheduled_at)
  SELECT ${K}::uuid, x, 'queued', 0, now() FROM unnest(${ids}::uuid[]) x ON CONFLICT (campaign_id, lead_id) DO NOTHING`;
await sql`UPDATE campaigns SET target_count = (SELECT count(*) FROM campaign_targets WHERE campaign_id=${K}) WHERE id=${K}`;
console.log(`kuyruğa eklendi: ${ins.count}`);
await sql.end();
