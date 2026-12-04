-- F7 §9 adım 7 (Mert kararı): 1 Ara ve sonrası tarihli ESKİ SÜTUN tahsilatlarını (kapora / ödeme) deftere tembel taşıma ile alır.
-- Varsayılan KURU ÇALIŞTIRMA (yalnız sayı basar, yazmaz). 3 Ara canlı ölçümü: 0 rezervasyon.
--   kuru:  sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-kasa-legacy-dec.sql
--   yaz:   sudo -u postgres psql -d constantine -XAt -v apply=1 -v actor=<sahip uuid> -f .../fin-kasa-legacy-dec.sql
-- Yazma: her rezervasyon için fin._migrate_legacy(b, actor) (F1 tembel taşıma; satırlar eski sütun tarihiyle yazılır). 0039
-- kuruluysa damga tetikleyicisi satırları hesaba bağlar; değilse 0039'un tek seferlik damgası bağlar. Rezervasyon başına kilit.
\if :{?apply}
\else
\set apply 0
\endif
\if :{?actor}
\else
\set actor ''
\endif
begin;
set local lock_timeout = '3s';
create temp table _kasa_legacy on commit drop as
select b.id from public.bookings b
 where (b.deposit_date >= date '2026-12-01' or b.payment_date >= date '2026-12-01') and b.payment_status::text <> 'pending'
   and not exists (select 1 from fin.movement m where m.booking_id = b.id);
select 'aday_rezervasyon=' || count(*) from _kasa_legacy;
select set_config('cy.kasa_actor', :'actor', true) \gset
\if :apply
do $$
declare r record; b public.bookings; n int := 0; v_actor uuid := nullif(current_setting('cy.kasa_actor', true), '')::uuid;
begin
  if v_actor is null then raise exception 'actor (sahip uuid) gerekli: -v actor=<uuid>'; end if;
  for r in select id from _kasa_legacy order by id loop
    select * into b from public.bookings x where x.id = r.id for update;
    n := n + fin._migrate_legacy(b, v_actor);
    perform fin.apply_booking_summary(b.id);
  end loop;
  raise notice 'yazilan_satir=%', n;
end $$;
\endif
commit;
