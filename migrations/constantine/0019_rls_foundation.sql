-- 0019 — Sunucu yetkisi altyapısı: crm_rest rolü, yardımcılar, RLS policy'leri, sütun guard'ları
--        (30 Kas 2026; sürüm 2: inceleme bulguları + Mert'in Q1–Q4 kararları, 1 Ara 2026)
--
-- Dayanak: /root/crystall-erp-uyarlama/yetki/HEDEF-MATRIS-v2.md (D1–D13, Q1–Q4, P1–P5),
--          MERT-KARARLARI.md, enforcement-options.md (§3 InitPlan deseni, §4 tetikleyiciler), critic.md.
--
-- NE YAPAR
--   1. NOLOGIN, NOBYPASSRLS, NOINHERIT `crm_rest` rolü; constantine_user'a SET üyeliği (INHERIT yok).
--   2. `app_*` yardımcıları (STABLE SECURITY DEFINER, sahibi constantine_user, search_path sabit,
--      EXECUTE yalnız crm_rest) + karar anahtarı `app_rls_switch(key)` (Q1–Q4, Mert 30 Kas kararları).
--   3. RLS'i kapalı 7 tabloda ENABLE ROW LEVEL SECURITY (deleted_records hariç, o API kapısında kalır).
--   4. Matristeki satır kuralları: her policy `TO crm_rest`, InitPlan biçiminde
--      `(select app_is_admin()) or boat_id = any ((select app_boat_ids())::uuid[])`.
--      (`::uuid[]` şart: `any ((select f()))` alt sorgu biçimi sanılır → "uuid = uuid[]" hatası.)
--   5. Sütun guard tetikleri (P5): bookings, expenses, tasks, boat_assignments, breakdowns,
--      notifications, profiles. Fonksiyonlar SECURITY INVOKER ve ilk satırda
--      `if current_user <> 'crm_rest' then return` → constantine_user (canlı API, cron, worker'lar) ve
--      DEFINER RPC'lerin içi (current_user = sahip) için no-op; kural mantığı DEFINER app_* yardımcılarında.
--      Sürüm işareti `app_guard_version()`; API (rls.ts) bu tabloları guard sürümü yoksa enforce etmez.
--   6. Tablo grant'leri: 50 tabloya SELECT/INSERT/UPDATE/DELETE (satırı policy belirler; DELETE
--      policy'si her yerde yalnız SA, tek istisna boat_assignments/D7). Sır/log tabloları (8 tablo)
--      ve activity_user_totals hiç grant almaz. Sequence grant'i yok. ALTER DEFAULT PRIVILEGES YOK.
--   7. Satış view'ları (v_*) security_invoker=true. Yeni `v_people` (invoker view, satırlarını DEFINER
--      `app_people()` verir: id, full_name, role, active). bookings_cross_calendar crm_rest'e KAPALI
--      (DEFINER view, tam misafir sütunları; daraltılmış sürüm F1 ile gelene kadar). public_boats açık.
--   8. crm_rest altında kırılacak 3 INVOKER tetik fonksiyonu SECURITY DEFINER olur
--      (guard_profile_privileges, init_warmup_for_campaign, fn_schedule_first_followup); gövdeleri DEĞİŞMEZ.
--   9. Mevcut 8 PUBLIC policy (sales_goals, user_saved_filters) `TO authenticated`'a alınır.
--
-- KARAR ANAHTARLARI (app_rls_switch) — DEĞİŞİKLİK KURALI
--   Değerler Mert'in 30 Kas kararlarıdır (MERT-KARARLARI.md). Bir anahtar YALNIZ YENİ BİR MIGRATION
--   ile değişir (0020_… içinde `create or replace function public.app_rls_switch`); canlı DB'de elle
--   CREATE OR REPLACE yapılmaz, bu dosya da sonradan düzenlenip yeniden çalıştırılmaz. Değişen anahtarın
--   dalgası shadow'da tekrar edilir (HEDEF-MATRIS-v2 §11).
--
-- CANLI DAVRANIŞI NEDEN DEĞİŞTİRMEZ (doğrulama: gerekçe)
--   * API, cron ve worker'ların tamamı `constantine_user` ile bağlanıyor: rolbypassrls = t ve
--     tüm tabloların sahibi. BYPASSRLS taşıyan rol için hiçbir policy değerlendirilmez.
--   * crm_rest'i bugün hiçbir oturum kullanmıyor; ona verilen grant/policy'ler yalnız
--     `SET LOCAL ROLE crm_rest` yapan isteklerde (RLS_MODE=shadow|enforce) etkili olur.
--   * Yeni guard tetikleri constantine_user altında ilk satırda döner (current_user kontrolü);
--     satıra dokunmazlar. Maliyet: satır başına bir karşılaştırma.
--   * constantine_user dışında hiçbir rolün public tablolarında grant'i yok, yani RLS'i yeni açılan
--     7 tablo başka kimseyi etkilemez. FK (RI) denetimleri tablo sahibi olarak ve RLS'siz çalışır.
--   * Tetik fonksiyonları DEFINER olunca sahibi (constantine_user) olarak çalışır; bugün de onları
--     tetikleyen tek rol constantine_user → current_user aynı. search_path: 'public, pg_temp'.
--   * v_* view'larında security_invoker: sorgulayan constantine_user = sahip; izinler ve satırlar aynı.
--   * Veri değişmez: INSERT/UPDATE/DELETE yok.
--
-- UYGULAMA (süper kullanıcı gerekir: CREATE ROLE + üyelik; nesneler constantine_user sahipliğinde kalır)
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0019_rls_foundation.sql
-- İki kez çalıştırılabilir (idempotent). lock_timeout 3 sn: kilit alınamazsa durur, tekrar denenir.
-- Geri alma: 0019_rls_foundation.down.sql. api-vayo'nun DB'sine (vayo) UYGULANMAZ.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';

-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Rol (süper kullanıcı olarak)
-- ─────────────────────────────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'crm_rest') then
    create role crm_rest nologin noinherit nobypassrls nosuperuser nocreatedb nocreaterole;
  else
    alter role crm_rest nologin noinherit nobypassrls nosuperuser nocreatedb nocreaterole;
  end if;
end $$;

comment on role crm_rest is
  'Constantine CRM REST istekleri için RLS rolü (0019). Yalnız SET LOCAL ROLE ile; RLS_MODE=shadow|enforce.';

-- SET hakkı var, miras yok: constantine_user crm_rest'in izinlerini kendiliğinden almaz.
grant crm_rest to constantine_user with inherit false, set true;

