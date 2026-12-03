-- F8 ön kontrolü (PARCA-F8 §6.1, §10 adım 1). SALT OKUMA, yalnız SAYI basar (ad, telefon, e-posta yok).
--   sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-cutover-precheck.sql [-v cutover=2026-12-01]
-- (a) mutabakat: fin.drift() satırı, izlenmemiş değişiklik (fin.reconcile kuralıyla; claim'siz), fin.kasa_drift()
-- (b) anlık görüntü adayı (tur ≥ geçiş, pending değil, hareketsiz) ve atlanacak iptal / fiyatsız ödendi (3 Ara canlı: 0)
-- (c) settlement_rule: tekne × absorb dolu/boş; legacy_absorb_to sütunu var mı (0040)
-- (d) hatırlatıcı adayları (geçişten itibaren): kapora (7 gün), kalan (30 gün), bugünkü tur uyarısı; aktif alıcı sayısı
-- (e) push yolu: net.http_post saplama mı, pg_net uzantısı var mı; (f) tracked / guarded sayıları
\if :{?cutover}
\else
\set cutover 2026-12-01
\endif
begin transaction read only;
select (to_regclass('fin.movement') is not null) as has_mv, (to_regclass('fin.account') is not null) as has_kasa,
       (to_regclass('fin.settlement_rule') is not null) as has_rule,
       exists (select 1 from pg_attribute where attrelid = to_regclass('fin.settlement_rule') and attname = 'legacy_absorb_to'
                 and not attisdropped) as has_0040 \gset
\if :has_mv
select 'a_drift=' || count(*) from fin.drift();
select 'a_izlenmemis=' || count(distinct c.row_key) from audit.change c
 where c.table_schema = 'public' and c.table_name = 'bookings' and c.op in ('U', 'I') and c.changed_cols && fin._ledger_cols()
   and c.tx_time > (select min(m.created_at) from fin.movement m)
   and not exists (select 1 from fin.movement m where m.booking_id::text = c.row_key);
\if :has_kasa
select 'a_kasa_drift=' || fin.kasa_drift();
\endif
select v.t from (
  select count(*) filter (where b.status::text <> 'cancelled') as a, count(*) filter (where b.status::text = 'cancelled') as c,
         count(*) filter (where b.status::text <> 'cancelled' and b.payment_status::text = 'paid' and round(coalesce(b.total_price, 0) * 100) = 0
                            and b.payment_method is distinct from 'agency_collected') as f
    from public.bookings b
   where b.date >= :'cutover'::date and b.payment_status::text <> 'pending'
     and not exists (select 1 from fin.movement m where m.booking_id = b.id)) x
  cross join lateral (values (1, 'b_aday=' || x.a), (2, 'b_atlanacak_iptal=' || x.c), (3, 'b_atlanacak_fiyatsiz=' || x.f)) v(o, t)
 order by v.o;
\else
select 'a_fin_yok=1';
\endif
\if :has_rule
\if :has_0040
select 'c_kural_' || case when r.absorb_to_profile_id is null then 'bos' else 'dolu' end || '=' || count(*)
  from fin.settlement_rule r group by r.absorb_to_profile_id is null order by 1;
select 'c_legacy_absorb_to=1';
\else
select 'c_kural_dolu=' || count(*) from fin.settlement_rule;
select 'c_legacy_absorb_to=0';
\endif
select 'c_ortaklikli_tekne=' || count(distinct boat_id) from fin.partnership;
\endif
select 'd_kapora_aday=' || count(*) from public.bookings b
 where b.status::text in ('draft', 'confirmed') and coalesce(b.approval_status, 'approved') = 'approved' and b.payment_status::text = 'pending'
   and b.date between (now() at time zone 'Europe/Istanbul')::date and (now() at time zone 'Europe/Istanbul')::date + 7
   and b.date >= :'cutover'::date;
select 'd_kalan_aday=' || count(*) from public.bookings b
 where b.status::text in ('confirmed', 'completed') and coalesce(b.approval_status, 'approved') = 'approved'
   and b.payment_status::text in ('pending', 'deposit') and b.date < (now() at time zone 'Europe/Istanbul')::date
   and b.date >= greatest((now() at time zone 'Europe/Istanbul')::date - 30, :'cutover'::date);
select 'd_tur_uyarisi_bugun=' || count(*) from public.bookings b
 where b.status::text in ('confirmed', 'completed') and b.approval_status = 'approved' and b.payment_status::text = 'deposit'
   and b.date = (now() at time zone 'Europe/Istanbul')::date and b.date >= :'cutover'::date;
select 'd_aktif_super_admin=' || count(*) from public.profiles where role::text = 'super_admin' and active is true;
select 'e_http_post_saplama=' || coalesce((select (p.prosrc ~* 'select\s+0') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                             where n.nspname = 'net' and p.proname = 'http_post' limit 1)::text, 'yok');
select 'e_pg_net=' || exists (select 1 from pg_extension where extname = 'pg_net');
select 'f_tracked=' || count(*) from audit.tracked_table;
select 'f_guarded=' || count(*) from audit.guarded_object;
commit;
