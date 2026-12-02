-- 0026 GERİ ALMA (2 Ara 2026). 0027 down'dan SONRA, 0025 down'dan ÖNCE çalışır.
-- Sahip tetikleyicilerini ve fonksiyonlarını düşürür; restore_deleted_record, fn_log_activity, notify_unique'in
-- 0026 öncesi gövdesini AYNEN geri yazar (gövdeler bu dosyada sabit; pg_dump -s karşılaştırması);
-- 0026'nın guarded_object satırlarını siler. Veri değişmez. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0026_owner_guards.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is not null then
    raise exception '0026 down: önce 0027 down';
  end if;
end $$;

drop trigger if exists crm_owner_guard on public.profiles;
drop trigger if exists crm_owner_guard on public.boat_assignments;
drop trigger if exists crm_owner_guard on auth.users;
drop trigger if exists crm_owner_guard on public.app_config;
drop trigger if exists crm_owner_guard on public.system_email_credentials;
drop trigger if exists crm_owner_guard on public.activity_weights;
drop trigger if exists crm_owner_guard on public.badge_definitions;
drop trigger if exists crm_owner_guard_purge on public.boats;
drop trigger if exists crm_owner_guard_events on public.activity_events;
drop function if exists public.crm_owner_guard_profiles();
drop function if exists public.crm_owner_guard_boat_assignments();
drop function if exists public.crm_owner_guard_auth_users();
drop function if exists public.crm_owner_guard_settings();
drop function if exists public.crm_owner_guard_purge();
drop function if exists public.crm_owner_guard_events();
drop function if exists audit.is_privileged_person(uuid);
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_audit') then
    revoke select on public.boat_assignments from crm_audit;
  end if;
end $$;

create or replace function public.restore_deleted_record(p_id bigint)
 returns text
 language plpgsql security definer set search_path = public
as $fbody$
declare
  v_uid  uuid := auth.uid();
  r      deleted_records%rowtype;
  x      deleted_records%rowtype;
  v_ids  uuid[];
  n_extra int := 0;
begin
  if v_uid is not null and not exists (select 1 from profiles where id = v_uid and role = 'super_admin') then
    raise exception 'Geri alma yalnız yönetici (super_admin) içindir';
  end if;
  select * into r from deleted_records where id = p_id for update;
  if not found then raise exception 'Arşiv kaydı yok: %', p_id; end if;
  if r.restored_at is not null then raise exception 'Bu kayıt zaten geri alınmış (%).', r.restored_at; end if;
  if r.table_name not in ('bookings','booking_extras','expenses','channel_settlements','partner_transactions') then
    raise exception 'Desteklenmeyen tablo: %', r.table_name;
  end if;

  perform set_config('cy.restoring', '1', true);
  perform _restore_archived_row(r.table_name, r.row_data);
  update deleted_records set restored_at = now(), restored_by = v_uid where id = r.id;
  v_ids := array[r.record_id];

  if r.table_name = 'bookings' then
    -- Silinirken Google takvim etkinliği de silinmişti; eski id'yi taşımasın.
    -- Takvime yeniden basmak için Ayarlar'daki takvim backfill aracı (google_event_id IS NULL).
    update public.bookings set google_event_id = null, google_calendar_id = null, google_synced_at = null
     where id = r.record_id;
    for x in select * from deleted_records
              where table_name = 'booking_extras' and restored_at is null
                and row_data->>'booking_id' = r.record_id::text
                and deleted_at = r.deleted_at
    loop
      perform _restore_archived_row('booking_extras', x.row_data);
      update deleted_records set restored_at = now(), restored_by = v_uid where id = x.id;
      v_ids := v_ids || x.record_id;
      n_extra := n_extra + 1;
    end loop;
  end if;

  -- INSERT tetikleyicileri "oluşturuldu/eklendi" olayını ve puanını ikinci kez yazdı; geri çek.
  delete from activity_events
   where target_id = any(v_ids)
     and event_type in ('booking_created','expense_created','extra_added')
     and created_at = now();
  perform set_config('cy.restoring', '', true);

  return format('%s geri alındı (%s)%s', r.table_name, r.record_id,
                case when n_extra > 0 then format(' + %s ekstra', n_extra) else '' end);
end;
$fbody$;

create or replace function public.fn_log_activity(p_user_id uuid, p_event_type text, p_target_type text DEFAULT NULL::text, p_target_id uuid DEFAULT NULL::uuid, p_boat_id uuid DEFAULT NULL::uuid, p_metadata jsonb DEFAULT '{}'::jsonb)
 returns void
 language plpgsql security definer set search_path = public
as $fbody$
DECLARE
  v_points   int;
  v_category text;
BEGIN
  IF p_user_id IS NULL THEN RETURN; END IF;
  SELECT points, category INTO v_points, v_category
    FROM activity_weights
    WHERE event_type = p_event_type AND active = true;
  IF v_points IS NULL THEN RETURN; END IF;
  INSERT INTO activity_events (user_id, boat_id, event_type, category, points, target_type, target_id, metadata)
  VALUES (p_user_id, p_boat_id, p_event_type, v_category, v_points, p_target_type, p_target_id, COALESCE(p_metadata,'{}'::jsonb));
END;
$fbody$;

create or replace function public.notify_unique(p_user_id uuid, p_boat_id uuid, p_type text, p_title text, p_body text, p_link text, p_dedupe_key text)
 returns void
 language plpgsql security definer set search_path = public
as $fbody$
begin
  if p_user_id is null then return; end if;
  if exists (
    select 1 from notifications
    where user_id = p_user_id and dedupe_key = p_dedupe_key
  ) then
    return;
  end if;
  insert into notifications (user_id, boat_id, type, title, body, link, dedupe_key, created_at)
  values (p_user_id, p_boat_id, p_type, p_title, p_body, p_link, p_dedupe_key, now());
end;
$fbody$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0026';
  end if;
end $$;

commit;