-- Bundan sonrası tablo/fonksiyon sahibi olarak: yeni fonksiyonların sahibi constantine_user olsun.
set local role constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Yardımcılar (policy'lerin dili). Hepsi STABLE SECURITY DEFINER, search_path sabit.
--    Policy içinde HER ZAMAN `(select f())` sarmalıyla çağrılır (InitPlan; sorgu başına bir kez).
--    Satır değeri alan yardımcılar (app_boat_role, app_can_access_boat, app_task_assignee_ok,
--    app_assignable_user, app_booking_collection_only) okuma policy'lerinde kullanılmaz.
-- ─────────────────────────────────────────────────────────────────────────────

create or replace function public.app_uid() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

-- Aktif ve bilinen rollü kullanıcının profiles.role'ü; pasif / member / bilinmeyen → NULL (D4).
create or replace function public.app_role() returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select p.role::text
  from public.profiles p
  where p.id = public.app_uid()
    and p.active is true
    and p.role::text in ('super_admin', 'partner', 'accountant', 'captain', 'crew')
$$;

-- "kendi satırı" dalları için: yalnız aktif ve bilinen rollü kullanıcının kimliği (D4).
create or replace function public.app_active_uid() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select case when public.app_role() is not null then public.app_uid() end
$$;

create or replace function public.app_is_admin() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(public.app_role() = 'super_admin', false)
$$;

-- Satış uygulaması = SA + partner (D3, D12). profiles.role'e bakar.
create or replace function public.app_is_sales() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(public.app_role() in ('super_admin', 'partner'), false)
$$;

-- Atandığım tekneler (her atama rolü). Pasif/bilinmeyen rolde boş dizi.
create or replace function public.app_boat_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with me as (select public.app_uid() as uid, public.app_role() as role)
  select coalesce(array_agg(distinct ba.boat_id), '{}'::uuid[])
  from me join public.boat_assignments ba on ba.user_id = me.uid
  where me.role is not null
$$;

-- Atandığım tekneler, yalnız verilen atama rolleriyle (D2: her satır o teknedeki rolle).
create or replace function public.app_boat_ids_with(p_roles public.boat_role[]) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  with me as (select public.app_uid() as uid, public.app_role() as role)
  select coalesce(array_agg(distinct ba.boat_id), '{}'::uuid[])
  from me join public.boat_assignments ba on ba.user_id = me.uid
  where me.role is not null and ba.role = any(p_roles)
$$;

-- Bu teknedeki atama rolüm (yoksa / pasifsem NULL). Satır başına çalışır: policy'de kullanma.
create or replace function public.app_boat_role(p_boat_id uuid) returns public.boat_role
language sql stable security definer set search_path = public, pg_temp as $$
  select ba.role
  from public.boat_assignments ba
  where ba.user_id = public.app_uid() and ba.boat_id = p_boat_id
    and public.app_role() is not null
$$;

create or replace function public.app_can_access_boat(p_boat_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.app_is_admin() or coalesce(p_boat_id = any(public.app_boat_ids()), false)
$$;

-- Verilen rollerle atandığım teknelerdeki PERSONEL (bulgu 1): o teknedeki ataması captain/crew,
-- profiles.role captain/crew ve aktif olanlar; ben hariç. partner/accountant/SA profilleri ASLA girmez.
-- app_peer_user_ids('{partner}') = yönettiğim personel (D7); '{partner,accountant}' = time_off kapsamı.
create or replace function public.app_peer_user_ids(p_roles public.boat_role[]) returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(distinct ba.user_id), '{}'::uuid[])
  from public.boat_assignments ba
  join public.profiles p on p.id = ba.user_id
  where ba.boat_id = any(public.app_boat_ids_with(p_roles))
    and ba.role in ('captain', 'crew')
    and p.role in ('captain', 'crew')
    and p.active is true
    and ba.user_id is distinct from public.app_uid()
$$;

create or replace function public.app_managed_user_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select public.app_peer_user_ids('{partner}'::public.boat_role[])
$$;

-- Partner'ın teknesine atayabileceği kişi (bulgu 2; satır başına, yalnız yazma kontrolü):
-- aktif, profiles.role captain/crew ve partner olmadığım bir teknede ataması YOK
-- (başka teknenin personelini çekmek SA işi).
create or replace function public.app_assignable_user(p_user uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.profiles p
                 where p.id = p_user and p.active is true and p.role in ('captain', 'crew'))
     and not exists (select 1 from public.boat_assignments ba
                     where ba.user_id = p_user
                       and not (ba.boat_id = any(public.app_boat_ids_with('{partner}'::public.boat_role[]))))
$$;

-- Maaş/Personel gideri kategorileri (D11, bulgu 8). Karşılaştırma lower(btrim(category)) ile.
create or replace function public.app_salary_categories() returns text[]
language sql stable security definer set search_path = public, pg_temp as $$
  select array['salary', 'personel', 'maaş', 'maas', 'sgk']::text[]
$$;

-- activity_events'te "satış olayı" (D12; bulgu 6). Kaynak: frontend sales/lib/activityLog.ts
-- SalesEventType birliğinin tamamı + warmup/abTest + sunucu/cron satış olayları. Ayrıca 'email_%'
-- önekli her tip policy'de satış sayılır. Operasyon tipleri (booking_*, task_*, expense_*, login,
-- admin_*, payment_*, manifest_*, extra_*, maintenance_*, engine_*) listede YOK.
create or replace function public.app_sales_event_types() returns text[]
language sql stable security definer set search_path = public, pg_temp as $$
  select array[
    -- activityLog.ts SalesEventType
    'lead_added', 'lead_status_changed', 'lead_opted_out', 'lead_converted_to_channel',
    'bulk_import_run', 'iys_check_performed', 'wp_template_submitted',
    'email_sent', 'email_opened', 'email_clicked', 'email_replied', 'email_bounced', 'email_send_failed',
    'deal_created', 'deal_stage_changed', 'deal_won', 'deal_lost', 'reply_classified',
    'campaign_created', 'campaign_started', 'campaign_completed',
    'manual_call', 'manual_meeting', 'manual_note', 'lead_merged', 'bulk_action_run',
    -- warmup.ts / abTest.ts
    'warmup_advanced', 'warmup_paused', 'warmup_resumed', 'ab_test_resolved',
    -- sunucu / cron (veri: activity_events)
    'lead_unsubscribed', 'deal_auto_created', 'score_changed',
    'sales_digest_sent', 'sales_weekly_digest_sent'
  ]::text[]
$$;

-- ── Karar anahtarları (Mert, 30 Kas 2026; MERT-KARARLARI.md). ──
-- DEĞİŞİKLİK YALNIZ YENİ MIGRATION İLE (bu dosyanın başlığına bakın).
create or replace function public.app_rls_switch(p_key text) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case p_key
    when 'q1_staff_expense_scope'   then 'own'              -- Q1: kaptan/tayfa yalnız kendi girdiği gider
    when 'q2_captain_booking_write' then 'full'             -- Q2: kaptan kendi teknesinde açar + fiyat dahil düzenler
    when 'q2_crew_booking_write'    then 'collection_only'  -- Q2: tayfa yalnız tahsilat
    when 'q3_partner_agency_scope'  then 'global'           -- Q3: acente masası = SA + tüm partner'lar
    when 'q4_task_assignee_scope'   then 'any'              -- Q4: şablon veride düzeltildi; kural değişmedi
  end
$$;

-- Q2: kendi teknesinde doğrudan (talep olmadan) rezervasyon açabildiğim tekneler.
create or replace function public.app_booking_insert_boat_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select public.app_boat_ids_with(
    array['partner', 'accountant']::public.boat_role[]
    || case when public.app_rls_switch('q2_captain_booking_write') = 'full'
            then array['captain']::public.boat_role[] else '{}'::public.boat_role[] end
    || case when public.app_rls_switch('q2_crew_booking_write') = 'full'
            then array['crew']::public.boat_role[] else '{}'::public.boat_role[] end)
$$;

-- Q2: başka teknede talep (pending) açabilir miyim? profiles.role'ü collection_only olan rol açamaz.
create or replace function public.app_booking_request_ok() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select case public.app_role()
    when 'crew'    then public.app_rls_switch('q2_crew_booking_write') = 'full'
    when 'captain' then public.app_rls_switch('q2_captain_booking_write') = 'full'
    else public.app_role() is not null
  end
$$;

-- Q2: bu teknede yalnız tahsilat sütunlarını mı değiştirebilirim? (satır başına; guard için)
create or replace function public.app_booking_collection_only(p_boat_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(case public.app_boat_role(p_boat_id)
    when 'crew'    then public.app_rls_switch('q2_crew_booking_write') = 'collection_only'
    when 'captain' then public.app_rls_switch('q2_captain_booking_write') = 'collection_only'
    else false
  end, false)
$$;

-- Q1: captain/crew'un maaş dışı giderlerini gördüğü tekneler ('own' → hiçbiri; yalnız kendi girdiği).
create or replace function public.app_expense_staff_boat_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select case when public.app_rls_switch('q1_staff_expense_scope') = 'boat'
              then public.app_boat_ids_with('{captain,crew}'::public.boat_role[])
              else '{}'::uuid[] end
$$;

-- Q3 'own_boats' için: partner olduğum teknelerin sahipleri.
create or replace function public.app_partner_owner_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(distinct b.owner_id) filter (where b.owner_id is not null), '{}'::uuid[])
  from public.boats b
  where b.id = any(public.app_boat_ids_with('{partner}'::public.boat_role[]))
