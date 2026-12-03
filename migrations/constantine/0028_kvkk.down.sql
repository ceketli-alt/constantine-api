-- 0028 GERİ ALMA (Sürüm 10, 2 Ara 2026). 0025 down'dan ÖNCE çalışır (0025 down, 0028 kuruluyken durur).
-- KVKK komutunu ve deliklerini kaldırır:
--   public.trg_deleted_records_guard 0016 gövdesine (md5 1899d93b…), audit.forbid_mutation 0025 gövdesine döner;
--   KVKK fonksiyonları, change_kvkk_links indeksi, audit.kvkk_redaction ve crm_audit'in KVKK sütun grant'leri düşer;
--   bu nesnelerin audit.guarded_object satırları aynı transaction'da silinir (forbid_mutation satırı 0025 izine döner).
-- audit.change.pii_redacted_cols KALIR (0025'in sütunu): daha önce "[silindi]" yapılmış değerler işaretli kalır,
-- 0027 geri alması onları geri yazmaz. Silinmiş değerler geri gelmez (tasarım gereği).
-- audit.kvkk_redaction (KVKK işlem kaydı; tek kopyası) doluysa DURUR. Bilerek düşürmek için:
--   1) sudo -u postgres psql -d constantine -c "\copy (select * from audit.kvkk_redaction) to '/root/arsiv/kvkk-redaction-<tarih>.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v kvkk_drop_ok=1 -f .../0028_kvkk.down.sql
-- İki kez çalıştırılabilir; 0028 hiç kurulmamışsa yalnız 0016 gövdesini yeniden yazar (aynı metin).
\if :{?kvkk_drop_ok}
\else
\set kvkk_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';
select set_config('cy.kvkk_drop_ok', :'kvkk_drop_ok', true) as kvkk_drop_ok \gset
select (to_regnamespace('audit') is not null) as has_audit \gset

do $$
declare v_dolu boolean := false;
begin
  if to_regclass('audit.kvkk_redaction') is not null then
    execute 'select exists (select 1 from audit.kvkk_redaction)' into v_dolu;
  end if;
  if v_dolu and current_setting('cy.kvkk_drop_ok', true) is distinct from '1' then
    raise exception '0028 down: audit.kvkk_redaction (KVKK işlem kaydı) dolu; dışa aktarıp -v kvkk_drop_ok=1 ile çalıştırın';
  end if;
end $$;

-- Silinen kayıt arşivi koruması: 0016 gövdesi (KVKK deliği olmadan), aynen.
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

\if :has_audit
-- Değişmezlik: 0025 gövdesi, aynen.
create or replace function audit.forbid_mutation() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_table_name in ('tracked_table', 'guarded_object') and session_user = 'postgres' then
    if tg_level = 'ROW' then return coalesce(new, old); end if;
    return null;
  end if;
  raise exception 'Değişiklik geçmişi değiştirilemez (%).', tg_table_name
    using errcode = '42501', constraint = 'crm_guard_owner_audit';
end $$;

drop index if exists audit.change_kvkk_links;
drop function if exists audit.kvkk_redact(text,uuid,boolean,boolean,text);
drop function if exists audit.kvkk_arsiv_elle(bigint,text[],text);
drop function if exists audit._kvkk_plan(text,uuid);
drop function if exists audit._kvkk_attr(text,jsonb,integer,jsonb);
drop function if exists audit._kvkk_at(jsonb,bigint,numeric);
drop function if exists audit._kvkk_tl(text,text,text,jsonb);
drop function if exists audit._kvkk_targets(text,uuid);
drop function if exists audit._kvkk_live(text,uuid[],text[]);
drop function if exists audit._kvkk_live_events(uuid);
drop function if exists audit._kvkk_live_merged(uuid);
drop function if exists audit._kvkk_live_merged_at(uuid);
drop function if exists audit._kvkk_live_merged_into(uuid);
drop function if exists audit._kvkk_arsiv_sorun();
drop function if exists audit._kvkk_links(text,jsonb,jsonb);
drop function if exists audit._kvkk_scrub(jsonb,text[]);
drop function if exists audit._kvkk_hits(jsonb,text[]);
drop function if exists audit.kvkk_pii_cols();
drop function if exists audit._only_redacted(jsonb,jsonb);
drop table if exists audit.kvkk_redaction;

do $$
begin
  delete from audit.guarded_object g
   where (g.kind = 'function' and g.name = any(array[
            'audit._only_redacted(jsonb,jsonb)', 'audit.kvkk_pii_cols()', 'audit._kvkk_hits(jsonb,text[])',
            'audit._kvkk_scrub(jsonb,text[])', 'audit._kvkk_targets(text,uuid)',
            'audit.kvkk_redact(text,uuid,boolean,boolean,text)', 'audit._kvkk_tl(text,text,text,jsonb)',
            'audit._kvkk_at(jsonb,bigint,numeric)', 'audit._kvkk_attr(text,jsonb,integer,jsonb)',
            'audit._kvkk_plan(text,uuid)', 'audit._kvkk_links(text,jsonb,jsonb)', 'audit._kvkk_arsiv_sorun()',
            'audit.kvkk_arsiv_elle(bigint,text[],text)', 'audit._kvkk_live(text,uuid[],text[])',
            'audit._kvkk_live_events(uuid)', 'audit._kvkk_live_merged(uuid)', 'audit._kvkk_live_merged_at(uuid)',
            'audit._kvkk_live_merged_into(uuid)', 'public.trg_deleted_records_guard()']))
      or (g.kind = 'trigger' and g.name in ('deleted_records.deleted_records_guard', 'kvkk_redaction.audit_immutable',
                                            'kvkk_redaction.audit_immutable_truncate'))
      or (g.kind = 'table' and g.schema_name = 'audit' and g.name = 'kvkk_redaction');
  perform audit._guard_put('function', 'audit', 'audit.forbid_mutation()', '0025');
  if exists (select 1 from audit.guarded_object g
              where g.name ~ '(kvkk|_only_redacted|trg_deleted_records_guard)' or g.name = 'deleted_records.deleted_records_guard') then
    raise exception '0028 down: KVKK korunan nesne satırı kaldı';
  end if;
end $$;
\endif

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_audit') then
    execute 'revoke update (row_data) on public.deleted_records from crm_audit';
    execute 'revoke select (id, lead_id) on public.email_threads from crm_audit';
    execute 'revoke select (id, lead_id) on public.deals from crm_audit';
    execute 'revoke select (id, lead_id) on public.campaign_targets from crm_audit';
    execute 'revoke select (id, thread_id) on public.email_messages from crm_audit';
    execute 'revoke select (id, booking_id) on public.booking_extras from crm_audit';
    execute 'revoke select (id, converted_booking_id) on public.agency_requests from crm_audit';
    execute 'revoke select (id, target_id) on public.activity_events from crm_audit';
    execute 'revoke select (created_at) on public.activity_events from crm_audit';
    execute 'revoke select (created_at) on public.deals from crm_audit';
    execute 'revoke select (created_at) on public.email_threads from crm_audit';
    execute 'revoke select (created_at) on public.email_messages from crm_audit';
    execute 'revoke select (created_at) on public.campaign_targets from crm_audit';
  end if;
end $$;

commit;
