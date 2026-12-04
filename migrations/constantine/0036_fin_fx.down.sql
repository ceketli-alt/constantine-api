-- 0036 GERİ ALMA (3 Ara 2026). Önce FIN_FX kapatılır (.env + restart); F7 açıksa önce F7 (spec §8.3).
-- HER DURUMDA DURUR (fin_drop_ok bunu aşmaz):
--   - bookings / expenses / channel_settlements / fin.movement'ta para birimi TRY/EUR/USD dışında satır varsa
--     ("GBP/eklenen para birimiyle kayıt var"; CHECK geri konamaz);
--   - fin.movement'ta F5 satırı varsa (tip / tip_payout / change / card_fee türü, rate_source <> 'booking' ya da F5 sütunlarından
--     biri dolu): hareketler silinmez; geri dönüş yolu bayrağı kapatmaktır, 0036 yerinde kalır.
-- fin.fx_rate / fin.fx_fetch_log'da satır varsa ya da fin.currency / fin.setting tohumdan farklıysa (ya da bu tablolar için
-- audit.change'te tohum işleminden SONRA satır varsa) DURUR. Bilerek düşürmek için:
--   1) dışa aktar:
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.fx_rate) to '/root/arsiv/fin-<tarih>/fx_rate.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.fx_fetch_log) to '/root/arsiv/fin-<tarih>/fx_fetch_log.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.currency) to '/root/arsiv/fin-<tarih>/currency.csv' csv header"
--      sudo -u postgres psql -d constantine -c "\copy (select * from fin.setting) to '/root/arsiv/fin-<tarih>/setting.csv' csv header"
--   2) sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v fin_drop_ok=1 -f .../0036_fin_fx.down.sql
-- audit.change'teki geçmiş satırları kalır (değişiklik geçmişi silinmez).
-- Sıra: guarded_object / tracked_table satırları → S4-1 gövdesi geri (bayt bayt 0036 öncesi) → fin._counted_kinds() F1 gövdesi
--   (kurulu dilimlerin türleri korunur; '0029' etiketi) → fin.movement bekçisi, F5 kısıtları ve tür kuralları F1 metniyle →
--   dizinler ve 10 sütun → FK'ler düşer, CHECK'ler aynı adla geri → 0036 fonksiyonları ve 4 tablo. fin şeması kalır (0029).
--   İki kez çalıştırılabilir.
\if :{?fin_drop_ok}
\else
\set fin_drop_ok 0
\endif
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
select set_config('cy.fin_drop_ok', :'fin_drop_ok', true) as fin_drop_ok \gset

-- 3 Ara 2026 (F7): fin.account.currency fin.currency'ye FK; 0036 down F7 kuruluyken F1 kapalı biçim kurallarına dönebilirdi.
do $$ begin
  if to_regclass('fin.account') is not null then
    raise exception '0036 down: F7 kasa (0038) kurulu; önce 0039 down, 0038 down';
  end if;
end $$;

do $$
declare
  v_bad boolean := false;
  v_f5 boolean := false;
  v_changed boolean := false;
  v_seed_at timestamptz;