$$;

-- Q4: görev atananı kuralı (yalnız yazma kontrolü; satır başına). 'any' → her zaman true.
create or replace function public.app_task_assignee_ok(p_boat_id uuid, p_assignee uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select case
    when public.app_rls_switch('q4_task_assignee_scope') = 'any' then true
    when p_assignee is null then true
    else exists (select 1 from public.boat_assignments ba
                 join public.profiles p on p.id = ba.user_id and p.active is true
                 where ba.boat_id = p_boat_id and ba.user_id = p_assignee)
      or exists (select 1 from public.profiles p
                 where p.id = p_assignee and p.active is true and p.role = 'super_admin')
  end
$$;

-- Kişi rehberi (bulgu 1, F3): herkesin adı/rolü/aktifliği; email, settlement_* YOK.
-- Satırları yalnız aktif ve bilinen rollü kullanıcı görür. Frontend ad/etiket için `v_people` okur.
create or replace function public.app_people()
returns table (id uuid, full_name text, role text, active boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  select p.id, p.full_name, p.role::text, p.active
  from public.profiles p
  where public.app_role() is not null
$$;

-- Guard'lar için: iki satır görüntüsü arasında değişen sütunlar (p_allowed hariç). Saf fonksiyon.
create or replace function public.app_changed_columns(p_old jsonb, p_new jsonb, p_allowed text[])
returns text[]
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(array_agg(n.key order by n.key), '{}'::text[])
  from jsonb_each(p_new) n
  where n.value is distinct from (p_old -> n.key)
    and not (n.key = any(p_allowed))
$$;

-- Guard sürümü (rls.ts: bookings/expenses/tasks/… bu sürüm yoksa enforce edilmez, shadow'da kalır).
create or replace function public.app_guard_version() returns integer
language sql immutable set search_path = public, pg_temp as $$
  select 1
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'app_uid()', 'app_role()', 'app_active_uid()', 'app_is_admin()', 'app_is_sales()',
    'app_boat_ids()', 'app_boat_ids_with(public.boat_role[])', 'app_boat_role(uuid)',
    'app_can_access_boat(uuid)', 'app_peer_user_ids(public.boat_role[])', 'app_managed_user_ids()',
    'app_assignable_user(uuid)', 'app_salary_categories()', 'app_sales_event_types()',
    'app_rls_switch(text)', 'app_booking_insert_boat_ids()', 'app_booking_request_ok()',
    'app_booking_collection_only(uuid)', 'app_expense_staff_boat_ids()', 'app_partner_owner_ids()',
    'app_task_assignee_ok(uuid, uuid)', 'app_people()', 'app_changed_columns(jsonb, jsonb, text[])'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to crm_rest', f);
  end loop;
  -- Sürüm işaretini API constantine_user (sahip) olarak okur; crm_rest'e gerekmez.
  execute 'revoke all on function public.app_guard_version() from public';
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. RLS'i kapalı tablolar: grant'ten ÖNCE aç (P2). deleted_records kapıda kalır.
-- ─────────────────────────────────────────────────────────────────────────────
alter table public.boat_busy_slots         enable row level security;
alter table public.boat_pricing_rows       enable row level security;
alter table public.boat_owners             enable row level security;
alter table public.boat_onboarding_invites enable row level security;
alter table public.partner_transactions    enable row level security;
alter table public.inbound_unmatched       enable row level security;
alter table public.free_email_domains      enable row level security;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. INVOKER tetik fonksiyonları → DEFINER (gövde aynı). crm_rest altında:
--    guard_profile_privileges: auth şemasında USAGE yok → "permission denied for schema auth" (R9)
--    init_warmup_for_campaign: campaign_warmup_state INSERT'i crm_rest yetkisiyle düşerdi (R10)
--    fn_schedule_first_followup: campaigns'i RLS altında okuyup takibi SESSİZCE atlardı (R10)
--    guard_profile_privileges'in constantine_user davranışı aynen korunur (bulgu 1).
-- ─────────────────────────────────────────────────────────────────────────────
alter function public.guard_profile_privileges()   security definer set search_path = public, pg_temp;
alter function public.init_warmup_for_campaign()   security definer set search_path = public, pg_temp;
alter function public.fn_schedule_first_followup() security definer set search_path = public, pg_temp;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. Sütun guard tetikleri (P5; bulgu 1 ve 4).
--    SECURITY INVOKER bilinçli: tetik içinde current_user = isteği yapan rol. crm_rest değilse
--    (constantine_user, postgres, ya da crm_rest'in çağırdığı DEFINER RPC'nin içi) hiçbir şey yapmaz.
--    DEFINER olsaydı current_user her zaman sahip olurdu ve crm_rest ayırt edilemezdi.
--    SA (app_is_admin) için de no-op. Red: SQLSTATE 42501 + CONSTRAINT 'crm_guard_<tablo>_<kural>'
--    (+ COLUMN) → API logu yalnız bu adları taşır (rls.ts sanitizeError), mesaj metnini değil.
-- ─────────────────────────────────────────────────────────────────────────────

-- bookings: onay sütunları yalnız teknenin partner'ı; Q2 tahsilat-yalnız rolü yalnız tahsilat
-- sütunlarını (+ status → completed) değiştirir; created_by/requested_by değişmez; talep satırının
-- teknesi değişmez; created_by INSERT'te ben'e zorlanır (partner boş bırakırsa ben).
create or replace function public.crm_guard_bookings() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  me uuid;
  r_old public.boat_role;
  r_new public.boat_role;
  bad text[];
  collection_cols constant text[] := array[
    'payment_status', 'payment_method', 'payment_date', 'deposit_amount', 'deposit_method',
    'deposit_date', 'remaining_due_date', 'remaining_method', 'remaining_collector',
    'payment_collector_id', 'deposit_collector_id', 'collection_skipped_at', 'collection_skipped_by',
    'collection_skip_reason', 'collection_skip_note', 'status'];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  me := public.app_active_uid();
  r_new := public.app_boat_role(new.boat_id);

  if tg_op = 'INSERT' then
    if r_new is distinct from 'partner' or new.created_by is null then
      new.created_by := me;
    end if;
    if r_new is distinct from 'partner'
       and (new.approved_by is not null or new.approved_at is not null
            or new.rejection_reason is not null or new.approval_status = 'rejected') then
      raise exception 'Yetki yok: onay alanları' using errcode = '42501',
        constraint = 'crm_guard_bookings_approval';
    end if;
    return new;
  end if;

  r_old := public.app_boat_role(old.boat_id);
  if new.created_by is distinct from old.created_by or new.requested_by is distinct from old.requested_by then
    raise exception 'Yetki yok: oluşturan/talep eden değişmez' using errcode = '42501',
      constraint = 'crm_guard_bookings_owner';
  end if;
  if (new.approval_status, new.approved_by, new.approved_at, new.rejection_reason)
     is distinct from (old.approval_status, old.approved_by, old.approved_at, old.rejection_reason)
     and (r_old is distinct from 'partner' or r_new is distinct from 'partner') then
    raise exception 'Yetki yok: onay alanları' using errcode = '42501',
      constraint = 'crm_guard_bookings_approval';
  end if;
  if r_old is null and new.boat_id is distinct from old.boat_id then
    raise exception 'Yetki yok: talebin teknesi değişmez' using errcode = '42501',
      constraint = 'crm_guard_bookings_request_boat', column = 'boat_id';
  end if;
  if public.app_booking_collection_only(old.boat_id) then
    bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), collection_cols);
    if cardinality(bad) > 0 then
      raise exception 'Yetki yok: yalnız tahsilat alanları' using errcode = '42501',
        constraint = 'crm_guard_bookings_q2_columns', column = bad[1];
    end if;
    if new.status is distinct from old.status and new.status <> 'completed' then
      raise exception 'Yetki yok: durum yalnız tamamlandı' using errcode = '42501',
        constraint = 'crm_guard_bookings_q2_status', column = 'status';
    end if;
  end if;
  return new;
end $$;

-- expenses: onay sütunları (status, approved_by, approved_at) yalnız teknenin partner'ı;
-- created_by değişmez, INSERT'te partner dışı için ben'e zorlanır.
create or replace function public.crm_guard_expenses() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  r_old public.boat_role;
  r_new public.boat_role;
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  r_new := public.app_boat_role(new.boat_id);
  if tg_op = 'INSERT' then
    if r_new is distinct from 'partner' or new.created_by is null then
      new.created_by := public.app_active_uid();
    end if;
    if r_new is distinct from 'partner' and (new.approved_by is not null or new.approved_at is not null) then
      raise exception 'Yetki yok: onay alanları' using errcode = '42501',
        constraint = 'crm_guard_expenses_approval';
    end if;
    return new;
  end if;
  r_old := public.app_boat_role(old.boat_id);
  if new.created_by is distinct from old.created_by then
    raise exception 'Yetki yok: oluşturan değişmez' using errcode = '42501',
      constraint = 'crm_guard_expenses_owner', column = 'created_by';
  end if;
  if (new.status, new.approved_by, new.approved_at) is distinct from (old.status, old.approved_by, old.approved_at)
     and (r_old is distinct from 'partner' or r_new is distinct from 'partner') then
    raise exception 'Yetki yok: onay alanları' using errcode = '42501',
      constraint = 'crm_guard_expenses_approval';
  end if;
  return new;
end $$;

-- tasks: boat_id yalnız kendi teknelerim arasında taşınır (yabancı teknede bana atanmış görev
-- taşınamaz); created_by değişmez, INSERT'te ben'e zorlanır (boşsa).
create or replace function public.crm_guard_tasks() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  mine uuid[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, public.app_active_uid());
    return new;
  end if;
  if new.created_by is distinct from old.created_by then
    raise exception 'Yetki yok: oluşturan değişmez' using errcode = '42501',
      constraint = 'crm_guard_tasks_owner', column = 'created_by';
  end if;
  if new.boat_id is distinct from old.boat_id then
    mine := public.app_boat_ids();
    if not (old.boat_id = any(mine) and new.boat_id = any(mine)) then
      raise exception 'Yetki yok: görev kendi teknelerin dışına taşınamaz' using errcode = '42501',
        constraint = 'crm_guard_tasks_boat', column = 'boat_id';
    end if;
  end if;
  return new;
end $$;

-- boat_assignments: user_id ve boat_id değişmez (D7: rol değişir, kişi/tekne değişmez).
create or replace function public.crm_guard_boat_assignments() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  if new.user_id is distinct from old.user_id or new.boat_id is distinct from old.boat_id then
    raise exception 'Yetki yok: atamanın kişisi/teknesi değişmez' using errcode = '42501',
      constraint = 'crm_guard_boat_assignments_key';
  end if;
  return new;
end $$;

-- breakdowns: partner dışı (captain/crew) yalnız photo_paths değiştirir; INSERT'te reported_by
-- partner dışı için ben'e zorlanır (policy ayrıca reported_by = ben ister).
create or replace function public.crm_guard_breakdowns() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  if tg_op = 'INSERT' then
    if public.app_boat_role(new.boat_id) is distinct from 'partner' then
      new.reported_by := public.app_active_uid();
    end if;
    return new;
  end if;
  if public.app_boat_role(old.boat_id) is distinct from 'partner' then
    bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), array['photo_paths']);
    if cardinality(bad) > 0 then
      raise exception 'Yetki yok: yalnız fotoğraf eklenir' using errcode = '42501',
        constraint = 'crm_guard_breakdowns_columns', column = bad[1];
    end if;
  end if;
  return new;
