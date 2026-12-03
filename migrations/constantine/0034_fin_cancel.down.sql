-- 0034 GERİ ALMA (3 Ara 2026). 0035 down'dan SONRA çalışır (0035 kuruluysa DURUR).
-- fin.movement'ta iade / iadesiz kapora (refund / forfeit) satırı varsa HER ZAMAN DURUR: para satırı silinmez, CHECK geri
-- konamaz; taban yerinde kalmalı (bayrağı kapatmak için 0035 down yeterli).
-- Talep tablolarından biri doluysa DURUR. Bilerek düşürmek için:
--   1) dışa aktar:
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.cancel_request) to '/root/arsiv/fin-<tarih>/cancel_request.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.change_request) to '/root/arsiv/fin-<tarih>/change_request.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0034_fin_cancel.down.sql
-- audit.change'teki geçmiş satırları kalır (değişiklik geçmişi silinmez).
-- fin.movement CHECK'lerinden ve fin._counted_kinds()'ten F4 türlerini çıkarır (F5 kurulu değilse 0029 metni, damga '0029';
-- kuruluysa F5 türleri ve açık biçim kalır, damga '0036'); tabloları ve 0034 fonksiyonlarını
-- ADLA düşürür; 0034 korunan nesne satırlarını ve iki tracked_table satırını siler. İki kez çalıştırılabilir.
\if :{?fin_drop_ok}
\else
\set fin_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
select set_config('cy.fin_drop_ok', :'fin_drop_ok', true) as fin_drop_ok \gset

-- 3 Ara 2026 (F8): 0040 fin.settlement_rule.legacy_absorb_to, fin._cx_milat ve fin.account'a bağlı; önce 0040 down.
do $$ begin
  if to_regprocedure('fin._settlement_lines(uuid,date,date)') is not null then
    raise exception '0034 down: F8 (0040) kurulu; önce 0040 down';
  end if;
end $$;

do $$
declare v_full boolean := false;
begin
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.bookings'::regclass and t.tgname = 'fin_bookings_cancel_guard')
     or to_regprocedure('fin.bookings_cancel_guard()') is not null then
    raise exception '0034 down: önce 0035 down';
  end if;
  if to_regclass('fin.movement') is not null then
    execute $q$select exists (select 1 from fin.movement where kind in ('refund','forfeit'))$q$ into v_full;
    if v_full then
      raise exception '0034 down: iade/iadesiz hareketi var; taban yerinde kalmalı (0035 down yeterli)';
    end if;
  end if;
  if to_regclass('fin.cancel_request') is not null then
    execute 'select exists (select 1 from fin.cancel_request) or exists (select 1 from fin.change_request)' into v_full;
    if v_full and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
      raise exception '0034 down: fin.cancel_request / fin.change_request dolu; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın';
    end if;
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object g
     where g.added_by = '0034'
        or (g.schema_name = 'fin' and g.kind in ('table', 'trigger')
            and split_part(g.name, '.', 1) in ('cancel_request', 'change_request'))
        or (g.schema_name = 'fin' and g.kind = 'trigger' and g.name = 'movement.fin_movement_cancel_guard')
        or (g.schema_name = 'fin' and g.kind = 'function'
            and (g.name like 'fin.\_cx\_%' or split_part(g.name, '(', 1) in ('fin.cancel_open', 'fin.cancel_state',
                 'fin.request_decide', 'fin.cancel_revert', 'fin.change_open', 'fin.requests_list', 'fin.cancel_report',
                 'fin.request_table_guard', 'fin.movement_cancel_guard')));
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin' and table_name in ('cancel_request', 'change_request');
  end if;
end $$;

do $$ begin
  if to_regclass('fin.movement') is not null then
    execute 'drop trigger if exists fin_movement_cancel_guard on fin.movement';
  end if;
  if to_regclass('fin.cancel_request') is not null then
    execute 'drop trigger if exists fin_request_guard on fin.cancel_request';
  end if;
  if to_regclass('fin.change_request') is not null then
    execute 'drop trigger if exists fin_request_guard on fin.change_request';
  end if;
