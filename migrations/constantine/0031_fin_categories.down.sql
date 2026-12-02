-- 0031 GERİ ALMA (2 Ara 2026): üretici gövdesindeki tek satırlık değişikliği ters çevirir; gövde bayt bayt 0031 öncesi
-- haline döner (satır sonları korunur). Veri DEĞİŞMEZ: 0031 açıkken üretilen "Personel"/"Faturalar"... adlı gider
-- satırları kalır (eski kod da okur). Acente onayı gövdesine 0031 dokunmaz; aşağıdaki iki adım yalnız önceki 0031
-- taslağının TL aynası bir kümede kalmışsa onu kaldırır (yoksa 'zaten uygulanmış').
-- İki kez çalıştırılabilir.
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0031_fin_categories.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_expenses()') is null
     or to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is null then
    raise exception '0031 down: önkoşul yok (0020 _rpc0020_* fonksiyonları)';
  end if;
end $$;

set local role constantine_user;

create function pg_temp.fin0031_swap(p_sig text, p_old text, p_new text, p_header text) returns text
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
    raise exception '0031: % başlığı beklenen değil (security definer, volatile, plpgsql, search_path=public)', p_sig;
  end if;
  -- Satır sayıları; biri ötekinin parçasıysa (ör. sütun listesine ek) parça, bütünün içinde de sayılır.
  v_n_old := (length(v_src) - length(replace(v_src, p_old, ''))) / length(p_old);
  v_n_new := (length(v_src) - length(replace(v_src, p_new, ''))) / length(p_new);
  if v_n_new = 1 and v_n_old = (case when strpos(p_new, p_old) > 0 then 1 else 0 end) then
    return 'zaten uygulanmış';
  end if;
  if v_n_old <> 1 or v_n_new <> (case when strpos(p_old, p_new) > 0 then 1 else 0 end) then
    raise exception '0031: % gövdesi beklenen değil (eski satır % kez, yeni satır % kez)', p_sig, v_n_old, v_n_new;
  end if;
  execute p_header || ' as ' || quote_literal(replace(v_src, p_old, p_new));
  return 'uygulandı';
end $f$;

-- 1) Kanonik ad → şablon türü (eski: tpl.category olduğu gibi)
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_generate_recurring_expenses()',
  'tpl.default_boat_id, target_date, case tpl.category when ''salary'' then ''Personel'' when ''accounting'' then ''Muhasebe'' when ''insurance'' then ''Sigorta'' when ''rent'' then ''Kira'' when ''utility'' then ''Faturalar'' when ''tax'' then ''Vergi & Resmi'' when ''other'' then ''Diğer'' else tpl.category end, insert_amount, tpl.currency, rate, amount_try_val,',
  'tpl.default_boat_id, target_date, tpl.category, insert_amount, tpl.currency, rate, amount_try_val,',
  'create or replace function public._rpc0020_generate_recurring_expenses() returns integer language plpgsql security definer set search_path to ''public'''); end $$;

-- 2) Acente talebi onayı: total_price_try yazılmaz (eski)
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  'payment_status, status, approval_status, notes, channel_id, created_by, total_price_try',
  'payment_status, status, approval_status, notes, channel_id, created_by',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id, round(p_total_price * 1, 2)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;

reset role;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0031 down: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