end $$;

-- notifications: sahibi yalnız read_at'i değiştirir.
create or replace function public.crm_guard_notifications() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), array['read_at']);
  if cardinality(bad) > 0 then
    raise exception 'Yetki yok: bildirimde yalnız okundu bilgisi' using errcode = '42501',
      constraint = 'crm_guard_notifications_columns', column = bad[1];
  end if;
  return new;
end $$;

-- profiles (bulgu 1): kendi satırı → full_name, daily_digest_enabled; yönettiğim personel →
-- full_name, active, role (yalnız crew ↔ captain). email, settlement_*, created_at, id değişmez.
-- guard_profile_privileges (DEFINER) ayrıca çalışmaya devam eder (constantine_user semantiği).
create or replace function public.crm_guard_profiles() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  me uuid;
  allowed text[];
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  me := public.app_active_uid();
  if me is not null and old.id = me then
    allowed := array['full_name', 'daily_digest_enabled'];
  elsif old.id = any(public.app_managed_user_ids()) then
    allowed := array['full_name', 'active', 'role'];
    if new.role is distinct from old.role
       and not (old.role in ('captain', 'crew') and new.role in ('captain', 'crew')) then
      raise exception 'Yetki yok: yalnız kaptan ↔ tayfa' using errcode = '42501',
        constraint = 'crm_guard_profiles_role', column = 'role';
    end if;
  else
    raise exception 'Yetki yok: profil' using errcode = '42501',
      constraint = 'crm_guard_profiles_scope';
  end if;
  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), allowed);
  if cardinality(bad) > 0 then
    raise exception 'Yetki yok: profil alanı' using errcode = '42501',
      constraint = 'crm_guard_profiles_columns', column = bad[1];
  end if;
  return new;
end $$;

do $$
declare f text;
begin
  foreach f in array array['crm_guard_bookings()', 'crm_guard_expenses()', 'crm_guard_tasks()',
    'crm_guard_boat_assignments()', 'crm_guard_breakdowns()', 'crm_guard_notifications()',
    'crm_guard_profiles()'] loop
    execute format('revoke all on function public.%s from public', f);
  end loop;
end $$;

drop trigger if exists crm_guard_rls on public.bookings;
create trigger crm_guard_rls before insert or update on public.bookings
  for each row execute function public.crm_guard_bookings();
drop trigger if exists crm_guard_rls on public.expenses;
create trigger crm_guard_rls before insert or update on public.expenses
  for each row execute function public.crm_guard_expenses();
drop trigger if exists crm_guard_rls on public.tasks;
create trigger crm_guard_rls before insert or update on public.tasks
  for each row execute function public.crm_guard_tasks();
drop trigger if exists crm_guard_rls on public.boat_assignments;
create trigger crm_guard_rls before update on public.boat_assignments
  for each row execute function public.crm_guard_boat_assignments();
drop trigger if exists crm_guard_rls on public.breakdowns;
create trigger crm_guard_rls before insert or update on public.breakdowns
  for each row execute function public.crm_guard_breakdowns();
drop trigger if exists crm_guard_rls on public.notifications;
create trigger crm_guard_rls before update on public.notifications
  for each row execute function public.crm_guard_notifications();
drop trigger if exists crm_guard_rls on public.profiles;
create trigger crm_guard_rls before update on public.profiles
  for each row execute function public.crm_guard_profiles();

-- ─────────────────────────────────────────────────────────────────────────────
-- 6. Mevcut PUBLIC policy'ler crm_rest'e uygulanmasın (auth.uid() + INVOKER profiles alt sorgusu).
-- ─────────────────────────────────────────────────────────────────────────────
alter policy goals_read   on public.sales_goals to authenticated;
alter policy goals_insert on public.sales_goals to authenticated;
alter policy goals_update on public.sales_goals to authenticated;
alter policy goals_delete on public.sales_goals to authenticated;
alter policy user_saved_filters_select on public.user_saved_filters to authenticated;
alter policy user_saved_filters_insert on public.user_saved_filters to authenticated;
alter policy user_saved_filters_update on public.user_saved_filters to authenticated;
alter policy user_saved_filters_delete on public.user_saved_filters to authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7. Policy'ler (hepsi TO crm_rest, adları crm_<tablo>_<sel|ins|upd|del>).
--    Sütun kuralları §5'teki guard tetiklerinde.
-- ─────────────────────────────────────────────────────────────────────────────

