#!/usr/bin/env node
/**
 * rls-harness.mjs — 0019 + 0020 RLS policy'lerini kullanıcı başına ölçer (crm_rest olarak).
 * 0020 ile: daraltılmış bookings_cross_calendar, v_boats_public, v_boat_busy, check_booking_conflicts
 * (crm_rest'e açık) ve RPC iç kontrolü örnekleri (`app_rpc_check`, bağlantı rolüyle; sonuç = izinli
 * ya da crm_rpc_* nedeni). 0020'siz kopyada bu satırlar ERR:42P01/42883 basar.
 *
 * Her kullanıcı için tek bir transaction açar:
 *   set_config('request.jwt.claim.sub', <uid>, true)  (+ role/cy.rls GUC'ları)
 *   SET LOCAL ROLE crm_rest
 *   temsilî sorgular (her biri kendi SAVEPOINT'inde; hata diğerlerini bozmaz)
 *   ROLLBACK
 * ve aynı sorguları bağlantı rolüyle (sahip / BYPASSRLS) çalıştırıp "owner" sütununa koyar.
 * Çıktı yalnız SAYI ve hata kodu içerir; satır içeriği basılmaz.
 *
 * KULLANIM (DB'nin bir KOPYASINA karşı; 0019 o kopyaya uygulanmış olmalı):
 *   node scripts/rls-harness.mjs --url postgres://constantine_user:...@127.0.0.1:55432/constantine_rlstest \
 *        --active-users                 # aktif tüm profiller
 *   node scripts/rls-harness.mjs --url ... --user <uuid> --user <uuid>
 *   node scripts/rls-harness.mjs --url ... --active-users --write-probes   # UPDATE/DELETE yoklaması (geri alınır)
 *   node scripts/rls-harness.mjs --url ... --active-users --json
 *
 * --url yoksa DATABASE_URL okunur. Bağlantı rolü constantine_user olmalı (crm_rest'e SET hakkı olan rol).
 *
 * GÜVENLİK
 *   * Varsayılan: BEGIN READ ONLY + her zaman ROLLBACK. Hiçbir şey yazılmaz.
 *   * --write-probes: her tabloda `UPDATE t SET pk = pk ... RETURNING 1` ve `DELETE ... RETURNING 1`
 *     kendi savepoint'inde çalışır ve hemen geri alınır; yine de tetikler çalışır ve satır kilitleri
 *     alınır. Canlı DB'de (localhost:5432/constantine) ASLA çalışmaz.
 *   * Canlı DB'ye salt okuma çalıştırmak için ayrıca --allow-live gerekir (0019 canlıya uygulanmışsa).
 */
import postgres from 'postgres';

const args = process.argv.slice(2);
const opt = { users: [], activeUsers: false, writeProbes: false, json: false, allowLive: false, url: process.env.DATABASE_URL ?? '' };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--url') opt.url = args[++i] ?? '';
  else if (a === '--user') opt.users.push(args[++i] ?? '');
  else if (a === '--active-users') opt.activeUsers = true;
  else if (a === '--write-probes') opt.writeProbes = true;
  else if (a === '--json') opt.json = true;
  else if (a === '--allow-live') opt.allowLive = true;
  else if (a === '-h' || a === '--help') { console.log(usage()); process.exit(0); }
  else { console.error(`bilinmeyen argüman: ${a}\n${usage()}`); process.exit(2); }
}

function usage() {
  return 'kullanım: node scripts/rls-harness.mjs --url <DATABASE_URL> (--user <uuid>...|--active-users) [--write-probes] [--json] [--allow-live]';
}

if (!opt.url) { console.error('DATABASE_URL / --url gerekli'); process.exit(2); }
if (!opt.activeUsers && opt.users.length === 0) { console.error('en az bir --user ya da --active-users gerekli'); process.exit(2); }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
for (const u of opt.users) if (!UUID_RE.test(u)) { console.error(`geçersiz uuid: ${u}`); process.exit(2); }

