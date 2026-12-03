-- F8 pilot günlük kontrolü (PARCA-F8 §6.2, §10 adım 12; 31 Ara'ya kadar her gün). SALT OKUMA, yalnız SAYI.
--   sudo -u postgres psql -d constantine -XAt -v cutover=2026-12-01 -f /var/www/api/migrations/constantine/ops/fin-cutover-check.sql
-- Beklenen: drift 0, kasa_drift 0, anlık görüntü adayı 0 (geçişten sonra F1 her tahsilatta tembel taşır), boş-absorb kural sayısı =
-- ortaklıklı tekne sayısı, bekçi boş, her teknede sıfır toplam sapması 0.
\if :{?cutover}
\else
\set cutover 2026-12-01
\endif
begin transaction read only;
select 'drift=' || count(*) from fin.drift();
select 'kasa_drift=' || fin.kasa_drift();
select 'anlik_goruntu_adayi=' || count(*) from public.bookings b
 where b.date >= :'cutover'::date and b.payment_status::text <> 'pending' and b.status::text <> 'cancelled'
   and not exists (select 1 from fin.movement m where m.booking_id = b.id);
select 'bos_absorb_kural=' || count(*) from fin.settlement_rule where absorb_to_profile_id is null;
select 'ortaklikli_tekne=' || count(distinct boat_id) from fin.partnership;
select 'hatirlatici_24s_' || n.type || '=' || count(*) from public.notifications n
 where n.created_at > now() - interval '24 hours' and n.type in ('kapora_reminder', 'outstanding_balance', 'tour_start_collect', 'tour_end_warning')
 group by n.type order by 1;
select 'guard_broken=' || coalesce(audit._guard_broken(), '');
-- tekne: satır türü sayıları ve sıfır toplam sapması. Satır düzeyinde Net + Σpos + havuz katkısı yalnız rev (−taban) ve gap
-- (taban − tutar) satırlarından gelir (diğer türler bir yere girip öbüründen çıkar) → sapma = Σ gap(taban − tutar) − Σ rev(taban) = 0.
with t as (select b.id as boat from public.boats b where exists (select 1 from fin.partnership p where p.boat_id = b.id)),
l as (select t.boat, x.* from t, fin._settlement_lines(t.boat, :'cutover'::date,
        (date_trunc('month', (now() at time zone 'Europe/Istanbul')::date) + interval '1 month - 1 day')::date) x)
select 'tekne_' || left(l.boat::text, 8) || '_' || l.kind || '=' || count(*) from l group by l.boat, l.kind order by 1;
with t as (select b.id as boat from public.boats b where exists (select 1 from fin.partnership p where p.boat_id = b.id)),
l as (select t.boat, x.* from t, fin._settlement_lines(t.boat, :'cutover'::date,
        (date_trunc('month', (now() at time zone 'Europe/Istanbul')::date) + interval '1 month - 1 day')::date) x)
select 'sifir_toplam_sapma_' || left(t.boat::text, 8) || '=' ||
       coalesce((select sum(case l.kind when 'gap' then l.base_minor - l.amount_minor when 'rev' then -l.base_minor else 0 end)
                   from l where l.boat = t.boat), 0)
  from t order by 1;
commit;