-- Önce eski crm_ policy'lerini kaldır (idempotent yeniden kurulum).
do $$
declare r record;
begin
  for r in select tablename, policyname from pg_policies
           where schemaname = 'public' and policyname like 'crm\_%' and roles = '{crm_rest}'
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- ── 7.1 bookings (§3.1; Q2) ──
create policy crm_bookings_sel on public.bookings for select to crm_rest using (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids())::uuid[])
  or (requested_by = (select public.app_active_uid()) and approval_status = 'pending'));
-- I: kendi teknesinde doğrudan (Q2: tayfa hariç); başka teknede yalnız kendi bekleyen talebi
-- (Q2: profiles.role'ü tayfa olan talep de açamaz).
create policy crm_bookings_ins on public.bookings for insert to crm_rest with check (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_booking_insert_boat_ids())::uuid[])
  or (approval_status = 'pending'
      and requested_by = (select public.app_active_uid())
      and created_by = (select public.app_active_uid())
      and (select public.app_booking_request_ok())));
-- U: satır = tekne erişimi ya da kendi bekleyen talebi; sütunlar crm_guard_bookings'te.
create policy crm_bookings_upd on public.bookings for update to crm_rest
  using (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids())::uuid[])
    or (requested_by = (select public.app_active_uid()) and approval_status = 'pending'))
  with check (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids())::uuid[])
    or (requested_by = (select public.app_active_uid()) and approval_status = 'pending'));
create policy crm_bookings_del on public.bookings for delete to crm_rest
  using ((select public.app_is_admin()));

-- ── 7.2 expenses (§3.2; D8, D11, Q1 = own) ──
create policy crm_expenses_sel on public.expenses for select to crm_rest using (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[])
  or (boat_id = any ((select public.app_expense_staff_boat_ids())::uuid[])
      and not coalesce(lower(btrim(category)) = any ((select public.app_salary_categories())::text[]), false))
  or created_by = (select public.app_active_uid()));
create policy crm_expenses_ins on public.expenses for insert to crm_rest with check (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
  or (boat_id = any ((select public.app_boat_ids_with('{accountant}'))::uuid[]) and status = 'pending')
  or (boat_id = any ((select public.app_boat_ids_with('{captain,crew}'))::uuid[]) and status = 'pending'
      and created_by = (select public.app_active_uid())));
create policy crm_expenses_upd on public.expenses for update to crm_rest
  using (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
    or (boat_id = any ((select public.app_boat_ids_with('{accountant}'))::uuid[]) and status = 'pending')
    or (boat_id = any ((select public.app_boat_ids_with('{captain,crew}'))::uuid[]) and status = 'pending'
        and created_by = (select public.app_active_uid())))
  with check (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
    or (boat_id = any ((select public.app_boat_ids_with('{accountant}'))::uuid[]) and status = 'pending')
    or (boat_id = any ((select public.app_boat_ids_with('{captain,crew}'))::uuid[]) and status = 'pending'
        and created_by = (select public.app_active_uid())));
create policy crm_expenses_del on public.expenses for delete to crm_rest
  using ((select public.app_is_admin()));

-- ── 7.3 tasks (§3.3; okuma = tekne erişimi VEYA assigned_to = ben; Q4 = any) ──
create policy crm_tasks_sel on public.tasks for select to crm_rest using (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids())::uuid[])
  or assigned_to = (select public.app_active_uid()));
create policy crm_tasks_ins on public.tasks for insert to crm_rest with check (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids())::uuid[])
      and ((select public.app_rls_switch('q4_task_assignee_scope')) = 'any'
           or public.app_task_assignee_ok(boat_id, assigned_to))));
create policy crm_tasks_upd on public.tasks for update to crm_rest
  using (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
    or assigned_to = (select public.app_active_uid())
    or (created_by = (select public.app_active_uid()) and boat_id = any ((select public.app_boat_ids())::uuid[])))
  with check (
    (select public.app_is_admin())
    or ((boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
         or assigned_to = (select public.app_active_uid())
         or (created_by = (select public.app_active_uid()) and boat_id = any ((select public.app_boat_ids())::uuid[])))
        and ((select public.app_rls_switch('q4_task_assignee_scope')) = 'any'
             or public.app_task_assignee_ok(boat_id, assigned_to))));
create policy crm_tasks_del on public.tasks for delete to crm_rest
  using ((select public.app_is_admin()));

-- ── 7.4 boat_assignments (§3.4; D7 + bulgu 2) ──
create policy crm_boat_assignments_sel on public.boat_assignments for select to crm_rest using (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids())::uuid[])
  or user_id = (select public.app_active_uid()));
-- I: partner kendi teknesine yalnız aktif captain/crew profilini captain/crew olarak atar; kişi
-- partner olmadığım başka bir teknede atanmışsa SA işi (app_assignable_user).
create policy crm_boat_assignments_ins on public.boat_assignments for insert to crm_rest with check (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
      and role in ('captain', 'crew')
      and user_id is distinct from (select public.app_uid())
      and public.app_assignable_user(user_id)));
create policy crm_boat_assignments_upd on public.boat_assignments for update to crm_rest
  using (
    (select public.app_is_admin())
    or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
        and role in ('captain', 'crew')
        and user_id is distinct from (select public.app_uid())))
  with check (
    (select public.app_is_admin())
    or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
        and role in ('captain', 'crew')
        and user_id is distinct from (select public.app_uid())));
create policy crm_boat_assignments_del on public.boat_assignments for delete to crm_rest using (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
      and role in ('captain', 'crew')
      and user_id is distinct from (select public.app_uid())));

-- ── 7.5 Diğer tekneye bağlı tablolar (§3.5) ──
create policy crm_booking_extras_sel on public.booking_extras for select to crm_rest using (
  (select public.app_is_admin())
  or exists (select 1 from public.bookings b
             where b.id = booking_extras.booking_id
               and b.boat_id = any ((select public.app_boat_ids())::uuid[])));
create policy crm_booking_extras_ins on public.booking_extras for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_booking_extras_upd on public.booking_extras for update to crm_rest
  using ((select public.app_is_admin())) with check ((select public.app_is_admin()));
create policy crm_booking_extras_del on public.booking_extras for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_extras_sel on public.extras for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids())::uuid[]));
create policy crm_extras_ins on public.extras for insert to crm_rest with check (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_extras_upd on public.extras for update to crm_rest
  using ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]))
  with check ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_extras_del on public.extras for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_stock_movements_sel on public.stock_movements for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_stock_movements_ins on public.stock_movements for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_stock_movements_upd on public.stock_movements for update to crm_rest
  using ((select public.app_is_admin())) with check ((select public.app_is_admin()));
