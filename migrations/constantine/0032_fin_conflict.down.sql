-- 0032 GERİ ALMA (3 Ara 2026). 0033 down'dan SONRA çalışır (0033 kuruluysa DURUR).
-- Üç tablodan biri doluysa DURUR. Bilerek düşürmek için:
--   1) dışa aktar:
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.conflict_setting) to '/root/arsiv/fin-<tarih>/conflict_setting.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.conflict_override) to '/root/arsiv/fin-<tarih>/conflict_override.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.booking_conflict) to '/root/arsiv/fin-<tarih>/booking_conflict.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0032_fin_conflict.down.sql
-- audit.change'teki geçmiş satırları kalır (değişiklik geçmişi silinmez).
-- 0032'nin korunan nesne satırlarını ADLA siler (0029 sonradan yeniden çalıştırıldıysa damga '0029' olabilir), üç
-- tracked_table satırını siler, tabloları ve 0032 fonksiyonlarını ADLA düşürür; fin şemasında başka nesne kalmadıysa
-- (F1 kurulu değilse) şemayı da düşürür (cascade YOK). İki kez çalıştırılabilir.
\if :{?fin_drop_ok}
\else
\set fin_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
select set_config('cy.fin_drop_ok', :'fin_drop_ok', true) as fin_drop_ok \gset

do $$
declare v_full boolean := false;
begin
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.bookings'::regclass and t.tgname = 'fin_bookings_conflict_guard')
     or to_regprocedure('fin.bookings_conflict_guard()') is not null then
    raise exception '0032 down: önce 0033 down';
  end if;
  if to_regclass('fin.conflict_setting') is not null then
    execute 'select exists (select 1 from fin.conflict_setting) or exists (select 1 from fin.conflict_override)
                    or exists (select 1 from fin.booking_conflict)' into v_full;
    if v_full and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
      raise exception '0032 down: fin.conflict_* dolu; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın';
    end if;
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object g
     where g.added_by = '0032'
        or (g.schema_name = 'fin' and g.kind in ('table', 'trigger')
            and split_part(g.name, '.', 1) in ('conflict_setting', 'conflict_override', 'booking_conflict'))
        or (g.schema_name = 'fin' and g.kind = 'function'
            and (g.name like 'fin.\_cf\_%' or split_part(g.name, '(', 1) in ('fin.conflict_buffer', 'fin.find_conflicts',
                 'fin.nearest_free', 'fin.conflict_check', 'fin.conflict_grant_override', 'fin.conflict_settings',
                 'fin.conflict_set_setting', 'fin.conflicts_list', 'fin.conflict_resolve', 'fin.conflict_table_guard')));
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin' and table_name in ('conflict_setting', 'conflict_override', 'booking_conflict');
  end if;
end $$;

drop table if exists fin.booking_conflict;
drop table if exists fin.conflict_override;
drop table if exists fin.conflict_setting;

do $$
declare f text;
begin
  if to_regnamespace('fin') is null then return; end if;
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cf\_%' or p.proname in ('conflict_buffer', 'find_conflicts', 'nearest_free', 'conflict_check',
                 'conflict_grant_override', 'conflict_settings', 'conflict_set_setting', 'conflicts_list', 'conflict_resolve',
                 'conflict_table_guard')) loop
    execute format('drop function %s', f);
  end loop;
  -- F1 kurulu değilse şema boş kalır → düşür (cascade yok: başka nesne varsa hata verir, sessizce silmez).
  if not exists (select 1 from pg_class c where c.relnamespace = 'fin'::regnamespace)
     and not exists (select 1 from pg_proc p where p.pronamespace = 'fin'::regnamespace)
     and not exists (select 1 from pg_type t where t.typnamespace = 'fin'::regnamespace) then
    drop schema fin;
  end if;
end $$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0032 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
