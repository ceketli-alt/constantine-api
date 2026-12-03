-- 0033 GERİ ALMA (3 Ara 2026): çakışma engeli anında kalkar. Veri değişmez (ayar, izin ve işaret geçmişi 0032'de kalır).
-- Sıra (PARCA-F3 §8.1): önce bu dosya, sonra FIN_CONFLICT satırı silinir + restart. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0033_fin_conflict_on.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
drop trigger if exists fin_bookings_conflict_guard on public.bookings;
drop function if exists fin.bookings_conflict_guard();
do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    -- ADLA da sil: 0029 sonradan yeniden çalıştırıldıysa fonksiyonun damgası '0029' olmuş olabilir.
    delete from audit.guarded_object g
     where g.added_by = '0033'
        or (g.kind = 'function' and g.schema_name = 'fin' and g.name = 'fin.bookings_conflict_guard()')
        or (g.kind = 'trigger' and g.schema_name = 'public' and g.name = 'bookings.fin_bookings_conflict_guard');
  end if;
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0033 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
