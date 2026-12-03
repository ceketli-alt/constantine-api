-- F3 ön kontrolü (PARCA-F3 §8 adım 2 ve 7). SALT OKUMA, yalnız SAYI basar (ad, telefon, e-posta yok).
--   sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-conflict-precheck.sql
-- (a) gelecekte (bugün dahil, İstanbul) tampon dahil çakışan çift sayısı — 0033'ten önce 0 OLMALI.
--     Tampon: 0032 kuruluysa fin.conflict_buffer (tekne + iki turun ürünü, büyüğü), değilse 15 dk. Tam günde 0.
-- (b) geçmiş çakışan çift sayısı (tampon 0; bilgi, 0033 bunlara dokunmaz)
-- (c) son 90 günde uç uca (bitiş = sonraki başlangıç) rezervasyon çifti sayısı (S-13: 15 dk tamponla engellenirdi)
-- (d) tekne başına takvim tazeliği (ad yerine sıra no; bağlı mı, en yeni veri kaç gün önce, 14 günden eski mi)
-- Çift: aynı tekne, en az bir tarafı rezervasyon (app_busy_source; iptal/ret hariç, tentative dahil).
begin transaction read only;
select (to_regprocedure('fin.conflict_buffer(uuid,uuid)') is not null) as has_buf \gset
\if :has_buf
with _cf_busy as (
  select x.*, (select b.product_id from public.bookings b where x.source = 'booking' and b.id = x.source_id) as product_id
    from public.app_busy_source(null, (now() at time zone 'Europe/Istanbul')::date - 2, null) x)
select 'a_gelecek_cift_tamponlu=' || count(*)
  from _cf_busy a join _cf_busy b on a.boat_id = b.boat_id and (a.source, a.source_id) < (b.source, b.source_id)
 where (a.source = 'booking' or b.source = 'booking')
   and greatest(a.date, b.date) >= (now() at time zone 'Europe/Istanbul')::date
   and a.starts_at < b.ends_at + make_interval(mins => case when a.all_day or b.all_day then 0
         else greatest(fin.conflict_buffer(a.boat_id, a.product_id), fin.conflict_buffer(b.boat_id, b.product_id)) end)
   and b.starts_at < a.ends_at + make_interval(mins => case when a.all_day or b.all_day then 0
         else greatest(fin.conflict_buffer(a.boat_id, a.product_id), fin.conflict_buffer(b.boat_id, b.product_id)) end);
\else
with _cf_busy as (select x.* from public.app_busy_source(null, (now() at time zone 'Europe/Istanbul')::date - 2, null) x)
select 'a_gelecek_cift_tamponlu(15)=' || count(*)
  from _cf_busy a join _cf_busy b on a.boat_id = b.boat_id and (a.source, a.source_id) < (b.source, b.source_id)
 where (a.source = 'booking' or b.source = 'booking')
   and greatest(a.date, b.date) >= (now() at time zone 'Europe/Istanbul')::date
   and a.starts_at < b.ends_at + make_interval(mins => case when a.all_day or b.all_day then 0 else 15 end)
   and b.starts_at < a.ends_at + make_interval(mins => case when a.all_day or b.all_day then 0 else 15 end);
\endif
with _cf_busy as (select x.* from public.app_busy_source(null, (now() at time zone 'Europe/Istanbul')::date - 2, null) x)
select 'a_gelecek_cift_tampon0=' || count(*)
  from _cf_busy a join _cf_busy b on a.boat_id = b.boat_id and (a.source, a.source_id) < (b.source, b.source_id)
 where (a.source = 'booking' or b.source = 'booking')
   and greatest(a.date, b.date) >= (now() at time zone 'Europe/Istanbul')::date
   and a.starts_at < b.ends_at and b.starts_at < a.ends_at;
with p as (select * from public.app_busy_source(null, null, (now() at time zone 'Europe/Istanbul')::date - 1))
select 'b_gecmis_cift_tampon0=' || count(*)
  from p a join p b on a.boat_id = b.boat_id and (a.source, a.source_id) < (b.source, b.source_id)
 where (a.source = 'booking' or b.source = 'booking')
   and a.starts_at < b.ends_at and b.starts_at < a.ends_at;
with p as (select * from public.app_busy_source(null, (now() at time zone 'Europe/Istanbul')::date - 91, (now() at time zone 'Europe/Istanbul')::date)
            where source = 'booking' and not all_day)
select 'c_son90gun_uc_uca_cift=' || count(*)
  from p a join p b on a.boat_id = b.boat_id and a.source_id <> b.source_id and a.ends_at = b.starts_at;
select 'd_tekne_' || row_number() over (order by bo.created_at, bo.id)
       || ' aktif=' || bo.active || ' agency_only=' || bo.agency_only
       || ' bagli=' || (bo.google_calendar_connected or bo.sync_enabled)
       || ' veri_yasi_gun=' || coalesce(extract(day from now() - greatest(bo.google_last_sync_at, bo.sync_last_run_at,
            (select max(s.synced_at) from public.boat_busy_slots s where s.boat_id = bo.id)))::int::text, 'yok')
       || ' uyari=' || (not (bo.google_calendar_connected or bo.sync_enabled)
            or coalesce(greatest(bo.google_last_sync_at, bo.sync_last_run_at,
                 (select max(s.synced_at) from public.boat_busy_slots s where s.boat_id = bo.id)) < now() - interval '14 days', true))
  from public.boats bo
 order by bo.created_at, bo.id;
rollback;