// Canlı DB koruması: localhost:5432 üzerindeki 'constantine'.
const parsed = new URL(opt.url.replace(/^postgres(ql)?:/, 'http:'));
const host = parsed.hostname || 'localhost';
const port = parsed.port || '5432';
const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
const looksLive = ['localhost', '127.0.0.1', '::1', ''].includes(host) && port === '5432' && dbName === 'constantine';
if (looksLive && opt.writeProbes) { console.error('canlı DB (localhost:5432/constantine) üzerinde --write-probes reddedildi'); process.exit(2); }
if (looksLive && !opt.allowLive) { console.error('canlı DB gibi görünüyor (localhost:5432/constantine); bir kopyaya karşı çalıştır ya da salt okuma için --allow-live ver'); process.exit(2); }

// Unix soketi: ...?host=/soket/dizini → postgres.js `path` seçeneği.
const sockDir = parsed.searchParams.get('host');
const connUrl = sockDir ? opt.url.replace(/[?&]host=[^&]*/, '') : opt.url;
const sql = postgres(connUrl, {
  max: 1, prepare: false, onnotice: () => {},
  ...(sockDir && sockDir.startsWith('/') ? { path: `${sockDir}/.s.PGSQL.${port}` } : {}),
});
const ROLLBACK = Symbol('rollback');

// İkinci koruma (2026-11-30 doğrulama bulgusu): adres ayrıştırma atlatılabilir ([::1], 0.0.0.0,
// sunucu IP'si). Bağlandıktan sonra kümenin kimliğine ve DB adına bakılır.
const LIVE_SYSTEM_ID = '7642740904576617368';
{
  const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
  const isLive = r.sid === LIVE_SYSTEM_ID && r.db === 'constantine';
  if (isLive && opt.writeProbes) { console.error('bağlanılan DB canlı constantine: --write-probes reddedildi'); await sql.end(); process.exit(2); }
  if (isLive && !opt.allowLive) { console.error('bağlanılan DB canlı constantine: salt okuma için --allow-live gerekir'); await sql.end(); process.exit(2); }
}

