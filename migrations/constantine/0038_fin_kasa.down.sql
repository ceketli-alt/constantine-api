-- 0038 GERİ ALMA (3 Ara 2026). Önce 0039 down (kuruluysa DURUR), F8 açıksa önce F8 kapatılır.
-- HER DURUMDA DURUR (fin_drop_ok bunu aşmaz): fin.movement'ta kasa satırı varsa (transfer / exchange / handover / adjust /
--   expense_payment türü, ya da account_id veya expense_id dolu satır): hareketler silinmez; geri dönüş yolu 0039 down + bayrağı
--   kapatmaktır, 0038 yerinde kalır (F4/F5 deseni; PARCA-F7 §9.1 d).
-- Kasa tablolarında tohum dışı satır varsa (sayım, düzeltme talebi, teslim, dağıtım, planlanan kaynak; tembel açılmış ya da
-- yöneticinin eklediği hesap) DURUR. Bilerek düşürmek için:
--   1) dışa aktar (her tablo için):
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.account) to '/root/arsiv/fin-<tarih>/account.csv' csv header"
--      (fin.count, fin.adjust_request, fin.handover, fin.merkez_allocation, fin.expense_source aynı biçimde)
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0038_fin_kasa.down.sql
-- audit.change'teki geçmiş satırları kalır.
-- Sıra: guarded_object / tracked_table satırları → fin.movement bekçisi → görünüm → fonksiyonlar → fin.movement kısıtları
--   (movement_scope 0029 metnine; tür listesinden kasa türleri çıkar, sıra korunur) → dizinler ve iki sütun → tablolar.
--   İki kez çalıştırılabilir.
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
    raise exception '0038 down: F8 (0040) kurulu; önce 0040 down';
  end if;
end $$;

do $$
declare v_kasa boolean := false; v_extra boolean := false;
begin
  if exists (select 1 from pg_trigger t where t.tgname in ('fin_movement_kasa_stamp', 'fin_expenses_kasa_guard', 'fin_expenses_kasa_sync')) then
    raise exception '0038 down: önce 0039 down';
  end if;
  if exists (select 1 from pg_attribute a where a.attrelid = to_regclass('fin.movement') and a.attname = 'expense_id' and not a.attisdropped) then
    execute $q$select exists (select 1 from fin.movement m where m.kind in ('transfer','exchange','handover','adjust','expense_payment')
                  or m.account_id is not null or m.expense_id is not null)$q$ into v_kasa;
    if v_kasa then
      raise exception '0038 down: kasa hareketi (hesaplı satır) var; down çalışmaz (geri dönüş = 0039 down + FIN_KASA kapatmak, 0038 yerinde kalır)';
    end if;
  end if;
  if to_regclass('fin.account') is not null then
    execute $q$select exists (select 1 from fin.count) or exists (select 1 from fin.adjust_request) or exists (select 1 from fin.handover)
                  or exists (select 1 from fin.merkez_allocation) or exists (select 1 from fin.expense_source)
                  or exists (select 1 from fin.account a where a.created_by is not null or a.owner_kind not in ('boat','merkez')
                               or (a.owner_kind = 'merkez' and not a.is_default)
                               or (a.owner_kind = 'boat' and exists (select 1 from public.boats b where b.id = a.boat_id and b.agency_only)))$q$
      into v_extra;
    if v_extra and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
      raise exception '0038 down: kasa tablolarında tohum dışı satır var; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın';
    end if;
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0038';
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin'
       and table_name in ('account', 'count', 'adjust_request', 'handover', 'merkez_allocation', 'expense_source');
  end if;
end $$;

do $$
declare f text; v_def text; v_kinds text[];
begin
  if to_regclass('fin.movement') is not null then
    execute 'drop trigger if exists fin_movement_kasa_guard on fin.movement';
  end if;
  for f in select unnest(array['account','count','adjust_request','handover','merkez_allocation','expense_source']) loop
    if to_regclass('fin.' || f) is not null then
      execute format('drop trigger if exists fin_kasa_guard on fin.%I', f);
    end if;
  end loop;
  execute 'drop view if exists fin.balance';
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = to_regnamespace('fin')
            and (p.proname like '\_kasa\_%' or p.proname like 'kasa\_%'
                 or p.proname in ('expense_approve','expense_amend','expense_payments','expense_payment_set','expense_resync',
                                  '_expense_pay','_expense_unpay','_expense_live','merkez_allocate','merkez_allocations',
                                  'movement_kasa_guard')) loop
    execute 'drop function ' || f;
  end loop;
  if to_regclass('fin.movement') is not null then
    execute 'alter table fin.movement drop constraint if exists movement_kind_rules_kasa';
    execute 'alter table fin.movement drop constraint if exists movement_expense';
    execute 'alter table fin.movement drop constraint if exists movement_kasa_milat';
    execute 'alter table fin.movement drop constraint if exists movement_account_fk';
    execute 'alter table fin.movement drop constraint if exists movement_scope';
    execute 'alter table fin.movement add constraint movement_scope check (num_nonnulls(booking_id, boat_id) = 1)';
    select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
     where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
    v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
    if cardinality(v_kinds) = 0 then raise exception '0038 down: movement_kind_check okunamadı'; end if;
    if v_kinds && array['transfer','exchange','handover','adjust','expense_payment'] then
      v_kinds := array(select k from unnest(v_kinds) with ordinality u(k, o)
                        where k not in ('transfer','exchange','handover','adjust','expense_payment') order by o);
      execute 'alter table fin.movement drop constraint if exists movement_kind_check';
      execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                     (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
    end if;
    execute 'drop index if exists fin.movement_account';
    execute 'drop index if exists fin.movement_expense';
    execute 'alter table fin.movement drop column if exists expense_id';
    execute 'alter table fin.movement drop column if exists negative_ok';
  end if;
  execute 'drop table if exists fin.expense_source';
  execute 'drop table if exists fin.merkez_allocation';
  execute 'drop table if exists fin.adjust_request';
  execute 'drop table if exists fin.count';
  execute 'drop table if exists fin.handover';
  execute 'drop table if exists fin.account';
end $$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0038 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
