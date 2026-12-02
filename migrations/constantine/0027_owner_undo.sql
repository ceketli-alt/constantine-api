-- 0027 — Değişiklik geçmişi okuma + geri alma (2 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/sahip/SPEC-OWNER.md Sürüm 2 §5.1 (fonksiyon tablosu), §6 (K5), §7 (K6).
-- Önkoşul: 0024, 0025, 0026.
--
-- NE YAPAR
--   Okuma (crm_audit'e ait; app_is_owner() ya da session_user = postgres değilse 42501 crm_guard_owner_only):
--     audit.list_changes(jsonb), audit._change_json(bigint), audit.get_tx(bigint), audit.list_denied(jsonb),
--     audit.list_alerts(jsonb), audit.tables(), audit.get_batch(bigint), audit.log_calendar(bigint, jsonb),
--     audit._status(bigint), audit._later_changes(...), audit._changes_for_undo(jsonb), audit._begin_batch(...).
--   Geri alma (constantine_user'a ait: public tablolara DML gerekir; gövdeler guarded_object'te sabit):
--     audit.get_change(bigint)  → değişiklik + şimdiki değerler
--     audit.undo_preview(jsonb) → plan (değişmez; FOR UPDATE yok)
--     audit.undo_apply(jsonb, text, boolean, boolean, text) → tek transaction; önizleme jetonu aynı değilse
--       state_changed; engel / çakışma / basamak / kayıp kuralları (§6.4). cy.undoing = '1' (puan / bildirim yok),
--       cy.restoring = '1' (arşiv işareti), audit.undo_batch + audit.undo_of (geçmişte "undo_of" ile yazılır),
--       sonda tek owner_undo olayı.
--   Hedef: tam olarak biri {change_id} | {txid} | {txids:[≤100]} | {client_batch}.
--   Sürüm 5 (S5): KVKK ile "[silindi]" yapılmış değer (audit.change.pii_redacted_cols) geri YAZILMAZ: U'da şimdiki
--     değer kalır, D'de NULL / varsayılan konur; plan redacted_values listesini döner ve uygulama accept_loss ister
--     (loss_not_accepted). Geri alınacak başka sütun yoksa ya da sütun varsayılansız NOT NULL ise not_undoable/pii_redacted.
--   Sürüm 6 (S5-UNDO-CONF-1): YENİ değeri "[silindi]" olan sütun "bilinmiyor" sayılır: şimdiki değer yazılacak değerden
--     (U: eski değer; I: satır silinir → NULL) farklıysa çakışma (expected "[silindi]", unknown: true) → force ister.
--
-- NE ZAMAN DEVREYE GİRER: yalnız sahip çağırabilir (crm_owner dolu + sahip claim'i). Veri değişmez.
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0027_owner_undo.sql
-- Geri alma: 0027_owner_undo.down.sql (undo_batch / undo_calendar satırları kalır: 0025'e ait).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.crm_owner_guard_profiles()') is null or to_regprocedure('audit.log_change()') is null then
    raise exception '0027: önkoşul yok (0025/0026)';
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- crm_audit: yetki, durum, okuma
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function audit._require_owner() returns void
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (public.app_is_owner() or session_user = 'postgres') then
    raise exception 'Değişiklik geçmişi yalnız sahibe açık.' using errcode = '42501', constraint = 'crm_guard_owner_only';
  end if;
end $$;

-- Arşiv satırını bu D değişikliğinin kendi geri alması mı açtı? (geri alma I'sı aynı satırda, undo_of = D,
-- tx_time = restored_at: undo_apply arşivi now() ile işaretler, log_change tx_time = now()). F5.
create or replace function audit._restored_by_own_undo(p_id bigint, p_schema text, p_table text, p_key text, p_at timestamptz)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from audit.change u
                  where u.undo_of = p_id and u.op = 'I' and u.table_schema = p_schema and u.table_name = p_table
                    and u.row_key = p_key and u.tx_time = p_at)
$$;

-- 'undone' | 'restored_elsewhere' | 'active' (§6.1). X geri alınmış: undo_of = X olan ve kendisi geri alınmamış bir değişiklik var.
create or replace function audit._status_raw(p_id bigint, p_depth int default 0) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare c record; y bigint;
begin
  if p_depth > 50 then return 'active'; end if;
  for y in select x.id from audit.change x where x.undo_of = p_id order by x.id loop
    if audit._status_raw(y, p_depth + 1) <> 'undone' then return 'undone'; end if;
  end loop;
  if p_depth = 0 then
    select ch.op, ch.table_schema, ch.table_name, ch.row_key, ch.tx_time, t.archive_table into c
      from audit.change ch left join audit.tracked_table t using (table_schema, table_name) where ch.id = p_id;
    -- F5: arşivi bu değişikliğin KENDİ geri alması açtıysa (geri al → yeniden yap zinciri) "başka yoldan" sayılmaz.
    if c.op = 'D' and c.archive_table and exists (
         select 1 from public.deleted_records dr
          where dr.table_name = c.table_name and dr.record_id::text = c.row_key
            and dr.deleted_at = c.tx_time and dr.restored_at is not null
            and not audit._restored_by_own_undo(p_id, c.table_schema, c.table_name, c.row_key, dr.restored_at)) then
      return 'restored_elsewhere';
    end if;
  end if;
  return 'active';
end $$;

create or replace function audit._status(p_id bigint) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform audit._require_owner();
  return audit._status_raw(p_id);
end $$;

create or replace function audit._item(c audit.change, p_full boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'id', c.id, 'txid', c.txid, 'tx_time', c.tx_time, 'schema', c.table_schema, 'table', c.table_name, 'op', c.op,
    'row_key', c.row_key,
    'actor', jsonb_build_object('id', c.actor_id, 'claim', c.actor_claim, 'role', c.actor_role, 'kind', c.actor_kind),
    'db_user', c.db_user, 'origin', c.origin, 'origin_actor', c.origin_actor, 'client_batch', c.client_batch,
    'changed_cols', to_jsonb(c.changed_cols), 'redacted_cols', to_jsonb(c.redacted_cols), 'truncated_cols', to_jsonb(c.truncated_cols),
    'pii_redacted_cols', to_jsonb(c.pii_redacted_cols),
    'undo_of', c.undo_of, 'undo_batch_id', c.undo_batch_id, 'config_missing', c.config_missing,
    'status', audit._status_raw(c.id),
    'tx_size', (select count(*) from audit.change x where x.txid = c.txid and x.tx_time = c.tx_time)))
  || case when p_full then jsonb_build_object('pk', c.pk, 'old_values', c.old_values, 'new_values', c.new_values) else '{}'::jsonb end
$$;

create or replace function audit.list_changes(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_limit int := least(greatest(coalesce((p->>'limit')::int, 50), 1), 200);
  -- F13: durum süzgeci türetilmiş (satır başına özyineleme); tarama 2 000 adayla sınırlı. Sayfa eksik dolsa da
  -- taranacak aday kaldıysa next_cursor döner (istemci "daha fazla" ile sürdürür).
  v_scan int := case when p->>'status' is null then least(greatest(coalesce((p->>'limit')::int, 50), 1), 200) else 2000 end;
  v_items jsonb;
  v_n int;
  v_last bigint;
  v_scanned int;
  v_scan_last bigint;
begin
  perform audit._require_owner();
  with cand as (
    select c.id from audit.change c
     where (p->>'cursor' is null or c.id < (p->>'cursor')::bigint)
       and (p->>'table' is null or c.table_name = p->>'table')
       and (p->>'actor' is null or c.actor_id = (p->>'actor')::uuid or c.origin_actor = (p->>'actor')::uuid)
       and (p->>'from' is null or c.tx_time >= (p->>'from')::timestamptz)
       and (p->>'to' is null or c.tx_time < (p->>'to')::timestamptz)
       and (p->>'op' is null or c.op = p->>'op')
       and (p->>'row_key' is null or c.row_key = p->>'row_key')
       and (p->>'txid' is null or c.txid = (p->>'txid')::bigint)
       and (p->>'client_batch' is null or c.client_batch = (p->>'client_batch')::uuid)
       and (p->>'kind' is null or c.actor_kind = p->>'kind')
       and (p->>'origin' is null or starts_with(coalesce(c.origin, ''), p->>'origin'))
     order by c.id desc
     limit v_scan),
  page as (
    select cand.id from cand
     where p->>'status' is null or audit._status_raw(cand.id) = p->>'status'
     order by cand.id desc
     limit v_limit)
  select coalesce(jsonb_agg(audit._item(c, false) order by c.id desc), '[]'), count(*), min(c.id),
         (select count(*) from cand), (select min(cand.id) from cand)
    into v_items, v_n, v_last, v_scanned, v_scan_last from audit.change c where c.id in (select page.id from page);
  return jsonb_build_object('items', v_items, 'next_cursor',
    case when v_n = v_limit then v_last when v_scanned = v_scan then v_scan_last end);
end $$;

create or replace function audit._later_changes(p_schema text, p_table text, p_row_key text, p_after bigint) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'tx_time', x.tx_time,
           'actor', jsonb_build_object('id', x.actor_id, 'kind', x.actor_kind), 'op', x.op, 'changed_cols', to_jsonb(x.changed_cols))
           order by x.id), '[]')
    from (select * from audit.change c
           where c.table_schema = p_schema and c.table_name = p_table and c.row_key = p_row_key and c.id > p_after
           order by c.id limit 20) x
   where public.app_is_owner() or session_user = 'postgres'
