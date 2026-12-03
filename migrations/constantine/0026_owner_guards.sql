-- 0026 — Sahibe özel işlerin DB kısıtları (2 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/sahip/SPEC-OWNER.md Sürüm 2 §4.1–§4.3, §4.7, §6.3, §11 (K3, K2a).
-- Önkoşul: 0019/0020 (crm_guard_profiles, deleted_records), 0024, 0025.
--
-- NE YAPAR (bütün tetikleyiciler claim tabanlı; DB rolünden bağımsız → RLS_MODE off/shadow/enforce hepsinde aynı)
--   Ortak giriş: crm_owner boş → hiçbir şey (K2a); claim yok → sistem (cron, işçi, psql bakımı) geçer;
--   claim var → app_is_owner() ise sahip, değilse (geçersiz claim dahil) sahip değil.
--   0  audit.is_privileged_person(uuid) (Sürüm 3, OWN-R1): "yetkili kişi" tek tanım = profil rolü super_admin/partner/
--      accountant YA DA boat_assignments'ta partner/accountant satırı. crm_audit'e boat_assignments SELECT'i verilir.
--      Madde 17 (active/email), auth.users kapısı ve API şifre kapısı bunu kullanır.
--   1  crm_owner_guard_profiles (profiles, BEFORE I/U/D): yetkili rol (super_admin/partner/accountant) vermek/almak,
--      bu rollerle profil açmak, SA profiline dokunmak (yönetici kendi satırında yalnız full_name /
--      daily_digest_enabled), sahibin profiline sahip dışında dokunmak, profil silmek, hesaplaşma alanları
--      (settlement_share_pct / settlement_view_access), partner/muhasebecinin active/email'i, profil id'si → yalnız sahip.
--      Sahip de kendini pasif / rolsüz / silinmiş yapamaz (crm_guard_owner_self_lock).
--   2  crm_owner_guard_boat_assignments: partner/muhasebeci tekne rolü ve sahibin atamaları yalnız sahip.
--   3  crm_owner_guard_auth_users (auth.users, BEFORE U/D): hedef sahip ya da yetkili kişi ise şifre,
--      e-posta, ban, silme yalnız sahip; sahip kendi auth satırını silemez / banlayamaz.
--      Sürüm 3 (F3): claim'siz (sistem) yazmada hedef sahip ya da SA ise şifre değişikliği yalnız session_user =
--      postgres (psql bakımı); OWNER_LAYER kapalıyken admin-set-password'ün claim'siz yazması sahibi açmaz.
--   4  crm_owner_guard_settings: app_config, system_email_credentials, activity_weights, badge_definitions yazması yalnız sahip.
--      Sürüm 5 (S2): tek istisna 'sales.cron_enabled' → 'false' (satış otomasyonunu durdurma) sahip dışı aktif super_admin
--      ve ortağa açık; başlatma ve anahtarı silme yalnız sahip.
--   5  crm_owner_guard_purge: boats DELETE yalnız sahip (basamaklı silme sır tablosuna gidiyor).
--   6  crm_owner_guard_events (activity_events BEFORE I/U/D; Sürüm 3 OWN-R3/R4): 'owner_undo' ve 'admin_%' olayını
--      yazmak (INSERT) ya da böyle bir satırı değiştirmek / bu türe çevirmek (UPDATE) yalnız geri alma içinde sahip;
--      'admin_%' INSERT'i ayrıca sistem (sunucu). Bu satırları silmek yalnız sahip.
--   7  restore_deleted_record: sahip satırı varken claim'li çağrı yalnız sahip (crm_guard_owner_restore); satır yokken bugünkü SA kuralı.
--   8  fn_log_activity, notify_unique: cy.undoing = '1' iken hiçbir şey yazmaz (geri almada puan/bildirim yok). GUC boşken birebir aynı.
--      Sürüm 3 (OWN-R6): üçünde search_path = public, pg_temp (pg_temp açıkça en sonda).
--   9  Yeni nesneler ve gövdesi değişen üç fonksiyon audit.guarded_object'e parmak iziyle yazılır (DDL bekçisi).
-- Hata: 42501 + constraint crm_guard_owner_* (mapRestError'ün ^crm_(guard|rpc|gate)_ süzgecine uyar).
--
-- NE ZAMAN DEVREYE GİRER: crm_owner'a satır eklenince (ops/owner-set.sql). Satır yokken davranış aynı.
-- UYGULAMA (postgres olarak, set role YOK; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0026_owner_guards.sql
-- Geri alma: 0026_owner_guards.down.sql (0027 down'dan SONRA).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.crm_guard_profiles()') is null or to_regclass('public.deleted_records') is null then
    raise exception '0026: önkoşul yok (0019/0020)';
  end if;
  if to_regprocedure('public.app_is_owner()') is null or to_regprocedure('audit.log_change()') is null then
    raise exception '0026: önkoşul yok (0024/0025)';
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 0 yetkili kişi (OWN-R1)
-- ─────────────────────────────────────────────────────────────────────────────
grant select on public.boat_assignments to crm_audit;

create or replace function audit.is_privileged_person(p_uid uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p_uid is not null and (
    exists (select 1 from public.profiles p
             where p.id = p_uid and p.role in ('super_admin'::public.user_role, 'partner'::public.user_role, 'accountant'::public.user_role))
    or exists (select 1 from public.boat_assignments a
                where a.user_id = p_uid and a.role in ('partner'::public.boat_role, 'accountant'::public.boat_role)))
$$;
alter function audit.is_privileged_person(uuid) owner to crm_audit;
revoke all on function audit.is_privileged_person(uuid) from public;
grant execute on function audit.is_privileged_person(uuid) to constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1 profiles
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.crm_owner_guard_profiles() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner    uuid := public.app_owner_id();
  v_claim    text := public.app_claim_state();
  v_me       uuid;
  v_is_owner boolean;
  priv constant text[] := array['super_admin','partner','accountant'];
begin
  if v_owner is null or v_claim = 'none' then return coalesce(new, old); end if;   -- K2a, sistem
  v_is_owner := public.app_is_owner();
  v_me := case when v_claim = 'uuid' then current_setting('request.jwt.claim.sub', true)::uuid end;

  -- Sahibin satırı: yalnız sahip; sahip de kendini kilitleyemez.
  if tg_op <> 'INSERT' and old.id = v_owner then
    if not v_is_owner then
      raise exception 'Sahibin hesabına yalnız sahip dokunabilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_profile';
    end if;
    if tg_op = 'DELETE' or new.id is distinct from old.id
       or new.role <> 'super_admin'::public.user_role or new.active is not true then
      raise exception 'Sahip kendi hesabını pasif, rolsüz ya da silinmiş yapamaz.'
        using errcode = '42501', constraint = 'crm_guard_owner_self_lock';
    end if;
    return new;
  end if;
  if v_is_owner then return coalesce(new, old); end if;

  if tg_op = 'DELETE' then
    raise exception 'Personel kaydını yalnız sahip silebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_profile_delete';
  end if;
  if tg_op = 'INSERT' then
    if new.role::text = any(priv) then
      raise exception 'Yönetici, ortak ya da muhasebeci hesabını yalnız sahip açabilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_role', column = 'role';
    end if;
    if new.settlement_share_pct is not null or new.settlement_view_access is distinct from false then
      raise exception 'Hesaplaşma yetkisini ve payını yalnız sahip verebilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_settlement';
    end if;
    return new;
  end if;
  -- UPDATE
  if old.role = 'super_admin'::public.user_role then
    if old.id is distinct from v_me
       or cardinality(audit._changed_cols(to_jsonb(old), to_jsonb(new), array['full_name','daily_digest_enabled'])) > 0 then
      raise exception 'Yönetici hesabına yalnız sahip dokunabilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_sa_profile';
    end if;
    return new;
  end if;
  if new.id is distinct from old.id then
    raise exception 'Profil kimliğini yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_role', column = 'id';
  end if;
  if new.role is distinct from old.role and (old.role::text = any(priv) or new.role::text = any(priv)) then
    raise exception 'Yönetici, ortak ve muhasebeci rolünü yalnız sahip verebilir ya da alabilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_role', column = 'role';
  end if;
  if new.settlement_share_pct is distinct from old.settlement_share_pct
     or new.settlement_view_access is distinct from old.settlement_view_access then
    raise exception 'Hesaplaşma yetkisini ve payını yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_settlement';
  end if;
  if (new.active is distinct from old.active or new.email is distinct from old.email)
     and (old.role::text = any(priv) or audit.is_privileged_person(old.id)) then
    raise exception 'Ortak ve muhasebeci hesabını yalnız sahip açıp kapatabilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_priv_profile';
  end if;
  return new;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2 boat_assignments
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.crm_owner_guard_boat_assignments() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner uuid := public.app_owner_id();
  priv constant text[] := array['partner','accountant'];
begin
  if v_owner is null or public.app_claim_state() = 'none' then return coalesce(new, old); end if;
  if public.app_is_owner() then return coalesce(new, old); end if;
  if tg_op <> 'INSERT' and (old.role::text = any(priv) or old.user_id = v_owner) then
    raise exception 'Ortak ve muhasebeci tekne atamasını ve sahibin atamalarını yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_assignment';
  end if;
  if tg_op <> 'DELETE' and (new.role::text = any(priv) or new.user_id = v_owner) then
    raise exception 'Ortak ve muhasebeci tekne rolünü yalnız sahip verebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_assignment';
  end if;
  return coalesce(new, old);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3 auth.users
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.crm_owner_guard_auth_users() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner uuid := public.app_owner_id();
begin
  if v_owner is null then return coalesce(new, old); end if;
  if public.app_claim_state() = 'none' then
    -- Sistem yazması (F3): sahip / SA şifresini yalnız psql bakımı (postgres) değiştirir. Uygulamanın claim'siz
    -- yolu (OWNER_LAYER kapalıyken admin-set-password, 2FA commit'i) sahip satırı varken bu hedeflerde düşer.
    if tg_op = 'UPDATE' and session_user <> 'postgres'
       and (new.password_hash is distinct from old.password_hash or new.encrypted_password is distinct from old.encrypted_password)
       and (old.id = v_owner or exists (select 1 from public.profiles p where p.id = old.id and p.role = 'super_admin'::public.user_role)) then
      raise exception 'Sahip ve yönetici şifresi yalnız sahibin isteğiyle değişir.'
        using errcode = '42501', constraint = 'crm_guard_owner_auth';
    end if;
    return coalesce(new, old);
  end if;
  if public.app_is_owner() then
    if old.id = v_owner and (tg_op = 'DELETE'
         or (new.banned_until is distinct from old.banned_until and new.banned_until is not null)
         or (new.deleted_at is distinct from old.deleted_at and new.deleted_at is not null)) then
      raise exception 'Sahip kendi hesabını silemez ya da kilitleyemez.'
        using errcode = '42501', constraint = 'crm_guard_owner_self_lock';
    end if;
    return coalesce(new, old);
  end if;
  if old.id = v_owner or audit.is_privileged_person(old.id) then
    if tg_op = 'DELETE'
       or new.password_hash is distinct from old.password_hash
       or new.encrypted_password is distinct from old.encrypted_password
       or new.email is distinct from old.email
       or new.banned_until is distinct from old.banned_until
       or new.deleted_at is distinct from old.deleted_at
       or new.id is distinct from old.id then
      raise exception 'Bu hesabın giriş bilgilerini yalnız sahip değiştirebilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_auth';
    end if;
  end if;
  return coalesce(new, old);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4 ayar tabloları, 5 tekne silme, 6 olay taklidi
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.crm_owner_guard_settings() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.app_owner_id() is null or public.app_claim_state() = 'none' then return coalesce(new, old); end if;
  if public.app_is_owner() then return coalesce(new, old); end if;
  -- Sürüm 5 (S2, sahip kararı 2 Ara): satış otomasyonunun ACİL DURDURMASI sahip dışı aktif super_admin ve ortağa
  -- (profil rolü partner) açık. Dar istisna: yalnız app_config, yalnız 'sales.cron_enabled' anahtarı, yalnız value'nun
  -- kapalı değeri 'false' (tam bu metin: API okuyucusu 'true'/'1' dışını kapalı, FE okuyucusu yalnız 'false'yi kapalı
  -- sayar; ikisinin de kapalı saydığı tek biçim 'false'). Anahtar değiştirilemez. BAŞLATMA ('false' dışı her değer)
  -- ve anahtarın silinmesi (silinince okuyucular "açık" varsayar) yalnız sahip.
  if tg_table_name = 'app_config' and tg_op in ('INSERT', 'UPDATE') then
    if new.key = 'sales.cron_enabled' and new.value = 'false' and public.app_claim_state() = 'uuid' then
      if tg_op = 'INSERT' or old.key = 'sales.cron_enabled' then
        if exists (select 1 from public.profiles p
                    where p.id = current_setting('request.jwt.claim.sub', true)::uuid and p.active is true
                      and p.role in ('super_admin'::public.user_role, 'partner'::public.user_role)) then
          return new;
        end if;
      end if;
    end if;
    if new.key = 'sales.cron_enabled' or (tg_op = 'UPDATE' and old.key = 'sales.cron_enabled') then
      raise exception 'Satış otomasyonunu yalnız sahip başlatabilir; durdurmak (kapatmak) yönetici ve ortağa açık.'
        using errcode = '42501', constraint = 'crm_guard_owner_settings';
    end if;
  elsif tg_table_name = 'app_config' then
    -- DELETE (alanlara yalnız app_config dalında erişilir: fonksiyon dört tabloda ortak)
    if old.key = 'sales.cron_enabled' then
      raise exception 'Satış otomasyonu anahtarını yalnız sahip silebilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_settings';
    end if;
  end if;
  raise exception 'Sistem ayarlarını yalnız sahip değiştirebilir.'
    using errcode = '42501', constraint = 'crm_guard_owner_settings';
end $$;

create or replace function public.crm_owner_guard_purge() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.app_owner_id() is null or public.app_claim_state() = 'none' then return old; end if;
  if not public.app_is_owner() then
    raise exception 'Tekneyi yalnız sahip silebilir; pasife almak için düzenleyin.'
      using errcode = '42501', constraint = 'crm_guard_owner_purge';
  end if;
  return old;
end $$;

create or replace function public.crm_owner_guard_events() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_prot_new boolean := false;
  v_prot_old boolean := false;
  v_undo_owner boolean;
begin
  if public.app_owner_id() is null or public.app_claim_state() = 'none' then return coalesce(new, old); end if;
  if tg_op <> 'DELETE' then v_prot_new := new.event_type = 'owner_undo' or new.event_type like 'admin\_%'; end if;
  if tg_op <> 'INSERT' then v_prot_old := old.event_type = 'owner_undo' or old.event_type like 'admin\_%'; end if;
  if not (v_prot_new or v_prot_old) then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then
    -- Kanıt satırı: yalnız sahip siler (profil silmesinin basamağı dahil; profil silmesi zaten sahibe özel).
    if not public.app_is_owner() then
      raise exception 'Yönetim ve geri alma olaylarını yalnız sahip silebilir.'
        using errcode = '42501', constraint = 'crm_guard_owner_event';
    end if;
    return old;
  end if;
  -- INSERT / UPDATE: yalnız sahibin geri alması (silinmiş olayı geri koyma, geri almanın kendi olayı).
  v_undo_owner := coalesce(current_setting('cy.undoing', true), '') = '1' and public.app_is_owner();
  if not v_undo_owner then
    if (tg_op = 'INSERT' and new.event_type = 'owner_undo') or (tg_op = 'UPDATE' and 'owner_undo' in (new.event_type, old.event_type)) then
      raise exception 'Bu olay türünü yalnız sahibin geri alması yazar.'
        using errcode = '42501', constraint = 'crm_guard_owner_event';
    end if;
    raise exception 'Yönetim olaylarını yalnız sunucu yazar.'
      using errcode = '42501', constraint = 'crm_guard_owner_event';
  end if;
  return new;
end $$;

do $$
declare f text;
begin
  foreach f in array array['public.crm_owner_guard_profiles()', 'public.crm_owner_guard_boat_assignments()',
                           'public.crm_owner_guard_auth_users()', 'public.crm_owner_guard_settings()',
                           'public.crm_owner_guard_purge()', 'public.crm_owner_guard_events()'] loop
    execute format('alter function %s owner to crm_audit', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

drop trigger if exists crm_owner_guard on public.profiles;
create trigger crm_owner_guard before insert or update or delete on public.profiles
  for each row execute function public.crm_owner_guard_profiles();
drop trigger if exists crm_owner_guard on public.boat_assignments;
create trigger crm_owner_guard before insert or update or delete on public.boat_assignments
  for each row execute function public.crm_owner_guard_boat_assignments();
drop trigger if exists crm_owner_guard on auth.users;
create trigger crm_owner_guard before update or delete on auth.users
  for each row execute function public.crm_owner_guard_auth_users();
drop trigger if exists crm_owner_guard on public.app_config;
create trigger crm_owner_guard before insert or update or delete on public.app_config
  for each row execute function public.crm_owner_guard_settings();
drop trigger if exists crm_owner_guard on public.system_email_credentials;
create trigger crm_owner_guard before insert or update or delete on public.system_email_credentials
  for each row execute function public.crm_owner_guard_settings();
drop trigger if exists crm_owner_guard on public.activity_weights;
create trigger crm_owner_guard before insert or update or delete on public.activity_weights
  for each row execute function public.crm_owner_guard_settings();
drop trigger if exists crm_owner_guard on public.badge_definitions;
create trigger crm_owner_guard before insert or update or delete on public.badge_definitions
  for each row execute function public.crm_owner_guard_settings();
drop trigger if exists crm_owner_guard_purge on public.boats;
create trigger crm_owner_guard_purge before delete on public.boats
  for each row execute function public.crm_owner_guard_purge();
drop trigger if exists crm_owner_guard_events on public.activity_events;
create trigger crm_owner_guard_events before insert or update or delete on public.activity_events
  for each row execute function public.crm_owner_guard_events();

-- ─────────────────────────────────────────────────────────────────────────────
-- 7, 8 gövdesi değişen fonksiyonlar (constantine_user'da kalır; gövde guarded_object'te sabit)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.restore_deleted_record(p_id bigint)
 returns text
 language plpgsql security definer set search_path = public, pg_temp
as $fbody$
declare
  v_uid  uuid := auth.uid();
  r      deleted_records%rowtype;
  x      deleted_records%rowtype;
  v_ids  uuid[];
  n_extra int := 0;
begin
  if v_uid is not null then
    if public.app_owner_id() is not null then
      if not public.app_is_owner() then
        raise exception 'Geri alma yalnız sahibe açık.' using errcode = '42501', constraint = 'crm_guard_owner_restore';
      end if;
    elsif not exists (select 1 from profiles where id = v_uid and role = 'super_admin') then
      raise exception 'Geri alma yalnız yönetici (super_admin) içindir';
    end if;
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
 language plpgsql security definer set search_path = public, pg_temp
as $fbody$
DECLARE
  v_points   int;
  v_category text;
BEGIN
  IF current_setting('cy.undoing', true) = '1' THEN RETURN; END IF;  -- 0026: sahip geri alması puan yazmaz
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
 language plpgsql security definer set search_path = public, pg_temp
as $fbody$
begin
  if current_setting('cy.undoing', true) = '1' then return; end if;  -- 0026: sahip geri alması bildirim yazmaz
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

-- ─────────────────────────────────────────────────────────────────────────────
-- 9 korunan nesneler
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare v text;
begin
  foreach v in array array['public.crm_owner_guard_profiles()', 'public.crm_owner_guard_boat_assignments()',
                           'public.crm_owner_guard_auth_users()', 'public.crm_owner_guard_settings()',
                           'public.crm_owner_guard_purge()', 'public.crm_owner_guard_events()',
                           'public.restore_deleted_record(bigint)',
                           'public.fn_log_activity(uuid,text,text,uuid,uuid,jsonb)',
                           'public.notify_unique(uuid,uuid,text,text,text,text,text)'] loop
    perform audit._guard_put('function', 'public', v, '0026');
  end loop;
  perform audit._guard_put('function', 'audit', 'audit.is_privileged_person(uuid)', '0026');
  foreach v in array array['profiles.crm_owner_guard', 'boat_assignments.crm_owner_guard', 'app_config.crm_owner_guard',
                           'system_email_credentials.crm_owner_guard', 'activity_weights.crm_owner_guard',
                           'badge_definitions.crm_owner_guard', 'boats.crm_owner_guard_purge',
                           'activity_events.crm_owner_guard_events'] loop
    perform audit._guard_put('trigger', 'public', v, '0026');
  end loop;
  perform audit._guard_put('trigger', 'auth', 'users.crm_owner_guard', '0026');
end $$;

commit;
