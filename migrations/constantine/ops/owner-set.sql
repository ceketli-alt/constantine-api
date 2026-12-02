-- Sahip satırını ekler / değiştirir (SPEC-OWNER Sürüm 2 §3.3). Yalnız sunucuda, postgres olarak:
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v uid=<kullanıcı uuid'i> -f migrations/constantine/ops/owner-set.sql
-- Tek transaction: profil aktif super_admin mi → değilse durur; satırı yazar; olumlu yol yoklaması
-- (aynı transaction'da claim = uid iken app_is_owner() = true) geçmezse durur. Dosyada kullanıcı değeri yok.
-- Bilgi için (değiştirmeden): ops/owner-show.sql
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '3s';
select set_config('cy.owner_uid', (:'uid')::uuid::text, true) as hedef \gset
do $$ begin
  if to_regclass('public.crm_owner') is null then raise exception 'owner-set: 0024 uygulanmamış'; end if;
  if not exists (select 1 from public.profiles p where p.id = current_setting('cy.owner_uid')::uuid
                  and p.active is true and p.role = 'super_admin') then
    raise exception 'owner-set: kullanıcı aktif super_admin değil';
  end if;
end $$;
insert into public.crm_owner(singleton, user_id) values (true, current_setting('cy.owner_uid')::uuid)
on conflict (singleton) do update set user_id = excluded.user_id, set_at = now(), set_by = session_user;
do $$
declare ok boolean;
begin
  perform set_config('request.jwt.claim.sub', current_setting('cy.owner_uid'), true);
  ok := public.app_is_owner();
  perform set_config('request.jwt.claim.sub', '', true);
  if ok is not true then raise exception 'owner-set: olumlu yol yoklaması başarısız (app_is_owner() = %)', ok; end if;
end $$;
select user_id, set_at, set_by from public.crm_owner;
commit;