create policy crm_stock_movements_del on public.stock_movements for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_recurring_expense_templates_sel on public.recurring_expense_templates for select to crm_rest using (
  (select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_recurring_expense_templates_ins on public.recurring_expense_templates for insert to crm_rest with check (
  (select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_recurring_expense_templates_upd on public.recurring_expense_templates for update to crm_rest
  using ((select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check ((select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_recurring_expense_templates_del on public.recurring_expense_templates for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_recurring_task_templates_sel on public.recurring_task_templates for select to crm_rest using (
  (select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_recurring_task_templates_ins on public.recurring_task_templates for insert to crm_rest with check (
  (select public.app_is_admin())
  or (default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
      and ((select public.app_rls_switch('q4_task_assignee_scope')) = 'any'
           or public.app_task_assignee_ok(default_boat_id, default_assignee_id))));
create policy crm_recurring_task_templates_upd on public.recurring_task_templates for update to crm_rest
  using ((select public.app_is_admin()) or default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check (
    (select public.app_is_admin())
    or (default_boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
        and ((select public.app_rls_switch('q4_task_assignee_scope')) = 'any'
             or public.app_task_assignee_ok(default_boat_id, default_assignee_id))));
create policy crm_recurring_task_templates_del on public.recurring_task_templates for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_channel_settlements_sel on public.channel_settlements for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_channel_settlements_ins on public.channel_settlements for insert to crm_rest with check (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_channel_settlements_upd on public.channel_settlements for update to crm_rest
  using ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]))
  with check ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner,accountant}'))::uuid[]));
create policy crm_channel_settlements_del on public.channel_settlements for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_maintenance_records_sel on public.maintenance_records for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids())::uuid[]));
create policy crm_maintenance_records_ins on public.maintenance_records for insert to crm_rest with check (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_maintenance_records_upd on public.maintenance_records for update to crm_rest
  using ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_maintenance_records_del on public.maintenance_records for delete to crm_rest
  using ((select public.app_is_admin()));

-- breakdowns: R tüm atananlar; I partner serbest, diğerleri reported_by = ben; U partner,
-- captain/crew yalnız kendi açtığı satır (sütun = photo_paths, crm_guard_breakdowns).
create policy crm_breakdowns_sel on public.breakdowns for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids())::uuid[]));
create policy crm_breakdowns_ins on public.breakdowns for insert to crm_rest with check (
  (select public.app_is_admin())
  or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
  or (boat_id = any ((select public.app_boat_ids_with('{accountant,captain,crew}'))::uuid[])
      and reported_by = (select public.app_active_uid())));
create policy crm_breakdowns_upd on public.breakdowns for update to crm_rest
  using (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
    or (boat_id = any ((select public.app_boat_ids_with('{captain,crew}'))::uuid[])
        and reported_by = (select public.app_active_uid())))
  with check (
    (select public.app_is_admin())
    or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
    or (boat_id = any ((select public.app_boat_ids_with('{captain,crew}'))::uuid[])
        and reported_by = (select public.app_active_uid())));
create policy crm_breakdowns_del on public.breakdowns for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_boat_photos_sel on public.boat_photos for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_photos_ins on public.boat_photos for insert to crm_rest with check (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_photos_upd on public.boat_photos for update to crm_rest
  using ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_photos_del on public.boat_photos for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_boat_pricing_rows_sel on public.boat_pricing_rows for select to crm_rest using (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_pricing_rows_ins on public.boat_pricing_rows for insert to crm_rest with check (
  (select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_pricing_rows_upd on public.boat_pricing_rows for update to crm_rest
  using ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check ((select public.app_is_admin()) or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boat_pricing_rows_del on public.boat_pricing_rows for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_boat_busy_slots_sel on public.boat_busy_slots for select to crm_rest using (
  (select public.app_role()) is not null);
create policy crm_boat_busy_slots_ins on public.boat_busy_slots for insert to crm_rest with check (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]) and source = 'manual'));
create policy crm_boat_busy_slots_upd on public.boat_busy_slots for update to crm_rest
  using ((select public.app_is_admin())
         or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]) and source = 'manual'))
  with check ((select public.app_is_admin())
              or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]) and source = 'manual'));
create policy crm_boat_busy_slots_del on public.boat_busy_slots for delete to crm_rest
  using ((select public.app_is_admin()));

-- agency_requests: acente masası = SA + profiles.role partner (Q3 = global; atanmamış partner
-- teknelerinin talepleri dahil). I REST'ten yok (portal sunucudan yazar).
create policy crm_agency_requests_sel on public.agency_requests for select to crm_rest using (
  (select public.app_is_admin())
  or ((select public.app_role()) = 'partner'
      and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
           or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))));
create policy crm_agency_requests_ins on public.agency_requests for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_agency_requests_upd on public.agency_requests for update to crm_rest
  using (
    (select public.app_is_admin())
    or ((select public.app_role()) = 'partner'
        and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
             or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))))
  with check (
    (select public.app_is_admin())
    or ((select public.app_role()) = 'partner'
        and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
             or boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))));
create policy crm_agency_requests_del on public.agency_requests for delete to crm_rest
  using ((select public.app_is_admin()));

-- notifications: kendi satırı (D13); boat_id ile ASLA süzülmez. U sütunu = read_at (guard).
create policy crm_notifications_sel on public.notifications for select to crm_rest using (
  (select public.app_is_admin()) or user_id = (select public.app_active_uid()));
create policy crm_notifications_ins on public.notifications for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_notifications_upd on public.notifications for update to crm_rest
  using ((select public.app_is_admin()) or user_id = (select public.app_active_uid()))
  with check ((select public.app_is_admin()) or user_id = (select public.app_active_uid()));
create policy crm_notifications_del on public.notifications for delete to crm_rest
  using ((select public.app_is_admin()));

-- activity_events: kendi satırı (D13) + SA/partner için satış olayları (D12; bulgu 6):
-- hedefi lead/deal/campaign olan ya da teknesiz ve tipi satış listesinde / 'email_' önekli olan.
create policy crm_activity_events_sel on public.activity_events for select to crm_rest using (
  (select public.app_is_admin())
  or user_id = (select public.app_active_uid())
  or ((select public.app_is_sales())
      and (target_type in ('lead', 'deal', 'campaign')
           or (boat_id is null
               and (event_type = any ((select public.app_sales_event_types())::text[])
                    or left(event_type, 6) = 'email_')))));
create policy crm_activity_events_ins on public.activity_events for insert to crm_rest with check (
  (select public.app_is_admin())
  or ((select public.app_is_sales())
      and user_id = (select public.app_active_uid())
      and (target_type in ('lead', 'deal', 'campaign')
           or (boat_id is null
               and (event_type = any ((select public.app_sales_event_types())::text[])
                    or left(event_type, 6) = 'email_')))));
create policy crm_activity_events_upd on public.activity_events for update to crm_rest
  using ((select public.app_is_admin())) with check ((select public.app_is_admin()));
create policy crm_activity_events_del on public.activity_events for delete to crm_rest
  using ((select public.app_is_admin()));

-- time_off: R kendi + partner'ın yönettiği personel + accountant'ın teknelerinin personeli;
-- I kendi (yalnız 'pending', bulgu 3) + (partner) yönettiği personel; U kendi bekleyen talebini
-- geri çekme (onay RPC'de).
create policy crm_time_off_sel on public.time_off for select to crm_rest using (
  (select public.app_is_admin())
  or user_id = (select public.app_active_uid())
  or user_id = any ((select public.app_peer_user_ids('{partner,accountant}'))::uuid[]));
create policy crm_time_off_ins on public.time_off for insert to crm_rest with check (
  (select public.app_is_admin())
  or (user_id = (select public.app_active_uid()) and status = 'pending')
  or user_id = any ((select public.app_managed_user_ids())::uuid[]));
create policy crm_time_off_upd on public.time_off for update to crm_rest
  using ((select public.app_is_admin())
         or (user_id = (select public.app_active_uid()) and status = 'pending'))
  with check ((select public.app_is_admin())
              or (user_id = (select public.app_active_uid()) and status in ('pending', 'cancelled')));
create policy crm_time_off_del on public.time_off for delete to crm_rest
  using ((select public.app_is_admin()));

-- ── 7.6 boats, profiles (§4.1, §4.2) ──
create policy crm_boats_sel on public.boats for select to crm_rest using (
  (select public.app_is_admin()) or id = any ((select public.app_boat_ids())::uuid[]));
create policy crm_boats_ins on public.boats for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_boats_upd on public.boats for update to crm_rest
  using ((select public.app_is_admin()) or id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]))
  with check ((select public.app_is_admin()) or id = any ((select public.app_boat_ids_with('{partner}'))::uuid[]));