begin
  -- 1a: eklenen para birimiyle kayıt (her durumda)
  execute $q$select exists (select 1 from public.bookings where currency not in ('TRY','EUR','USD'))
               or exists (select 1 from public.expenses where currency not in ('TRY','EUR','USD'))
               or exists (select 1 from public.channel_settlements where currency not in ('TRY','EUR','USD'))$q$ into v_bad;
  if not v_bad and to_regclass('fin.movement') is not null then
    execute $q$select exists (select 1 from fin.movement where currency not in ('TRY','EUR','USD'))$q$ into v_bad;
  end if;
  if v_bad then
    raise exception '0036 down: GBP/eklenen para birimiyle kayıt var; down çalışmaz (geri dönüş = FIN_FX kapatmak, 0036 yerinde kalır)';
  end if;
  -- 1b: F5 hareketi (her durumda)
  if exists (select 1 from pg_attribute a where a.attrelid = to_regclass('fin.movement') and a.attname = 'fee_segment' and not a.attisdropped) then
    -- escrow_boat_id sonradan eklendi (inceleme düzeltmesi): sütun yoksa (eski 0036 kurulumu) ifade onsuz kurulur
    execute format($q$select exists (select 1 from fin.movement m where m.kind in ('tip','tip_payout','change','card_fee')
                  or m.rate_source <> 'booking' or m.pair_id is not null
                  or num_nonnulls(m.rate_base, m.margin_pct, m.rate_fetched_at, m.rate_entered_by, m.bulletin_date, m.bc_rate,
                                  m.bc_rate_source, m.bc_rate_base, m.fee_pct, m.fee_segment%s) > 0)$q$,
                   case when exists (select 1 from pg_attribute a where a.attrelid = to_regclass('fin.movement')
                                      and a.attname = 'escrow_boat_id' and not a.attisdropped) then ', m.escrow_boat_id' else '' end)
      into v_f5;
    if v_f5 then
      raise exception '0036 down: döviz hareketi (F5 satırı) var; down çalışmaz (geri dönüş = FIN_FX kapatmak, 0036 yerinde kalır)';
    end if;
  end if;
  -- 1c: kur / çekim satırı ya da tohumdan farklı ayar/para birimi (fin_drop_ok ile aşılır)
  if to_regclass('fin.currency') is not null then
    execute $q$select exists (select 1 from fin.fx_rate) or exists (select 1 from fin.fx_fetch_log)
      or not (
        (select count(*) from fin.currency) = 4
        and (select count(*) from fin.currency c where c.added_by is null and c.active and c.minor_exponent = 2
               and (c.code, c.name) in (('TRY','Türk lirası'), ('EUR','Euro'), ('USD','ABD doları'), ('GBP','İngiliz sterlini'))) = 4
        and (select count(*) from fin.setting) = 4
        and (select count(*) from fin.setting s where s.updated_by is null
               and ((s.key = 'fx_margin_pct' and s.value = '1'::jsonb) or (s.key = 'card_fee_individual_pct' and s.value = '10'::jsonb)
                    or (s.key = 'card_fee_corporate_pct' and s.value = '5'::jsonb)
                    or (s.key = 'card_fee_individual_channels' and jsonb_typeof(s.value) = 'array'))) = 4)$q$ into v_changed;
    if not v_changed and to_regclass('audit.change') is not null then
      execute 'select least((select min(added_at) from fin.currency), (select min(updated_at) from fin.setting))' into v_seed_at;
      if v_seed_at is not null then
        select exists (select 1 from audit.change c where c.table_schema = 'fin'
                         and c.table_name in ('currency', 'setting', 'fx_rate', 'fx_fetch_log') and c.tx_time > v_seed_at)
          into v_changed;
      end if;
    end if;
  end if;
  if v_changed and current_setting('cy.fin_drop_ok', true) is distinct from '1' then
    raise exception '0036 down: kur/çekim kaydı var ya da para birimi/ayar tohumdan farklı; dışa aktarıp -v fin_drop_ok=1 ile çalıştırın (\copy (select * from fin.fx_rate) ..., \copy (select * from fin.fx_fetch_log) ..., \copy (select * from fin.currency) ..., \copy (select * from fin.setting) ...)';
  end if;
end $$;

