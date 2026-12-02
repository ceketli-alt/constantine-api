-- 0027 GERİ ALMA (2 Ara 2026). 0026 down'dan ÖNCE çalışır.
-- Okuma ve geri alma fonksiyonlarını ve guarded_object satırlarını düşürür. undo_batch / undo_calendar satırları
-- kalır (0025'e ait). Veri değişmez. İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0027_owner_undo.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

drop function if exists audit.undo_apply(jsonb, text, boolean, boolean, text);
drop function if exists audit.undo_preview(jsonb);
drop function if exists audit._undo_plan(jsonb, boolean);
drop function if exists audit.get_change(bigint);
drop function if exists audit._differs(text, text, text, jsonb, jsonb);
drop function if exists audit._same(text, text, text, jsonb, jsonb);
drop function if exists audit._cur(text, text, text, text, boolean);
drop function if exists audit._public_plan(jsonb);
drop function if exists audit._strip_top(jsonb);
drop function if exists audit._change_ids_after(bigint);
drop function if exists audit._max_change_id();
drop function if exists audit._begin_batch(text, bigint[], boolean, boolean, text, text, jsonb);
drop function if exists audit._undo_policy(jsonb, jsonb);
drop function if exists audit._last_known_value(text, text, text, text, bigint);
drop function if exists audit._pii_gone(jsonb, text, text);
drop function if exists audit._marker_matches(jsonb, jsonb);
drop function if exists audit._is_marker(jsonb);
drop function if exists audit._changes_for_undo(jsonb);
drop function if exists audit.log_calendar(bigint, jsonb);
drop function if exists audit.get_batch(bigint);
drop function if exists audit.tables();
drop function if exists audit.list_alerts(jsonb);
drop function if exists audit.list_denied(jsonb);
drop function if exists audit.get_tx(bigint);
drop function if exists audit._change_json(bigint);
drop function if exists audit._later_changes(text, text, text, bigint);
drop function if exists audit.list_changes(jsonb);
drop function if exists audit._item(audit.change, boolean);
drop function if exists audit._status(bigint);
drop function if exists audit._status_raw(bigint, integer);
drop function if exists audit._restored_by_own_undo(bigint, text, text, text, timestamptz);
drop function if exists audit._require_owner();

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0027';
  end if;
end $$;

commit;
