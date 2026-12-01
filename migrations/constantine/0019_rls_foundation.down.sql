-- 0019 GERİ ALMA — 0019_rls_foundation.sql'in yaptığı her şeyi geri çevirir.
--
-- Önce API'de RLS_MODE=off olmalı (ya da tanımsız) ve süreç bu ayarla yeniden başlatılmış olmalı:
-- crm_rest rolü düşerken bir istek SET LOCAL ROLE crm_rest yaparsa o istek hata alır.
--
-- Geri alınanlar:
--   * crm_guard_rls tetikleri (7 tablo) ve crm_guard_* fonksiyonları silinir
--   * v_people view'ı silinir
--   * crm_ policy'leri (TO crm_rest) silinir
--   * sales_goals / user_saved_filters'taki 8 eski policy tekrar TO public
--   * 3 tetik fonksiyonu SECURITY INVOKER'a ve eski search_path'ine döner
--     (guard_profile_privileges: search_path=public; diğer ikisi: ayarsız)
--   * 0019'da RLS'i açılan 7 tablo tekrar DISABLE
--   * 8 satış view'ında security_invoker sıfırlanır (varsayılan false)
--   * crm_rest'in tablo/view/şema grant'leri geri alınır, app_* yardımcıları (EXECUTE grant'leriyle) silinir
--   * constantine_user üyeliği kaldırılır, crm_rest rolü silinir
-- Veri değişmez.
--
-- UYGULAMA: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0019_rls_foundation.down.sql

begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';

set local role constantine_user;

-- 0. Guard tetikleri ve fonksiyonları, v_people
drop trigger if exists crm_guard_rls on public.bookings;
drop trigger if exists crm_guard_rls on public.expenses;
drop trigger if exists crm_guard_rls on public.tasks;
drop trigger if exists crm_guard_rls on public.boat_assignments;
drop trigger if exists crm_guard_rls on public.breakdowns;
drop trigger if exists crm_guard_rls on public.notifications;
drop trigger if exists crm_guard_rls on public.profiles;
drop function if exists public.crm_guard_bookings();
drop function if exists public.crm_guard_expenses();
drop function if exists public.crm_guard_tasks();
drop function if exists public.crm_guard_boat_assignments();
drop function if exists public.crm_guard_breakdowns();
drop function if exists public.crm_guard_notifications();
drop function if exists public.crm_guard_profiles();
drop view if exists public.v_people;

-- 1. crm_ policy'leri
do $$
declare r record;
begin
  for r in select tablename, policyname from pg_policies
           where schemaname = 'public' and policyname like 'crm\_%'
  loop
    execute format('drop policy %I on public.%I', r.policyname, r.tablename);
  end loop;
end $$;

-- 2. Eski policy'ler tekrar PUBLIC
alter policy goals_read   on public.sales_goals to public;
alter policy goals_insert on public.sales_goals to public;
alter policy goals_update on public.sales_goals to public;
alter policy goals_delete on public.sales_goals to public;
alter policy user_saved_filters_select on public.user_saved_filters to public;
alter policy user_saved_filters_insert on public.user_saved_filters to public;
alter policy user_saved_filters_update on public.user_saved_filters to public;
alter policy user_saved_filters_delete on public.user_saved_filters to public;

-- 3. Tetik fonksiyonları eski haline
alter function public.guard_profile_privileges()   security invoker set search_path = public;
alter function public.init_warmup_for_campaign()   security invoker reset search_path;
alter function public.fn_schedule_first_followup() security invoker reset search_path;

-- 4. RLS'i 0019'da açılan tablolar
alter table public.boat_busy_slots         disable row level security;
alter table public.boat_pricing_rows       disable row level security;
alter table public.boat_owners             disable row level security;
alter table public.boat_onboarding_invites disable row level security;
alter table public.partner_transactions    disable row level security;
alter table public.inbound_unmatched       disable row level security;
alter table public.free_email_domains      disable row level security;

-- 5. View seçenekleri
alter view public.v_campaign_ab_stats     reset (security_invoker);
alter view public.v_campaign_daily        reset (security_invoker);
alter view public.v_campaign_metrics      reset (security_invoker);
alter view public.v_campaign_sender_stats reset (security_invoker);
alter view public.v_hot_leads             reset (security_invoker);
alter view public.v_iys_latest            reset (security_invoker);
alter view public.v_pipeline_summary      reset (security_invoker);
alter view public.v_warmup_overview       reset (security_invoker);

-- 6. Grant'ler ve yardımcılar
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_rest') then
    execute 'revoke all on all tables in schema public from crm_rest';
    execute 'revoke all on all sequences in schema public from crm_rest';
    execute 'revoke usage on schema public from crm_rest';
  end if;
end $$;

drop function if exists public.app_guard_version();
drop function if exists public.app_changed_columns(jsonb, jsonb, text[]);
drop function if exists public.app_people();
drop function if exists public.app_booking_collection_only(uuid);
drop function if exists public.app_booking_request_ok();
drop function if exists public.app_assignable_user(uuid);
drop function if exists public.app_task_assignee_ok(uuid, uuid);
drop function if exists public.app_partner_owner_ids();
drop function if exists public.app_expense_staff_boat_ids();
drop function if exists public.app_booking_insert_boat_ids();
drop function if exists public.app_rls_switch(text);
drop function if exists public.app_sales_event_types();
drop function if exists public.app_salary_categories();
drop function if exists public.app_managed_user_ids();
drop function if exists public.app_peer_user_ids(public.boat_role[]);
drop function if exists public.app_can_access_boat(uuid);
drop function if exists public.app_boat_role(uuid);
drop function if exists public.app_boat_ids_with(public.boat_role[]);
drop function if exists public.app_boat_ids();
drop function if exists public.app_is_sales();
drop function if exists public.app_is_admin();
drop function if exists public.app_active_uid();
drop function if exists public.app_role();
drop function if exists public.app_uid();

-- 7. Rol (süper kullanıcı olarak). Başka bir DB'de crm_rest'e grant varsa rol kalır, uyarı basılır.
reset role;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'crm_rest') then
    revoke crm_rest from constantine_user;
    begin
      drop role crm_rest;
    exception when dependent_objects_still_exist then
      raise notice '0019 down: crm_rest başka bir veritabanında hâlâ kullanılıyor, rol silinmedi (yetkisiz, NOLOGIN)';
    end;
  end if;
end $$;

commit;
