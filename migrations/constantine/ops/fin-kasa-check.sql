-- F7 ilk hafta günlük kontrol (PARCA-F7 §9 adım 10). SALT OKUMA, yalnız SAYI basar.
--   sudo -u postgres psql -d constantine -XAt -f /var/www/api/migrations/constantine/ops/fin-kasa-check.sql
-- (a) eksi bakiyeli hesap sayısı (tür başına); (b) bekleyen teslim / sayım / düzeltme ve en yaşlısının gün sayısı;
-- (c) fin.kasa_drift() (reconcile (1)+(2)+(3)); (d) damgasız Aralık nakit satırı (0 OLMALI; 0039 kuruluyken);
-- (e) audit._guard_broken() (boş OLMALI); (f) bugünkü kasa hareketi sayısı tür başına.
begin transaction read only;
select 'a_eksi_' || x.k || '=' || x.n from (select a.owner_kind as k, count(*) as n from fin.balance b join fin.account a on a.id = b.account_id
 where b.balance_minor < 0 group by 1) x order by 1;
select 'a_eksi_toplam=' || count(*) from fin.balance where balance_minor < 0;
select 'b_bekleyen_teslim=' || count(*) || ' en_yasli_gun=' || coalesce(max(fin._today() - (requested_at at time zone 'Europe/Istanbul')::date), 0)
  from fin.handover where status = 'pending';
select 'b_bekleyen_sayim=' || count(*) || ' en_yasli_gun=' || coalesce(max(fin._today() - (counted_at at time zone 'Europe/Istanbul')::date), 0)
  from fin.count where status = 'pending';
select 'b_bekleyen_duzeltme=' || count(*) || ' en_yasli_gun=' || coalesce(max(fin._today() - (requested_at at time zone 'Europe/Istanbul')::date), 0)
  from fin.adjust_request where status = 'pending';
select 'c_kasa_drift=' || fin.kasa_drift();
select 'd_damgasiz_aralik_nakit=' || count(*) from fin._kasa_drift_rows() where item = 'unstamped';
select 'e_guard_broken=' || coalesce(audit._guard_broken(), '');
select 'f_bugun_' || x.k || '=' || x.n from (select kind as k, count(*) as n from fin.movement where business_date = fin._today()
   and kind in ('transfer','exchange','handover','adjust','expense_payment') group by 1) x order by 1;
commit;
