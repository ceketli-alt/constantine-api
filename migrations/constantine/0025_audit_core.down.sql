-- 0025 GERİ ALMA (2 Ara 2026). 0026 down'dan SONRA, 0024 down'dan ÖNCE çalışır.
-- Sürüm 10: KVKK (0028) kuruluysa DURUR: önce 0028_kvkk.down.sql (KVKK işlem kaydı ve deliklerin geri alınması orada).
-- Önce olay tetikleyicileri, sonra izlenen tablolardaki tetikleyiciler, en son audit şeması.
-- audit.change'de (migration'ın kendi audit.* kayıtları dışında) satır varsa DURUR. Bilerek düşürmek için:
--   1) dışa aktar (denetim satırı 0023 kalıbı):
--      sudo -u postgres psql -d constantine -c "\copy (select * from audit.change) to '/root/arsiv/audit-change-<tarih>.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v audit_drop_ok=1 -f .../0025_audit_core.down.sql
-- public.trg_deleted_records_guard'a dokunmaz (Sürüm 10: 0025 onu değiştirmez; 0016 gövdesi kalır).
-- İki kez çalıştırılabilir.
\if :{?audit_drop_ok}
\else
\set audit_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';
select set_config('cy.audit_drop_ok', :'audit_drop_ok', true) as audit_drop_ok \gset

do $$ begin
  -- Sürüm 10: KVKK (0028) izi varken audit şeması düşmez (trg_deleted_records_guard KVKK gövdesi audit._only_redacted'ı çağırır).
  if to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)') is not null
     or to_regclass('audit.kvkk_redaction') is not null
     or to_regprocedure('audit._only_redacted(jsonb,jsonb)') is not null
     or exists (select 1 from pg_proc p where p.oid = to_regprocedure('public.trg_deleted_records_guard()') and p.prosrc ~ 'kvkk') then
    raise exception '0025 down: önce 0028 down (KVKK)';
  end if;
  if to_regnamespace('audit') is null then return; end if;
  if to_regprocedure('public.crm_owner_guard_profiles()') is not null or to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is not null then
    raise exception '0025 down: önce 0027 ve 0026 down';
  end if;
  if exists (select 1 from audit.change where table_schema <> 'audit')
     and current_setting('cy.audit_drop_ok', true) is distinct from '1' then
    raise exception '0025 down: audit.change dolu; dışa aktarıp -v audit_drop_ok=1 ile çalıştırın';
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

drop schema if exists audit cascade;

commit;
