#!/usr/bin/env node
/**
 * YILBAŞI — YABANCI ACENTELER, %15 komisyon (Mert 30 Kas 2026: "tamam 2 Aralık'a kur, Rusya Belarus dışarıda kalmasın").
 *
 * Kaynak: /root/cy-seo/yilbasi-yabanci-acente-2026-11-30/acenteler-v1.json (156 doğrulanmış acente;
 *         her birinde 2026/27 İstanbul yılbaşı paketi + e-posta sitede görüldü).
 * Kime (ilk dalga): öncelik A (pakette yılbaşı teknesi) + B (yılbaşı teknesini ekstra satıyor) + RU/BY'nin tamamı.
 * Hariç: CRM'de aynı mail/alan adı, unsubscribes, NeverBounce invalid/disposable.
 * Gönderim: 1 Ara 09:30 TR (Mert 30 Kas 19:15: "yarın itibariyle"), aynı 6 kutu. Günlük toplam 150'yi aşmasın diye:
 *   bu kampanya daily_cap = hedef sayısı; Türk yılbaşı kampanyası kurulumda (pencere kapalıyken) 150 - hedef'e iner,
 *   2 Ara 06:00'da `at` ile 150'ye döner; yabancıda kalan hedef varsa o kampanya duraklatılır.
 *   'dil-en' etiketi → İngilizce alt bilgi (email-send.ts footerFor); Yandex MX → 'duz-metin'.
 * Metin: scripts/yilbasi-yabanci-govde-en.txt (Mert onaylı). İptal / kapasite / ödeme şartı YOK.
 *
 * node yilbasi-yabanci-kur.mjs            → kuru çalıştırma (NeverBounce dahil, DB'ye yazmaz)
 * node yilbasi-yabanci-kur.mjs --uygula   → kurar
 */
import postgres from 'postgres'; import fs from 'node:fs'; import { execFileSync, spawnSync } from 'node:child_process';
const UYGULA = process.argv.includes('--uygula');
const NYE = '9c3b248f-a7ae-4afb-992f-4471c267c749';
const AD = 'Yılbaşı — yabancı acenteler %15 (1 Ara)';
const SABLON_AD = 'outreach_yilbasi_yabanci_en_2026';
const BASLA = '2026-12-01T06:30:00Z';            // 09:30 TR
const KAYNAK = 'yabanci-acente-nye-2026';
const KONU = "{New Year's Eve on the Bosphorus — 15% agency commission|Istanbul NYE boat party for your New Year groups|31 Dec Bosphorus party cruise — add-on for your Istanbul NYE tours}";
const GOVDE = fs.readFileSync(new URL('./yilbasi-yabanci-govde-en.txt', import.meta.url), 'utf8').trim() + '\n';
const LISTE = '/root/cy-seo/yilbasi-yabanci-acente-2026-11-30/acenteler-v1.json';

const ULKE = { Albania:'AL', Austria:'AT', Belarus:'BY', 'Bosnia and Herzegovina':'BA', Bulgaria:'BG', Croatia:'HR', France:'FR',
  Germany:'DE', Greece:'GR', Hungary:'HU', Italy:'IT', Lithuania:'LT', Montenegro:'ME', 'North Macedonia':'MK', Poland:'PL',
  Romania:'RO', Russia:'RU', Serbia:'RS', Slovenia:'SI', Switzerland:'CH' };
const ulkeKod = c => { const k = Object.keys(ULKE).find(k => c.startsWith(k)); if (!k) throw new Error('ülke kodu yok: ' + c); return ULKE[k]; };
const sehir = c => (c.match(/\(([^;)/]+)/)?.[1] || '').replace(/\s*HQ$/, '').trim() || null;

