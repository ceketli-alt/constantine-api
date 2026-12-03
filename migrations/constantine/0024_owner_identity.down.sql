-- 0024 GERİ ALMA (2 Ara 2026). 0025 down'dan SONRA çalışır (audit şeması crm_audit'e ait).
-- crm_owner doluysa durur: önce ops/owner-clear.sql. crm_audit başka nesneye sahip değilse rol de düşer.
-- İki kez çalıştırılabilir. Testte: up → down → down sonrası `pg_dump -s` 0023 sonrası şemayla aynı.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0024_owner_identity.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regclass('public.crm_owner') is not null then
    if exists (select 1 from public.crm_owner) then
      raise exception '0024 down: crm_owner dolu; önce ops/owner-clear.sql';
    end if;
  end if;
  if to_regnamespace('audit') is not null then
    raise exception '0024 down: audit şeması duruyor; önce 0025 down';
  end if;
end $$;

drop table if exists public.crm_owner;
drop function if exists public.crm_owner_guard();
drop function if exists public.app_is_owner();
drop function if exists public.app_owner_id();
drop function if exists public.app_claim_state();

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_audit') then
    execute 'revoke all on public.profiles from crm_audit';
    execute 'revoke all on public.deleted_records from crm_audit';
    if not exists (select 1 from pg_class where relowner = 'crm_audit'::regrole)
       and not exists (select 1 from pg_proc where proowner = 'crm_audit'::regrole)
       and not exists (select 1 from pg_namespace where nspowner = 'crm_audit'::regrole)
       and not exists (select 1 from pg_type where typowner = 'crm_audit'::regrole) then
      execute 'drop role crm_audit';
    end if;
  end if;
end $$;

commit;