-- 2 Korunan nesne ve izlenen tablo satırları (added_by '0036' VE ada göre: 0029 yeniden etiketlemesine karşı)
do $$ begin
  if to_regclass('audit.guarded_object') is not null then
    delete from audit.guarded_object
     where (added_by = '0036' and name <> 'fin._counted_kinds()')
        or (schema_name = 'fin' and name in (
              'currency', 'setting', 'fx_rate', 'fx_fetch_log',
              'currency.fin_fx_guard', 'currency.zz_audit_change', 'currency.zz_audit_truncate',
              'setting.fin_fx_guard', 'setting.zz_audit_change', 'setting.zz_audit_truncate',
              'fx_rate.fin_fx_guard', 'fx_rate.zz_audit_change', 'fx_rate.zz_audit_truncate',
              'fx_fetch_log.fin_fx_guard', 'fx_fetch_log.zz_audit_change', 'fx_fetch_log.zz_audit_truncate',
              'movement.fin_movement_fx_guard',
              'fin._iso_exponent(text)', 'fin._exponent_enabled(smallint)', 'fin._cur_exp(text)',
              'fin.convert_minor(bigint,numeric,boolean,integer,integer)', 'fin._amount_minor_exp(text,text,integer)',
              'fin._setting_num(text)', 'fin._prev_weekday(date)', 'fin._channel_col(text)', 'fin.fx_bulletin_for(date)',
              'fin.fx_pick(date,text,text,text,numeric)', 'fin.fx_health(date,timestamp with time zone)', 'fin.fx_value_rate(text,date)',
              'fin._agency_fx(numeric)', 'fin._s_or_legacy(public.bookings)', 'fin._fx_diff(fin.movement,text,numeric)',
              'fin._fx_side(date,text,text,text,numeric,jsonb)', 'fin._fx_leg(bigint,text,text,jsonb,jsonb)',
              'fin._escrow_balance(uuid,uuid,text)', 'fin._fx_row(public.bookings,jsonb)', 'fin.fx_ingest(jsonb)', 'fin.fx_quote(jsonb)',
              'fin.fx_latest()', 'fin.currencies()', 'fin.currency_set(jsonb)', 'fin.settings()', 'fin.settings_set(jsonb)',
              'fin._collect_fx_plan(public.bookings,jsonb,text,boolean,bigint)', 'fin.collect_quote(jsonb)',
              'fin._fx_result(fin.movement,uuid,jsonb)', 'fin.collect_fx(jsonb)', 'fin.reverse_fx(jsonb)', 'fin.ledger_fx(uuid)',
              'fin.movements_fx(jsonb)', 'fin.escrow(jsonb)', 'fin.tip_payout(jsonb)', 'fin.fx_table_guard()', 'fin.movement_fx_guard()'));
  end if;
  if to_regclass('audit.tracked_table') is not null then
    delete from audit.tracked_table where table_schema = 'fin' and table_name in ('currency', 'setting', 'fx_rate', 'fx_fetch_log');
  end if;
end $$;

set local role constantine_user;

-- 3 S4-1 gövdesi geri (aynı takas ters yönde; satır sonları korunur; 0036 hiç uygulanmadıysa 'zaten uygulanmış')
create function pg_temp.fin0036_swap(p_sig text, p_old text, p_new text, p_header text) returns text
language plpgsql as $f$
declare
  v_oid oid := to_regprocedure(p_sig);
  v_src text;
  v_n_old int;
  v_n_new int;
begin
  select p.prosrc into v_src from pg_catalog.pg_proc p
   where p.oid = v_oid and p.prosecdef and p.provolatile = 'v' and not p.proisstrict and p.prolang = (select oid from pg_catalog.pg_language where lanname = 'plpgsql')
     and p.proconfig = array['search_path=public'];
  if v_src is null then
    raise exception '0036: % başlığı beklenen değil (security definer, volatile, plpgsql, search_path=public)', p_sig;
  end if;
  v_n_old := (length(v_src) - length(replace(v_src, p_old, ''))) / length(p_old);
  v_n_new := (length(v_src) - length(replace(v_src, p_new, ''))) / length(p_new);
  if v_n_new = 1 and v_n_old = (case when strpos(p_new, p_old) > 0 then 1 else 0 end) then
    return 'zaten uygulanmış';
  end if;
  if v_n_old <> 1 or v_n_new <> (case when strpos(p_old, p_new) > 0 then 1 else 0 end) then
    raise exception '0036: % gövdesi beklenen değil (eski satır % kez, yeni satır % kez)', p_sig, v_n_old, v_n_new;
  end if;
  execute p_header || ' as ' || quote_literal(replace(v_src, p_old, p_new));
  return 'uygulandı';
