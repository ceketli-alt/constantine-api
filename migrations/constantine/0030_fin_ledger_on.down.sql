-- 0030 GERİ ALMA (2 Ara 2026): defter dışı yazma (eski akış) yeniden açılır. Veri değişmez; hareketler fin'de kalır.
-- Sıra (SPEC-FIN §4.12): önce bu dosya, sonra FIN_LEDGER satırı silinir + restart. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0030_fin_ledger_on.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
drop trigger if exists fin_ledger_guard on public.bookings;
drop trigger if exists fin_ledger_resync on public.bookings;
drop function if exists fin.bookings_ledger_guard();
drop function if exists fin.bookings_ledger_resync();
do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0030';
  end if;
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0030 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