// Temsilî sorgular. `self` → $1 = kullanıcı id'si.
const READ_QUERIES = [
  // operasyon
  ['bookings', 'select count(*)::int as n from bookings'],
  ['bookings: kendi bekleyen talepleri', "select count(*)::int as n from bookings where requested_by = $1 and approval_status = 'pending'", true],
  ['bookings: gelecek 30 gün', "select count(*)::int as n from bookings where date between current_date and current_date + 30"],
  ['bookings_cross_calendar (0020: daraltılmış, invoker)', 'select count(*)::int as n from bookings_cross_calendar'],
  ["bookings_cross_calendar: misafir adı 'Dolu' dışı (0 olmalı)", "select count(*)::int as n from bookings_cross_calendar where guest_name is distinct from 'Dolu' or adult is not null"],
  ['v_boat_busy (0020; tek dolu tanımı)', 'select count(*)::int as n from v_boat_busy'],
  ['v_boat_busy: gelecek 30 gün', 'select count(*)::int as n from v_boat_busy where date between current_date and current_date + 30'],
  ['check_booking_conflicts (ilk tekne, bugün 12:00 2 sa; eleman sayısı)', "select jsonb_array_length(check_booking_conflicts((select id from boats order by name limit 1), current_date, '12:00', 2))::int as n"],
  ['expenses', 'select count(*)::int as n from expenses'],
  ['expenses: maaş/Personel/SGK', 'select count(*)::int as n from expenses where lower(btrim(category)) = any(public.app_salary_categories())'],
  ['expenses: kendi girdiği', 'select count(*)::int as n from expenses where created_by = $1', true],
  ['tasks', 'select count(*)::int as n from tasks'],
  ['tasks: bana atanan', 'select count(*)::int as n from tasks where assigned_to = $1', true],
  ['boat_assignments', 'select count(*)::int as n from boat_assignments'],
  ['booking_extras', 'select count(*)::int as n from booking_extras'],
  ['extras', 'select count(*)::int as n from extras'],
  ['stock_movements', 'select count(*)::int as n from stock_movements'],
  ['recurring_expense_templates', 'select count(*)::int as n from recurring_expense_templates'],
  ['recurring_task_templates', 'select count(*)::int as n from recurring_task_templates'],
  ['channel_settlements', 'select count(*)::int as n from channel_settlements'],
  ['maintenance_records', 'select count(*)::int as n from maintenance_records'],
  ['breakdowns', 'select count(*)::int as n from breakdowns'],
  ['boat_photos', 'select count(*)::int as n from boat_photos'],
  ['boat_pricing_rows', 'select count(*)::int as n from boat_pricing_rows'],
  ['boat_busy_slots', 'select count(*)::int as n from boat_busy_slots'],
  ['agency_requests', 'select count(*)::int as n from agency_requests'],
  ['notifications', 'select count(*)::int as n from notifications'],
  ['notifications: okunmamış (rozet)', 'select count(*)::int as n from notifications where user_id = $1 and read_at is null', true],
  ['activity_events', 'select count(*)::int as n from activity_events'],
  ['time_off', 'select count(*)::int as n from time_off'],
  ['boats', 'select count(*)::int as n from boats'],
  ['public_boats (view)', 'select count(*)::int as n from public_boats'],
  ['profiles', 'select count(*)::int as n from profiles'],
  ['profiles: kendi satırım', 'select count(*)::int as n from profiles where id = $1', true],
  ['v_people (view; ad rehberi)', 'select count(*)::int as n from v_people'],
  ['v_boats_public (0020; tekne rehberi)', 'select count(*)::int as n from v_boats_public'],
  ['v_boats_public: owner_id dolu (yalnız SA/partner)', 'select count(owner_id)::int as n from v_boats_public'],
  // global sözlükler / ayarlar
  ['channels', 'select count(*)::int as n from channels'],
  ['packages', 'select count(*)::int as n from packages'],
  ['products', 'select count(*)::int as n from products'],
  ['agencies', 'select count(*)::int as n from agencies'],
  ['agency_tokens', 'select count(*)::int as n from agency_tokens'],
  ['boat_owners', 'select count(*)::int as n from boat_owners'],
  ['app_config', 'select count(*)::int as n from app_config'],
  ["app_config: onesignal_* (sır)", "select count(*)::int as n from app_config where key like 'onesignal%'"],
  ['activity_weights', 'select count(*)::int as n from activity_weights'],
  ['badge_definitions', 'select count(*)::int as n from badge_definitions'],
  ['user_badges', 'select count(*)::int as n from user_badges'],
  ['user_active_minutes', 'select count(*)::int as n from user_active_minutes'],
  // satış
  ['leads', 'select count(*)::int as n from leads'],
  ['lead_scores', 'select count(*)::int as n from lead_scores'],
  ['deals', 'select count(*)::int as n from deals'],
  ['deal_stages', 'select count(*)::int as n from deal_stages'],
  ['campaigns', 'select count(*)::int as n from campaigns'],
  ['campaign_targets', 'select count(*)::int as n from campaign_targets'],
  ['campaign_warmup_state', 'select count(*)::int as n from campaign_warmup_state'],
  ['email_threads', 'select count(*)::int as n from email_threads'],
  ['email_messages', 'select count(*)::int as n from email_messages'],
  ['email_events', 'select count(*)::int as n from email_events'],
  ['email_templates', 'select count(*)::int as n from email_templates'],
  ['unsubscribes', 'select count(*)::int as n from unsubscribes'],
  ['iys_checks', 'select count(*)::int as n from iys_checks'],
  ['inbound_unmatched', 'select count(*)::int as n from inbound_unmatched'],
  ['free_email_domains', 'select count(*)::int as n from free_email_domains'],
  ['wp_templates', 'select count(*)::int as n from wp_templates'],
  ['sales_goals', 'select count(*)::int as n from sales_goals'],
  ['user_saved_filters', 'select count(*)::int as n from user_saved_filters'],
  ['v_hot_leads (view)', 'select count(*)::int as n from v_hot_leads'],
  ['v_pipeline_summary (view)', 'select count(*)::int as n from v_pipeline_summary'],
  ['v_campaign_metrics (view)', 'select count(*)::int as n from v_campaign_metrics'],
  ['v_warmup_overview (view)', 'select count(*)::int as n from v_warmup_overview'],
  // crm_rest'e kapalı olması gerekenler (beklenen: 42501)
  ['deleted_records (kapalı)', 'select count(*)::int as n from deleted_records'],
  ['system_email_credentials (kapalı)', 'select count(*)::int as n from system_email_credentials'],
  ['boat_google_credentials (kapalı)', 'select count(*)::int as n from boat_google_credentials'],
  ['partner_transactions (kapalı)', 'select count(*)::int as n from partner_transactions'],
  ['activity_user_totals (kapalı)', 'select count(*)::int as n from activity_user_totals'],
];

