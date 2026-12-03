-- 0040 GERİ ALMA (3 Ara 2026). Önce FIN_CUTOVER_DATE satırı .env'den silinir + restart (hesaplaşma F6 yoluna döner).
-- Geçiş kuralı (absorb boş satır) varken DURUR: önce sahip Ayarlar › Ortaklık › "Geçişi geri al" (bayrak açıkken) ya da
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f .../ops/fin-cutover-revert.sql
-- Sıra: kontrol → 0040 korunan nesne satırları → fin._pship_violation ve fin.partnership_set 0037 metnine (bayt bayt; '0037'
--   ile yeniden işaretlenir) → 0040 fonksiyonları → settlement_rule kısıtı / legacy_absorb_to / absorb NOT NULL → bekçi kontrolü.
-- Anlık görüntünün yazdığı legacy_* hareket satırları ve gönderilmiş bildirimler KALIR (geçerli F1 satırları; drift 0).
-- İki kez çalıştırılabilir.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regclass('fin.settlement_rule') is not null
     and exists (select 1 from pg_attribute a where a.attrelid = 'fin.settlement_rule'::regclass and a.attname = 'legacy_absorb_to'
                   and not a.attisdropped) then
    if exists (select 1 from fin.settlement_rule r where r.absorb_to_profile_id is null) then
      raise exception '0040 down: geçiş kuralı var; önce sahip Ayarlar › Ortaklık › ''Geçişi geri al'' (ya da ops/fin-cutover-revert.sql)';
    end if;
  end if;
end $$;

do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object where added_by = '0040';
  end if;
end $$;

-- F6 fonksiyonları 0037 metnine (yalnız 0037 kuruluysa)
do $$ begin
  if to_regprocedure('fin.partnership_set(jsonb)') is null then
    raise notice '0040 down: 0037 yok, F6 fonksiyonları geri konmadı';
  end if;
end $$;
select (to_regprocedure('fin.partnership_set(jsonb)') is not null) as f6_installed \gset
\if :f6_installed
set local role constantine_user;
create or replace function fin._pship_violation(p_boat uuid) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  d date;
  s numeric;
  n int;
  a uuid;
begin
  for d in
    select x from (
      select p.valid_from as x from fin.partnership p where p.boat_id = p_boat
      union select p.valid_to + 1 from fin.partnership p where p.boat_id = p_boat and p.valid_to is not null
      union select r.valid_from from fin.settlement_rule r where r.boat_id = p_boat
      union select r.valid_to + 1 from fin.settlement_rule r where r.boat_id = p_boat and r.valid_to is not null
    ) q order by x
  loop
    select coalesce(sum(p.pct), 0) into s from fin.partnership p
     where p.boat_id = p_boat and p.valid_from <= d and (p.valid_to is null or p.valid_to >= d);
    select count(*)::int, (array_agg(r.absorb_to_profile_id))[1] into n, a from fin.settlement_rule r
     where r.boat_id = p_boat and r.valid_from <= d and (r.valid_to is null or r.valid_to >= d);
    if s = 0 then
      if n > 0 then return 'rule_without_partnership:' || to_char(d, 'YYYY-MM-DD'); end if;
      if exists (select 1 from fin.partnership p where p.boat_id = p_boat and p.valid_from > d) then
        return 'gap:' || to_char(d, 'YYYY-MM-DD');
      end if;
      continue;
    end if;
    if s <> 100 then return 'sum:' || to_char(d, 'YYYY-MM-DD') || ':' || s::text; end if;
    if n <> 1 then return 'rule:' || to_char(d, 'YYYY-MM-DD') || ':' || n::text; end if;
    if not exists (select 1 from fin.partnership p where p.boat_id = p_boat and p.partner_profile_id = a
                    and p.valid_from <= d and (p.valid_to is null or p.valid_to >= d)) then
      return 'absorb:' || to_char(d, 'YYYY-MM-DD');
    end if;
  end loop;
  return null;
end $$;