$$;

create or replace function audit._change_json(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare c audit.change; t audit.tracked_table;
begin
  perform audit._require_owner();
  select * into c from audit.change where id = p_id;
  if not found then return null; end if;
  select * into t from audit.tracked_table where table_schema = c.table_schema and table_name = c.table_name;
  return jsonb_build_object('change', audit._item(c, true),
    'later_changes', audit._later_changes(c.table_schema, c.table_name, c.row_key, c.id),
    -- Sürüm 4 (F12-TX-1): boyut txid + tx_time ile; aynı txid başka işlem zamanında da görülüyorsa ambiguous
    -- (txid hedefli geri alma 409 ambiguous_tx verir; FE "kaydetmenin tümü" düğmesini kapatır).
    'tx', jsonb_build_object('txid', c.txid, 'tx_time', c.tx_time,
            'size', (select count(*) from audit.change x where x.txid = c.txid and x.tx_time = c.tx_time),
            'ambiguous', exists (select 1 from audit.change x where x.txid = c.txid and x.tx_time <> c.tx_time)),
    'pk_cols', to_jsonb(t.pk_cols));
end $$;

-- Sürüm 4 (F12-TX-1): aynı txid birden çok işlem zamanında görülürse (mantıksal geri yüklemeden sonra) ambiguous:true
-- ve işlem zamanı başına grup (tx_time, size) döner; öğeler tx_time'a göre ayrılabilir.
create or replace function audit.get_tx(p_txid bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v jsonb; v_time timestamptz; v_groups jsonb;
begin
  perform audit._require_owner();
  select coalesce(jsonb_agg(audit._item(c, true) order by c.tx_time, c.id), '[]'), min(c.tx_time) into v, v_time
    from audit.change c where c.txid = p_txid;
  if jsonb_array_length(v) = 0 then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('tx_time', g.tx_time, 'size', g.n) order by g.tx_time), '[]') into v_groups
    from (select c.tx_time, count(*) as n from audit.change c where c.txid = p_txid group by c.tx_time) g;
  return jsonb_build_object('txid', p_txid, 'tx_time', v_time, 'ambiguous', jsonb_array_length(v_groups) > 1,
                            'groups', v_groups, 'items', v);
end $$;

create or replace function audit.list_denied(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_limit int := least(greatest(coalesce((p->>'limit')::int, 50), 1), 200); v jsonb; v_n int; v_last bigint;
begin
  perform audit._require_owner();
  with page as (
    select d.* from audit.denied_attempt d
     where (p->>'cursor' is null or d.id < (p->>'cursor')::bigint)
       and (p->>'actor' is null or d.actor_id = (p->>'actor')::uuid)
       and (p->>'from' is null or d.at >= (p->>'from')::timestamptz)
       and (p->>'to' is null or d.at < (p->>'to')::timestamptz)
     order by d.id desc limit v_limit)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'at', at, 'actor', jsonb_build_object('id', actor_id, 'role', actor_role),
           'kind', kind, 'target', target, 'constraint', constraint_name, 'repeat', repeat) order by id desc), '[]'), count(*), min(id)
    into v, v_n, v_last from page;
  return jsonb_build_object('items', v, 'next_cursor', case when v_n = v_limit then v_last end);
end $$;

create or replace function audit.list_alerts(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_limit int := least(greatest(coalesce((p->>'limit')::int, 50), 1), 200); v jsonb; v_n int; v_last bigint;
begin
  perform audit._require_owner();
  with page as (
    select a.* from audit.alert a
     where (p->>'cursor' is null or a.id < (p->>'cursor')::bigint)
       and (p->>'from' is null or a.at >= (p->>'from')::timestamptz)
       and (p->>'to' is null or a.at < (p->>'to')::timestamptz)
     order by a.id desc limit v_limit)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'at', at, 'kind', kind, 'txid', txid, 'actor_id', actor_id, 'detail', detail)
           order by id desc), '[]'), count(*), min(id)
    into v, v_n, v_last from page;
  return jsonb_build_object('items', v, 'next_cursor', case when v_n = v_limit then v_last end);
end $$;

create or replace function audit.tables() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform audit._require_owner();
  return (select coalesce(jsonb_agg(jsonb_build_object('schema', table_schema, 'table', table_name, 'ops', ops,
            'undoable', undoable, 'enabled', enabled, 'system_noise_cols', to_jsonb(system_noise_cols),
            'ignore_cols', to_jsonb(ignore_cols), 'secret_cols', to_jsonb(secret_cols), 'delta_cols', to_jsonb(delta_cols))
            order by table_schema, table_name), '[]') from audit.tracked_table);
end $$;

