-- 0024 — Sahip kimliği (2 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/sahip/SPEC-OWNER.md Sürüm 2 §3.1, §3.2, §11 (K1, K2a).
--
-- NE YAPAR
--   1  crm_audit rolü: NOLOGIN, NOINHERIT, BYPASSRLS. Hiçbir rol bu role üye yapılmaz; BYPASSRLS yalnız
--      crm_audit'e ait SECURITY DEFINER fonksiyonların gövdesinde geçerlidir (profiles RLS açık ve
--      policy'leri yalnız crm_rest'e; BYPASSRLS olmadan app_is_owner() sıfır satır görürdü: OWN-SEC-1).
--      Okuma grant'i yalnız profiles ve deleted_records.
--   2  public.crm_owner: tekil satır (singleton), user_id → profiles(id) ON DELETE RESTRICT.
--      Sahibi crm_audit; constantine_user / crm_rest / public'e HİÇBİR yetki yok. Migration satır EKLEMEZ:
--      açılış günü ops/owner-set.sql (kullanıcı id'si argüman) ekler. Satır yoksa bütün owner kısıtları
--      kapalıdır (K2a; 0026 tetikleyicileri ilk satırda döner).
--   3  public.app_claim_state() → 'none' | 'uuid' | 'invalid' (request.jwt.claim.sub; auth.uid() ile aynı kaynak).
--      public.app_owner_id() → sahip uuid'i ya da NULL.
--      public.app_is_owner() → istek kullanıcısı = sahip VE profili aktif VE super_admin.
--      Üçü de crm_audit'e ait (constantine_user CREATE OR REPLACE edemez: OWN-SEC-6; crm_audit EXECUTE'u
--      sahiplikten alır: R1); search_path = pg_catalog, pg_temp ve her ad şemalı.
--   4  crm_owner_guard (BEFORE INSERT/UPDATE/DELETE on crm_owner): claim'li her istek → 42501
--      crm_guard_owner_table; yeni user_id aktif super_admin değilse → crm_guard_owner_target.
--
-- NE ZAMAN DEVREYE GİRER: hiçbir davranış değişmez (crm_owner boş). Veri değişmez.
--
-- UYGULAMA (postgres olarak, set role YOK: rol, sahiplik değişiyor; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0024_owner_identity.sql
-- Geri alma: 0024_owner_identity.down.sql (crm_owner doluysa durur; önce ops/owner-clear.sql).
-- Yalnız constantine DB'sine uygulanır.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regclass('public.profiles') is null or to_regclass('public.deleted_records') is null then
    raise exception '0024: önkoşul yok (profiles / deleted_records)';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'crm_audit') then
    create role crm_audit nologin noinherit bypassrls;
  else
    alter role crm_audit nologin noinherit bypassrls;
  end if;
end $$;

grant select on public.profiles, public.deleted_records to crm_audit;

create table if not exists public.crm_owner (
  singleton boolean primary key default true check (singleton),
  user_id   uuid not null unique references public.profiles(id) on delete restrict,
  set_at    timestamptz not null default now(),
  set_by    text not null default session_user
);
alter table public.crm_owner owner to crm_audit;
revoke all on public.crm_owner from public;
revoke all on public.crm_owner from constantine_user;
revoke all on public.crm_owner from crm_rest;

create or replace function public.app_claim_state() returns text
language sql stable set search_path = pg_catalog, pg_temp as $$
  select case
    when coalesce(current_setting('request.jwt.claim.sub', true), '') = '' then 'none'
    when current_setting('request.jwt.claim.sub', true)
         ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then 'uuid'
    else 'invalid' end
$$;

create or replace function public.app_owner_id() returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.user_id from public.crm_owner o where o.singleton
$$;

create or replace function public.app_is_owner() returns boolean
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- plpgsql + erken dönüş: SQL fonksiyonunda planlayıcı seçicilik tahmini için current_setting(...)::uuid'i
  -- claim geçersizken de değerlendirip 22P02 atıyordu; geçersiz claim = sahip değil (false).
  if public.app_claim_state() <> 'uuid' then return false; end if;
  return exists (
    select 1 from public.crm_owner o join public.profiles p on p.id = o.user_id
    where o.user_id = current_setting('request.jwt.claim.sub', true)::uuid
      and p.active is true and p.role = 'super_admin'::public.user_role);
end $$;

create or replace function public.crm_owner_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.app_claim_state() <> 'none' then
    raise exception 'Sahip kaydı uygulamadan değiştirilemez.'
      using errcode = '42501', constraint = 'crm_guard_owner_table';
  end if;
  if tg_op <> 'DELETE' and not exists (
       select 1 from public.profiles p
        where p.id = new.user_id and p.active is true
          and p.role = 'super_admin'::public.user_role) then
    raise exception 'Sahip yalnız aktif bir yönetici (super_admin) olabilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_target';
  end if;
  return coalesce(new, old);
end $$;

alter function public.app_claim_state() owner to crm_audit;
alter function public.app_owner_id()    owner to crm_audit;
alter function public.app_is_owner()    owner to crm_audit;
alter function public.crm_owner_guard() owner to crm_audit;
revoke all on function public.app_claim_state(), public.app_owner_id(), public.app_is_owner(), public.crm_owner_guard() from public;
grant execute on function public.app_claim_state(), public.app_owner_id(), public.app_is_owner() to constantine_user, crm_rest;

drop trigger if exists crm_owner_guard on public.crm_owner;
create trigger crm_owner_guard before insert or update or delete on public.crm_owner
  for each row execute function public.crm_owner_guard();

commit;