create policy crm_boats_del on public.boats for delete to crm_rest
  using ((select public.app_is_admin()));

-- profiles (bulgu 1): tam satır = SA, kendisi, yönettiğim personel (captain/crew, aktif).
-- Diğer herkesin adı/rolü yalnız `v_people` üzerinden. Sütunlar crm_guard_profiles'ta.
create policy crm_profiles_sel on public.profiles for select to crm_rest using (
  (select public.app_is_admin())
  or id = (select public.app_active_uid())
  or id = any ((select public.app_managed_user_ids())::uuid[]));
create policy crm_profiles_ins on public.profiles for insert to crm_rest
  with check ((select public.app_is_admin()));
create policy crm_profiles_upd on public.profiles for update to crm_rest
  using ((select public.app_is_admin())
         or id = (select public.app_active_uid())
         or (id = any ((select public.app_managed_user_ids())::uuid[]) and role in ('captain', 'crew')))
  with check ((select public.app_is_admin())
              or id = (select public.app_active_uid())
              or (id = any ((select public.app_managed_user_ids())::uuid[]) and role in ('captain', 'crew')));
create policy crm_profiles_del on public.profiles for delete to crm_rest
  using ((select public.app_is_admin()));

-- ── 7.7 Global sözlükler ve ayarlar (§4.3; sütun = profiles.role) ──
create policy crm_channels_sel on public.channels for select to crm_rest using (
  (select public.app_role()) is not null);
create policy crm_channels_ins on public.channels for insert to crm_rest with check (
  (select public.app_role()) is not null);
create policy crm_channels_upd on public.channels for update to crm_rest
  using ((select public.app_is_sales())) with check ((select public.app_is_sales()));
create policy crm_channels_del on public.channels for delete to crm_rest
  using ((select public.app_is_admin()));

do $$
declare t text;
begin
  foreach t in array array['packages', 'products'] loop
    execute format('create policy %I on public.%I for select to crm_rest using ((select public.app_role()) is not null)', 'crm_' || t || '_sel', t);
    execute format('create policy %I on public.%I for insert to crm_rest with check ((select public.app_is_sales()))', 'crm_' || t || '_ins', t);
    execute format('create policy %I on public.%I for update to crm_rest using ((select public.app_is_sales())) with check ((select public.app_is_sales()))', 'crm_' || t || '_upd', t);
    execute format('create policy %I on public.%I for delete to crm_rest using ((select public.app_is_admin()))', 'crm_' || t || '_del', t);
  end loop;
end $$;

-- boat_owners (bulgu 9): R/I/U aynı kural. Q3 = global → SA + tüm partner'lar.
-- ('own_boats' seçilirse: R/U partner olduğum teknelerin sahibi; I yalnız SA — yeni sahip henüz
-- hiçbir tekneye bağlı olmadığından RETURNING okuyamaz, Tz.)
create policy crm_boat_owners_sel on public.boat_owners for select to crm_rest using (
  (select public.app_is_admin())
  or ((select public.app_role()) = 'partner'
      and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
           or id = any ((select public.app_partner_owner_ids())::uuid[]))));
create policy crm_boat_owners_ins on public.boat_owners for insert to crm_rest with check (
  (select public.app_is_admin())
  or ((select public.app_role()) = 'partner'
      and (select public.app_rls_switch('q3_partner_agency_scope')) = 'global'));
create policy crm_boat_owners_upd on public.boat_owners for update to crm_rest
  using ((select public.app_is_admin())
         or ((select public.app_role()) = 'partner'
             and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
                  or id = any ((select public.app_partner_owner_ids())::uuid[]))))
  with check ((select public.app_is_admin())
              or ((select public.app_role()) = 'partner'
                  and ((select public.app_rls_switch('q3_partner_agency_scope')) = 'global'
                       or id = any ((select public.app_partner_owner_ids())::uuid[]))));
create policy crm_boat_owners_del on public.boat_owners for delete to crm_rest
  using ((select public.app_is_admin()));

-- app_config: partner 'sales.*' R/I/U, 'partner.cron.*' R; geri kalanı (onesignal_* sırlar dahil) yalnız SA.
create policy crm_app_config_sel on public.app_config for select to crm_rest using (
  (select public.app_is_admin())
  or ((select public.app_role()) = 'partner'
      and (left(key, 6) = 'sales.' or left(key, 13) = 'partner.cron.')));
create policy crm_app_config_ins on public.app_config for insert to crm_rest with check (
  (select public.app_is_admin())
  or ((select public.app_role()) = 'partner' and left(key, 6) = 'sales.'));
create policy crm_app_config_upd on public.app_config for update to crm_rest
  using ((select public.app_is_admin())
         or ((select public.app_role()) = 'partner' and left(key, 6) = 'sales.'))
  with check ((select public.app_is_admin())
              or ((select public.app_role()) = 'partner' and left(key, 6) = 'sales.'));
create policy crm_app_config_del on public.app_config for delete to crm_rest
  using ((select public.app_is_admin()));

do $$
declare t text;
begin
  foreach t in array array['activity_weights', 'badge_definitions'] loop
    execute format('create policy %I on public.%I for select to crm_rest using ((select public.app_is_sales()))', 'crm_' || t || '_sel', t);
    execute format('create policy %I on public.%I for insert to crm_rest with check ((select public.app_is_admin()))', 'crm_' || t || '_ins', t);
    execute format('create policy %I on public.%I for update to crm_rest using ((select public.app_is_admin())) with check ((select public.app_is_admin()))', 'crm_' || t || '_upd', t);
    execute format('create policy %I on public.%I for delete to crm_rest using ((select public.app_is_admin()))', 'crm_' || t || '_del', t);
  end loop;
  foreach t in array array['agencies', 'agency_tokens'] loop
    execute format('create policy %I on public.%I for select to crm_rest using ((select public.app_is_sales()))', 'crm_' || t || '_sel', t);
    execute format('create policy %I on public.%I for insert to crm_rest with check ((select public.app_is_sales()))', 'crm_' || t || '_ins', t);
    execute format('create policy %I on public.%I for update to crm_rest using ((select public.app_is_sales())) with check ((select public.app_is_sales()))', 'crm_' || t || '_upd', t);
    execute format('create policy %I on public.%I for delete to crm_rest using ((select public.app_is_admin()))', 'crm_' || t || '_del', t);
  end loop;
  foreach t in array array['user_badges', 'user_active_minutes'] loop
    execute format('create policy %I on public.%I for select to crm_rest using ((select public.app_is_admin()) or user_id = (select public.app_active_uid()))', 'crm_' || t || '_sel', t);
    execute format('create policy %I on public.%I for insert to crm_rest with check ((select public.app_is_admin()))', 'crm_' || t || '_ins', t);
    execute format('create policy %I on public.%I for update to crm_rest using ((select public.app_is_admin())) with check ((select public.app_is_admin()))', 'crm_' || t || '_upd', t);
    execute format('create policy %I on public.%I for delete to crm_rest using ((select public.app_is_admin()))', 'crm_' || t || '_del', t);
  end loop;
end $$;

-- ── 7.8 Satış tabloları (§5, kural S: R/I/U SA+partner, D SA) ──
do $$
declare t text;
begin
  foreach t in array array[
    'leads', 'lead_scores', 'deals', 'deal_stages', 'campaigns', 'campaign_targets',
    'campaign_warmup_state', 'email_threads', 'email_messages', 'email_events', 'email_templates',
    'unsubscribes', 'iys_checks', 'inbound_unmatched', 'free_email_domains', 'wp_templates'
  ] loop
    execute format('create policy %I on public.%I for select to crm_rest using ((select public.app_is_sales()))', 'crm_' || t || '_sel', t);
    execute format('create policy %I on public.%I for insert to crm_rest with check ((select public.app_is_sales()))', 'crm_' || t || '_ins', t);
    execute format('create policy %I on public.%I for update to crm_rest using ((select public.app_is_sales())) with check ((select public.app_is_sales()))', 'crm_' || t || '_upd', t);
    execute format('create policy %I on public.%I for delete to crm_rest using ((select public.app_is_admin()))', 'crm_' || t || '_del', t);
  end loop;
