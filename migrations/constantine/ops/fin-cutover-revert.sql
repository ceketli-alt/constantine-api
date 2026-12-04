-- F8 geçiş kuralını geri alır (PARCA-F8 §6.3, §11 b). YAZAR: yalnız 0040 down'dan önce ve sahip ekrandan ("Geçişi geri al")
-- yapamıyorsa. postgres oturumuyla (fin.pship_guard postgres'i geçirir); değişiklik geçmişinde görünür.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 [-v boat=<uuid>] -f /var/www/api/migrations/constantine/ops/fin-cutover-revert.sql
-- boat verilmezse boş-absorb satırı olan bütün tekneler. Sonunda her teknede fin._pship_violation null olmalı (değilse geri sarılır).
\if :{?boat}
\else
\set boat ''
\endif
begin;
set local lock_timeout = '3s';
select 'geri_alinan_tekne=' || count(fin._cutover_unsplit(b.id)) from public.boats b
 where (nullif(:'boat', '') is null or b.id = nullif(:'boat', '')::uuid)
   and exists (select 1 from fin.settlement_rule r where r.boat_id = b.id and r.absorb_to_profile_id is null);
do $$ declare v text; b uuid; begin
  for b in select distinct boat_id from fin.settlement_rule loop
    v := fin._pship_violation(b);
    if v is not null then raise exception 'fin-cutover-revert: tutarsız (%): %', b, v; end if;
  end loop;
end $$;
select 'kalan_bos_absorb=' || count(*) from fin.settlement_rule where absorb_to_profile_id is null;
commit;
