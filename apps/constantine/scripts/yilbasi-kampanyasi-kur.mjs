#!/usr/bin/env node
/**
 * YILBAŞI PARTİ TURU — acentelere %15 komisyon (Mert, 24 Kas 2026).
 *
 * Kime: Kış %25 mailini ALMIŞ ve teslim edilmiş firmalar.
 * Hariç: bounce (herhangi bir zaman), opt-out / unsubscribes, "hayır" diyenler (temperature=cold),
 *        cevap verenler + Agent Day/VIP sıcakları, deal'i olanlar. Aynı adres tek kez.
 * Sıra: maili gerçekten açanlar (ilk 2 dk makine açılması hariç) önce.
 * Hız: günde 150 (6 kutu × 25 = güvenli tavan, capForDay kararlı gün). Mert 24 Kas: ilk günden 150.
 * 7 gün kuralı worker'da: son 7 günde mail almış firma kendiliğinden bekler.
 * Özel yat YOK, iptal cümlesi YOK (özel gün kuralı), kapasite sayısı YOK.
 *
 * node yilbasi-kampanyasi-kur.mjs [--uygula]
 */
import postgres from 'postgres'; import fs from 'node:fs';
const UYGULA = process.argv.includes('--uygula');
const KIS = '8b13f5cf-f383-47a4-ba80-e7cdbce8a31f';
const AD = 'Yılbaşı parti turu — acenteler %15 (25 Kas)';
const SABLON_AD = 'outreach_yilbasi_parti_2026';
const BASLA = '2026-11-25T06:30:00Z';          // 09:30 TR
const KONU = '{Yılbaşı gecesi Boğaz\'da parti — acentelere özel|31 Aralık Boğaz yılbaşı partisi, acente teklifi|Yılbaşı tekne partisi: acente teklifimiz}';
const GOVDE = fs.readFileSync(new URL('./yilbasi-govde.txt', import.meta.url), 'utf8').trim() + '\n';

const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env', 'utf8').split('\n')
  .filter(l => l.includes('=') && !l.trim().startsWith('#'))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const sql = postgres(env.DATABASE_URL);

const hedef = await sql`
  WITH aday AS (
    SELECT DISTINCT th.lead_id FROM email_messages m
    JOIN email_threads th ON th.id=m.thread_id
    JOIN email_events e ON e.message_id=m.id AND e.event_type='delivered'
    WHERE m.campaign_id=${KIS} AND m.direction='outbound'),
  bounce AS (
    SELECT DISTINCT th.lead_id FROM email_events e JOIN email_messages m ON m.id=e.message_id
    JOIN email_threads th ON th.id=m.thread_id WHERE e.event_type='bounced'),
  sicak AS (
    SELECT DISTINCT t.lead_id FROM campaign_targets t JOIN campaigns c ON c.id=t.campaign_id
    WHERE c.name ~ 'Agent Day|VIP' OR t.status='replied' OR t.replied_at IS NOT NULL),
  cevap AS (
    SELECT DISTINCT th.lead_id FROM email_messages m JOIN email_threads th ON th.id=m.thread_id
    WHERE m.direction='inbound'),
  acan AS (
    SELECT DISTINCT th.lead_id FROM email_events e JOIN email_messages m ON m.id=e.message_id
    JOIN email_threads th ON th.id=m.thread_id
    WHERE e.event_type='opened' AND m.campaign_id IS NOT NULL AND e.occurred_at > m.sent_at + interval '120 seconds')
  SELECT DISTINCT ON (lower(l.primary_contact_email)) l.id, lower(l.primary_contact_email) mail,
         (l.id IN (SELECT lead_id FROM acan)) AS acmis
  FROM aday a JOIN leads l ON l.id=a.lead_id
  WHERE l.primary_contact_email IS NOT NULL
    AND l.status::text <> 'opted_out' AND l.opted_out_at IS NULL
    AND l.temperature IS DISTINCT FROM 'cold'
    AND l.id NOT IN (SELECT lead_id FROM bounce)
    AND l.id NOT IN (SELECT lead_id FROM sicak)
    AND l.id NOT IN (SELECT lead_id FROM cevap)
    AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id=l.id)
    AND NOT EXISTS (SELECT 1 FROM unsubscribes u WHERE lower(u.identifier)=lower(l.primary_contact_email))
  ORDER BY lower(l.primary_contact_email), l.created_at`;
