-- 0025 GERİ ALMA (2 Ara 2026). 0026 down'dan SONRA, 0024 down'dan ÖNCE çalışır.
-- Önce olay tetikleyicileri, sonra izlenen tablolardaki tetikleyiciler, en son audit şeması.
-- audit.change'de (migration'ın kendi audit.* kayıtları dışında) satır varsa DURUR. Bilerek düşürmek için:
--   1) dışa aktar (denetim satırı 0023 kalıbı):
--      sudo -u postgres psql -d constantine -c "\copy (select * from audit.change) to '/root/arsiv/audit-change-<tarih>.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v audit_drop_ok=1 -f .../0025_audit_core.down.sql
-- Sürüm 6 (S5-DOWN-LOG-1): audit.kvkk_redaction (KVKK işlem kaydı) doluysa ayrıca DURUR; o kaydın tek kopyası budur.
--   1b) sudo -u postgres psql -d constantine -c "\copy (select * from audit.kvkk_redaction) to '/root/arsiv/kvkk-redaction-<tarih>.csv' csv header"
--   2b) ... -v audit_drop_ok=1 -v kvkk_drop_ok=1 -f .../0025_audit_core.down.sql
-- Sürüm 5 (S5): public.trg_deleted_records_guard 0016 gövdesine döner; kvkk_redact grant'leri geri alınır.
-- İki kez çalıştırılabilir.
\if :{?audit_drop_ok}
\else
\set audit_drop_ok 0
\endif
\if :{?kvkk_drop_ok}
\else
\set kvkk_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';
select set_config('cy.audit_drop_ok', :'audit_drop_ok', true) as audit_drop_ok \gset
select set_config('cy.kvkk_drop_ok', :'kvkk_drop_ok', true) as kvkk_drop_ok \gset

do $$ begin
  if to_regnamespace('audit') is null then return; end if;
  if to_regprocedure('public.crm_owner_guard_profiles()') is not null or to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is not null then
    raise exception '0025 down: önce 0027 ve 0026 down';
  end if;
  if exists (select 1 from audit.change where table_schema <> 'audit')
     and current_setting('cy.audit_drop_ok', true) is distinct from '1' then
    raise exception '0025 down: audit.change dolu; dışa aktarıp -v audit_drop_ok=1 ile çalıştırın';
  end if;
  -- Sürüm 6 (S5-DOWN-LOG-1): KVKK işlem kaydı ayrı onay ister (dışa aktarılmadan kaybolmasın).
  if to_regclass('audit.kvkk_redaction') is not null and exists (select 1 from audit.kvkk_redaction)
     and current_setting('cy.kvkk_drop_ok', true) is distinct from '1' then
    raise exception '0025 down: audit.kvkk_redaction (KVKK işlem kaydı) dolu; dışa aktarıp -v kvkk_drop_ok=1 ile çalıştırın';
  end if;
end $$;

drop event trigger if exists audit_ddl_guard;
drop event trigger if exists audit_ddl_guard_drop;

do $$
declare r record;
begin
  for r in select c.relnamespace::regnamespace::text as s, c.relname as t, tg.tgname as g
             from pg_trigger tg join pg_class c on c.oid = tg.tgrelid
            where tg.tgname in ('zz_audit_change', 'zz_audit_truncate') and not tg.tgisinternal loop
    execute format('drop trigger %I on %s.%I', r.g, r.s, r.t);
  end loop;
end $$;

-- Sürüm 5 (S5): silinen kayıt arşivi korumasının 0016 gövdesi (KVKK deliği olmadan) ve kvkk_redact grant'leri.
create or replace function public.trg_deleted_records_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if tg_op = 'DELETE' then
    raise exception 'Silinen kayıt arşivi silinemez';
  end if;
  if current_setting('cy.restoring', true) is distinct from '1'
     or new.table_name is distinct from old.table_name
     or new.record_id is distinct from old.record_id
     or new.row_data is distinct from old.row_data
     or new.deleted_by is distinct from old.deleted_by
     or new.deleted_role is distinct from old.deleted_role
     or new.deleted_at is distinct from old.deleted_at then
    raise exception 'Silinen kayıt arşivi değiştirilemez (geri almak için restore_deleted_record)';
  end if;
  return new;
end;
$function$;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_audit') then
    execute 'revoke update (row_data) on public.deleted_records from crm_audit';
    execute 'revoke select (id, lead_id) on public.email_threads from crm_audit';
    -- Sürüm 6 (S5-1)
    execute 'revoke select (id, lead_id) on public.deals from crm_audit';
    execute 'revoke select (id, lead_id) on public.campaign_targets from crm_audit';
    execute 'revoke select (id, thread_id) on public.email_messages from crm_audit';
    execute 'revoke select (id, booking_id) on public.booking_extras from crm_audit';
    execute 'revoke select (id, converted_booking_id) on public.agency_requests from crm_audit';
    execute 'revoke select (id, target_id) on public.activity_events from crm_audit';
    -- Sürüm 7 (S7-1); audit._kvkk_live / _kvkk_live_events / (Sürüm 8) _kvkk_live_merged (constantine_user'a ait)
    -- şemayla birlikte düşer.
    execute 'revoke select (created_at) on public.activity_events from crm_audit';
    -- Sürüm 9 (S9-1, S9-2); _kvkk_live_merged_at / _kvkk_live_merged_into ve change_kvkk_links indeksi şemayla düşer.
    execute 'revoke select (created_at) on public.deals from crm_audit';
    execute 'revoke select (created_at) on public.email_threads from crm_audit';
    execute 'revoke select (created_at) on public.email_messages from crm_audit';
    execute 'revoke select (created_at) on public.campaign_targets from crm_audit';
  end if;
end $$;

drop schema if exists audit cascade;

commit;