// 0020 RPC iç kontrolleri: bağlantı rolüyle (constantine_user; app_rpc_check crm_rest'e kapalı),
// kullanıcının claim'iyle. Sonuç 'izinli' ya da crm_rpc_* nedeni. Saf fonksiyon: yazma yok.
const RPC_CHECKS = [
  ['rpc heartbeat', "select coalesce(app_rpc_check('heartbeat', '{}'), 'izinli') as n"],
  ['rpc gen_agency_token', "select coalesce(app_rpc_check('gen_agency_token', '{}'), 'izinli') as n"],
  ['rpc send_collection_alerts', "select coalesce(app_rpc_check('send_collection_alerts', '{}'), 'izinli') as n"],
  ['rpc approve_booking (yaklaşan ilk rez.)', "select coalesce(app_rpc_check('approve_booking', jsonb_build_object('p_id', (select id from bookings where date >= current_date order by date, id limit 1))), 'izinli') as n"],
  ['rpc record_collection full +1 (yaklaşan ilk rez.)', "select coalesce(app_rpc_check('record_collection', (select jsonb_build_object('p_booking_id', id, 'p_mode', 'full', 'p_amount', total_price + 1) from bookings where date >= current_date order by date, id limit 1)), 'izinli') as n"],
];

async function runRpcChecks(tx) {
  const out = {};
  for (const [label, text] of RPC_CHECKS) {
    out[label] = await inSavepoint(tx, async (sp) => (await sp.unsafe(text, [], { prepare: false }))[0]?.n ?? null);
  }
  return out;
}

async function grantedTables() {
  return sql`
    select c.relname as t,
           (select array_agg(a.attname order by k.ord)
              from pg_index i
              cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
              join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
             where i.indrelid = c.oid and i.indisprimary) as pk
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and has_table_privilege('crm_rest', c.oid, 'UPDATE')
    order by 1`;
}