const env = Object.fromEntries(fs.readFileSync('/var/www/api/apps/constantine/.env', 'utf8').split('\n')
  .filter(l => l.includes('=') && !l.trim().startsWith('#'))
  .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
const sql = postgres(env.DATABASE_URL);

// 1) Seçim
const tum = JSON.parse(fs.readFileSync(LISTE, 'utf8'));
let secim = tum.filter(x => !x.grp.startsWith('1') || 'AB'.includes(x.pri))
  .filter(x => !/^Leserreisen Köln/.test(x.name));   // RIW Touristik'in okur turu — aynı operatöre iki mail gitmesin
const dom = e => e.split('@')[1];
const FREE = new Set(['gmail.com','yahoo.com','abv.bg','mail.ru','yandex.ru','yandex.by','hotmail.com','outlook.com','gmx.de','web.de','mail.bg','inbox.ru','list.ru','bk.ru','ukr.net','yahoo.gr']);

// 2) CRM / unsubscribe çakışması (yeniden kontrol — liste hazırlandıktan sonra değişmiş olabilir)
const mails = secim.map(x => x.email), alanlar = [...new Set(mails.map(dom).filter(d => !FREE.has(d)))];
const cak = new Set((await sql`
  SELECT lower(primary_contact_email) e FROM leads WHERE lower(primary_contact_email)=ANY(${mails}) OR lower(split_part(primary_contact_email,'@',2))=ANY(${alanlar})
  UNION SELECT lower(to_email) FROM email_messages WHERE direction='outbound' AND (lower(to_email)=ANY(${mails}) OR lower(split_part(to_email,'@',2))=ANY(${alanlar}))
  UNION SELECT lower(identifier) FROM unsubscribes WHERE lower(identifier)=ANY(${mails}) OR lower(split_part(identifier,'@',2))=ANY(${alanlar})`).map(r => r.e));
const cakAlan = new Set([...cak].map(dom).filter(d => !FREE.has(d)));
const once = secim.length;
secim = secim.filter(x => !cak.has(x.email) && !cakAlan.has(dom(x.email)));
console.log(`seçim ${once} → CRM/unsubscribe çakışması sonrası ${secim.length}`);

// 3) NeverBounce (invalid/disposable düşer; unknown/catchall kalır — adres acentenin kendi sitesinde görüldü)
const KEY = env.NEVERBOUNCE_API_KEY;
const nbDosya = '/root/cy-seo/yilbasi-yabanci-acente-2026-11-30/neverbounce-v1.json';
const nbOnbellek = fs.existsSync(nbDosya) ? JSON.parse(fs.readFileSync(nbDosya, 'utf8')) : {};
async function nb(mail) {
  if (nbOnbellek[mail]) return nbOnbellek[mail];
  if (!KEY) return 'anahtar-yok';
  try {
    const u = new URL('https://api.neverbounce.com/v4/single/check');
    u.searchParams.set('key', KEY); u.searchParams.set('email', mail);
    const d = await (await fetch(u, { signal: AbortSignal.timeout(20000) })).json();
    return (nbOnbellek[mail] = d.status === 'success' ? (d.result || 'hata') : 'hata');
  } catch { return 'hata'; }
}
for (const x of secim) { x.nb = await nb(x.email); if (x.nb !== 'hata') fs.writeFileSync(nbDosya, JSON.stringify(nbOnbellek, null, 1)); else delete nbOnbellek[x.email]; process.stdout.write(`${x.nb[0]}`); }
console.log();
const say = {}; for (const x of secim) say[x.nb] = (say[x.nb] || 0) + 1;
console.log('NeverBounce:', say);
const dusen = secim.filter(x => ['invalid', 'disposable'].includes(x.nb));
for (const x of dusen) console.log('  düşer:', x.nb, x.email, '·', x.name);
secim = secim.filter(x => !['invalid', 'disposable'].includes(x.nb));

for (const x of secim) {
  let mx = ''; try { mx = execFileSync('dig', ['+short', 'MX', dom(x.email)], { encoding: 'utf8', timeout: 10000 }); } catch {}
  x.yandex = /yandex/i.test(mx);
}
console.log('Yandex MX (düz metin):', secim.filter(x => x.yandex).map(x => x.email).join(', ') || '-');
const N = secim.length, TR_CAP = 150 - N;
const ulkeSay = {}; for (const x of secim) { const k = ulkeKod(x.country); ulkeSay[k] = (ulkeSay[k] || 0) + 1; }
console.log(`hedef ${N} firma · ülkeler`, ulkeSay);
console.log(`1 Ara: bu kampanya ${N} + Türk yılbaşı ${TR_CAP} = 150 · 2 Ara Türk yılbaşı tekrar 150`);
console.log(`konu: ${KONU}\n---\n${GOVDE}---`);
if (N === 0 || TR_CAP < 50) throw new Error('hedef sayısı beklenmedik: ' + N);
// Ön kontroller (kuru çalıştırmada da): zaman, at/atd, başka koşan kampanya yok
const simdi = Date.now();
if (simdi >= Date.parse(BASLA)) throw new Error('1 Ara 09:30 geçti — bu betik artık çalıştırılmaz');
const saatTR = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', hour12: false }).format(simdi));
const dakTR = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', minute: '2-digit' }).format(simdi));
const pencerede = (saatTR * 60 + dakTR) >= 9 * 60 + 30 && (saatTR * 60 + dakTR) < 17 * 60 + 30;
if (pencerede) throw new Error('gönderim penceresi açık (09:30–17:30 TR) — cap bugün değiştirilmez, pencere kapanınca çalıştır');
execFileSync('systemctl', ['is-active', '--quiet', 'atd']);
const kosan = await sql`SELECT id, name FROM campaigns WHERE status='running' AND channel='email'`;
if (kosan.length !== 1 || kosan[0].id !== NYE) throw new Error('beklenmedik koşan kampanya: ' + kosan.map(k => k.name).join(' | '));
console.log('ön kontroller tamam (zaman, atd, tek koşan kampanya)');
if (!UYGULA) { console.log('(--uygula ile kurulur)'); await sql.end(); process.exit(0); }

// 4) Kurulum — tek işlem
const kmpId = await sql.begin(async tx => {
  const [nyeK] = await tx`SELECT created_by, sender_pool, daily_cap FROM campaigns WHERE id=${NYE}`;
  if (nyeK.daily_cap !== 150) throw new Error('Türk yılbaşı cap beklenen 150 değil: ' + nyeK.daily_cap);
  // Türk cap'i şimdi (pencere kapalıyken) düşür: geri dönüş `at` başarısız olursa az gönderim olur, fazla değil.
  const capR = await tx`UPDATE campaigns SET daily_cap=${TR_CAP} WHERE id=${NYE} AND daily_cap=150 RETURNING daily_cap`;
  if (capR.length !== 1) throw new Error('Türk cap düşürülemedi');
  const [s0] = await tx`SELECT id FROM email_templates WHERE name=${SABLON_AD}`;
  const sablon = s0 ? s0.id : (await tx`
    INSERT INTO email_templates (name, display_name, subject, body_html, body_text, variables, category, is_active)
    VALUES (${SABLON_AD}, 'Yılbaşı 2026 — yabancı acenteler, %15 komisyon (EN, ilk mail)', ${KONU}, '', ${GOVDE}, '[]'::jsonb, 'outreach', true)
    RETURNING id`)[0].id;
  if (s0) await tx`UPDATE email_templates SET subject=${KONU}, body_text=${GOVDE}, body_html='' WHERE id=${sablon}`;

  const leadIds = [];
  for (const x of secim) {
    const [l] = await tx`
      INSERT INTO leads (type, segment, tags, company_name, website, primary_contact_email, primary_contact_phone,
                         city, country, status, source, source_meta, notes)
      VALUES ('agency', 'other',
        ${['yilbasi-yabanci', 'dil-en', 'email-site-seen', 'oncelik-' + x.pri.toLowerCase(), 'bolge-' + x.cluster.toLowerCase(), ...(x.yandex ? ['duz-metin'] : [])]},
        ${x.name}, ${x.website}, ${x.email}, ${x.phone || null}, ${sehir(x.country)}, ${ulkeKod(x.country)}, 'new', ${KAYNAK},
        ${tx.json({ cluster: x.cluster, country_raw: x.country, language: x.lang, company_type: x.type, nye_package_url: x.nye_url,
                    offer_year: x.offer, package: x.pkg, nye_night: x.boat, neverbounce: x.nb, list: 'YABANCI-ACENTE-LISTESI-v1', added: '2026-11-30' })},
        ${x.notes || null})
      RETURNING id`;
    leadIds.push(l.id);
  }

  const [k] = await tx`
    INSERT INTO campaigns (name, description, status, template_id, sender_email, sender_pool, created_by, segment_filter,
      channel, daily_cap, max_new_leads_per_day, warmup_enabled, min_gap_seconds, random_gap_seconds,
      send_window_start, send_window_end, send_days, max_per_company_per_day, first_email_text_only, send_text_only,
      exclude_free_email, cooldown_days, prioritize_new_leads, priority, started_at, target_count)
    VALUES (${AD}, 'Mert 30 Kas: İstanbul yılbaşı paketi satan yabancı acenteler (A+B öncelik + RU/BY), %15 komisyon, EN metin. 1 Ara tek gün (Mert: yarın itibariyle); o gün Türk yılbaşı cap 150-N.',
      'running', ${sablon}, ${nyeK.sender_pool[0]}, ${tx.json(nyeK.sender_pool)}, ${nyeK.created_by}, ${tx.json({ note: 'acenteler-v1.json A+B + RU/BY' })},
      'email', ${N}, ${N}, true, 120, 120, '09:30', '17:30', '{1,2,3,4,5}', 1, false, false,
      false, 0, true, 14, now(), ${N})
    RETURNING id`;
  await tx`INSERT INTO campaign_warmup_state (campaign_id, warmup_day, current_cap, last_advanced_at)
    VALUES (${k.id}, 16, 150, now())
    ON CONFLICT (campaign_id) DO UPDATE SET warmup_day=16, current_cap=150, last_advanced_at=now()`;
  await tx`
    INSERT INTO campaign_targets (campaign_id, lead_id, status, sequence_step, scheduled_at)
    SELECT ${k.id}::uuid, x.id::uuid, 'queued', 0, ${BASLA}::timestamptz FROM unnest(${leadIds}::uuid[]) AS x(id)
    ON CONFLICT (campaign_id, lead_id) DO NOTHING`;
  return k.id;
});
const [{ n }] = await sql`SELECT count(*)::int n FROM campaign_targets WHERE campaign_id=${kmpId} AND status='queued'`;
console.log(`kampanya ${kmpId} kuruldu · ${n} hedef · ilk gönderim ${BASLA}`);
await sql.end();

// 5) 2 Ara 06:00 TR: Türk cap 150'ye döner; yabancı kampanyada gitmemiş hedef kalırsa o kampanya duraklatılır
//    (ertesi gün 150'nin üstüne çıkmasın). Sunucu saat dilimi Europe/Istanbul.
const LOG = '/root/cy-seo/yilbasi-yabanci-acente-2026-11-30/cap-at.log';
const is = `cd /var/www/api/apps/constantine/scripts && /usr/bin/node nye-cap-ayarla.mjs 150 ${Number(TR_CAP)} ${kmpId} >> ${LOG} 2>&1\n`;
try {
  const r = spawnSync('at', ['06:00 2026-12-02'], { input: is, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  const satir = `${new Date().toISOString()} kuruldu: Türk cap ${TR_CAP}, yabancı kampanya ${kmpId}; at → ${r.stderr.trim()}`;
  fs.appendFileSync(LOG, satir + '\n'); console.log(satir);
} catch (e) {
  console.error('!!! at işi KURULAMADI — 2 Ara sabahı elle: node scripts/nye-cap-ayarla.mjs 150', TR_CAP, kmpId, '\n', e.message);
  process.exitCode = 2;
}
