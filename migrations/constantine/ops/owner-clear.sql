-- Sahip satırını siler (geri dönüş; SPEC-OWNER Sürüm 2 §3.3). Sahip katmanının DB kısıtları kalkar, geçmiş kaydı sürer.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f migrations/constantine/ops/owner-clear.sql
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '3s';
delete from public.crm_owner;
select count(*) as kalan from public.crm_owner;
commit;
