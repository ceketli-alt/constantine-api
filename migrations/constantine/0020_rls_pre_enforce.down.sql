-- 0020 GERİ ALMA (1 Ara 2026). 0019 down'dan ÖNCE çalışır (0019 down app_* yardımcılarını düşürür).
-- Sıra: önce API `RLS_RPC_CHECKS=off` (ya da tanımsız) + yeniden başlatma; sonra bu dosya.
-- API'de REQUIRED_GUARD_VERSION=2 kalırsa guard'lı 9 tablo enforce'ta shadow'a düşer (güvenli taraf).
-- Veri: 'cancelled' izin satırları 'rejected' yapılır (eski CHECK onları kabul etmez); sayı NOTICE ile.
-- Testte: up → down → down (idempotent) sonrası `pg_dump -s` 0019 sonrası şemayla birebir aynı.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0020_rls_pre_enforce.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';
set local role constantine_user;

-- §6 RPC sarmalları → eski adlar (gövde zaten birebir eski gövde)
do $$ begin
  if to_regprocedure('public._rpc0020_add_booking_extra(uuid, uuid, numeric, text)') is not null then
    drop function if exists public.add_booking_extra(uuid, uuid, numeric, text);
    alter function public._rpc0020_add_booking_extra(uuid, uuid, numeric, text) rename to add_booking_extra;
    alter function public.add_booking_extra(uuid, uuid, numeric, text) reset search_path;
    grant execute on function public.add_booking_extra(uuid, uuid, numeric, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_adjust_extra_stock(uuid, numeric, text, text)') is not null then
    drop function if exists public.adjust_extra_stock(uuid, numeric, text, text);
    alter function public._rpc0020_adjust_extra_stock(uuid, numeric, text, text) rename to adjust_extra_stock;
    alter function public.adjust_extra_stock(uuid, numeric, text, text) reset search_path;
    grant execute on function public.adjust_extra_stock(uuid, numeric, text, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is not null then
    drop function if exists public.approve_agency_request(uuid, numeric, uuid, uuid);
    alter function public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid) rename to approve_agency_request;
    grant execute on function public.approve_agency_request(uuid, numeric, uuid, uuid) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_approve_booking(uuid)') is not null then
    drop function if exists public.approve_booking(uuid);
    alter function public._rpc0020_approve_booking(uuid) rename to approve_booking;
    alter function public.approve_booking(uuid) reset search_path;
    grant execute on function public.approve_booking(uuid) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_approve_time_off(uuid)') is not null then
    drop function if exists public.approve_time_off(uuid);
    alter function public._rpc0020_approve_time_off(uuid) rename to approve_time_off;
    alter function public.approve_time_off(uuid) reset search_path;
    grant execute on function public.approve_time_off(uuid) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_complete_past_bookings()') is not null then
    drop function if exists public.complete_past_bookings();
    alter function public._rpc0020_complete_past_bookings() rename to complete_past_bookings;
    grant execute on function public.complete_past_bookings() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_current_user_role()') is not null then
    drop function if exists public.current_user_role();
    alter function public._rpc0020_current_user_role() rename to current_user_role;
    grant execute on function public.current_user_role() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_gen_agency_token()') is not null then
    drop function if exists public.gen_agency_token();
    alter function public._rpc0020_gen_agency_token() rename to gen_agency_token;
    grant execute on function public.gen_agency_token() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_expenses()') is not null then
    drop function if exists public.generate_recurring_expenses();
    alter function public._rpc0020_generate_recurring_expenses() rename to generate_recurring_expenses;
    grant execute on function public.generate_recurring_expenses() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_tasks()') is not null then
    drop function if exists public.generate_recurring_tasks();
    alter function public._rpc0020_generate_recurring_tasks() rename to generate_recurring_tasks;
    grant execute on function public.generate_recurring_tasks() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_heartbeat(integer)') is not null then
    drop function if exists public.heartbeat(integer);
    alter function public._rpc0020_heartbeat(integer) rename to heartbeat;
    grant execute on function public.heartbeat(integer) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_log_login()') is not null then
    drop function if exists public.log_login();
    alter function public._rpc0020_log_login() rename to log_login;
    grant execute on function public.log_login() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_record_collection(uuid, text, numeric, text)') is not null then
    drop function if exists public.record_collection(uuid, text, numeric, text);
    alter function public._rpc0020_record_collection(uuid, text, numeric, text) rename to record_collection;
    grant execute on function public.record_collection(uuid, text, numeric, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_reject_booking(uuid, text)') is not null then
    drop function if exists public.reject_booking(uuid, text);
    alter function public._rpc0020_reject_booking(uuid, text) rename to reject_booking;
    alter function public.reject_booking(uuid, text) reset search_path;
    grant execute on function public.reject_booking(uuid, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_reject_time_off(uuid, text)') is not null then
    drop function if exists public.reject_time_off(uuid, text);
    alter function public._rpc0020_reject_time_off(uuid, text) rename to reject_time_off;
    alter function public.reject_time_off(uuid, text) reset search_path;
    grant execute on function public.reject_time_off(uuid, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_remove_booking_extra(uuid)') is not null then
    drop function if exists public.remove_booking_extra(uuid);
    alter function public._rpc0020_remove_booking_extra(uuid) rename to remove_booking_extra;
    alter function public.remove_booking_extra(uuid) reset search_path;
    grant execute on function public.remove_booking_extra(uuid) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_send_collection_alerts()') is not null then
    drop function if exists public.send_collection_alerts();
    alter function public._rpc0020_send_collection_alerts() rename to send_collection_alerts;
    grant execute on function public.send_collection_alerts() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_send_pre_tour_reminders()') is not null then
    drop function if exists public.send_pre_tour_reminders();
    alter function public._rpc0020_send_pre_tour_reminders() rename to send_pre_tour_reminders;
    grant execute on function public.send_pre_tour_reminders() to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_skip_collection(uuid, text, text)') is not null then
    drop function if exists public.skip_collection(uuid, text, text);
    alter function public._rpc0020_skip_collection(uuid, text, text) rename to skip_collection;
    grant execute on function public.skip_collection(uuid, text, text) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_swap_boat_photo_order(uuid, uuid)') is not null then
    drop function if exists public.swap_boat_photo_order(uuid, uuid);
    alter function public._rpc0020_swap_boat_photo_order(uuid, uuid) rename to swap_boat_photo_order;
    grant execute on function public.swap_boat_photo_order(uuid, uuid) to public;
  end if;
end $$;
do $$ begin
  if to_regprocedure('public._rpc0020_undo_skip_collection(uuid)') is not null then
    drop function if exists public.undo_skip_collection(uuid);
    alter function public._rpc0020_undo_skip_collection(uuid) rename to undo_skip_collection;
    grant execute on function public.undo_skip_collection(uuid) to public;
  end if;
end $$;
drop function if exists public.app_rpc_enforce(text, jsonb);
drop function if exists public.app_rpc_check(text, jsonb);
drop function if exists public.check_booking_conflicts(uuid, date, time, numeric, text, uuid);
drop function if exists public.delete_busy_slot(uuid);
drop function if exists public.delete_boat_photo(uuid);
drop function if exists public.delete_pricing_row(uuid);
drop function if exists public.staff_manage_flags();

-- §5 View'lar: bookings_cross_calendar eski (DEFINER, tam sütunlu) tanımına; tentative sütunu düştüğü için DROP+CREATE.
drop view if exists public.v_boat_busy;
drop view if exists public.v_boats_public;
drop view if exists public.bookings_cross_calendar;
create view public.bookings_cross_calendar with (security_invoker = false) as
  select b.id, b.boat_id, b.date, b.start_time, b.duration_hours, b.adult, b.child, b.infant,
         b.status, b.approval_status, b.channel_id, b.package_id, b.guest_name,
         b.google_event_id, b.google_calendar_id
  from public.bookings b
  where not public.can_access_boat(b.boat_id) and public.has_any_boat_access()
    and (b.status = any (array['confirmed'::public.booking_status, 'completed'::public.booking_status])
         or b.approval_status = 'pending'::text)
    and b.status <> 'cancelled'::public.booking_status and b.approval_status <> 'rejected'::text;
-- (crm_rest'e grant YOK — 0019 hali.)
drop function if exists public.app_boat_busy();
drop function if exists public.app_busy_source(uuid, date, date);
drop function if exists public.app_boats_public();
drop function if exists public.app_cross_calendar_rows();

-- §4 Policy'ler → 0019 hali
drop policy if exists crm_time_off_upd on public.time_off;
create policy crm_time_off_upd on public.time_off for update to crm_rest
  using ((select public.app_is_admin())
         or (user_id = (select public.app_active_uid()) and status = 'pending'))
  with check ((select public.app_is_admin())
              or (user_id = (select public.app_active_uid()) and status in ('pending', 'cancelled')));
drop policy if exists crm_boat_assignments_upd on public.boat_assignments;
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
drop policy if exists crm_boat_assignments_del on public.boat_assignments;
create policy crm_boat_assignments_del on public.boat_assignments for delete to crm_rest using (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
      and role in ('captain', 'crew')
      and user_id is distinct from (select public.app_uid())));

-- §3 Guard v2 → v1
drop trigger if exists crm_guard_rls on public.agency_requests;
drop trigger if exists crm_guard_rls on public.time_off;
drop function if exists public.crm_guard_agency_requests();
drop function if exists public.crm_guard_time_off();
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
revoke all on function public.crm_guard_bookings() from public;
revoke all on function public.crm_guard_profiles() from public;

-- §2 time_off CHECK
do $$
declare n int;
begin
  update public.time_off set status = 'rejected' where status = 'cancelled';
  get diagnostics n = row_count;
  raise notice '0020 down: % geri çekilmiş izin satırı rejected yapıldı', n;
end $$;
alter table public.time_off drop constraint if exists time_off_status_check;
alter table public.time_off add constraint time_off_status_check
  check (status = any (array['pending'::text, 'approved'::text, 'rejected'::text]));

-- §1 Yardımcılar
drop function if exists public.app_staff_user_ids();
drop function if exists public.app_sole_managed_user(uuid);
drop function if exists public.app_booking_is_active(public.booking_status, text);
create or replace function public.app_guard_version() returns integer
language sql immutable set search_path = public, pg_temp as $$
  select 1
$$;
revoke all on function public.app_guard_version() from public;

commit;