const acmis = hedef.filter(h => h.acmis).length;
console.log(`hedef: ${hedef.length} firma (maili açmış ${acmis} → önce gider)`);
console.log(`hız: günde 150 → ~${Math.ceil(hedef.length / 150)} iş günü`);
console.log(`konu: ${KONU}\n---\n${GOVDE}---`);

if (!UYGULA) { console.log('(--uygula ile kurulur)'); await sql.end(); process.exit(0); }

const [s0] = await sql`SELECT id FROM email_templates WHERE name=${SABLON_AD}`;
const sablon = s0 ? s0.id : (await sql`
  INSERT INTO email_templates (name, display_name, subject, body_html, body_text, variables, category, is_active)
  VALUES (${SABLON_AD}, 'Yılbaşı 2026 — parti turu, acentelere %15 komisyon (ilk mail)', ${KONU}, '', ${GOVDE}, '[]'::jsonb, 'outreach', true)
  RETURNING id`)[0].id;
if (s0) await sql`UPDATE email_templates SET subject=${KONU}, body_text=${GOVDE}, body_html='' WHERE id=${sablon}`;

const [kis] = await sql`SELECT created_by, segment_filter, sender_pool FROM campaigns WHERE id=${KIS}`;
const [kmp] = await sql`
  INSERT INTO campaigns (name, description, status, template_id, sender_email, sender_pool, created_by, segment_filter,
    channel, daily_cap, max_new_leads_per_day, warmup_enabled, min_gap_seconds, random_gap_seconds,
    send_window_start, send_window_end, send_days, max_per_company_per_day, first_email_text_only, send_text_only,
    exclude_free_email, cooldown_days, prioritize_new_leads, priority, started_at, target_count)
  VALUES (${AD}, 'Mert 24 Kas: yılbaşı parti turu (Bronz/Gümüş/Altın), acentelere %15 komisyon; kış mailini almış firmalara, açanlar önce. Özel yat yok.',
    'running', ${sablon}, ${kis.sender_pool[0]}, ${sql.json(kis.sender_pool)}, ${kis.created_by}, ${sql.json({ note: 'Kış %25 teslim edilmiş firmalar; bounce/opt-out/cold/cevap/deal hariç' })},
    'email', 150, 150, true, 120, 120, '09:30', '17:30', '{1,2,3,4,5}', 1, false, false,
    false, 0, true, 15, now(), ${hedef.length})
  RETURNING id`;
// trg_init_warmup day1 yazar → kutular ısınmış: kararlı gün 16 / 150 (capForDay(16,6)=150, tick değiştirmez)
await sql`INSERT INTO campaign_warmup_state (campaign_id, warmup_day, current_cap, last_advanced_at)
  VALUES (${kmp.id}, 16, 150, now())
  ON CONFLICT (campaign_id) DO UPDATE SET warmup_day=16, current_cap=150, last_advanced_at=now()`;

const ids = hedef.map(h => h.id), sira = hedef.map(h => h.acmis ? 0 : 1);
await sql`
  INSERT INTO campaign_targets (campaign_id, lead_id, status, sequence_step, scheduled_at)
  SELECT ${kmp.id}::uuid, x.id::uuid, 'queued', 0, ${BASLA}::timestamptz + make_interval(secs => x.sira)
  FROM unnest(${ids}::uuid[], ${sira}::int[]) AS x(id, sira)
  ON CONFLICT (campaign_id, lead_id) DO NOTHING`;
const [{ n }] = await sql`SELECT count(*)::int n FROM campaign_targets WHERE campaign_id=${kmp.id}`;
console.log(`kampanya ${kmp.id} kuruldu · ${n} hedef · ilk gönderim ${BASLA}`);
await sql.end();
