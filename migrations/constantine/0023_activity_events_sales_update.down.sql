-- 0023 GERİ ALMA (1 Ara 2026). 0020 down'dan ÖNCE çalışır.
-- Sonuç: crm_activity_events_upd yeniden yalnız SA (0019 ifadesi), activity_events guard tetiği ve
-- fonksiyonu yok, app_is_iso_timestamp / app_metadata_sans_completion yok, app_guard_version() 3 ise 2'ye döner (2 değilse dokunulmaz).
-- Veri değişmez. Kod tarafı: API (rls.ts GUARD_MIN_VERSION) sürüm 3'ü görmeyince activity_events'i
-- enforce'ta shadow'a düşürür (güvenli taraf); partner güncellemesi constantine_user ile sürer.
-- İki kez çalıştırılabilir. Testte: up → down → down sonrası `pg_dump -s` 0020 sonrası şemayla aynı.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0023_activity_events_sales_update.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
set local role constantine_user;

drop trigger if exists crm_guard_rls on public.activity_events;
drop function if exists public.crm_guard_activity_events();

drop policy if exists crm_activity_events_upd on public.activity_events;
create policy crm_activity_events_upd on public.activity_events for update to crm_rest
  using ((select public.app_is_admin())) with check ((select public.app_is_admin()));

drop function if exists public.app_is_iso_timestamp(text);
drop function if exists public.app_metadata_sans_completion(jsonb);

do $$
begin
  if to_regprocedure('public.app_guard_version()') is not null and public.app_guard_version() = 3 then
    -- gövde 0020'dekiyle bayt bayt aynı (pg_dump -s karşılaştırması)
    execute 'create or replace function public.app_guard_version() returns integer'
      || ' language sql immutable set search_path = public, pg_temp as $b$' || E'\n  select 2\n' || '$b$';
    execute 'revoke all on function public.app_guard_version() from public';
  end if;
end $$;

commit;