end $$;

create policy crm_sales_goals_sel on public.sales_goals for select to crm_rest using (
  (select public.app_is_admin())
  or ((select public.app_is_sales()) and user_id = (select public.app_active_uid())));
create policy crm_sales_goals_ins on public.sales_goals for insert to crm_rest with check (
  (select public.app_is_admin())
  or ((select public.app_is_sales()) and user_id = (select public.app_active_uid())));
create policy crm_sales_goals_upd on public.sales_goals for update to crm_rest
  using ((select public.app_is_admin())
         or ((select public.app_is_sales()) and user_id = (select public.app_active_uid())))
  with check ((select public.app_is_admin())
              or ((select public.app_is_sales()) and user_id = (select public.app_active_uid())));
create policy crm_sales_goals_del on public.sales_goals for delete to crm_rest
  using ((select public.app_is_admin()));

create policy crm_user_saved_filters_sel on public.user_saved_filters for select to crm_rest using (
  (select public.app_is_sales()) and user_id = (select public.app_active_uid()));
create policy crm_user_saved_filters_ins on public.user_saved_filters for insert to crm_rest with check (
  (select public.app_is_sales()) and user_id = (select public.app_active_uid()));
create policy crm_user_saved_filters_upd on public.user_saved_filters for update to crm_rest
  using ((select public.app_is_sales()) and user_id = (select public.app_active_uid()))
  with check ((select public.app_is_sales()) and user_id = (select public.app_active_uid()));
create policy crm_user_saved_filters_del on public.user_saved_filters for delete to crm_rest
  using ((select public.app_is_admin()));

-- ─────────────────────────────────────────────────────────────────────────────
-- 8. Grant'ler (P1). Satırı policy'ler belirler.
-- ─────────────────────────────────────────────────────────────────────────────
grant usage on schema public to crm_rest;

do $$
declare t text;
begin
  foreach t in array array[
    -- operasyon / tekne
    'bookings', 'expenses', 'tasks', 'boat_assignments', 'booking_extras', 'extras',
    'stock_movements', 'recurring_expense_templates', 'recurring_task_templates',
    'channel_settlements', 'maintenance_records', 'breakdowns', 'boat_photos',
    'boat_pricing_rows', 'boat_busy_slots', 'agency_requests', 'notifications',
    'activity_events', 'time_off', 'boats', 'profiles',
    -- global sözlükler / ayarlar
    'channels', 'packages', 'products', 'agencies', 'agency_tokens', 'boat_owners',
    'app_config', 'activity_weights', 'badge_definitions', 'user_badges', 'user_active_minutes',
    -- satış
    'leads', 'lead_scores', 'deals', 'deal_stages', 'campaigns', 'campaign_targets',
    'campaign_warmup_state', 'email_threads', 'email_messages', 'email_events', 'email_templates',
    'unsubscribes', 'iys_checks', 'inbound_unmatched', 'free_email_domains', 'wp_templates',
    'sales_goals', 'user_saved_filters'
  ] loop
    execute format('grant select, insert, update, delete on public.%I to crm_rest', t);
  end loop;
end $$;

-- Grant YOK (bilinçli, fail-closed): deleted_records, system_email_credentials,
-- boat_google_credentials, google_oauth_states, boat_onboarding_invites, partner_transactions,
-- digest_send_log, wp_webhook_log, activity_user_totals.

-- Kişi rehberi (invoker view; satırları DEFINER app_people() verir, tam profil sütunu yok).
create or replace view public.v_people with (security_invoker = true) as
  select id, full_name, role, active from public.app_people();
comment on view public.v_people is
  'Ad/rol rehberi (0019): id, full_name, role, active. email/settlement_* yok. Frontend ad ve etiket için bunu okur (F3).';

-- View'lar: okuma grant'i. Satış view'ları invoker → alttaki satış policy'leri (SA + partner).
-- bookings_cross_calendar BİLİNÇLİ OLARAK YOK (bulgu 5): DEFINER view, yabancı teknenin misafir
-- adı/pax/kanal sütunlarını taşır. Daraltılmış sürüm + frontend değişikliği (F1) gelene kadar kapalı.
revoke all on public.bookings_cross_calendar from crm_rest;
grant select on public.public_boats, public.v_people,
  public.v_campaign_ab_stats, public.v_campaign_daily, public.v_campaign_metrics,
  public.v_campaign_sender_stats, public.v_hot_leads, public.v_iys_latest,
  public.v_pipeline_summary, public.v_warmup_overview
  to crm_rest;

alter view public.v_campaign_ab_stats     set (security_invoker = true);
alter view public.v_campaign_daily        set (security_invoker = true);
alter view public.v_campaign_metrics      set (security_invoker = true);
alter view public.v_campaign_sender_stats set (security_invoker = true);
alter view public.v_hot_leads             set (security_invoker = true);
alter view public.v_iys_latest            set (security_invoker = true);
alter view public.v_pipeline_summary      set (security_invoker = true);
alter view public.v_warmup_overview       set (security_invoker = true);

-- ─────────────────────────────────────────────────────────────────────────────
-- 9. Kendi kendini doğrulama.
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare r record; n int; t text;
begin
  if exists (select 1 from pg_roles where rolname = 'crm_rest' and (rolsuper or rolbypassrls or rolcanlogin)) then
    raise exception '0019: crm_rest süper/BYPASSRLS/LOGIN olmamalı';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'constantine_user' and rolbypassrls) then
    raise exception '0019: constantine_user BYPASSRLS değil — bu migration canlıyı etkiler, durduruldu';
  end if;
  -- crm_rest'e açık her tabloda RLS açık ve dört komutun policy'si var.
  for r in
    select c.relname, c.relrowsecurity
    from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind = 'r'
      and has_table_privilege('crm_rest', c.oid, 'SELECT')
  loop
    if not r.relrowsecurity then
      raise exception '0019: % crm_rest''e açık ama RLS kapalı', r.relname;
    end if;
    select count(distinct p.polcmd) into n
    from pg_policy p
    where p.polrelid = ('public.' || quote_ident(r.relname))::regclass
      and 'crm_rest'::regrole = any (p.polroles);
    if n < 4 then
      raise exception '0019: % tablosunda crm_rest için 4 komutun policy''si yok (%)', r.relname, n;
    end if;
  end loop;
  -- Bulgu 5: crm_rest'e açık view'lar security_invoker olmalı; tek DEFINER istisnası public_boats.
  for r in
    select c.relname
    from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind in ('v', 'm')
      and has_table_privilege('crm_rest', c.oid, 'SELECT')
      and c.relname <> 'public_boats'
      and not coalesce(c.reloptions @> array['security_invoker=true'], false)
  loop
    raise exception '0019: DEFINER modlu view crm_rest''e açık: % (yalnız public_boats izinli)', r.relname;
  end loop;
  -- Bulgu 4: guard tetikleri yerinde ve sürüm işareti var.
  foreach t in array array['bookings', 'expenses', 'tasks', 'boat_assignments', 'breakdowns',
                           'notifications', 'profiles'] loop
    if not exists (select 1 from pg_trigger
                   where tgrelid = ('public.' || t)::regclass and tgname = 'crm_guard_rls' and tgenabled = 'O') then
      raise exception '0019: % tablosunda crm_guard_rls tetiği yok', t;
    end if;
  end loop;
  if public.app_guard_version() < 1 then
    raise exception '0019: app_guard_version < 1';
  end if;
end $$;

commit;
