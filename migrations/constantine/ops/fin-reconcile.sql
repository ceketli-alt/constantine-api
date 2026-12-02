-- SPEC-FIN §2.7 "Yeniden açma", §4.12 — fin/reconcile'ın psql hali (salt okuma; kişisel veri basmaz: yalnız uuid ve toplamlar).
-- Bayrak yeniden açılmadan ve 0030 yeniden uygulanmadan önce TEMİZ olmalı (drift = 0). Değilse her rezervasyon yönetici
-- tarafından Finans ekranından "Bağla" (fin/adopt) ile kayda bağlanır.
--   cd / && sudo -u postgres psql -d constantine -XAt -v ON_ERROR_STOP=1 < /var/www/api/migrations/constantine/ops/fin-reconcile.sql
-- (postgres kullanıcısı /root altını okuyamaz; dosya stdin'den verilir.)
begin transaction read only;
\pset footer off
select 'fin_installed=' || (to_regclass('fin.movement') is not null);
select 'ledger_on_0030=' || exists (select 1 from pg_trigger t where t.tgrelid = 'public.bookings'::regclass and t.tgname = 'fin_ledger_guard');
select 'movements=' || count(*) from fin.movement;
select 'bookings_with_movements=' || count(distinct booking_id) from fin.movement;
-- (1) özet ≠ hareket
select 'drift=' || count(*) from fin.drift();
select 'drift_row=' || d.booking_id || ' cols=' || array_to_string(d.cols, ',') from fin.drift() d;
-- (2) hareketsiz ama hareket kaydı başladıktan sonra ödeme sütunu değişmiş rezervasyonlar (eski akış yazdı)
select 'untracked_changes=' || count(distinct c.row_key)
  from audit.change c
 where c.table_schema = 'public' and c.table_name = 'bookings' and c.op in ('U', 'I')
   and c.changed_cols && fin._ledger_cols()
   and c.tx_time > (select min(m.created_at) from fin.movement m)
   and not exists (select 1 from fin.movement m where m.booking_id::text = c.row_key);
select 'untracked_row=' || x.row_key from (
  select distinct c.row_key
    from audit.change c
   where c.table_schema = 'public' and c.table_name = 'bookings' and c.op in ('U', 'I')
     and c.changed_cols && fin._ledger_cols()
     and c.tx_time > (select min(m.created_at) from fin.movement m)
     and not exists (select 1 from fin.movement m where m.booking_id::text = c.row_key)
   order by 1) x;
-- (3) 3+ farklı tahsil eden (hesaplaşmanın iki yuva sınırı; Hareketler sayfası kesin dökümü gösterir)
select 'three_plus_row=' || t.booking_id || ' holders=' || t.n
  from (select m.booking_id, count(distinct m.holder_profile_id) n
          from fin.movement m
         where m.kind = any(fin._counted_kinds()) and fin._is_slot(m)
           and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
         group by 1 having count(distinct m.holder_profile_id) >= 3 order by 1) t;
-- (4) sınıflandırılmış fazla tahsilat (rezervasyon para biriminde: overpay_minor o birimde) ve indirim toplamları (canlı satırlar)
select 'overpay ' || m.overpay_class || ' ' || coalesce(bk.currency, m.currency) || ' n=' || count(*) || ' minor=' || sum(m.overpay_minor)
  from fin.movement m left join public.bookings bk on bk.id = m.booking_id
 where m.overpay_class is not null and m.kind <> 'reversal'
   and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
 group by m.overpay_class, coalesce(bk.currency, m.currency) order by 1;
select 'discount ' || m.currency || ' n=' || count(*) || ' minor=' || sum(m.amount_minor)
  from fin.movement m
 where m.kind = 'discount' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
 group by m.currency order by 1;
select 'guard_broken=' || coalesce(audit._guard_broken(), '');
rollback;
