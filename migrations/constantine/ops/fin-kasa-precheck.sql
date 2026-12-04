-- F7 ön kontrolü (PARCA-F7 §9 adım 1). SALT OKUMA, yalnız SAYI basar (ad, telefon, e-posta yok).
--   sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-kasa-precheck.sql
-- (a) fin.movement iş günü >= 2026-12-01: tür × nakit etkisi × hesap (account_id) boş/dolu sayıları (0039 tek seferlik damga
--     beklenen sayısı: nakit etkili, bahşiş dışı, hesapsız satırlar)
-- (b) eski sütunlarda Aralık tarihli kapora/ödeme olup hiç hareketi olmayan rezervasyon (3 Ara canlı: 0) → §9 adım 7
-- (c) teknesiz gider (0 beklenir), Aralık onaylı gider sayısı
-- (d) aktif kendi tekne (3) ve aktif para birimi (4) → tohum = tekne × para birimi × 2 + para birimi × 2
-- (e) tracked_table / guarded_object sayıları (0038 öncesi 60 / 396; sonrası tracked 66)
begin transaction read only;
select (to_regclass('fin.movement') is not null) as has_mv, (to_regclass('fin.currency') is not null) as has_cur,
       (to_regclass('fin.account') is not null) as has_kasa \gset
\if :has_mv
select 'a_' || x.t || '=' || x.n from (
  select m.kind || '_' || case when m.cash_effect then 'nakit' else 'nakitsiz' end || '_' ||
         case when m.account_id is not null then 'hesapli' else 'hesapsiz' end as t, count(*) as n
    from fin.movement m where m.business_date >= date '2026-12-01' group by 1) x order by 1;
select 'a_damgalanacak=' || count(*) from fin.movement m
 where m.business_date >= date '2026-12-01' and m.cash_effect and m.kind not in ('tip', 'tip_payout') and m.account_id is null;
select 'b_aralik_eski_sutun_hareketsiz=' || count(*) from public.bookings b
 where (b.deposit_date >= date '2026-12-01' or b.payment_date >= date '2026-12-01') and b.payment_status::text <> 'pending'
   and not exists (select 1 from fin.movement m where m.booking_id = b.id);
\else
select 'a_fin_yok=1';
select 'b_aralik_eski_sutun=' || count(*) from public.bookings b
 where (b.deposit_date >= date '2026-12-01' or b.payment_date >= date '2026-12-01') and b.payment_status::text <> 'pending';
\endif
select 'c_teknesiz_gider=' || count(*) from public.expenses where boat_id is null;
select 'c_aralik_onayli_gider=' || count(*) from public.expenses where date >= date '2026-12-01' and status = 'approved';
select 'd_aktif_kendi_tekne=' || count(*) from public.boats where active is true and agency_only is not true;
\if :has_cur
select 'd_aktif_para_birimi=' || count(*) from fin.currency where active;
\endif
select 'e_tracked=' || count(*) from audit.tracked_table;
select 'e_guarded=' || count(*) from audit.guarded_object;
\if :has_kasa
select 'f_hesap=' || count(*) from fin.account;
\endif
commit;
