-- F4 ön kontrolü (PARCA-F4 §8 adım 2, 7 ve 9). SALT OKUMA, yalnız SAYI basar (ad, telefon, e-posta yok).
--   sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-cancel-precheck.sql
-- (a) iptal edilmiş rezervasyon sayısı (bilgi; 3 Ara 2026: 0)
-- (b) iptal edilmiş + paralı (canlı hareket ya da hareketsiz eski ödeme sütunu) + onaylı iptal talebi YOK — 0035'ten önce ve
--     yeniden açmadan önce 0 OLMALI (bayrak penceresinde REST'ten iptal edilmiş; SA fin/cancel "kayda bağla" ile bağlar)
-- (c) onaylı-geri alınmamış iptal talebi var ama hedef iptal / reddedilmiş değil (sahip geri alması ya da kapalı pencerede
--     eski formdan yeniden açılmış) — 0 OLMALI
-- (d) bekleyen talep sayısı (iptal + değişiklik)
-- (e) bugün ve sonrası, iptal dışı, paralı tur sayısı (bilgi)
-- 0034 kurulu değilse (c) ve (d) "yok" basar; (b) talep tablosu olmadan "hiç onaylı talep yok" sayılır.
begin transaction read only;
select (to_regclass('fin.cancel_request') is not null) as has_cx, (to_regclass('fin.movement') is not null) as has_mv \gset
select 'a_iptal_edilmis=' || count(*) from public.bookings where status = 'cancelled';
\if :has_mv
with paid as (
  select b.id from public.bookings b
   where b.status = 'cancelled'
     and (exists (select 1 from fin.movement m where m.booking_id = b.id and m.kind <> 'reversal'
                    and not exists (select 1 from fin.movement r where r.reverses_id = m.id))
          or (not exists (select 1 from fin.movement m where m.booking_id = b.id)
              and (b.payment_status <> 'pending' or coalesce(b.deposit_amount, 0) <> 0))))
\if :has_cx
select 'b_iptal_parali_talepsiz=' || count(*) from paid p
 where not exists (select 1 from fin.cancel_request c where c.target_kind = 'booking' and c.target_id = p.id and c.status = 'approved');
\else
select 'b_iptal_parali_talepsiz=' || count(*) from paid;
\endif
\else
select 'b_iptal_parali_talepsiz=' || count(*) from public.bookings b
 where b.status = 'cancelled' and (b.payment_status <> 'pending' or coalesce(b.deposit_amount, 0) <> 0);
\endif
\if :has_cx
select 'c_onayli_talep_hedef_acik=' || count(*) from fin.cancel_request c
  left join public.bookings b on c.target_kind = 'booking' and b.id = c.target_id
  left join public.expenses e on c.target_kind = 'expense' and e.id = c.target_id
 where c.status = 'approved' and coalesce(b.status::text, e.status::text, '') not in ('cancelled', 'rejected');
select 'd_bekleyen_talep=' || ((select count(*) from fin.cancel_request where status = 'pending')
                              + (select count(*) from fin.change_request where status = 'pending'));
\else
select 'c_onayli_talep_hedef_acik=yok (0034 kurulu değil)';
select 'd_bekleyen_talep=yok (0034 kurulu değil)';
\endif
select 'e_gelecek_parali_tur=' || count(*) from public.bookings b
 where b.status <> 'cancelled' and b.date >= (now() at time zone 'Europe/Istanbul')::date
   and (b.payment_status <> 'pending' or coalesce(b.deposit_amount, 0) <> 0);
rollback;
