-- Sahip satırını gösterir (değiştirmez). İsteğe bağlı -v uid=<uuid> ile o kullanıcı için app_is_owner() yoklaması.
--   sudo -u postgres psql -d constantine -f migrations/constantine/ops/owner-show.sql [-v uid=<uuid>]
select o.user_id, o.set_at, o.set_by, p.role::text as role, p.active
  from public.crm_owner o left join public.profiles p on p.id = o.user_id;
\if :{?uid}
begin;
select set_config('request.jwt.claim.sub', (:'uid')::uuid::text, true) as claim \gset
select public.app_is_owner() as is_owner;
rollback;
\endif
