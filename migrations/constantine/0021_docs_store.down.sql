-- 0021 geri alma. Metaveri SİLİNİR; diskteki dosyalara dokunmaz (elle, SPEC-DOCS §13.1 seviye 7).
-- Canlı (purge edilmemiş) satır varken durur. Tekrar çalıştırılabilir (şema yoksa sessizce geçer).
-- Zorlamak için:
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' \
--     -c "set docs.force_down = 'yes'" -f 0021_docs_store.down.sql
begin;
set local lock_timeout = '3s';
do $$ begin
  -- [v2, OPS-15] İç içe IF: PL/pgSQL koşulu tek SELECT olarak planlar; şema yokken
  -- 'to_regclass(...) is not null and exists(select … from docs.documents)' 42P01 verir.
  if to_regclass('docs.documents') is not null then
    if exists (select 1 from docs.documents where purged_at is null)
       and coalesce(current_setting('docs.force_down', true), '') <> 'yes' then
      raise exception '0021 down: docs.documents canlı satır içeriyor. Önce DOCS_STORE kapat, dosya + DB yedeği al, sonra docs.force_down=yes';
    end if;
  end if;
end $$;
drop schema if exists docs cascade;
commit;
