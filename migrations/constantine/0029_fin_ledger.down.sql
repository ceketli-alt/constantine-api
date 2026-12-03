-- 0029 GERİ ALMA (2 Ara 2026). 0030 down'dan SONRA çalışır (0030 kuruluysa DURUR). F3 kuruluysa (0032) da DURUR:
-- önce 0033 down, 0032 down. F4 kuruluysa (0034) da DURUR: önce 0035 down, 0034 down. F5 kuruluysa (0036) da DURUR:
-- önce 0036 down.
-- fin.movement'ta satır varsa DURUR. Bilerek düşürmek için:
--   1) dışa aktar:
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.movement) to '/root/arsiv/fin-<tarih>/movement.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0029_fin_ledger.down.sql
-- audit.change'teki fin.movement geçmiş satırları kalır (değişiklik geçmişi silinmez).
-- 0029'un guarded_object satırlarını ve tracked_table satırını siler, fin şemasını düşürür. İki kez çalıştırılabilir.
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
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.bookings'::regclass and t.tgname in ('fin_ledger_guard', 'fin_ledger_resync')) then
    raise exception '0029 down: önce 0030 down';
  end if;
  -- F3 (0032/0033) aynı fin şemasında: şema cascade ile düşerken F3 tablolarını sessizce silmesin (PARCA-F3 §9 S-17).
  if to_regclass('fin.conflict_setting') is not null then
    raise exception '0029 down: önce 0033 / 0032 down';
  end if;
  -- 3 Ara 2026 (F4): şema cascade ile talep tablolarını ve iade/iadesiz satırlarını sessizce silmesin.
  if to_regclass('fin.cancel_request') is not null then
    raise exception '0029 down: önce 0035 / 0034 down';
  end if;
  -- 3 Ara 2026 (F6): aşağıdaki `drop schema fin cascade` 0037'nin ortaklık tablolarını sessizce silerdi.
  if to_regclass('fin.partnership') is not null or to_regclass('fin.settlement_rule') is not null then
    raise exception '0029 down: önce 0037 down';
  end if;
  -- 3 Ara 2026 (F5): `drop schema fin cascade` 0036 tablolarını ve bookings/expenses/channel_settlements FK'lerini sessizce
  -- düşürürdü; para birimi CHECK'leri geri gelmezdi.
  if to_regclass('fin.currency') is not null then
    raise exception '0029 down: önce 0036 down';
  end if;
  if to_regclass('fin.movement') is not null then
    execute 'select exists (select 1 from fin.movement)' into v_full;
    if v_full and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
      raise exception '0029 down: fin.movement dolu; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın';
    end if;
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0029';
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin' and table_name = 'movement';
  end if;
end $$;

drop schema if exists fin cascade;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0029 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