create or replace function fin.partnership_set(p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_boat uuid;
  v_from date;
  v_absorb uuid;
  v_note text;
  v_ids uuid[] := '{}';
  v_pcts numeric[] := '{}';
  v_sum numeric := 0;
  v_pct numeric;
  v_pid uuid;
  e jsonb;
  i int;
  v_n int;
  v_last date;
  v_today date := (now() at time zone 'Europe/Istanbul')::date;
  v_replaced boolean := false;
  v_same boolean;
  v_v text;
begin
  if not public.app_is_owner() then
    raise exception 'Ortaklık tablosunu yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_fin_partnership';
  end if;

  -- Biçim
  if p is null or jsonb_typeof(p) <> 'object' then perform fin._pship_fail('bad_request', '{"field":"body"}'); end if;
  if jsonb_typeof(p->'boat_id') is distinct from 'string' or (p->>'boat_id') !~ v_uuid then
    perform fin._pship_fail('bad_request', '{"field":"boat_id"}');
  end if;
  v_boat := (p->>'boat_id')::uuid;
  if jsonb_typeof(p->'valid_from') is distinct from 'string' or (p->>'valid_from') !~ '^\d{4}-\d{2}-\d{2}$' then
    perform fin._pship_fail('bad_request', '{"field":"valid_from"}');
  end if;
  begin
    v_from := (p->>'valid_from')::date;
  exception when invalid_datetime_format or datetime_field_overflow then
    v_from := null;
  end;
  if v_from is null or to_char(v_from, 'YYYY-MM-DD') <> (p->>'valid_from') then
    perform fin._pship_fail('bad_request', '{"field":"valid_from"}');
  end if;
  if jsonb_typeof(p->'partners') is distinct from 'array' or jsonb_array_length(p->'partners') < 1
     or jsonb_array_length(p->'partners') > 20 then
    perform fin._pship_fail('bad_request', '{"field":"partners"}');
  end if;
  for e in select x from jsonb_array_elements(p->'partners') x loop
    if jsonb_typeof(e) <> 'object' or jsonb_typeof(e->'profile_id') is distinct from 'string' or (e->>'profile_id') !~ v_uuid
       or jsonb_typeof(e->'pct') not in ('string', 'number') or e->'pct' is null then
      perform fin._pship_fail('bad_request', '{"field":"partners"}');
    end if;
  end loop;
  if jsonb_typeof(p->'absorb_to_profile_id') is distinct from 'string' or (p->>'absorb_to_profile_id') !~ v_uuid then
    perform fin._pship_fail('bad_request', '{"field":"absorb_to_profile_id"}');
  end if;
  v_absorb := (p->>'absorb_to_profile_id')::uuid;
  if p ? 'note' and jsonb_typeof(p->'note') <> 'null' then
    if jsonb_typeof(p->'note') <> 'string' or length(p->>'note') > 500 then
      perform fin._pship_fail('bad_request', '{"field":"note"}');
    end if;
    v_note := nullif(btrim(p->>'note'), '');
  end if;

  -- İş kuralları
  for e in select x from jsonb_array_elements(p->'partners') x loop
    begin
      v_pct := (e->>'pct')::numeric;
    exception when invalid_text_representation or numeric_value_out_of_range then
      v_pct := null;
    end;
    if v_pct is null or v_pct = 'NaN'::numeric or v_pct <> round(v_pct, 2) or not (v_pct > 0 and v_pct <= 100) then
      perform fin._pship_fail('bad_pct', jsonb_build_object('profile_id', lower(e->>'profile_id')));
    end if;
    v_pid := (e->>'profile_id')::uuid;
    if v_pid = any(v_ids) then
      perform fin._pship_fail('bad_partner', jsonb_build_object('profile_id', v_pid, 'reason', 'duplicate'));
    end if;
    v_ids := v_ids || v_pid;
    v_pcts := v_pcts || v_pct;
    v_sum := v_sum + v_pct;
  end loop;
  for i in 1 .. array_length(v_ids, 1) loop
    -- aktiflik ARANMAZ (ortaklık hukuki durumdur, giriş hakkı değil; PARCA-F6 §10 S-10)
    if not exists (select 1 from public.profiles pr where pr.id = v_ids[i]) then
      perform fin._pship_fail('bad_partner', jsonb_build_object('profile_id', v_ids[i], 'reason', 'not_found'));
    end if;
  end loop;
  if not exists (select 1 from public.boats b where b.id = v_boat) then
    perform fin._pship_fail('bad_boat');
  end if;
  if v_sum <> 100.00 then
    perform fin._pship_fail('partnership_sum', jsonb_build_object('sum', v_sum::text));
  end if;
  if not (v_absorb = any(v_ids)) then
    perform fin._pship_fail('absorb_not_partner');
  end if;
  if v_from < date '2020-01-01' or v_from > (v_today + interval '3 years')::date then
    perform fin._pship_fail('bad_range', '{"field":"valid_from"}');
  end if;

  -- Teknenin ortaklık satırlarına tek yazar (tekne satırına FOR UPDATE alınmaz: rezervasyon FK kilidini bekletirdi)
  perform pg_advisory_xact_lock(hashtextextended('fin.partnership:' || v_boat::text, 0));

  select max(pp.valid_from) into v_last from fin.partnership pp where pp.boat_id = v_boat;
  if v_last is not null and v_from < v_last then
    perform fin._pship_fail('period_order', jsonb_build_object('last_from', to_char(v_last, 'YYYY-MM-DD')));
  end if;

  if v_last is not null and v_from > v_last then
    -- açık dönemin (ortak, pct, sıra) kümesi + absorb girdiyle aynıysa yeni dönem açılmaz
    v_n := array_length(v_ids, 1);
    select (select count(*) from fin.partnership pp where pp.boat_id = v_boat and pp.valid_to is null) = v_n
       and not exists (
         select 1 from unnest(v_ids, v_pcts) with ordinality as u(pid, pct, ord)
          where not exists (select 1 from fin.partnership pp where pp.boat_id = v_boat and pp.valid_to is null
                             and pp.partner_profile_id = u.pid and pp.pct = u.pct and pp.sort_order = u.ord))
       and exists (select 1 from fin.settlement_rule r where r.boat_id = v_boat and r.valid_to is null
                    and r.absorb_to_profile_id = v_absorb)
      into v_same;
    if v_same then perform fin._pship_fail('no_change'); end if;
  end if;

  if v_last is not null and v_from = v_last then
    delete from fin.partnership pp where pp.boat_id = v_boat and pp.valid_from = v_last;
    delete from fin.settlement_rule r where r.boat_id = v_boat and r.valid_from = v_last;
    v_replaced := true;
  else
    update fin.partnership pp set valid_to = v_from - 1 where pp.boat_id = v_boat and pp.valid_to is null;
    update fin.settlement_rule r set valid_to = v_from - 1 where r.boat_id = v_boat and r.valid_to is null;
  end if;

  for i in 1 .. array_length(v_ids, 1) loop
    insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from, sort_order, note, created_by)
    values (v_boat, v_ids[i], v_pcts[i], v_from, i, v_note, public.app_active_uid());
  end loop;
  insert into fin.settlement_rule(boat_id, valid_from, absorb_to_profile_id, created_by)
  values (v_boat, v_from, v_absorb, public.app_active_uid());

  v_v := fin._pship_violation(v_boat);
  if v_v is not null then
    perform fin._pship_fail('partnership_invariant', jsonb_build_object('violation', v_v));
  end if;

  return jsonb_build_object('ok', true, 'replaced', v_replaced, 'list', fin.partnership_list(v_boat));
end $$;

reset role;
do $$ begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  perform audit._guard_put('function', 'fin', 'fin._pship_violation(uuid)', '0037');
  perform audit._guard_put('function', 'fin', 'fin.partnership_set(jsonb)', '0037');
end $$;
\endif

do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = to_regnamespace('fin')
            and p.proname in ('_cutover_split', '_cutover_unsplit', '_cutover_rules', '_cutover_boat', 'settlement_cutover_set',
                              'settlement_cutover_state', '_settlement_lines', '_cutover_date', 'collection_rows', 'expense_payers',
                              'cash_in', '_cutover_candidates', 'cutover_snapshot', '_due_minor', '_fmt_money', '_remind_recipients',
                              '_remind_put', 'remind_unpaid_kapora', 'remind_outstanding', 'remind_collection_alerts', 'reminders_run') loop
    execute 'drop function ' || f;
  end loop;
  if to_regclass('fin.settlement_rule') is not null then
    execute 'alter table fin.settlement_rule drop constraint if exists settlement_rule_absorb';
    execute 'alter table fin.settlement_rule drop column if exists legacy_absorb_to';
    execute 'alter table fin.settlement_rule alter column absorb_to_profile_id set not null';
  end if;
end $$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0040 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
