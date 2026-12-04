-- 0039 GERİ ALMA (3 Ara 2026): kasa damgası, gider bekçisi ve eşitleme kalkar; expenses.boat_id yeniden NOT NULL.
-- Teknesiz (Merkez) gider varsa DURUR (spec §10.3): önce yönetici Merkez giderlerini bir tekneye atar (Giderler › Düzelt)
-- ya da 0039 yerinde kalır ve yalnız bayrak kapatılmaz (PARCA-F7 §9.1 b). Damgalanmış account_id değerleri KALIR (zararsız;
-- yeniden açılışta tek seferlik damga yalnız boşları doldurur). Sıra (§9.1): F8 kapalı → bu dosya → FIN_KASA satırı silinir +
-- restart. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0039_fin_kasa_on.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
do $$ begin
  if exists (select 1 from public.expenses e where e.boat_id is null) then
    raise exception '0039 down: Merkez gideri var; önce teknelere atayın (yönetici, Giderler › Düzenle) ya da 0039 yerinde kalsın';
  end if;
end $$;
drop trigger if exists fin_expenses_kasa_guard on public.expenses;
drop trigger if exists fin_expenses_kasa_sync on public.expenses;
do $$ begin
  if to_regclass('fin.movement') is not null then
    execute 'drop trigger if exists fin_movement_kasa_stamp on fin.movement';
  end if;
end $$;
drop function if exists fin.expenses_kasa_guard();
drop function if exists fin.expenses_kasa_sync();
drop function if exists fin.movement_kasa_stamp();
alter table public.expenses alter column boat_id set not null;
do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0039';
  end if;
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0039 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