end $$;

do $$
declare f text;
begin
  if to_regnamespace('fin') is null then return; end if;
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cx\_%' or p.proname in ('cancel_open','cancel_state','request_decide','cancel_revert',
                 'change_open','requests_list','cancel_report','request_table_guard','movement_cancel_guard'))
            and p.proname <> '_cx_fields_ok' loop
    execute format('drop function %s', f);
  end loop;
end $$;
-- Fonksiyonlar talep satır tipine bağlı (önce onlar); change_request CHECK'i fin._cx_fields_ok'a bağlı (tablodan sonra).
drop table if exists fin.change_request;
drop table if exists fin.cancel_request;
drop function if exists fin._cx_fields_ok(jsonb);

-- fin.movement CHECK'leri ve fin._counted_kinds() (ortak sözleşme, PARCA-F5 §3.4): F4 türleri listeden çıkar, diğer kurulu
-- dilimin (F5) türleri ve sırası kalır; movement_kind_rules_cancel düşer. F5 kurulu değilse 0029 metni AYNEN (pg_dump eşitliği);
-- kuruluysa açık biçimli movement_kind_rules F5'e ait olduğu için kalır.
do $do$
declare v_def text; v_kinds text[]; v_k text[];
begin
  if to_regclass('fin.movement') is null then return; end if;
  execute 'alter table fin.movement drop constraint if exists movement_kind_rules_cancel';
  if to_regclass('fin.currency') is null then
    execute 'alter table fin.movement drop constraint if exists movement_kind_check';
    execute $q$alter table fin.movement add constraint movement_kind_check check (kind in ('collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount','reversal'))$q$;
    execute 'alter table fin.movement drop constraint if exists movement_kind_rules';
    execute $q$alter table fin.movement add constraint movement_kind_rules check (
    (kind = 'collection' and amount_minor > 0 and booking_id is not null
       and method in ('cash','transfer','card','other') and cash_effect and not derived)
 or (kind in ('legacy_deposit','legacy_paid') and amount_minor >= 0 and derived and cash_effect)
 or (kind = 'legacy_adjust' and derived and reason is not null and cash_effect)
 or (kind = 'agency' and method = 'agency' and not cash_effect and amount_minor >= 0)
 or (kind = 'discount' and amount_minor > 0 and method is null and not cash_effect and reason is not null)
 or (kind = 'reversal' and reverses_id is not null and reason is not null))$q$;
    execute $q$create or replace function fin._counted_kinds() returns text[]
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select array['collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount']::text[]
$$$q$;
  else
    select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
     where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
    v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
    if cardinality(v_kinds) = 0 then raise exception '0034 down: movement_kind_check okunamadı'; end if;
    if v_kinds && array['refund','forfeit'] then
      v_kinds := array(select k from unnest(v_kinds) with ordinality u(k, o) where k not in ('refund','forfeit') order by o);
      execute 'alter table fin.movement drop constraint if exists movement_kind_check';
      execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                     (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
    end if;
    v_k := fin._counted_kinds();
    if 'refund' = any(v_k) then
      v_k := array(select k from unnest(v_k) with ordinality u(k, o) where k <> 'refund' order by o);
      execute 'create or replace function fin._counted_kinds() returns text[] language sql immutable security definer '
           || 'set search_path = pg_catalog, pg_temp as '
           || quote_literal(E'\n  select array[' || (select string_agg(quote_literal(k), ',' order by o) from unnest(v_k) with ordinality u(k, o))
                            || E']::text[]\n');
    end if;
  end if;
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  if to_regclass('audit.guarded_object') is not null then
    perform audit._guard_put('function', 'fin', 'fin._counted_kinds()', case when to_regclass('fin.currency') is null then '0029' else '0036' end);
  end if;
end $do$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0034 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