end $f$;

do $$ begin
  if to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is null then return; end if;
  raise notice '0036 down: %', pg_temp.fin0036_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  'payment_status, status, approval_status, notes, channel_id, created_by, currency, exchange_rate, total_price_try',
  'payment_status, status, approval_status, notes, channel_id, created_by',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public''');
  raise notice '0036 down: %', pg_temp.fin0036_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then ''TRY'' else fin._agency_fx(p_total_price) ->> ''currency'' end, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then 1 else (fin._agency_fx(p_total_price) ->> ''rate'')::numeric end, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then 0 else (fin._agency_fx(p_total_price) ->> ''total_try'')::numeric end',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public''');
end $$;

-- 4 fin._counted_kinds(): 'change' çıkar (kurulu dilimlerin türleri kalır; F1 tek başınaysa gövde 0029:98-101 birebir)
do $$
declare v_k text[];
begin
  if to_regprocedure('fin._counted_kinds()') is null then return; end if;
  v_k := fin._counted_kinds();
  if not ('change' = any(v_k)) then return; end if;
  v_k := array(select k from unnest(v_k) with ordinality u(k, o) where k <> 'change' order by o);
  execute 'create or replace function fin._counted_kinds() returns text[] language sql immutable security definer '
       || 'set search_path = pg_catalog, pg_temp as '
       || quote_literal(E'\n  select array[' || (select string_agg(quote_literal(k), ',' order by o) from unnest(v_k) with ordinality u(k, o))
                        || E']::text[]\n');
end $$;

