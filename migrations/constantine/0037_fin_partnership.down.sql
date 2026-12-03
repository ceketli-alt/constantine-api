-- 0037 GERİ ALMA (3 Ara 2026). Önce FIN_PARTNERSHIP kapatılır (.env + restart); F8 açıksa önce F8 kapatılır.
-- Ortaklık tabloları tohumdan farklıysa (sahibin girdiği dönem, düzeltme, geri alma; ya da bu tablolar için
-- audit.change'te tohum işleminden SONRAKİ bir işlemde satır varsa) veya partner_transactions'ta boat_id dolu satır varsa DURUR. Bilerek
-- düşürmek için:
--   1) dışa aktar:
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.partnership) to '/root/arsiv/fin-<tarih>/partnership.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.settlement_rule) to '/root/arsiv/fin-<tarih>/settlement_rule.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select id, boat_id from public.partner_transactions where boat_id is not null) to '/root/arsiv/fin-<tarih>/transfer-boat.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0037_fin_partnership.down.sql
-- audit.change'teki geçmiş satırları kalır (değişiklik geçmişi silinmez).
-- Sıra: guarded_object / tracked_table satırları → tablolar (tetikleyiciler birlikte) → 7 fonksiyon →
--   partner_transactions.boat_id → fin şeması (başka nesne kalmadıysa; 0029 kuruluysa dokunulmaz) →
--   btree_gist (yalnız 0037 kurduysa: yorum 'fin 0037'). İki kez çalıştırılabilir.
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
    raise exception '0037 down: F8 (0040) kurulu; önce 0040 down';
  end if;
end $$;

do $$
declare
  v_changed boolean := false;
  v_tx boolean := false;
  v_seed_at timestamptz;
begin
  if to_regclass('fin.partnership') is not null and to_regclass('fin.settlement_rule') is not null then
    -- Tohum hali: ya iki tablo boş ya da birebir 0037 tohumu (CONSTANTINE, 3 satır 40/30/30 + 1 kural, created_by null).
    execute $q$
      select not (
        (not exists (select 1 from fin.partnership) and not exists (select 1 from fin.settlement_rule))
        or (
          (select count(*) from fin.partnership) = 3 and (select count(*) from fin.settlement_rule) = 1
          and (select count(*) from fin.partnership p
                where p.boat_id = '222a10f8-6d66-41ec-9162-198d26d84cde' and p.created_by is null
                  and p.valid_from = date '2026-01-01' and p.valid_to is null
                  and (p.partner_profile_id, p.pct, p.sort_order) in (
                        ('07fb3763-e2ce-4fde-ae29-398b586cdd6f'::uuid, 40.00::numeric, 1::smallint),
                        ('910ef3f9-c2e2-458f-a9b6-640191e599c8'::uuid, 30.00::numeric, 2::smallint),
                        ('da35626e-4fb6-4515-81be-777e2ea66b49'::uuid, 30.00::numeric, 3::smallint))) = 3
          and exists (select 1 from fin.settlement_rule r
                       where r.boat_id = '222a10f8-6d66-41ec-9162-198d26d84cde' and r.created_by is null
                         and r.valid_from = date '2026-01-01' and r.valid_to is null
                         and r.absorb_to_profile_id = 'da35626e-4fb6-4515-81be-777e2ea66b49')))
    $q$ into v_changed;
    if not v_changed and to_regclass('audit.change') is not null then
      execute 'select least((select min(created_at) from fin.partnership), (select min(created_at) from fin.settlement_rule))'
        into v_seed_at;
      if v_seed_at is not null then
        select exists (select 1 from audit.change c where c.table_schema = 'fin'
                         and c.table_name in ('partnership', 'settlement_rule') and c.tx_time > v_seed_at)
          into v_changed;
      end if;
    end if;
  end if;
  if exists (select 1 from pg_attribute a where a.attrelid = 'public.partner_transactions'::regclass
              and a.attname = 'boat_id' and not a.attisdropped) then
    execute 'select exists (select 1 from public.partner_transactions where boat_id is not null)' into v_tx;
  end if;
  if (v_changed or v_tx) and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
    raise exception '0037 down: ortaklık tablosu tohumdan farklı ya da tekneli transfer var; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın (\copy (select * from fin.partnership) ..., \copy (select * from fin.settlement_rule) ..., \copy (select id, boat_id from public.partner_transactions where boat_id is not null) ...)';
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object
     where added_by = '0037'
        or (schema_name = 'fin' and name in (
              'partnership', 'settlement_rule',
              'partnership.fin_pship_guard', 'partnership.fin_pship_invariant', 'partnership.zz_audit_change',
              'partnership.zz_audit_truncate', 'settlement_rule.fin_pship_guard', 'settlement_rule.fin_pship_invariant',
              'settlement_rule.zz_audit_change', 'settlement_rule.zz_audit_truncate',
              'fin._pship_fail(text,jsonb)', 'fin._pship_violation(uuid)', 'fin.pship_guard()', 'fin.pship_invariant()',
              'fin._pship_can_view(uuid)', 'fin.partnership_list(uuid)', 'fin.partnership_set(jsonb)'));
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin' and table_name in ('partnership', 'settlement_rule');
  end if;
end $$;

drop table if exists fin.settlement_rule, fin.partnership;
do $$ begin
  if to_regnamespace('fin') is not null then
    drop function if exists fin.partnership_set(jsonb), fin.partnership_list(uuid), fin._pship_can_view(uuid),
      fin.pship_invariant(), fin.pship_guard(), fin._pship_violation(uuid), fin._pship_fail(text, jsonb);
  end if;
end $$;

alter table public.partner_transactions drop column if exists boat_id;

-- fin şeması: 0037 kurduysa ve içinde başka nesne kalmadıysa düşer (0029 kuruluysa nesneleri vardır → dokunulmaz).
do $$
declare v_ns oid := to_regnamespace('fin');
begin
  if v_ns is not null
     and not exists (select 1 from pg_class where relnamespace = v_ns)
     and not exists (select 1 from pg_proc where pronamespace = v_ns)
     and not exists (select 1 from pg_type where typnamespace = v_ns) then
    drop schema fin;
  end if;
end $$;

-- btree_gist: yalnız 0037 kurduysa (yorum işareti); başka nesne bağlıysa restrict hatası verir (bilerek).
do $$ begin
  if exists (select 1 from pg_extension e where e.extname = 'btree_gist'
              and obj_description(e.oid, 'pg_extension') = 'fin 0037') then
    drop extension btree_gist restrict;
  end if;
end $$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0037 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