function q(id) { return '"' + String(id).replace(/"/g, '""') + '"'; }

async function runQueries(tx, uid, probes) {
  const out = {};
  for (const [label, text, self] of READ_QUERIES) {
    out[label] = await inSavepoint(tx, async (sp) => {
      const rows = await sp.unsafe(text, self ? [uid ?? '00000000-0000-0000-0000-000000000000'] : [], { prepare: false });
      return rows[0]?.n ?? 0;
    });
  }
  for (const p of probes) {
    const set = p.pk.map((c) => `${q(c)} = ${q(c)}`).join(', ');
    out[`UPDATE ${p.t}`] = await inSavepoint(tx, async (sp) => (await sp.unsafe(`update public.${q(p.t)} set ${set} returning 1`)).length);
    out[`DELETE ${p.t}`] = await inSavepoint(tx, async (sp) => (await sp.unsafe(`delete from public.${q(p.t)} returning 1`)).length);
  }
  return out;
}

/** fn'i savepoint içinde çalıştırır ve HER ZAMAN geri alır. Sonuç: sayı ya da 'ERR:<sqlstate>'. */
async function inSavepoint(tx, fn) {
  let value; let err;
  try {
    await tx.savepoint(async (sp) => {
      try { value = await fn(sp); } catch (e) { err = e; }
      throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) err = err ?? e;
  }
  return err ? `ERR:${err.code ?? 'x'}` : value;
}

async function inRolledBackTx(mode, fn) {
  let result;
  try {
    await sql.begin(mode, async (tx) => {
      result = await fn(tx);
      throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return result;
}

async function main() {
  const txMode = opt.writeProbes ? 'read write' : 'read only';
  const [{ who, db, has_role }] = await sql`
    select current_user as who, current_database() as db,
           exists (select 1 from pg_roles where rolname = 'crm_rest') as has_role`;
  if (!has_role) { console.error(`'${db}' veritabanında crm_rest rolü yok — önce 0019 uygulanmalı`); process.exit(2); }

  let users;
  if (opt.activeUsers) {
    users = await sql`select id, coalesce(full_name, '') as name, role::text as role, active from profiles where active order by role, full_name`;
  } else {
    users = await sql`select id, coalesce(full_name, '') as name, role::text as role, active from profiles where id = any(${opt.users}::uuid[])`;
    const found = new Set(users.map((u) => u.id));
    for (const u of opt.users) if (!found.has(u)) users.push({ id: u, name: '(profil yok)', role: '-', active: false });
  }
  const assignments = await sql`
    select ba.user_id, b.name as boat, ba.role::text as role
    from boat_assignments ba join boats b on b.id = ba.boat_id
    where ba.user_id = any(${users.map((u) => u.id)}::uuid[]) order by b.name`;

  const probes = opt.writeProbes ? (await grantedTables()).filter((t) => t.pk && t.pk.length) : [];

  // Sahip (bağlantı rolü, BYPASSRLS) taban çizgisi
  const owner = await inRolledBackTx(txMode, (tx) => runQueries(tx, null, probes));
  for (const [label] of RPC_CHECKS) owner[label] = '-';

  const results = [];
  for (const u of users) {
    const r = await inRolledBackTx(txMode, async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${u.id}, true),
                      set_config('request.jwt.claim.role', ${u.role}, true)`;
      const rpcChecks = await runRpcChecks(tx);   // rol değişmeden (RPC yolu constantine_user)
      await tx.unsafe('set local role crm_rest');
      await tx`select set_config('cy.rls', 'enforce', true)`;
      return { ...(await runQueries(tx, u.id, probes)), ...rpcChecks };
    });
    results.push({ user: u, boats: assignments.filter((a) => a.user_id === u.id).map((a) => `${a.boat}:${a.role}`), counts: r });
  }

  if (opt.json) {
    console.log(JSON.stringify({ db, connected_as: who, mode: txMode, owner, users: results }, null, 2));
    return;
  }

  console.log(`DB: ${db} (bağlantı rolü: ${who}, ${txMode}, her şey ROLLBACK)`);
  results.forEach((r, i) => {
    console.log(`  u${i + 1} = ${r.user.name || r.user.id} [${r.user.role}${r.user.active ? '' : ', PASİF'}] ${r.boats.join(', ') || '(atama yok)'}  ${r.user.id}`);
  });
  const labels = Object.keys(owner);
  const head = ['sorgu', 'owner', ...results.map((_, i) => `u${i + 1}`)];
  const rows = labels.map((l) => [l, String(owner[l]), ...results.map((r) => String(r.counts[l]))]);
  const widths = head.map((h, ci) => Math.max(h.length, ...rows.map((row) => row[ci].length)));
  const fmt = (row) => row.map((c, ci) => (ci === 0 ? c.padEnd(widths[ci]) : c.padStart(widths[ci]))).join('  ');
  console.log('\n' + fmt(head));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(fmt(row));
  console.log('\nERR:42501 = yetki yok (grant yok ya da WITH CHECK ihlali). Satır içeriği basılmaz.');
}

main()
  .catch((e) => { console.error('[rls-harness]', e.message); process.exitCode = 1; })
  .finally(() => sql.end({ timeout: 5 }));