create or replace function audit.get_batch(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare b audit.undo_batch;
begin
  perform audit._require_owner();
  select * into b from audit.undo_batch where id = p_id;
  if not found then return null; end if;
  return jsonb_build_object('id', b.id, 'created_at', b.created_at, 'actor_id', b.actor_id, 'kind', b.kind,
    'target_ids', to_jsonb(b.target_ids), 'forced', b.forced, 'side_effects', b.side_effects,
    'calendar', (select coalesce(jsonb_agg(jsonb_build_object('at', u.at, 'results', u.results) order by u.id), '[]')
                   from audit.undo_calendar u where u.batch_id = b.id));
end $$;

create or replace function audit.log_calendar(p_batch bigint, p_results jsonb) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform audit._require_owner();
  if not exists (select 1 from audit.undo_batch where id = p_batch) then
    raise exception 'batch yok' using errcode = 'P0002';
  end if;
  insert into audit.undo_calendar(batch_id, results) values (p_batch, coalesce(p_results, '[]'));
end $$;

-- Geri alınacak değişiklikler (hedef + basamak kapsamı + stok deltası). §6.1, §6.2.
create or replace function audit._changes_for_undo(p_target jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_kind text;
  v_ids bigint[];
  v_base bigint[];
  v_added bigint[];
  v_txids bigint[];
  n_keys int := (select count(*) from jsonb_object_keys(coalesce(p_target, '{}')) k
                  where k in ('change_id', 'txid', 'txids', 'client_batch'));
begin
  perform audit._require_owner();
  if n_keys <> 1 then return jsonb_build_object('ok', false, 'code', 'bad_target'); end if;
  if p_target ? 'change_id' then
    v_kind := 'change';
    select array_agg(id) into v_base from audit.change where id = (p_target->>'change_id')::bigint;
  elsif p_target ? 'txid' then
    v_kind := 'tx';
    select array_agg(id order by id) into v_base from audit.change where txid = (p_target->>'txid')::bigint;
  elsif p_target ? 'txids' then
    v_kind := 'txs';
    if jsonb_typeof(p_target->'txids') <> 'array' or jsonb_array_length(p_target->'txids') = 0
       or jsonb_array_length(p_target->'txids') > 100 then
      return jsonb_build_object('ok', false, 'code', 'bad_target');
    end if;
    select array_agg(id order by id) into v_base from audit.change
     where txid = any(array(select (x)::bigint from jsonb_array_elements_text(p_target->'txids') x));
  else
    v_kind := 'client_batch';
    select array_agg(id order by id) into v_base from audit.change where client_batch = (p_target->>'client_batch')::uuid;
  end if;
  if v_base is null then return jsonb_build_object('ok', false, 'code', 'change_not_found'); end if;
  -- F12: xid8 yalnız aynı küme içinde tekil; mantıksal geri yüklemeden sonra aynı txid iki işlemde görülebilir.
  if v_kind in ('tx', 'txs') and exists (
       select 1 from audit.change x where x.id = any(v_base) group by x.txid having count(distinct x.tx_time) > 1) then
    return jsonb_build_object('ok', false, 'code', 'ambiguous_tx');
  end if;
  if cardinality(v_base) > 25000 then return jsonb_build_object('ok', false, 'code', 'too_large'); end if;
  v_ids := v_base;
  select array_agg(distinct txid) into v_txids from audit.change where id = any(v_ids);

  -- Basamak kapsamı: D değişikliğinin CASCADE FK ile bağlı çocuklarının aynı txid'deki D'leri (özyinelemeli).
  -- Stok: booking_extras I/D'si → aynı txid'deki extras.stock_qty U'su.
  loop
    select array_agg(distinct ch.id) into v_added
      from audit.change p
      join pg_namespace pn on pn.nspname = p.table_schema
      join pg_class pc on pc.relnamespace = pn.oid and pc.relname = p.table_name
      join pg_constraint k on k.confrelid = pc.oid and k.contype = 'f' and k.confdeltype = 'c'
                          and cardinality(k.conkey) = 1 and cardinality(k.confkey) = 1
      join pg_class cc on cc.oid = k.conrelid
      join pg_namespace cn on cn.oid = cc.relnamespace
      join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
      join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
      join audit.change ch on ch.txid = p.txid and ch.tx_time = p.tx_time and ch.op = 'D' and ch.table_schema = cn.nspname and ch.table_name = cc.relname
                          and (ch.old_values ->> ca.attname) = (p.old_values ->> pa.attname)
     where p.id = any(v_ids) and p.op = 'D' and not (ch.id = any(v_ids));
    exit when v_added is null;
    v_ids := v_ids || v_added;
    exit when cardinality(v_ids) > 25000;
  end loop;
  select array_agg(distinct s.id) into v_added
    from audit.change b
    join audit.change s on s.txid = b.txid and s.tx_time = b.tx_time and s.table_schema = 'public' and s.table_name = 'extras' and s.op = 'U'
                        and 'stock_qty' = any(s.changed_cols)
                        and s.row_key = coalesce(b.new_values ->> 'extra_id', b.old_values ->> 'extra_id')
   where b.id = any(v_ids) and b.table_schema = 'public' and b.table_name = 'booking_extras' and b.op in ('I', 'D')
     and not (s.id = any(v_ids));
  if v_added is not null then v_ids := v_ids || v_added; end if;
  if cardinality(v_ids) > 25000 then return jsonb_build_object('ok', false, 'code', 'too_large'); end if;

  return jsonb_build_object('ok', true, 'kind', v_kind, 'target_ids', to_jsonb(v_base),
    'changes', (select coalesce(jsonb_agg(
        to_jsonb(c) || jsonb_build_object(
          'status', audit._status_raw(c.id),
          'base', c.id = any(v_base),
          'tx_order', c.tx_time,  -- Sürüm 4 (F12-TX-1): değişikliğin kendi işlem zamanı (txid çakışmasından bağımsız)
          'cfg', case when t.table_name is null then null else jsonb_build_object(
             'pk_cols', to_jsonb(t.pk_cols), 'ops', t.ops, 'system_noise_cols', to_jsonb(t.system_noise_cols),
             'ignore_cols', to_jsonb(t.ignore_cols), 'delta_cols', to_jsonb(t.delta_cols),
             'archive_table', t.archive_table, 'undoable', t.undoable) end)
        order by c.id), '[]')
      from audit.change c left join audit.tracked_table t using (table_schema, table_name)
     where c.id = any(v_ids)));
end $$;

-- Sürüm 4 (DB-2): kırpılmış değer işareti ({_truncated, len, sha256}; 0025 _trunc_marker) mi?
create or replace function audit._is_marker(v jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_typeof(v) = 'object' and v->>'_truncated' = 'true' and v ? 'sha256' and v ? 'len', false)
$$;

-- Sürüm 4 (DB-2): güncel değer işaretteki değerle aynı mı (sha256; 0025 _trunc_marker ile aynı hesap).
create or replace function audit._marker_matches(m jsonb, cur jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(cur is not null and m->>'sha256' = encode(sha256(convert_to(cur::text, 'UTF8')), 'hex'), false)
$$;

-- Sürüm 4 (DB-2): satırın p_before'dan önceki geçmişinde p_col'un bilinen son KIRPILMAMIŞ değeri.
-- {v, from} ya da NULL. Kırpılmış silme değerinin yerine (accept_loss ile) önerilir.
create or replace function audit._last_known_value(p_schema text, p_table text, p_key text, p_col text, p_before bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r record;
begin
  if not (public.app_is_owner() or session_user = 'postgres') then return null; end if;
  for r in select c.id, c.op, c.old_values, c.new_values from audit.change c
            where c.table_schema = p_schema and c.table_name = p_table and c.row_key = p_key and c.id < p_before
              and (c.op <> 'U' or p_col = any(c.changed_cols))
              and not (p_col = any(c.pii_redacted_cols))   -- Sürüm 5 (S5): KVKK ile silinmiş değer aday olamaz
            order by c.id desc limit 200 loop
    if r.op in ('I', 'U') and coalesce(r.new_values, '{}') ? p_col and not audit._is_marker(r.new_values->p_col) then
      return jsonb_build_object('v', r.new_values->p_col, 'from', r.id);
    end if;
    if r.op in ('U', 'D') and coalesce(r.old_values, '{}') ? p_col and not audit._is_marker(r.old_values->p_col) then
      return jsonb_build_object('v', r.old_values->p_col, 'from', r.id);
    end if;
  end loop;
  return null;
end $$;

-- Sürüm 5 (S5): c'nin p_side ('old_values' / 'new_values') tarafında p_col KVKK ile "[silindi]" yapılmış mı.
create or replace function audit._pii_gone(c jsonb, p_side text, p_col text) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(coalesce(c->'pii_redacted_cols', '[]') ? p_col and (c->p_side->p_col) = '"[silindi]"'::jsonb, false)
$$;

-- Geri alma politikası (§6.1, §6.2): NULL = geri alınabilir; aksi halde gerekçe.
create or replace function audit._undo_policy(c jsonb, cur jsonb) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_rel regclass;
  v_col text;
  v_sys boolean := (c->>'actor_kind') in ('system', 'external');
  v_changed text[] := array(select jsonb_array_elements_text(coalesce(c->'changed_cols', '[]')));
  v_red text[] := array(select jsonb_array_elements_text(coalesce(c->'redacted_cols', '[]')));
  v_trunc text[] := array(select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')));
  v_tbl text := c->>'table_name';
  -- Sürüm 4 (DB-2): yalnız ESKİ değeri kırpılmış sütunlar geri konamaz (yeni tarafın kırpılması geri almayı engellemez).
  v_oldtrunc text[] := array(select x from unnest(array(select jsonb_array_elements_text(coalesce(c->'changed_cols', '[]')))) x
                              where x = any(array(select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]'))))
                                and audit._is_marker(c->'old_values'->x));
  v_consent boolean := c->>'table_schema' = 'public' and c->>'table_name' = 'leads' and c->>'op' = 'U'
                       and coalesce(c->'changed_cols', '[]') ? 'status'
                       and c->'new_values'->>'status' = 'opted_out' and c->'old_values'->>'status' is distinct from 'opted_out';
  -- Sürüm 5 (S5): eski değeri KVKK ile silinmiş sütunlar geri konamaz.
  v_pii text[] := array(select x from jsonb_array_elements_text(coalesce(c->'pii_redacted_cols', '[]')) x
                         where audit._pii_gone(c, 'old_values', x));
begin
  if c->'cfg' is null or jsonb_typeof(c->'cfg') <> 'object' or (c->'cfg'->>'undoable')::boolean is not true then return 'table'; end if;
  if jsonb_array_length(c->'cfg'->'pk_cols') <> 1 then return 'table'; end if;
  -- to_regclass şema USAGE ister (crm_audit'in auth şemasında yetkisi yok); katalogdan oku.
  select k.oid into v_rel from pg_class k join pg_namespace n on n.oid = k.relnamespace
   where n.nspname = c->>'table_schema' and k.relname = v_tbl and k.relkind in ('r', 'p');
  if v_rel is null then return 'schema_changed'; end if;
  for v_col in select k from jsonb_object_keys(coalesce(nullif(c->'old_values', 'null'::jsonb), '{}') || coalesce(nullif(c->'new_values', 'null'::jsonb), '{}')) k loop
    if not exists (select 1 from pg_attribute a where a.attrelid = v_rel and a.attname = v_col and not a.attisdropped) then
      return 'schema_changed';
    end if;
  end loop;
  -- Rıza (R7): rızayı kaldıran yön yasak.
  if c->>'table_schema' = 'public' and v_tbl = 'unsubscribes' and c->>'op' = 'I' then return 'consent'; end if;
  -- Sürüm 4 (DB-2): aynı güncellemedeki diğer sütunlar geri alınır, status 'opted_out' kalır (plan uyarısı consent_kept);
  -- geri alınacak başka sütun yoksa consent.
  if v_consent and not exists (select 1 from unnest(v_changed) x where x <> 'status' and not (x = any(v_oldtrunc)) and not (x = any(v_pii))) then
    return case when exists (select 1 from unnest(v_changed) x where x = any(v_pii)) then 'pii_redacted' else 'consent' end;
  end if;
  -- Takvim senkronu (R3): senkron kaynaklı rezervasyon değişiklikleri.
  if c->>'table_schema' = 'public' and v_tbl = 'bookings' and v_sys then
    if c->>'op' = 'U'
       and coalesce(c->'old_values'->>'sync_origin', c->'new_values'->>'sync_origin', cur->>'sync_origin') is not null
       and v_changed && array['status', 'approval_status', 'sync_calendar_event_id'] then
      return 'external_source';
    end if;
    if c->>'op' = 'I' and c->'new_values'->>'sync_origin' = 'partner' then return 'external_source'; end if;
  end if;
  -- Kırpılmış değer (Sürüm 4, DB-2): U'da yalnız eski değeri kırpılmış sütunlar atlanır (accept_loss); geri alınacak
  -- başka sütun kalmıyorsa value_truncated. D'de kırpılmış sütun planı düşürmez: arşivden, yoksa geçmişteki son
  -- kırpılmamış değerden / NULL / varsayılandan doldurulur (truncated_values + accept_loss; _undo_plan).
  if c->>'op' = 'U' and cardinality(v_oldtrunc) + cardinality(v_pii) > 0
     and not exists (select 1 from unnest(v_changed) x
                      where not (x = any(v_oldtrunc)) and not (x = any(v_pii)) and not (v_consent and x = 'status')) then
    return case when exists (select 1 from unnest(v_changed) x where x = any(v_pii)) then 'pii_redacted' else 'value_truncated' end;
  end if;
  -- Sürüm 5 (S5): D'de KVKK ile silinmiş sütun NULL ya da varsayılanla geri gelir; ikisi de yoksa geri konamaz.
  if c->>'op' = 'D' and exists (
       select 1 from pg_attribute a
        where a.attrelid = v_rel and a.attname = any(v_pii) and a.attnotnull and not a.atthasdef and not a.attisdropped) then
    return 'pii_redacted';
  end if;
  -- F11: silmeden sonra varsayılansız NOT NULL sütun eklendiyse eski satır geri konamaz.
  if c->>'op' = 'D' and exists (
       select 1 from pg_attribute a
        where a.attrelid = v_rel and a.attnum > 0 and not a.attisdropped and a.attnotnull and not a.atthasdef
          and a.attidentity = '' and a.attgenerated = ''
          and not (coalesce(nullif(c->'old_values', 'null'::jsonb), '{}') ? a.attname::text)
          and not (a.attname::text = any(v_red))) then
    return 'schema_changed';
  end if;
  -- Gizli değer gerektiren
  if c->>'op' = 'U' and cardinality(v_changed) = 0 then return 'secret_required'; end if;
  if c->>'op' = 'D' and exists (
       select 1 from pg_attribute a
        where a.attrelid = v_rel and a.attname = any(v_red) and a.attnotnull and not a.atthasdef and not a.attisdropped) then
    return 'secret_required';
  end if;
  return null;
end $$;

create or replace function audit._begin_batch(p_kind text, p_targets bigint[], p_forced boolean, p_accept_loss boolean,
                                               p_reason text, p_token text, p_side jsonb) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_id bigint;
begin
  if not public.app_is_owner() then
    raise exception 'Geri alma yalnız sahibe açık.' using errcode = '42501', constraint = 'crm_guard_owner_only';
  end if;
  insert into audit.undo_batch(txid, actor_id, kind, target_ids, forced, accept_loss, reason, preview_token, side_effects)
  values (pg_current_xact_id()::text::bigint, current_setting('request.jwt.claim.sub', true)::uuid, p_kind,
          coalesce(p_targets, '{}'), coalesce(p_forced, false), coalesce(p_accept_loss, false), left(p_reason, 500),
          p_token, coalesce(p_side, '{}'))
  returning id into v_id;
  return v_id;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- constantine_user: plan ve uygulama (public tablolara erişim)
-- ─────────────────────────────────────────────────────────────────────────────

-- Tablonun şimdiki satırı (tek sütunlu PK); yoksa NULL.
create or replace function audit._cur(p_schema text, p_table text, p_pkcol text, p_key text, p_lock boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v jsonb; v_type text;
begin
  select format_type(a.atttypid, a.atttypmod) into v_type
    from pg_attribute a where a.attrelid = (quote_ident(p_schema) || '.' || quote_ident(p_table))::regclass and a.attname = p_pkcol;
  execute format('select to_jsonb(t) from %I.%I t where t.%I = ($1)::%s %s', p_schema, p_table, p_pkcol, v_type,
                 case when p_lock then 'for update' else '' end) into v using p_key;
  return v;
end $$;

-- Tipli eşitlik (to_jsonb'nin saat dilimine bağlı metninden bağımsız).
create or replace function audit._same(p_schema text, p_table text, p_col text, a jsonb, b jsonb) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r boolean;
begin
  if a is not distinct from b then return true; end if;
  if coalesce(a, 'null'::jsonb) = 'null'::jsonb and coalesce(b, 'null'::jsonb) = 'null'::jsonb then return true; end if;
  execute format('select (jsonb_populate_record(null::%1$I.%2$I, $1)).%3$I is not distinct from (jsonb_populate_record(null::%1$I.%2$I, $2)).%3$I',
                 p_schema, p_table, p_col)
    into r using jsonb_build_object(p_col, a), jsonb_build_object(p_col, b);
  return r;
end $$;

-- Sürüm 4 (DB-2): güncel değer geçmişteki (yeni) değerden farklı mı; geçmişteki değer kırpılmışsa sha256 ile.
create or replace function audit._differs(p_schema text, p_table text, p_col text, cur jsonb, logged jsonb) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if audit._is_marker(logged) then return not audit._marker_matches(logged, cur); end if;
  return not audit._same(p_schema, p_table, p_col, cur, logged);
end $$;

-- Plan (§6.2). p_lock = true → satırlar FOR UPDATE (uygulama).
create or replace function audit._undo_plan(p_target jsonb, p_lock boolean) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_res jsonb;
  v_changes jsonb;
  c jsonb;
  v_items jsonb := '[]';
  v_tok jsonb := '[]';
  v_block jsonb := '[]';
  v_warn jsonb := '[]';
  v_skrows jsonb := '[]';
  v_skchg jsonb := '[]';
  v_lost jsonb := '{}';
  v_cal_del jsonb := '[]';
  v_cal_up jsonb := '[]';
  v_state jsonb := '{}';
  v_dset jsonb := '{}';
  v_iset jsonb := '{}';
  v_depth jsonb := '{}';
  v_tables text[];
  v_conf_total int := 0;
  v_casc_total int := 0;
  v_stock int := 0;
  v_main int := 0; v_bulk int := 0; v_ionly boolean := true;
  v_base_all_undone boolean := true;
  v_reason text;
  v_schema text; v_table text; v_key text; v_pkcol text; v_skey text; v_op text;
  v_cur jsonb; v_row jsonb; v_set jsonb; v_delta jsonb; v_conf jsonb; v_casc jsonb; v_skcols jsonb; v_tokstate jsonb;
  v_x jsonb; v_action text; v_arch bigint; v_ar record; v_col text; v_d numeric; v_noise text[]; v_ign text[];
  v_group boolean;
  v_found boolean;
  r record; i int; v_iter int;
  v_cfg jsonb;
  v_tops jsonb;
  v_trv jsonb := '[]';        -- Sürüm 4 (DB-2): kırpılmış değerin yerine konan / atlanan sütunlar (accept_loss)
  v_rdv jsonb := '[]';        -- Sürüm 5 (S5): KVKK ile silinmiş, geri yazılmayan değerler (accept_loss)
  v_lk jsonb;
  v_consent boolean;
  v_trunc text[];
  v_att record;
begin
  v_res := audit._changes_for_undo(p_target);
  if (v_res->>'ok')::boolean is not true then return v_res; end if;
  v_changes := v_res->'changes';
  v_group := v_res->>'kind' <> 'change';
  select coalesce(jsonb_object_agg((t->>'schema') || '.' || (t->>'table'), t->>'ops'), '{}') into v_tops
    from jsonb_array_elements(audit.tables()) t;

  -- Durumu "undone" olanlar atlanır; hedeflerin tümü geri alınmışsa already_undone.
  for c in select x from jsonb_array_elements(v_changes) x loop
    if (c->>'base')::boolean and c->>'status' <> 'undone' then v_base_all_undone := false; end if;
  end loop;
  if v_base_all_undone then return jsonb_build_object('ok', false, 'code', 'already_undone'); end if;

  -- Derinlik (NOT NULL tek sütunlu FK, plandaki tablolar arasında; döngü için 50 tavan)
  select array_agg(distinct (x->>'table_schema') || '.' || (x->>'table_name')) into v_tables from jsonb_array_elements(v_changes) x;
  for v_iter in 1..20 loop
    for r in
      select (cn.nspname || '.' || cc.relname) as child, (pn.nspname || '.' || pc.relname) as parent
        from pg_constraint k
        join pg_class cc on cc.oid = k.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
        join pg_class pc on pc.oid = k.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
        join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
       where k.contype = 'f' and cardinality(k.conkey) = 1 and ca.attnotnull and k.conrelid <> k.confrelid
         and (cn.nspname || '.' || cc.relname) = any(v_tables) and (pn.nspname || '.' || pc.relname) = any(v_tables)
    loop
      if coalesce((v_depth->>r.child)::int, 0) < least(coalesce((v_depth->>r.parent)::int, 0) + 1, 50) then
        v_depth := v_depth || jsonb_build_object(r.child, least(coalesce((v_depth->>r.parent)::int, 0) + 1, 50));
      end if;
    end loop;
  end loop;

  -- D ve I kümeleri (FK ebeveyn / bağımlı kontrolü için)
  for c in select x from jsonb_array_elements(v_changes) x where x->>'status' <> 'undone' loop
    v_skey := (c->>'table_schema') || '.' || (c->>'table_name') || '|' || (c->>'row_key');
    if c->>'op' = 'D' then v_dset := v_dset || jsonb_build_object(v_skey, true); end if;
    if c->>'op' = 'I' then v_iset := v_iset || jsonb_build_object(v_skey, true); end if;
  end loop;

  -- Sıra: txid'ler tx_time tersine; içinde D (derinlik artan), U (id azalan), I (derinlik azalan).
  for c in
    select x from jsonb_array_elements(v_changes) x
     order by (x->>'tx_order')::timestamptz desc, (x->>'txid')::bigint desc,
              case x->>'op' when 'D' then 0 when 'U' then 1 else 2 end,
              case x->>'op' when 'D' then coalesce((v_depth->>((x->>'table_schema') || '.' || (x->>'table_name')))::int, 0)
                            when 'I' then -coalesce((v_depth->>((x->>'table_schema') || '.' || (x->>'table_name')))::int, 0)
                            else 0 end,
              case x->>'op' when 'D' then (x->>'id')::bigint else -(x->>'id')::bigint end
  loop
    if c->>'status' = 'undone' then
      v_skchg := v_skchg || jsonb_build_object('change_id', (c->>'id')::bigint, 'reason', 'already_undone');
      continue;
    end if;
    v_schema := c->>'table_schema'; v_table := c->>'table_name'; v_key := c->>'row_key'; v_op := c->>'op';
    v_cfg := c->'cfg';
    v_skey := v_schema || '.' || v_table || '|' || v_key;
    v_pkcol := v_cfg->'pk_cols'->>0;
    v_noise := array(select jsonb_array_elements_text(coalesce(v_cfg->'system_noise_cols', '[]')));
    v_ign := array(select jsonb_array_elements_text(coalesce(v_cfg->'ignore_cols', '[]')));

    -- şimdiki satır (simülasyon durumundan ya da DB'den)
    v_cur := null;
    if v_cfg is not null and jsonb_array_length(v_cfg->'pk_cols') = 1
       and to_regclass(quote_ident(v_schema) || '.' || quote_ident(v_table)) is not null then
      if v_state ? v_skey then v_cur := nullif(v_state->v_skey, 'null'::jsonb);
      else v_cur := audit._cur(v_schema, v_table, v_pkcol, v_key, p_lock); end if;
    end if;

    v_reason := audit._undo_policy(c, v_cur);
    if v_reason is not null then
      if (v_group or not (c->>'base')::boolean) and (v_reason = 'secret_required' or (v_reason = 'table' and v_table in ('boat_google_credentials', 'system_email_credentials'))) then
        v_skrows := v_skrows || jsonb_build_object('table', v_table, 'row_key', v_key, 'change_id', (c->>'id')::bigint,
          'reason', 'secret_required',
          'fixup', case v_table when 'boat_google_credentials' then 'google_calendar_disconnected'
                                when 'agency_tokens' then 'regenerate_agency_link' else null end);
        if v_table = 'boat_google_credentials' and v_op = 'D' then
          -- F1: plan satırı biçimi diğerleriyle aynı (conflicts / cascades / skipped_cols her zaman dizi).
          v_items := v_items || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', 'boats', 'schema', 'public', 'row_key', v_key,
            'action', 'fixup', 'set', jsonb_build_object('google_calendar_connected', jsonb_build_object('to', false)),
            'conflicts', '[]'::jsonb, 'cascades', '[]'::jsonb, 'skipped_cols', '[]'::jsonb, 'expansion', true,
            '_x', jsonb_build_object('schema', 'public', 'table', 'boats', 'pkcol', 'id',
                                     'values', jsonb_build_object('google_calendar_connected', false)));
        end if;
        continue;
      end if;
      return jsonb_build_object('ok', false, 'code', 'not_undoable', 'reason', v_reason, 'change_id', (c->>'id')::bigint,
                                'table', v_table);
    end if;

    if (v_op = 'D' and (v_cfg->>'ops' = 'D' or v_table = 'activity_events')) then v_bulk := v_bulk + 1;
    else v_main := v_main + 1; if v_op <> 'I' then v_ionly := false; end if; end if;

    v_conf := '[]'; v_casc := '[]'; v_skcols := coalesce(c->'redacted_cols', '[]'); v_set := '{}'; v_delta := '{}';
    v_arch := null; v_tokstate := null;

    if v_op = 'U' then
      v_action := 'update';
      if v_cur is null then
        v_block := v_block || jsonb_build_object('code', 'row_missing', 'change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key);
        continue;
      end if;
      v_row := '{}'; v_tokstate := '{}';
      v_trunc := array(select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')));
      v_consent := v_schema = 'public' and v_table = 'leads' and (c->'changed_cols') ? 'status'
                   and c->'new_values'->>'status' = 'opted_out' and c->'old_values'->>'status' is distinct from 'opted_out';
      for v_col in select jsonb_array_elements_text(c->'changed_cols') loop
        -- Sürüm 5 (S5): eski değeri KVKK ile silinmiş sütun geri yazılmaz; şimdiki değer kalır (kayıp, accept_loss).
        if audit._pii_gone(c, 'old_values', v_col) then
          v_rdv := v_rdv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key,
                                               'col', v_col, 'fallback', 'current');
          continue;
        end if;
        -- Sürüm 4 (DB-2): rıza — status 'opted_out' kalır, diğer sütunlar geri alınır.
        if v_consent and v_col = 'status' then
          v_warn := v_warn || jsonb_build_object('code', 'consent_kept', 'change_id', (c->>'id')::bigint, 'col', v_col);
          continue;
        end if;
        -- Sürüm 4 (DB-2): eski değeri kırpılmış sütun geri konamaz; şimdiki değer kalır (accept_loss).
        if v_col = any(v_trunc) and audit._is_marker(c->'old_values'->v_col) then
          v_trv := v_trv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key,
                                               'col', v_col, 'fallback', 'current');
          continue;
        end if;
        if v_col = any(array(select jsonb_array_elements_text(coalesce(v_cfg->'delta_cols', '[]')))) then
          v_d := coalesce((c->'new_values'->>v_col)::numeric, 0) - coalesce((c->'old_values'->>v_col)::numeric, 0);
          v_delta := v_delta || jsonb_build_object(v_col, -v_d);
          v_set := v_set || jsonb_build_object(v_col, jsonb_build_object('from', v_cur->v_col, 'to', to_jsonb(coalesce((v_cur->>v_col)::numeric, 0) - v_d)));
          v_row := v_row || jsonb_build_object(v_col, to_jsonb(coalesce((v_cur->>v_col)::numeric, 0) - v_d));
        else
          -- Sürüm 4 (DB-2): yeni değer kırpılmışsa çakışma denetimi işaretin sha256'sıyla.
          -- Sürüm 6 (S5-UNDO-CONF-1): yeni değeri KVKK ile silinmişse karşılaştırılamaz → "bilinmiyor": şimdiki değer
          -- yazılacak (eski) değerden farklıysa çakışma (expected "[silindi]", unknown) → force ister. Sonraki bir
          -- düzenleme sessizce ezilmez.
          if audit._pii_gone(c, 'new_values', v_col) then
            if audit._differs(v_schema, v_table, v_col, v_cur->v_col, c->'old_values'->v_col) then
              v_conf := v_conf || jsonb_build_object('col', v_col, 'expected', c->'new_values'->v_col, 'current', v_cur->v_col,
                'unknown', true, 'later_changes', audit._later_changes(v_schema, v_table, v_key, (c->>'id')::bigint));
            end if;
          elsif audit._differs(v_schema, v_table, v_col, v_cur->v_col, c->'new_values'->v_col) then
            v_conf := v_conf || jsonb_build_object('col', v_col, 'expected', c->'new_values'->v_col, 'current', v_cur->v_col,
              'later_changes', audit._later_changes(v_schema, v_table, v_key, (c->>'id')::bigint));
          end if;
          v_set := v_set || jsonb_build_object(v_col, jsonb_build_object('from', v_cur->v_col, 'to', c->'old_values'->v_col));
          v_row := v_row || jsonb_build_object(v_col, c->'old_values'->v_col);
        end if;
        if not (v_col = any(v_noise) or v_col = any(v_ign)) then
          v_tokstate := v_tokstate || jsonb_build_object(v_col, v_cur->v_col);
        end if;
      end loop;
      v_state := v_state || jsonb_build_object(v_skey, v_cur || v_row);
      if v_schema = 'public' and v_table = 'bookings' then v_cal_up := v_cal_up || to_jsonb(v_key); end if;
      if v_schema = 'public' and v_table = 'campaigns' and (c->>'actor_kind') in ('system', 'external')
         and (c->'changed_cols') ?| array['status', 'completed_at'] then
        v_warn := v_warn || jsonb_build_object('code', 'campaign_restart', 'change_id', (c->>'id')::bigint, 'needs_force', true);
      end if;
      if v_delta <> '{}'::jsonb and v_schema = 'public' and v_table = 'extras' then v_stock := v_stock + 1; end if;
      v_x := jsonb_build_object('schema', v_schema, 'table', v_table, 'pkcol', v_pkcol, 'values', v_row,
                                'stock', case when v_delta <> '{}'::jsonb and v_table = 'extras' then jsonb_build_object(
                                  'extra_id', v_key, 'boat_id', v_cur->'boat_id', 'delta', v_delta->'stock_qty') end);

    elsif v_op = 'D' then
      v_action := 'insert';
      v_row := c->'old_values';
      -- arşiv
      v_found := false;
      if (v_cfg->>'archive_table')::boolean then
        select dr.id, dr.row_data, dr.restored_at into v_ar
          from public.deleted_records dr
         where dr.table_name = v_table and dr.record_id::text = v_key and dr.deleted_at = (c->>'tx_time')::timestamptz
         order by dr.id desc limit 1;
        v_found := found;
        if v_found then
          v_arch := v_ar.id;
          if v_ar.restored_at is not null then
            if not audit._restored_by_own_undo((c->>'id')::bigint, v_schema, v_table, v_key, v_ar.restored_at) then
              v_block := v_block || jsonb_build_object('code', 'restored_elsewhere', 'change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key);
              continue;
            end if;
            -- F5: arşivi bu değişikliğin kendi geri alması açmıştı; satır sonra yeniden silindiyse (yeniden yapma)
            -- o silmenin açık arşivi İŞARETLENİR (restore_deleted_record ikinci kez getiremesin). Sürüm 4 (UNDO-F5-1):
            -- veri kaynağı (kırpılmış sütunlar, archive_differs) her zaman bu D'nin KENDİ arşivi kalır.
            select dr.id into v_arch
              from public.deleted_records dr
             where dr.table_name = v_table and dr.record_id::text = v_key and dr.restored_at is null
               and dr.deleted_at > (c->>'tx_time')::timestamptz
             order by dr.id desc limit 1;
          end if;
          for v_col in select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')) loop
            v_row := v_row || jsonb_build_object(v_col, v_ar.row_data->v_col);
          end loop;
          if (v_ar.row_data - array(select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')))
                            - array(select jsonb_array_elements_text(coalesce(c->'redacted_cols', '[]')))
                            - array(select jsonb_array_elements_text(coalesce(c->'pii_redacted_cols', '[]'))))
             is distinct from ((c->'old_values') - array(select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')))
                                                 - array(select jsonb_array_elements_text(coalesce(c->'pii_redacted_cols', '[]')))) then
            v_warn := v_warn || jsonb_build_object('code', 'archive_differs', 'change_id', (c->>'id')::bigint);
          end if;
        end if;
      end if;
      -- Sürüm 4 (DB-2): arşivsiz (ya da arşivi bulunmayan) silmede kırpılmış sütun planı düşürmez: geçmişteki son
      -- kırpılmamış değer → NULL (boş bırakılabilirse) → sütun varsayılanı; hiçbiri yoksa value_truncated. accept_loss ister.
      if not v_found then
        for v_col in select jsonb_array_elements_text(coalesce(c->'truncated_cols', '[]')) loop
          continue when not audit._is_marker(c->'old_values'->v_col);
          v_lk := audit._last_known_value(v_schema, v_table, v_key, v_col, (c->>'id')::bigint);
          select not a.attnotnull as nullable, a.atthasdef as hasdef into v_att
            from pg_attribute a
           where a.attrelid = (quote_ident(v_schema) || '.' || quote_ident(v_table))::regclass and a.attname = v_col and not a.attisdropped;
          if v_lk is not null then
            v_row := v_row || jsonb_build_object(v_col, v_lk->'v');
            v_trv := v_trv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key, 'col', v_col,
                                                 'fallback', 'history', 'from_change_id', (v_lk->>'from')::bigint);
          elsif v_att.nullable then
            v_row := v_row || jsonb_build_object(v_col, null);
            v_trv := v_trv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key, 'col', v_col, 'fallback', 'null');
          elsif v_att.hasdef then
            v_row := v_row - v_col;
            v_trv := v_trv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key, 'col', v_col, 'fallback', 'default');
          else
            return jsonb_build_object('ok', false, 'code', 'not_undoable', 'reason', 'value_truncated', 'change_id', (c->>'id')::bigint, 'table', v_table);
          end if;
        end loop;
      end if;
      -- Sürüm 5 (S5): KVKK ile silinmiş sütun arşivden ya da geçmişten GERİ YAZILMAZ (arşiv redakte edilmemiş olsa da):
      -- boş bırakılabilirse NULL, varsayılanı varsa varsayılan (redacted_values + accept_loss); ikisi de yoksa
      -- _undo_policy zaten pii_redacted döndürür.
      for v_col in select x from jsonb_array_elements_text(coalesce(c->'pii_redacted_cols', '[]')) x loop
        continue when not audit._pii_gone(c, 'old_values', v_col);
        select not a.attnotnull as nullable, a.atthasdef as hasdef into v_att
          from pg_attribute a
         where a.attrelid = (quote_ident(v_schema) || '.' || quote_ident(v_table))::regclass and a.attname = v_col and not a.attisdropped;
        if v_att.nullable then
          v_row := v_row || jsonb_build_object(v_col, null);
          v_rdv := v_rdv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key, 'col', v_col, 'fallback', 'null');
        else
          v_row := v_row - v_col;
          v_rdv := v_rdv || jsonb_build_object('change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key, 'col', v_col, 'fallback', 'default');
        end if;
      end loop;
      if v_cur is not null then
        v_block := v_block || jsonb_build_object('code', 'row_exists', 'change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key);
        continue;
      end if;
      if v_schema = 'public' and v_table = 'bookings' then
        v_row := v_row || '{"google_event_id": null, "google_calendar_id": null, "google_synced_at": null}'::jsonb;
        v_cal_up := v_cal_up || to_jsonb(v_key);
      end if;
      -- FK ebeveynleri
      v_x := jsonb_build_object('schema', v_schema, 'table', v_table, 'pkcol', v_pkcol, 'deferred', '{}'::jsonb);
      for r in
        select ca.attname::text as col, pn.nspname::text as ps, pc.relname::text as pt, pa.attname::text as pcol, not ca.attnotnull as nullable
          from pg_constraint k
          join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
          join pg_class pc on pc.oid = k.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
          join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
         where k.conrelid = (quote_ident(v_schema) || '.' || quote_ident(v_table))::regclass and k.contype = 'f'
           and cardinality(k.conkey) = 1
      loop
        continue when v_row->>r.col is null;
        if v_dset ? (r.ps || '.' || r.pt || '|' || (v_row->>r.col)) and not (v_state ? (r.ps || '.' || r.pt || '|' || (v_row->>r.col))) then
          -- ebeveyn aynı planda geri gelecek; sırası sonraysa (döngü) NULL ekle, sonra doldur
          if coalesce((v_depth->>(r.ps || '.' || r.pt))::int, 0) >= coalesce((v_depth->>(v_schema || '.' || v_table))::int, 0) then
            if r.nullable then
              v_x := jsonb_set(v_x, array['deferred', r.col], v_row->r.col);
              v_row := v_row || jsonb_build_object(r.col, null);
            end if;
          end if;
          continue;
        end if;
        if (v_state ? (r.ps || '.' || r.pt || '|' || (v_row->>r.col)) and nullif(v_state->(r.ps || '.' || r.pt || '|' || (v_row->>r.col)), 'null'::jsonb) is not null)
           or (not (v_state ? (r.ps || '.' || r.pt || '|' || (v_row->>r.col))) and r.pcol is not null
               and audit._cur(r.ps, r.pt, r.pcol, v_row->>r.col, false) is not null) then
          continue;
        end if;
        v_block := v_block || jsonb_build_object('code', 'fk_missing', 'change_id', (c->>'id')::bigint, 'table', v_table, 'row_key', v_key,
          'detail', jsonb_build_object('column', r.col, 'parent_table', r.pt, 'parent_key', v_row->>r.col,
            'hint', 'undo_whole_tx'));
      end loop;
      v_x := v_x || jsonb_build_object('values', v_row, 'archive_id', v_arch);
      v_state := v_state || jsonb_build_object(v_skey, v_row);
      v_tokstate := jsonb_build_object('exists', false);

    else -- I
      if v_cur is null then
        v_skchg := v_skchg || jsonb_build_object('change_id', (c->>'id')::bigint, 'reason', 'already_gone');
        continue;
      end if;
      v_action := 'delete';
      v_tokstate := v_cur - v_noise - v_ign;
      for v_col in select k from jsonb_object_keys(coalesce(nullif(c->'new_values', 'null'::jsonb), '{}')) k loop
        continue when v_col = any(v_noise) or v_col = any(v_ign);
        -- Sürüm 6 (S5-UNDO-CONF-1): yeni değeri KVKK ile silinmiş sütun karşılaştırılamaz → "bilinmiyor": satır
        -- silinecek; şimdiki değer boş değilse çakışma (expected "[silindi]", unknown) → force ister.
        if audit._pii_gone(c, 'new_values', v_col) then
          if audit._differs(v_schema, v_table, v_col, v_cur->v_col, 'null'::jsonb) then
            v_conf := v_conf || jsonb_build_object('col', v_col, 'expected', c->'new_values'->v_col, 'current', v_cur->v_col,
              'unknown', true, 'later_changes', audit._later_changes(v_schema, v_table, v_key, (c->>'id')::bigint));
          end if;
        elsif audit._differs(v_schema, v_table, v_col, v_cur->v_col, c->'new_values'->v_col) then
          v_conf := v_conf || jsonb_build_object('col', v_col, 'expected', c->'new_values'->v_col, 'current', v_cur->v_col,
            'later_changes', audit._later_changes(v_schema, v_table, v_key, (c->>'id')::bigint));
        end if;
      end loop;
      if v_schema = 'public' and v_table = 'bookings' and v_cur->>'sync_calendar_event_id' is not null and v_cur->>'sync_origin' = 'crm' then
        v_action := 'cancel';
        v_state := v_state || jsonb_build_object(v_skey, v_cur || '{"status":"cancelled"}'::jsonb);
      else
        -- bağımlılar (tek düzey)
        for r in
          select cn.nspname::text as cs, cc.relname::text as ct, ca.attname::text as ccol, k.confdeltype::text as dt,
                 v_tops->>(cn.nspname || '.' || cc.relname) as tops
            from pg_constraint k
            join pg_class cc on cc.oid = k.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
            join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
           where k.confrelid = (quote_ident(v_schema) || '.' || quote_ident(v_table))::regclass and k.contype = 'f'
             and cardinality(k.conkey) = 1
        loop
          execute format('select count(*) from %I.%I x where x.%I::text = $1 and not ($2 ? (%L || x.%I::text))',
                         r.cs, r.ct, r.ccol, r.cs || '.' || r.ct || '|',
                         (select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
                           where i.indrelid = (quote_ident(r.cs) || '.' || quote_ident(r.ct))::regclass and i.indisprimary))
            into i using v_key, v_iset;
          continue when i = 0;
          if r.dt in ('r', 'a') then
            v_block := v_block || jsonb_build_object('code', 'has_dependents', 'change_id', (c->>'id')::bigint, 'table', v_table,
              'row_key', v_key, 'detail', jsonb_build_object('table', r.ct, 'count', i));
          elsif (r.dt = 'c' and strpos(coalesce(r.tops, ''), 'D') > 0) or (r.dt in ('n', 'd') and strpos(coalesce(r.tops, ''), 'U') > 0) then
            v_casc := v_casc || jsonb_build_object('table', r.ct, 'count', i);
            v_casc_total := v_casc_total + i;
          else
            v_lost := v_lost || jsonb_build_object(r.ct, coalesce((v_lost->>r.ct)::int, 0) + i);
          end if;
        end loop;
        v_state := v_state || jsonb_build_object(v_skey, 'null'::jsonb);
      end if;
      if v_schema = 'public' and v_table = 'bookings' and v_cur->>'google_event_id' is not null then
        v_cal_del := v_cal_del || jsonb_build_object('booking_id', v_key, 'boat_id', v_cur->'boat_id',
          'google_calendar_id', v_cur->'google_calendar_id', 'google_event_id', v_cur->'google_event_id');
      end if;
      v_x := jsonb_build_object('schema', v_schema, 'table', v_table, 'pkcol', v_pkcol);
    end if;

    v_conf_total := v_conf_total + jsonb_array_length(v_conf);
    v_items := v_items || audit._strip_top(jsonb_build_object(
      'change_id', (c->>'id')::bigint, 'table', v_table, 'schema', v_schema, 'row_key', v_key, 'action', v_action,
      'set', nullif(v_set, '{}'::jsonb), 'delta', nullif(v_delta, '{}'::jsonb), 'conflicts', v_conf,
      'skipped_cols', v_skcols, 'cascades', v_casc, 'archive_record_id', v_arch, 'expansion', not (c->>'base')::boolean,
      '_x', v_x));
    -- Sürüm 4 (DB-1/UNDO-TOK-1): jeton planın risk kısmını da kapsar (basamak tablosu+sayısı, çakışan sütunlar).
    v_tok := v_tok || jsonb_build_object('id', (c->>'id')::bigint, 'a', v_action, 's', v_tokstate, 'c', v_casc,
                                         'f', (select coalesce(jsonb_agg(x->'col' order by x->>'col'), '[]') from jsonb_array_elements(v_conf) x));
  end loop;

  if v_main > 500 and not (v_ionly and v_main <= 5000) then return jsonb_build_object('ok', false, 'code', 'too_large'); end if;
  if v_bulk > 20000 then return jsonb_build_object('ok', false, 'code', 'too_large'); end if;

  return jsonb_build_object('ok', true, 'kind', v_res->>'kind', 'target_ids', v_res->'target_ids',
    'plan', v_items, 'conflicts_total', v_conf_total, 'cascades_total', v_casc_total, 'blocking', v_block, 'warnings', v_warn,
    'lost', (select coalesce(jsonb_agg(jsonb_build_object('table', k, 'count', (v_lost->>k)::int) order by k), '[]') from jsonb_object_keys(v_lost) k),
    'skipped_rows', v_skrows, 'skipped_changes', v_skchg, 'truncated_values', v_trv, 'redacted_values', v_rdv,
    'side_effects', jsonb_build_object(
      'calendar', jsonb_build_object('delete', v_cal_del,
                                     'upsert', (select coalesce(jsonb_agg(distinct u), '[]') from jsonb_array_elements_text(v_cal_up) u
                                                 where not exists (select 1 from jsonb_array_elements(v_cal_del) d where d->>'booking_id' = u))),
      'stock', jsonb_build_object('movements', v_stock), 'activity', 'owner_undo', 'notifications', 'suppressed'),
    -- §6.3: hedef + satır durumları + planın kanonik risk özeti (basamak / kayıp / uyarı / atlanan / kırpılmış).
    -- Takvim side_effects'i (google_* damgaları) ve engeller girmez (engel uygulamayı zaten durdurur).
    'preview_token', encode(sha256(convert_to(jsonb_build_object('t', v_res->'target_ids', 'k', v_res->>'kind', 'p', v_tok,
                       'r', jsonb_build_object('lost', v_lost, 'warn', v_warn, 'skr', v_skrows, 'skc', v_skchg, 'trv', v_trv, 'rdv', v_rdv))::text, 'UTF8')), 'hex'));
end $$;

create or replace function audit._strip_top(p jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each(p) e where e.value <> 'null'::jsonb
$$;

-- İstemciye dönen önizleme: iç alanlar (_x) çıkarılır.
create or replace function audit._public_plan(p jsonb) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p ? 'plan' then
    jsonb_set(p, '{plan}', (select coalesce(jsonb_agg(i - '_x'), '[]') from jsonb_array_elements(p->'plan') i))
  else p end
$$;

create or replace function audit.undo_preview(p_target jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  return audit._public_plan(audit._undo_plan(p_target, false));
end $$;

create or replace function audit.undo_apply(p_target jsonb, p_token text, p_force boolean, p_accept_loss boolean, p_reason text)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_plan jsonb;
  v_owner uuid;
  v_batch bigint;
  it jsonb;
  v_x jsonb;
  v_cols text;
  v_sets text;
  v_type text;
  v_applied jsonb := '[]';
  v_before bigint;
  v_tables text[] := '{}';
  v_ids bigint[] := '{}';
  v_def record;
  v_needs_force boolean;
begin
  if not public.app_is_owner() then
    raise exception 'Geri alma yalnız sahibe açık.' using errcode = '42501', constraint = 'crm_guard_owner_only';
  end if;
  v_owner := current_setting('request.jwt.claim.sub', true)::uuid;
  perform pg_advisory_xact_lock(hashtextextended('cy-owner-undo', 0));
  perform set_config('lock_timeout', '5s', true);

  v_plan := audit._undo_plan(p_target, true);
  if (v_plan->>'ok')::boolean is not true then return v_plan; end if;
  if p_token is null or p_token <> v_plan->>'preview_token' then
    return jsonb_build_object('ok', false, 'code', 'state_changed', 'preview', audit._public_plan(v_plan));
  end if;
  if jsonb_array_length(v_plan->'blocking') > 0 then
    return jsonb_build_object('ok', false, 'code', v_plan->'blocking'->0->>'code', 'blocking', v_plan->'blocking',
                              'preview', audit._public_plan(v_plan));
  end if;
  v_needs_force := (v_plan->>'conflicts_total')::int > 0 or (v_plan->>'cascades_total')::int > 0
                   or exists (select 1 from jsonb_array_elements(v_plan->'warnings') w where (w->>'needs_force')::boolean);
  if v_needs_force and not coalesce(p_force, false) then
    return jsonb_build_object('ok', false, 'code', 'conflict', 'preview', audit._public_plan(v_plan));
  end if;
  if (jsonb_array_length(v_plan->'lost') > 0 or jsonb_array_length(coalesce(v_plan->'truncated_values', '[]')) > 0
      or jsonb_array_length(coalesce(v_plan->'redacted_values', '[]')) > 0)
     and not coalesce(p_accept_loss, false) then
    return jsonb_build_object('ok', false, 'code', 'loss_not_accepted', 'preview', audit._public_plan(v_plan));
  end if;

  perform set_config('cy.undoing', '1', true);
  perform set_config('cy.restoring', '1', true);
  v_batch := audit._begin_batch(v_plan->>'kind', array(select (x)::bigint from jsonb_array_elements_text(v_plan->'target_ids') x),
                                coalesce(p_force, false), coalesce(p_accept_loss, false), p_reason, v_plan->>'preview_token',
                                v_plan->'side_effects');
  perform set_config('audit.undo_batch', v_batch::text, true);
  perform set_config('audit.origin', 'owner-undo', true);

  for it in select x from jsonb_array_elements(v_plan->'plan') x loop
    v_x := it->'_x';
    -- F7: düzeltme satırı (fixup) sır satırının geri alınması DEĞİL; undo_of boş (sır değişikliği "active" kalır).
    perform set_config('audit.undo_of', case when it->>'action' = 'fixup' then '' else it->>'change_id' end, true);
    v_before := audit._max_change_id();
    select format_type(a.atttypid, a.atttypmod) into v_type from pg_attribute a
     where a.attrelid = (quote_ident(v_x->>'schema') || '.' || quote_ident(v_x->>'table'))::regclass and a.attname = v_x->>'pkcol';
    if it->>'action' in ('update', 'fixup') then
      select string_agg(format('%I = r.%I', k, k), ', ') into v_sets from jsonb_object_keys(v_x->'values') k;
      execute format('update %I.%I t set %s from jsonb_populate_record(null::%I.%I, $1) r where t.%I = ($2)::%s',
                     v_x->>'schema', v_x->>'table', v_sets, v_x->>'schema', v_x->>'table', v_x->>'pkcol', v_type)
        using v_x->'values', it->>'row_key';
      if v_x->'stock' is not null and jsonb_typeof(v_x->'stock') = 'object' then
        insert into public.stock_movements(extra_id, boat_id, delta, reason, user_id, note)
        values ((v_x->'stock'->>'extra_id')::uuid, (v_x->'stock'->>'boat_id')::uuid, (v_x->'stock'->>'delta')::numeric,
                'undo', v_owner, 'undo batch ' || v_batch);
      end if;
    elsif it->>'action' = 'insert' then
      select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_cols
        from pg_attribute a
       where a.attrelid = (quote_ident(v_x->>'schema') || '.' || quote_ident(v_x->>'table'))::regclass
         and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' and (v_x->'values') ? a.attname;
      execute format('insert into %I.%I (%s) select %s from jsonb_populate_record(null::%I.%I, $1)',
                     v_x->>'schema', v_x->>'table', v_cols, v_cols, v_x->>'schema', v_x->>'table')
        using v_x->'values';
      if v_x->>'archive_id' is not null then
        update public.deleted_records set restored_at = now(), restored_by = v_owner where id = (v_x->>'archive_id')::bigint;
      end if;
    elsif it->>'action' = 'delete' then
      execute format('delete from %I.%I t where t.%I = ($1)::%s', v_x->>'schema', v_x->>'table', v_x->>'pkcol', v_type)
        using it->>'row_key';
    elsif it->>'action' = 'cancel' then
      update public.bookings set status = 'cancelled' where id = (it->>'row_key')::uuid;
    end if;
    v_applied := v_applied || jsonb_build_object('change_id', (it->>'change_id')::bigint,
                                                 'new_change_ids', to_jsonb(audit._change_ids_after(v_before)));
    if not ((it->>'table') = any(v_tables)) then v_tables := v_tables || (it->>'table'); end if;
    if it->>'action' <> 'fixup' then v_ids := v_ids || (it->>'change_id')::bigint; end if;
  end loop;

  -- döngülü FK yamaları (ebeveyn geri geldikten sonra)
  for it in select x from jsonb_array_elements(v_plan->'plan') x
             where x->>'action' = 'insert' and coalesce(x->'_x'->'deferred', '{}'::jsonb) <> '{}'::jsonb loop
    v_x := it->'_x';
    perform set_config('audit.undo_of', (it->>'change_id'), true);
    select format_type(a.atttypid, a.atttypmod) into v_type from pg_attribute a
     where a.attrelid = (quote_ident(v_x->>'schema') || '.' || quote_ident(v_x->>'table'))::regclass and a.attname = v_x->>'pkcol';
    select string_agg(format('%I = r.%I', k, k), ', ') into v_sets from jsonb_object_keys(v_x->'deferred') k;
    execute format('update %I.%I t set %s from jsonb_populate_record(null::%I.%I, $1) r where t.%I = ($2)::%s',
                   v_x->>'schema', v_x->>'table', v_sets, v_x->>'schema', v_x->>'table', v_x->>'pkcol', v_type)
      using v_x->'deferred', it->>'row_key';
  end loop;

  perform set_config('audit.undo_of', '', true);
  insert into public.activity_events(user_id, event_type, category, points, target_type, metadata)
  values (v_owner, 'owner_undo', 'critical', 0, 'audit',
          jsonb_build_object('batch_id', v_batch, 'change_ids', to_jsonb(v_ids), 'tables', to_jsonb(v_tables)));
  perform set_config('audit.undo_batch', '', true);
  perform set_config('audit.origin', '', true);
  perform set_config('cy.undoing', '', true);
  perform set_config('cy.restoring', '', true);

  return jsonb_build_object('ok', true, 'batch_id', v_batch, 'applied', v_applied, 'tables', to_jsonb(v_tables),
                            'skipped_rows', v_plan->'skipped_rows', 'side_effects', v_plan->'side_effects');
end $$;

create or replace function audit._max_change_id() returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(max(id), 0) from audit.change where public.app_is_owner()
$$;

create or replace function audit._change_ids_after(p_after bigint) returns bigint[]
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(array_agg(id order by id), '{}') from audit.change
   where id > p_after and txid = pg_current_xact_id()::text::bigint and public.app_is_owner()
$$;

-- Değişiklik + şimdiki değerler (değişen sütunlar; I/D'de tüm satır).
create or replace function audit.get_change(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v jsonb; v_cur jsonb; v_cols text[];
begin
  v := audit._change_json(p_id);
  if v is null then return null; end if;
  if jsonb_array_length(coalesce(v->'pk_cols', '[]')) = 1
     and to_regclass(quote_ident(v->'change'->>'schema') || '.' || quote_ident(v->'change'->>'table')) is not null then
    v_cur := audit._cur(v->'change'->>'schema', v->'change'->>'table', v->'pk_cols'->>0, v->'change'->>'row_key', false);
    if v_cur is not null and v->'change'->>'op' = 'U' then
      v_cols := array(select jsonb_array_elements_text(v->'change'->'changed_cols'));
      select coalesce(jsonb_object_agg(k, v_cur->k), '{}') into v_cur from unnest(v_cols) k;
    elsif v_cur is not null then
      v_cur := v_cur - array(select jsonb_array_elements_text(v->'change'->'redacted_cols'));
    end if;
  end if;
  return (v - 'pk_cols') || jsonb_build_object('current', v_cur);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Sahiplik, yetkiler, korunan nesneler
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare f text;
begin
  foreach f in array array[
    'audit._require_owner()', 'audit._restored_by_own_undo(bigint,text,text,text,timestamptz)', 'audit._status_raw(bigint,integer)', 'audit._status(bigint)', 'audit._item(audit.change,boolean)',
    'audit.list_changes(jsonb)', 'audit._later_changes(text,text,text,bigint)', 'audit._change_json(bigint)',
    'audit.get_tx(bigint)', 'audit.list_denied(jsonb)', 'audit.list_alerts(jsonb)', 'audit.tables()',
    'audit.get_batch(bigint)', 'audit.log_calendar(bigint,jsonb)', 'audit._changes_for_undo(jsonb)',
    'audit._undo_policy(jsonb,jsonb)', 'audit._begin_batch(text,bigint[],boolean,boolean,text,text,jsonb)',
    'audit._max_change_id()', 'audit._change_ids_after(bigint)', 'audit._public_plan(jsonb)', 'audit._strip_top(jsonb)',
    'audit._is_marker(jsonb)', 'audit._marker_matches(jsonb,jsonb)', 'audit._last_known_value(text,text,text,text,bigint)',
    'audit._pii_gone(jsonb,text,text)'] loop
    execute format('alter function %s owner to crm_audit', f);
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to constantine_user', f);
    perform audit._guard_put('function', 'audit', f, '0027');
  end loop;
  foreach f in array array[
    'audit._cur(text,text,text,text,boolean)', 'audit._same(text,text,text,jsonb,jsonb)', 'audit._differs(text,text,text,jsonb,jsonb)',
    'audit._undo_plan(jsonb,boolean)', 'audit.undo_preview(jsonb)',
    'audit.undo_apply(jsonb,text,boolean,boolean,text)', 'audit.get_change(bigint)'] loop
    execute format('alter function %s owner to constantine_user', f);
    execute format('revoke all on function %s from public', f);
    perform audit._guard_put('function', 'audit', f, '0027');
  end loop;
end $$;

commit;
