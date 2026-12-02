-- Kırık cam (SPEC-2FA §11.5): bütün SA'lar kilitli ve kurtarma kodu yokken TEK kişinin 2FA'sını sıfırlar.
-- Kullanım (yalnız constantine DB'si):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v uid=<uuid> -c 'set role constantine_user' \
--     -f migrations/constantine/ops/mfa-breakglass.sql
-- Tek transaction: factors + pending_factors + recovery_codes silinir, session_floor gen+1,
-- admin_actions (actor = sıfır uuid, mfa_reset), activity_events admin_mfa_reset critical {breakglass:true}.
-- Sonda etkilenen satır sayıları yazdırılır. Bellekteki şifre kilidi kalır: 15 dk bekle ya da restart.
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '3s';
select set_config('mfa.breakglass_uid', (:'uid')::uuid::text, true) as hedef;
do $$ begin
  if not exists (select 1 from auth.users where id = current_setting('mfa.breakglass_uid')::uuid) then
    raise exception 'breakglass: kullanıcı yok';
  end if;
end $$;
with f as (delete from mfa.factors where user_id = current_setting('mfa.breakglass_uid')::uuid returning 1),
     p as (delete from mfa.pending_factors where user_id = current_setting('mfa.breakglass_uid')::uuid returning 1),
     r as (delete from mfa.recovery_codes where user_id = current_setting('mfa.breakglass_uid')::uuid returning 1),
     g as (insert into mfa.session_floor (user_id, gen) values (current_setting('mfa.breakglass_uid')::uuid, 1)
           on conflict (user_id) do update set gen = mfa.session_floor.gen + 1, bumped_at = now() returning gen),
     a as (insert into mfa.admin_actions (actor_id, target_id, action)
           values ('00000000-0000-0000-0000-000000000000', current_setting('mfa.breakglass_uid')::uuid, 'mfa_reset') returning 1),
     e as (insert into public.activity_events (user_id, event_type, category, points, target_type, target_id, metadata)
           values (current_setting('mfa.breakglass_uid')::uuid, 'admin_mfa_reset', 'critical', 0, 'profile',
                   current_setting('mfa.breakglass_uid')::uuid, '{"breakglass": true}'::jsonb) returning 1)
select (select count(*) from f) as factors, (select count(*) from p) as pending, (select count(*) from r) as recovery_codes,
       (select gen from g) as gen, (select count(*) from a) as admin_actions, (select count(*) from e) as events;
commit;
