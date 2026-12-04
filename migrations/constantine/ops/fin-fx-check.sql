-- F5 (FIN_FX) ilk hafta günlük kontrol (PARCA-F5 §9 adım 9). Salt okuma; kişisel veri yok (yalnız sayılar ve kodlar).
--   sudo -u postgres psql -d constantine -X -f /var/www/api/migrations/constantine/ops/fin-fx-check.sql
\echo '--- son 7 günün kur çekimleri (tetik × sonuç × hata kodu)'
select (attempted_at at time zone 'Europe/Istanbul')::date as gun, trigger, ok, coalesce(error_code, '-') as hata, count(*) as n,
       max(bulletin_date) as bulten
  from fin.fx_fetch_log where attempted_at > now() - interval '7 days'
 group by 1, 2, 3, 4 order by 1 desc, 2, 3;
\echo '--- bugünün kur sağlığı'
select fin.fx_health((now() at time zone 'Europe/Istanbul')::date);
\echo '--- korunan nesne (boş olmalı) ve drift sayısı (0 olmalı)'
select audit._guard_broken() as guard_broken, (select count(*) from fin.drift()) as drift;
\echo '--- F5 hareket türleri (son 7 gün)'
select kind, currency, rate_source, count(*) as n
  from fin.movement where created_at > now() - interval '7 days' and (kind in ('tip','tip_payout','change','card_fee') or rate_source <> 'booking')
 group by 1, 2, 3 order by 1, 2, 3;
\echo '--- para birimleri ve ayarlar'
select code, minor_exponent, active, added_by is not null as eklenen from fin.currency order by code;
select key, value, updated_at from fin.setting order by key;
