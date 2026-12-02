-- 0035 GERİ ALMA (3 Ara 2026): iptal / silme / tutar bekçileri kalkar (eski akış: formdan iptal, REST silme).
-- Veri değişmez; talepler ve iade/iadesiz satırları fin'de kalır. Sıra (PARCA-F4 §8.1): önce bu dosya, sonra FIN_CANCEL
-- satırı silinir + restart. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0035_fin_cancel_on.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
drop trigger if exists fin_bookings_cancel_guard on public.bookings;
drop trigger if exists fin_expenses_cancel_guard on public.expenses;
do $$ begin
  if to_regclass('fin.movement') is not null then
    execute 'drop trigger if exists fin_movement_cancelled_guard on fin.movement';
  end if;
end $$;
drop function if exists fin.bookings_cancel_guard();
drop function if exists fin.expenses_cancel_guard();
drop function if exists fin.movement_cancelled_guard();
do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0035';
  end if;
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0035 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