-- 5 fin.movement: bekçi, F5 kısıtları; tür listesi ve tür kuralı F1 metniyle (F4 kuruluysa açık biçim F4'ün)
do $$
declare v_def text; v_kinds text[];
begin
  if to_regclass('fin.movement') is null then return; end if;
  drop trigger if exists fin_movement_fx_guard on fin.movement;
  alter table fin.movement drop constraint if exists movement_kind_rules_fx;
  alter table fin.movement drop constraint if exists movement_escrow_boat;
  alter table fin.movement drop constraint if exists movement_rate_meta;
  alter table fin.movement drop constraint if exists movement_bc_rate_source_check;
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
  v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
  if v_kinds && array['tip','tip_payout','change','card_fee'] then
    v_kinds := array(select k from unnest(v_kinds) with ordinality u(k, o)
                      where not (k = any(array['tip','tip_payout','change','card_fee'])) order by o);
    alter table fin.movement drop constraint if exists movement_kind_check;
    execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                   (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
  end if;
  if to_regclass('fin.cancel_request') is null then
    -- F4 yok: F1 tür kuralı kapalı biçimiyle (0029:72-79 birebir)
    alter table fin.movement drop constraint if exists movement_kind_rules;
    alter table fin.movement add constraint movement_kind_rules check (
        (kind = 'collection' and amount_minor > 0 and booking_id is not null
           and method in ('cash','transfer','card','other') and cash_effect and not derived)
     or (kind in ('legacy_deposit','legacy_paid') and amount_minor >= 0 and derived and cash_effect)
     or (kind = 'legacy_adjust' and derived and reason is not null and cash_effect)
     or (kind = 'agency' and method = 'agency' and not cash_effect and amount_minor >= 0)
     or (kind = 'discount' and amount_minor > 0 and method is null and not cash_effect and reason is not null)
     or (kind = 'reversal' and reverses_id is not null and reason is not null));
  end if;
  alter table fin.movement drop constraint if exists movement_rate_source_check;
  alter table fin.movement add constraint movement_rate_source_check check (rate_source in ('booking','manual'));
  -- 6 dizinler ve 11 sütun
  drop index if exists fin.movement_pair;
  drop index if exists fin.movement_escrow;
  alter table fin.movement
    drop column if exists rate_base, drop column if exists margin_pct, drop column if exists rate_fetched_at,
    drop column if exists rate_entered_by, drop column if exists bulletin_date, drop column if exists bc_rate,
    drop column if exists bc_rate_source, drop column if exists bc_rate_base, drop column if exists fee_pct,
    drop column if exists fee_segment, drop column if exists escrow_boat_id;
end $$;

-- 7 FK'ler düşer, CHECK'ler aynı adla geri (PG ANY(ARRAY[...]) biçimine çevirir; döküm 0036 öncesiyle eşit)
do $$
declare t record;
begin
  for t in select * from (values ('public', 'bookings'), ('public', 'expenses'), ('public', 'channel_settlements'),
                                 ('fin', 'movement')) v(s, n) loop
    if to_regclass(format('%I.%I', t.s, t.n)) is null then continue; end if;
    if exists (select 1 from pg_constraint c where c.conrelid = format('%I.%I', t.s, t.n)::regclass
                and c.conname = t.n || '_currency_fkey') then
      execute format('alter table %I.%I drop constraint %I', t.s, t.n, t.n || '_currency_fkey');
    end if;
    if not exists (select 1 from pg_constraint c where c.conrelid = format('%I.%I', t.s, t.n)::regclass
                    and c.conname = t.n || '_currency_check') then
      execute format('alter table %I.%I add constraint %I check (currency in (''TRY'',''EUR'',''USD''))', t.s, t.n, t.n || '_currency_check');
    end if;
  end loop;
end $$;

-- 8 0036 fonksiyonları ve tablolar (tetikleyiciler birlikte)
drop table if exists fin.fx_fetch_log, fin.fx_rate, fin.setting, fin.currency;
do $$ begin
  if to_regnamespace('fin') is not null then
    drop function if exists fin.movement_fx_guard(), fin.fx_table_guard(), fin.tip_payout(jsonb), fin.escrow(jsonb),
      fin.movements_fx(jsonb), fin.ledger_fx(uuid), fin.reverse_fx(jsonb), fin.collect_fx(jsonb),
      fin._fx_result(fin.movement, uuid, jsonb), fin.collect_quote(jsonb), fin._collect_fx_plan(public.bookings, jsonb, text, boolean, bigint),
      fin.settings_set(jsonb), fin.settings(), fin.currency_set(jsonb), fin.currencies(), fin.fx_latest(), fin.fx_quote(jsonb),
      fin.fx_ingest(jsonb), fin._fx_row(public.bookings, jsonb), fin._escrow_balance(uuid, uuid, text),
      fin._fx_leg(bigint, text, text, jsonb, jsonb), fin._fx_side(date, text, text, text, numeric, jsonb),
      fin._fx_diff(fin.movement, text, numeric), fin._s_or_legacy(public.bookings), fin._agency_fx(numeric),
      fin.fx_value_rate(text, date), fin.fx_health(date, timestamptz), fin.fx_pick(date, text, text, text, numeric),
      fin.fx_bulletin_for(date), fin._channel_col(text), fin._prev_weekday(date), fin._setting_num(text),
      fin._amount_minor_exp(text, text, integer), fin.convert_minor(bigint, numeric, boolean, integer, integer),
      fin._cur_exp(text), fin._exponent_enabled(smallint), fin._iso_exponent(text);
  end if;
end $$;

reset role;

-- fin._counted_kinds() korunan nesne kaydı 0029'a geri (kayıt varsa; parmak izi F1 gövdesiyle)
do $$ begin
  if to_regclass('audit.guarded_object') is not null and to_regprocedure('fin._counted_kinds()') is not null
     and exists (select 1 from audit.guarded_object g where g.kind = 'function' and g.name = 'fin._counted_kinds()') then
    perform set_config('search_path', 'pg_catalog, pg_temp', true);
    perform audit._guard_put('function', 'fin', 'fin._counted_kinds()', '0029');
  end if;
end $$;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0036 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
