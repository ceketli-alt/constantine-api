-- 0036 — Finans F5 tabanı: döviz (para birimi, ayar, TCMB kurları, döviz tahsilatı, bahşiş emaneti) (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 5 §2, §8 (F5), §14 S4-1; PARCA-F5-UYGULAMA.md §3.1.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027 (audit.undo_apply), F1 tabanı 0029
--   (fin.movement, fin.collect). 0030'a bağlı değil. Açma migration'ı YOK (F6 deseni, PARCA-F5 §3.6): yeni davranış yalnız
--   FIN_FX=on iken kayıtlı API uçlarından ve cron işinden çağrılır; fin.movement bekçisi başka yolu reddeder.
--
-- NE YAPAR (davranış DEĞİŞMEZ: public tablolarına tetikleyici bağlamaz; Kasım ve öncesi hiçbir rakama dokunmaz)
--   1  fin.currency (TRY/EUR/USD/GBP tohum, üs 2), fin.setting (marj %1, kart farkı %10/%5, bireysel kanallar),
--      fin.fx_rate (TCMB bülteni, 1 birim başına), fin.fx_fetch_log (her çekim denemesi bir satır; spec'in "uyarı kaydı").
--   2  bookings / expenses / channel_settlements / fin.movement para birimi CHECK → fin.currency FK (not valid + validate;
--      aynı üç değeri kabul eder). recurring_expense_templates, boat_pricing_rows, agency_requests CHECK'leri kalır (S-12).
--   3  fin.movement: 11 boş bırakılabilir sütun (rate_base, margin_pct, rate_fetched_at, rate_entered_by, bulletin_date,
--      bc_rate, bc_rate_source, bc_rate_base, fee_pct, fee_segment, escrow_boat_id), rate_source genişler, yeni türler tip / tip_payout /
--      change / card_fee (movement_kind_rules açık biçime çevrilir + movement_kind_rules_fx). F1 satırlarının anlamı aynı.
--   4  F1 fonksiyonlarından yalnız fin._counted_kinds() değişir ('change' eklenir; satırı olmayan tür → F1 davranışı aynı).
--      fin.collect / reverse / ledger / movements / expected_summary / movement_guard gövdeleri DEĞİŞMEZ.
--   5  Yeni fonksiyonlar: tek çevirme noktası fin.convert_minor(5 bağımsız değişken, üslü); kur seçimi fin.fx_pick (döviz
--      bürosu yönü + marj); bayatlık fin.fx_health; uçlar fin.fx_ingest / fx_quote / fx_latest / currencies / currency_set /
--      settings / settings_set / collect_quote / collect_fx / reverse_fx / ledger_fx / movements_fx / escrow / tip_payout.
--   6  S4-1: public._rpc0020_approve_agency_request gövdesinde tek satırlık takas (0031 yöntemi): API'nin FIN_FX açıkken
--      kurduğu cy.fin_fx_agency GUC'u yokken açık değerler sütun varsayılanlarına eşit (TRY / 1 / 0) → yazılan satır aynı.
--   7  Bekçiler: fin.fx_table_guard (4 tablo), fin.movement_fx_guard (fin.movement BEFORE INSERT; yalnız F5 fonksiyonları
--      F5 satırı yazar; grup bacağı tek başına ters kaydedilemez). Denetim: 4 tablo audit.tracked_table'a (currency /
--      setting undoable = true; fx_rate / fx_fetch_log false), korunan nesneler ADLA (added_by '0036').
-- Hata: bekçi 42501 + constraint crm_guard_fin_* (direct, immutable, reversal, pair, role, manual_rate, card_fee);
--   iş kuralı P0001 + message = kod (API mapFinDbError): bad_request, bad_currency, bad_amount, bad_change, bad_tip,
--   bad_manual_rate, bad_setting{key}, bad_note, rate_unavailable{needs_manual, health}, rate_changed{plan},
--   manual_rate_far{far}, change_not_cash, card_fee_not_card, not_in_tcmb, exponent_not_supported{exponent},
--   escrow_insufficient{balance_minor}, escrow_would_go_negative, already_reversed, reverse_instead.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0036_fin_fx.sql
-- Geri alma: 0036_fin_fx.down.sql (önce FIN_FX kapatılır; GBP/eklenen para birimiyle kayıt ya da F5 hareketi varsa DURUR).
-- Not: 0029 bu dosyadan sonra yeniden çalıştırılamaz (0029 başı durur): yeniden çalışsa _counted_kinds()'i F1 gövdesine
--   döndürür ve buradaki fonksiyonları added_by '0029' diye etiketlerdi.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0036: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0036: sahip katmanı (0027) yok';
  end if;
  if to_regclass('fin.movement') is null or to_regprocedure('fin.collect(jsonb)') is null then
    raise exception '0036: önce 0029 (F1 tabanı)';
  end if;
  if to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is null then
    raise exception '0036: önkoşul yok (0020 _rpc0020_approve_agency_request)';
  end if;
  if to_regprocedure('public.uuid_generate_v5(uuid,text)') is null then
    raise exception '0036: uuid-ossp (public.uuid_generate_v5) yok';
  end if;
end $$;

set local role constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1 Tablolar
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists fin.currency (
  code text primary key check (code ~ '^[A-Z]{3}$'),
  name text not null check (char_length(name) between 1 and 80),
  minor_exponent smallint not null check (minor_exponent between 0 and 3),
  active boolean not null default true,
  added_by uuid,                                   -- tohumda null
  added_at timestamptz not null default now()
);
create table if not exists fin.setting (
  key text primary key check (key in ('fx_margin_pct','card_fee_individual_pct','card_fee_corporate_pct','card_fee_individual_channels')),
  value jsonb not null,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
create table if not exists fin.fx_rate (            -- TCMB bülteni; kurlar Unit'e bölünmüş (1 birim başına)
  bulletin_date date not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),   -- FK YOK: TCMB listesinde fin.currency'de olmayanlar da var
  unit integer not null check (unit > 0),                  -- ham Unit (bilgi)
  forex_buy numeric check (forex_buy > 0),
  forex_sell numeric check (forex_sell > 0),
  banknote_buy numeric check (banknote_buy > 0),
  banknote_sell numeric check (banknote_sell > 0),
  name_tr text,
  name_en text,
  bulletin_no text,
  fetched_at timestamptz not null,
  source text not null default 'tcmb' check (source = 'tcmb'),
  primary key (bulletin_date, currency)
);
create table if not exists fin.fx_fetch_log (       -- spec'in "uyarı kaydı": her çekim denemesi bir satır
  id uuid primary key default gen_random_uuid(),
  attempted_at timestamptz not null default now(),
  trigger text not null check (trigger in ('cron','startup','manual')),
  ok boolean not null,
  http_status integer,
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_]{1,40}$'),
  bulletin_date date,
  bulletin_no text,
  currencies integer,
  inserted integer,
  changed integer,                                 -- aynı bülten farklı değerle geldi (ilk değer kalır)
  requested_by uuid,                               -- yalnız 'manual'
  constraint fx_fetch_ok check (ok = (error_code is null) and (not ok or bulletin_date is not null))
);
create index if not exists fx_fetch_log_at on fin.fx_fetch_log (attempted_at desc);
revoke all on fin.currency, fin.setting, fin.fx_rate, fin.fx_fetch_log from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2 Tohumlar (bekçiler tohumdan SONRA bağlanır: ilk kurulumda geçmiş satırı yok)
-- ─────────────────────────────────────────────────────────────────────────────
insert into fin.currency(code, name, minor_exponent) values
  ('TRY', 'Türk lirası', 2), ('EUR', 'Euro', 2), ('USD', 'ABD doları', 2), ('GBP', 'İngiliz sterlini', 2)
on conflict (code) do nothing;
insert into fin.setting(key, value) values
  ('fx_margin_pct', '1'::jsonb), ('card_fee_individual_pct', '10'::jsonb), ('card_fee_corporate_pct', '5'::jsonb),
  ('card_fee_individual_channels', coalesce((select jsonb_agg(c.id order by c.name) from public.channels c
                                              where c.name in ('Direkt', 'İnternet')), '[]'::jsonb))
on conflict (key) do nothing;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3 Para birimi CHECK → FK (aynı üç değer geçer; iki kez çalıştırılabilir)
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare t record;
begin
  for t in select * from (values ('public', 'bookings'), ('public', 'expenses'), ('public', 'channel_settlements'),
                                 ('fin', 'movement')) v(s, n) loop
    if not exists (select 1 from pg_constraint c where c.conrelid = format('%I.%I', t.s, t.n)::regclass
                    and c.conname = t.n || '_currency_fkey') then
      execute format('alter table %I.%I drop constraint if exists %I', t.s, t.n, t.n || '_currency_check');
      execute format('alter table %I.%I add constraint %I foreign key (currency) references fin.currency(code) not valid',
                     t.s, t.n, t.n || '_currency_fkey');
      execute format('alter table %I.%I validate constraint %I', t.s, t.n, t.n || '_currency_fkey');
    end if;
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4 fin.movement genişletme (hepsi boş bırakılabilir: F1'in `insert ... values (r.*)` kalıbı açıkça NULL geçer)
-- ─────────────────────────────────────────────────────────────────────────────
alter table fin.movement
  add column if not exists rate_base numeric check (rate_base > 0),               -- TCMB ham kuru (1 birim) ya da elle girilen
  add column if not exists margin_pct numeric(5,2) check (margin_pct between 0 and 20),
  add column if not exists rate_fetched_at timestamptz,                           -- TCMB çekim zamanı ya da elle giriş zamanı
  add column if not exists rate_entered_by uuid references public.profiles(id),
  add column if not exists bulletin_date date,
  add column if not exists bc_rate numeric check (bc_rate > 0),                   -- çapraz: rezervasyon para biriminin TL kuru
  add column if not exists bc_rate_source text,
  add column if not exists bc_rate_base numeric check (bc_rate_base > 0),
  add column if not exists fee_pct numeric(5,2) check (fee_pct > 0 and fee_pct <= 30),
  add column if not exists fee_segment text check (fee_segment in ('individual','corporate')),
  -- emanet teknesi: bahşişin (ve F5'te "bahşiş" sınıflı fazla tahsilatın) yazıldığı andaki tekne; rezervasyon sonradan başka
  -- tekneye alınsa da emanet o teknede kalır (dağıtım satırının boat_id'si gibi sabit). F1 satırlarında null.
  add column if not exists escrow_boat_id uuid references public.boats(id);
alter table fin.movement drop constraint if exists movement_escrow_boat;
alter table fin.movement add constraint movement_escrow_boat check (escrow_boat_id is null or kind in ('tip','collection','reversal'));

alter table fin.movement drop constraint if exists movement_rate_source_check;
alter table fin.movement add constraint movement_rate_source_check check (rate_source in
  ('booking','manual','tcmb_cash_buy','tcmb_cash_sell','tcmb_fx_buy','tcmb_fx_sell'));
alter table fin.movement drop constraint if exists movement_bc_rate_source_check;
alter table fin.movement add constraint movement_bc_rate_source_check check (bc_rate_source is null or bc_rate_source in
  ('manual','tcmb_cash_buy','tcmb_cash_sell','tcmb_fx_buy','tcmb_fx_sell'));
alter table fin.movement drop constraint if exists movement_rate_meta;
alter table fin.movement add constraint movement_rate_meta check (
      (rate_source not like 'tcmb_%' or (rate_base is not null and margin_pct is not null and bulletin_date is not null
                                         and rate_fetched_at is not null))
  and (rate_source <> 'manual' or (rate_entered_by is not null and rate_fetched_at is not null))
  and ((bc_rate is null) = (bc_rate_source is null)));

-- Tür beyaz listesi: kurulu dilimlere bakılarak (PARCA-F5 §3.4): mevcut liste (F1 ∪ varsa F4) ∪ F5 türleri, sıra korunur.
do $$
declare v_def text; v_kinds text[];
begin
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
  v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
  if cardinality(v_kinds) = 0 then raise exception '0036: movement_kind_check okunamadı'; end if;
  v_kinds := v_kinds || array(select k from unnest(array['tip','tip_payout','change','card_fee']) with ordinality u(k, o)
                               where not (k = any(v_kinds)) order by o);
  alter table fin.movement drop constraint if exists movement_kind_check;
  execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                 (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
end $$;

-- F1 tür kuralı açık biçime (F1 türleri için anlamı birebir; 0029:72-79). F4 aynı metni kurar (ortak sözleşme §3.4).
alter table fin.movement drop constraint if exists movement_kind_rules;
alter table fin.movement add constraint movement_kind_rules check (
    kind not in ('collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount','reversal')
 or (kind = 'collection' and amount_minor > 0 and booking_id is not null
       and method in ('cash','transfer','card','other') and cash_effect and not derived)
 or (kind in ('legacy_deposit','legacy_paid') and amount_minor >= 0 and derived and cash_effect)
 or (kind = 'legacy_adjust' and derived and reason is not null and cash_effect)
 or (kind = 'agency' and method = 'agency' and not cash_effect and amount_minor >= 0)
 or (kind = 'discount' and amount_minor > 0 and method is null and not cash_effect and reason is not null)
 or (kind = 'reversal' and reverses_id is not null and reason is not null));
alter table fin.movement drop constraint if exists movement_kind_rules_fx;
alter table fin.movement add constraint movement_kind_rules_fx check (kind not in ('tip','tip_payout','change','card_fee') or (
     (kind = 'tip' and booking_id is not null and amount_minor > 0 and method in ('cash','transfer','card','other')
        and cash_effect and holder_profile_id is not null and pair_id is not null and escrow_boat_id is not null and not derived)
  or (kind = 'change' and booking_id is not null and amount_minor < 0 and method = 'cash'
        and cash_effect and pair_id is not null and not derived)
  or (kind = 'card_fee' and booking_id is not null and amount_minor > 0 and method = 'card' and cash_effect
        and pair_id is not null and fee_pct is not null and fee_segment is not null and not derived)
  or (kind = 'tip_payout' and booking_id is null and boat_id is not null and amount_minor < 0 and method = 'cash'
        and cash_effect and holder_profile_id is not null and reason is not null and not derived)));

create index if not exists movement_pair on fin.movement (pair_id) where pair_id is not null;
create index if not exists movement_escrow on fin.movement (holder_profile_id, currency) where kind in ('tip','tip_payout');

-- ─────────────────────────────────────────────────────────────────────────────
-- 5 Yardımcılar
-- ─────────────────────────────────────────────────────────────────────────────
-- Sabit ISO 4217 üs tablosu (TCMB listesindekiler + BGN). Bilinmeyen (XDR dahil) → null.
create or replace function fin._iso_exponent(p text) returns smallint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select (case
    when p in ('TRY','USD','EUR','GBP','AUD','DKK','CHF','SEK','CAD','NOK','SAR','RON','RUB','CNY','PKR','QAR','AZN','AED','KZT','BGN') then 2
    when p in ('JPY','KRW') then 0
    when p in ('KWD') then 3
  end)::smallint
$$;

-- Hangi üsler eklenebilir (spec Sürüm 2 varsayılanı: yalnız 2; 0/3 açmak = bu fonksiyon + PARCA-F5 §12 A-3).
create or replace function fin._exponent_enabled(p smallint) returns boolean
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select p = 2
$$;

-- Para biriminin üssü (fin.currency; yoksa 2).
create or replace function fin._cur_exp(p text) returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select c.minor_exponent::int from fin.currency c where c.code = p), 2)
$$;

-- TEK çevirme noktası (üslü; spec §2.6): numeric yuvarlama, yarım değer sıfırdan uzağa. F1'in 3 bağımsız değişkenli hali
-- aynen kalır ve üs 2→2 ile aynı sonucu verir.
create or replace function fin.convert_minor(p_amount bigint, p_factor numeric, p_divide boolean, p_from_exp int, p_to_exp int) returns bigint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select round(case when p_divide then p_amount::numeric / p_factor else p_amount::numeric * p_factor end
               * power(10::numeric, p_to_exp - p_from_exp))::bigint
$$;

-- F1 _amount_minor'ın üslü hali: ondalık hane ≤ üs, > 0, < 10^8; değilse bad_<field>.
create or replace function fin._amount_minor_exp(p text, p_field text, p_exp int) returns bigint
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v numeric; s numeric := power(10::numeric, p_exp);
begin
  begin v := p::numeric; exception when others then v := null; end;
  if v is null or v <= 0 or v * s <> trunc(v * s) or v >= 100000000 then
    perform fin._fail('bad_' || p_field);
  end if;
  return (v * s)::bigint;
end $$;

-- Ayar değeri (sayı); satır yoksa tohum değeri.
create or replace function fin._setting_num(p text) returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select (s.value #>> '{}')::numeric from fin.setting s where s.key = p and jsonb_typeof(s.value) = 'number'),
                  case p when 'fx_margin_pct' then 1 when 'card_fee_individual_pct' then 10 when 'card_fee_corporate_pct' then 5 end)
$$;

-- D'den kesin önceki en yakın iş günü (Pzt–Cum). Tatil takvimi yok (S-8).
create or replace function fin._prev_weekday(p date) returns date
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select p - case extract(isodow from p)::int when 1 then 3 when 7 then 2 else 1 end
$$;

-- Yöntem → kur kanalı: nakit → efektif, havale/kart/diğer → döviz.
create or replace function fin._channel_col(p text) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case when p = 'cash' then 'cash' else 'bank' end
$$;

-- D günü için bülten: tarihi D'den ÖNCE olan en yeni bülten (S-5: TCMB'nin D günü 15:30 kuru D+1 içindir).
create or replace function fin.fx_bulletin_for(p_date date) returns date
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select max(r.bulletin_date) from fin.fx_rate r where r.bulletin_date < p_date
$$;

-- Kur seçimi (PARCA-F5 §4.2). p_side: 'in' = misafirden alırız (alış − marj), 'out' = misafire satarız (satış + marj),
-- 'value' = değerleme (alış, marj yok). Kanal 'cash' → efektif (boşsa aynı yönün döviz kuru), 'bank' → döviz.
-- Dönüş: {currency, rate, base, margin_pct, source, bulletin_date, bulletin_no, fetched_at}; bülten/kur yoksa null.
create or replace function fin.fx_pick(p_date date, p_currency text, p_channel text, p_side text, p_margin numeric) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.fx_rate; v_base numeric; v_src text; v_m numeric := case when p_side = 'value' then 0 else coalesce(p_margin, 0) end;
begin
  if p_currency = 'TRY' then
    return jsonb_build_object('currency', 'TRY', 'rate', 1, 'base', 1, 'margin_pct', null, 'source', 'booking');
  end if;
  select x.* into r from fin.fx_rate x
   where x.currency = p_currency and x.bulletin_date < p_date
   order by x.bulletin_date desc limit 1;
  if not found then return null; end if;
  if p_side in ('in', 'value') then
    if p_channel = 'cash' and r.banknote_buy is not null then v_base := r.banknote_buy; v_src := 'tcmb_cash_buy';
    else v_base := r.forex_buy; v_src := 'tcmb_fx_buy'; end if;
  elsif p_side = 'out' then
    if p_channel = 'cash' and r.banknote_sell is not null then v_base := r.banknote_sell; v_src := 'tcmb_cash_sell';
    else v_base := r.forex_sell; v_src := 'tcmb_fx_sell'; end if;
  else
    return null;
  end if;
  if v_base is null then return null; end if;
  return jsonb_build_object(
    'currency', p_currency,
    'rate', trim_scale(case when p_side = 'out' then v_base * (1 + v_m / 100) else v_base * (1 - v_m / 100) end),
    'base', v_base, 'margin_pct', v_m, 'source', v_src,
    'bulletin_date', r.bulletin_date, 'bulletin_no', r.bulletin_no, 'fetched_at', r.fetched_at);
end $$;

-- Bayatlık (PARCA-F5 §4.3). Hafta sonu ve tatil uyarısız; tatil = beklenen yayım saatinden (15:45 İstanbul) sonra başarılı
-- çekim olup yeni bülten gelmemesi.
create or replace function fin.fx_health(p_date date, p_now timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_b date := fin.fx_bulletin_for(p_date);
  v_exp date := fin._prev_weekday(p_date);
  l fin.fx_fetch_log;
  v_ok timestamptz;
  v_holiday boolean := false;
  v_stale boolean;
begin
  select g.* into l from fin.fx_fetch_log g where g.attempted_at <= p_now order by g.attempted_at desc, g.id desc limit 1;
  select max(g.attempted_at) into v_ok from fin.fx_fetch_log g where g.ok and g.attempted_at <= p_now;
  if v_b is not null and v_b < v_exp then
    v_holiday := exists (select 1 from fin.fx_fetch_log g
                          where g.ok and g.bulletin_date < v_exp and g.attempted_at <= p_now
                            and g.attempted_at >= ((v_exp + time '15:45') at time zone 'Europe/Istanbul'));
  end if;
  v_stale := v_b is null or (v_b < v_exp and not v_holiday);
  return jsonb_build_object(
    'bulletin_date', v_b, 'expected_bulletin', v_exp, 'stale', v_stale, 'holiday', v_holiday,
    'source_down', coalesce(l.ok = false, false), 'warning', v_stale or coalesce(l.ok = false, false),
    'last_ok_at', v_ok, 'last_attempt_at', l.attempted_at, 'last_error', case when l.ok = false then l.error_code end);
end $$;

-- Değerleme kuru (döviz alışı, marj yok): rezervasyon kuru önerisi ve S4-1. TRY → 1; yoksa null.
create or replace function fin.fx_value_rate(p_currency text, p_date date) returns numeric
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when p_currency = 'TRY' then 1::numeric
              else (select r.forex_buy from fin.fx_rate r where r.currency = p_currency and r.bulletin_date < p_date
                     order by r.bulletin_date desc limit 1) end
$$;

-- S4-1 (PARCA-F5 §3.3): acente onayıyla açılan rezervasyonun para birimi / kur / TL karşılığı. GUC'taki kod aktif para
-- birimiyse o, değilse EUR; kur yoksa 1 / 0 (BookingModal açılışta kendisi doldurur).
create or replace function fin._agency_fx(p_total numeric) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_code text := coalesce(current_setting('cy.fin_fx_agency', true), '');
  v_rate numeric;
begin
  if not exists (select 1 from fin.currency c where c.code = v_code and c.active) then v_code := 'EUR'; end if;
  v_rate := fin.fx_value_rate(v_code, fin._today());
  return jsonb_build_object('currency', v_code, 'rate', coalesce(v_rate, 1),
                            'total_try', case when v_rate is null then 0 else round(coalesce(p_total, 0) * v_rate, 2) end);
end $$;

-- S (fiyata sayılan): hareket varsa fin._s; yoksa eski sütunlar (FE ledgerTotals kuralı: paid → P, deposit → kapora).
create or replace function fin._s_or_legacy(b public.bookings) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when exists (select 1 from fin.movement m where m.booking_id = b.id) then fin._s(b.id)
              when b.payment_status::text = 'paid' then round(coalesce(b.total_price, 0) * 100)::bigint
              when b.payment_status::text = 'deposit' then round(coalesce(b.deposit_amount, 0) * 100)::bigint
              else 0 end
$$;

-- Kur farkı (TL kuruş): tahsilat / para üstü (ya da onların ters kaydı), kaynağı rezervasyon kuru değilse:
-- tahsilat günü TL karşılığı − rezervasyon para birimindeki tutarın BUGÜNKÜ rezervasyon kuruyla TL'si. Değilse null.
-- F4 (0034) birleşimi: döviz tahsilatının iadesi aslının kuruyla yazılır (rate_source aslınınki); onun farkı da sayılır, böylece
-- tam iadede kur farkı toplamı 0 olur. F4 kurulu değilse 'refund' satırı yoktur (davranış aynı).
create or replace function fin._fx_diff(m fin.movement, p_bcur text, p_brate numeric) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_kind text := m.kind;
begin
  if m.kind = 'reversal' then select o.kind into v_kind from fin.movement o where o.id = m.reverses_id; end if;
  if coalesce(v_kind, '') not in ('collection', 'change', 'refund') or m.rate_source = 'booking' or m.amount_bc_minor is null or p_bcur is null then
    return null;
  end if;
  return m.amount_try_minor - fin.convert_minor(m.amount_bc_minor, case when p_bcur = 'TRY' then 1 else p_brate end, false,
                                                fin._cur_exp(p_bcur), 2);
end $$;

-- Bir para biriminin bir tarafının kur nesnesi: TRY → 1; elle girilmişse o (marj yok); yoksa fin.fx_pick.
create or replace function fin._fx_side(p_date date, p_cur text, p_channel text, p_side text, p_margin numeric, p_manual jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_cur = 'TRY' then return jsonb_build_object('currency', 'TRY', 'rate', 1, 'base', 1, 'source', 'booking'); end if;
  if p_manual ? p_cur then
    return jsonb_build_object('currency', p_cur, 'rate', (p_manual ->> p_cur)::numeric, 'base', (p_manual ->> p_cur)::numeric,
                              'margin_pct', null, 'source', 'manual', 'fetched_at', now(), 'entered_by', public.app_active_uid());
  end if;
  return fin.fx_pick(p_date, p_cur, p_channel, p_side, p_margin);
end $$;

-- Bacak tutarları (PARCA-F5 §4.2 tablosu). p_rc: bacak para biriminin kuru (C = TRY ise null), p_rb: rezervasyon para
-- biriminin kuru (B = TRY ya da C = B ise null). Çevirme yalnız fin.convert_minor ile.
create or replace function fin._fx_leg(p_amount bigint, p_cur text, p_bcur text, p_rc jsonb, p_rb jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  ec int := fin._cur_exp(p_cur); eb int := fin._cur_exp(p_bcur);
  v_try bigint; v_bc bigint; r jsonb; o jsonb;
begin
  if p_cur = 'TRY' and p_bcur = 'TRY' then
    return jsonb_build_object('currency', p_cur, 'amount_minor', p_amount, 'amount_try_minor', p_amount, 'amount_bc_minor', p_amount,
                              'rate', 1, 'rate_source', 'booking');
  end if;
  if p_cur = p_bcur then                                   -- döviz bozdurma yok: değerleme (ya da rezervasyon kuru)
    r := p_rc; v_bc := p_amount; v_try := fin.convert_minor(p_amount, (r ->> 'rate')::numeric, false, ec, 2);
  elsif p_cur = 'TRY' then                                  -- TL ile döviz rezervasyon
    r := p_rb; v_try := p_amount; v_bc := fin.convert_minor(p_amount, (r ->> 'rate')::numeric, true, 2, eb);
  elsif p_bcur = 'TRY' then                                 -- döviz ile TL rezervasyon
    r := p_rc; v_try := fin.convert_minor(p_amount, (r ->> 'rate')::numeric, false, ec, 2); v_bc := v_try;
  else                                                      -- çapraz: iki ayrı alım-satım (S-7)
    r := p_rc; v_try := fin.convert_minor(p_amount, (r ->> 'rate')::numeric, false, ec, 2);
    v_bc := fin.convert_minor(v_try, (p_rb ->> 'rate')::numeric, true, 2, eb);
  end if;
  o := jsonb_build_object('currency', p_cur, 'amount_minor', p_amount, 'amount_try_minor', v_try, 'amount_bc_minor', v_bc,
                          'rate', (r ->> 'rate')::numeric, 'rate_source', r ->> 'source');
  if r ->> 'source' <> 'booking' then
    o := o || jsonb_build_object('rate_base', (r ->> 'base')::numeric, 'margin_pct', (r ->> 'margin_pct')::numeric,
                                 'bulletin_date', r ->> 'bulletin_date', 'rate_fetched_at', r ->> 'fetched_at',
                                 'rate_entered_by', r ->> 'entered_by');
  end if;
  if p_cur <> p_bcur and p_cur <> 'TRY' and p_bcur <> 'TRY' then
    o := o || jsonb_build_object('bc_rate', (p_rb ->> 'rate')::numeric, 'bc_rate_source', p_rb ->> 'source',
                                 'bc_rate_base', (p_rb ->> 'base')::numeric,
                                 'margin_pct', coalesce((r ->> 'margin_pct')::numeric, (p_rb ->> 'margin_pct')::numeric),
                                 'bulletin_date', coalesce(r ->> 'bulletin_date', p_rb ->> 'bulletin_date'),
                                 'rate_fetched_at', coalesce(r ->> 'fetched_at', p_rb ->> 'fetched_at'),
                                 'rate_entered_by', coalesce(r ->> 'entered_by', p_rb ->> 'entered_by'));
  end if;
  return jsonb_strip_nulls(o);
end $$;

-- Emanet bakiyesi (kişi × tekne × para birimi), PARCA-F5 §4.8. p_boat null → kişinin o para birimindeki bütün tekneleri.
-- Tekne: satırın emanet teknesi (escrow_boat_id; bahşiş yazıldığı andaki tekne) ya da boat_id (dağıtım); yalnız F1'in
-- sınıflandırılmış bahşişlerinde (escrow_boat_id yok) rezervasyonun bugünkü teknesi.
create or replace function fin._escrow_balance(p_holder uuid, p_boat uuid, p_currency text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select sum(m.amount_minor) from fin.movement m left join fin.movement o on o.id = m.reverses_id
                    left join public.bookings bk on bk.id = coalesce(m.booking_id, o.booking_id)
                   where m.holder_profile_id = p_holder and m.currency = p_currency
                     and (m.kind in ('tip', 'tip_payout') or (m.kind = 'reversal' and o.kind in ('tip', 'tip_payout')))
                     and (p_boat is null or coalesce(m.escrow_boat_id, m.boat_id, bk.boat_id) = p_boat)), 0)
       + coalesce((select sum(m.overpay_minor) from fin.movement m join public.bookings bk on bk.id = m.booking_id
                   where m.overpay_class = 'tip' and m.holder_profile_id = p_holder and bk.currency = p_currency
                     and (p_boat is null or coalesce(m.escrow_boat_id, bk.boat_id) = p_boat) and m.kind <> 'reversal'
                     and not exists (select 1 from fin.movement r where r.reverses_id = m.id)), 0)
$$;

-- Bacak satırı → fin.movement (alanlar plan JSON'undan, adlar sütun adları).
create or replace function fin._fx_row(b public.bookings, p_leg jsonb) returns fin.movement
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.movement;
begin
  r := jsonb_populate_record(null::fin.movement, p_leg - 'id' - 'kind_label');
  r.booking_id := b.id; r.boat_id := null; r.cash_effect := true; r.derived := false; r.overpay_minor := 0;
  return r;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6 İş fonksiyonları
-- ─────────────────────────────────────────────────────────────────────────────
-- TCMB çekim sonucu (claim yok = cron/açılış; claim varsa yalnız yönetici). Aynı bülten ikinci kez yazılmaz (ilk değer kalır).
create or replace function fin.fx_ingest(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean;
  v_prev text := current_setting('cy.fin_api', true);
  v_trigger text := coalesce(p ->> 'trigger', 'cron');
  v_bd date; v_bn text; x jsonb; v_unit int; n int; v_ins int := 0; v_chg int := 0; v_cnt int := 0;
  v_fb numeric; v_fs numeric; v_bb numeric; v_bs numeric; o fin.fx_rate;
  v_err text;
begin
  if public.app_claim_state() <> 'none' then
    select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
    if not v_admin then perform fin._deny('crm_guard_fin_role', 'Kur çekimini yalnız yönetici başlatabilir.'); end if;
  end if;
  if v_trigger not in ('cron', 'startup', 'manual') then perform fin._fail('bad_request'); end if;
  perform pg_advisory_xact_lock(hashtext('fin_fx_ingest'));
  perform set_config('cy.fin_api', '1', true);
  if coalesce((p ->> 'ok')::boolean, false) is not true then
    v_err := coalesce(nullif(p ->> 'error_code', ''), 'unknown');
    if v_err !~ '^[a-z0-9_]{1,40}$' then v_err := 'unknown'; end if;
    insert into fin.fx_fetch_log(trigger, ok, http_status, error_code, requested_by)
    values (v_trigger, false, nullif(p ->> 'http_status', '')::int, v_err, v_uid);
    perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
    return jsonb_build_object('ok', false, 'error_code', v_err);
  end if;
  v_bd := (p ->> 'bulletin_date')::date;
  v_bn := left(nullif(p ->> 'bulletin_no', ''), 40);
  if v_bd is null or v_bd > fin._today() then perform fin._fail('bad_request'); end if;
  for x in select * from jsonb_array_elements(coalesce(p -> 'rows', '[]'::jsonb)) loop
    if coalesce(x ->> 'code', '') !~ '^[A-Z]{3}$' then continue; end if;
    v_unit := (x ->> 'unit')::int;
    if v_unit is null or v_unit <= 0 then continue; end if;
    v_fb := trim_scale(nullif((x ->> 'forex_buy')::numeric, 0) / v_unit);
    v_fs := trim_scale(nullif((x ->> 'forex_sell')::numeric, 0) / v_unit);
    v_bb := trim_scale(nullif((x ->> 'banknote_buy')::numeric, 0) / v_unit);
    v_bs := trim_scale(nullif((x ->> 'banknote_sell')::numeric, 0) / v_unit);
    if num_nonnulls(v_fb, v_fs, v_bb, v_bs) = 0 then continue; end if;
    v_cnt := v_cnt + 1;
    insert into fin.fx_rate(bulletin_date, currency, unit, forex_buy, forex_sell, banknote_buy, banknote_sell, name_tr, name_en,
                            bulletin_no, fetched_at)
    values (v_bd, x ->> 'code', v_unit, v_fb, v_fs, v_bb, v_bs, left(btrim(x ->> 'name_tr'), 80), left(btrim(x ->> 'name_en'), 80),
            v_bn, now())
    on conflict (bulletin_date, currency) do nothing;
    get diagnostics n = row_count;
    if n = 1 then
      v_ins := v_ins + 1;
    else
      select r.* into o from fin.fx_rate r where r.bulletin_date = v_bd and r.currency = x ->> 'code';
      if (o.forex_buy, o.forex_sell, o.banknote_buy, o.banknote_sell) is distinct from (v_fb, v_fs, v_bb, v_bs) then
        v_chg := v_chg + 1;
      end if;
    end if;
  end loop;
  insert into fin.fx_fetch_log(trigger, ok, http_status, bulletin_date, bulletin_no, currencies, inserted, changed, requested_by)
  values (v_trigger, true, nullif(p ->> 'http_status', '')::int, v_bd, v_bn, v_cnt, v_ins, v_chg, v_uid);
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return jsonb_build_object('ok', true, 'inserted', v_ins, 'changed', v_chg, 'currencies', v_cnt, 'bulletin_date', v_bd);
end $$;

-- GET fin/fx: {date?, currency, channel ('cash'|'bank'), direction ('in'|'out'|'value')}. Her aktif kullanıcı.
create or replace function fin.fx_quote(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean;
  v_date date := coalesce(nullif(p ->> 'date', '')::date, fin._today());
  v_cur text := p ->> 'currency'; v_ch text := coalesce(p ->> 'channel', 'bank'); v_dir text := coalesce(p ->> 'direction', 'value');
  v_r jsonb; v_h jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_cur is null or v_cur !~ '^[A-Z]{3}$' or v_ch not in ('cash', 'bank') or v_dir not in ('in', 'out', 'value')
     or v_date > fin._today() then
    perform fin._fail('bad_request');
  end if;
  v_h := fin.fx_health(v_date);
  v_r := fin.fx_pick(v_date, v_cur, v_ch, v_dir, fin._setting_num('fx_margin_pct'));
  if v_r is null then perform fin._fail('rate_unavailable', jsonb_build_object('health', v_h)); end if;
  return v_r || jsonb_build_object('date', v_date, 'health', v_h);
end $$;

-- GET fin/fx/latest: son bülten + eklenebilirlik + sağlık (+ son 10 deneme yalnız yöneticiye).
create or replace function fin.fx_latest() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_b date;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  select max(r.bulletin_date) into v_b from fin.fx_rate r;
  return jsonb_build_object(
    'bulletin_date', v_b,
    'bulletin_no', (select r.bulletin_no from fin.fx_rate r where r.bulletin_date = v_b limit 1),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
               'code', r.currency, 'name', r.name_tr, 'name_en', r.name_en, 'unit', r.unit,
               'forex_buy', r.forex_buy, 'forex_sell', r.forex_sell, 'banknote_buy', r.banknote_buy, 'banknote_sell', r.banknote_sell,
               'fetched_at', r.fetched_at, 'iso_exponent', fin._iso_exponent(r.currency),
               'listed', exists (select 1 from fin.currency c where c.code = r.currency),
               'addable', fin._iso_exponent(r.currency) is not null and fin._exponent_enabled(fin._iso_exponent(r.currency))
                          and not exists (select 1 from fin.currency c where c.code = r.currency))
               order by r.currency)
             from fin.fx_rate r where r.bulletin_date = v_b), '[]'::jsonb),
    'health', fin.fx_health(fin._today()),
    'attempts', case when v_admin then coalesce((
       select jsonb_agg(jsonb_build_object('attempted_at', g.attempted_at, 'trigger', g.trigger, 'ok', g.ok,
                                           'http_status', g.http_status, 'error_code', g.error_code,
                                           'bulletin_date', g.bulletin_date, 'inserted', g.inserted, 'changed', g.changed)
                        order by g.attempted_at desc)
         from (select * from fin.fx_fetch_log order by attempted_at desc limit 10) g), '[]'::jsonb) end);
end $$;

-- GET fin/currencies
create or replace function fin.currencies() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  return jsonb_build_object('rows', coalesce((select jsonb_agg(jsonb_build_object(
      'code', c.code, 'name', c.name, 'minor_exponent', c.minor_exponent, 'active', c.active, 'added_at', c.added_at)
      order by case c.code when 'TRY' then 0 when 'EUR' then 1 when 'USD' then 2 else 3 end, c.code)
    from fin.currency c), '[]'::jsonb));
end $$;

-- POST fin/currencies {code, active?}: yönetici (S3). Yoksa ekler (son bültende olmalı; üs sabit ISO tablosundan), varsa
-- aktifliği değiştirir (TRY kapatılamaz).
create or replace function fin.currency_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean;
  v_code text := upper(coalesce(p ->> 'code', ''));
  v_active boolean := (p ->> 'active')::boolean;
  v_exp smallint; v_name text; v_b date;
  v_prev text := current_setting('cy.fin_api', true);
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Para birimlerini yalnız yönetici değiştirebilir.'); end if;
  if v_code !~ '^[A-Z]{3}$' then perform fin._fail('bad_currency'); end if;
  perform set_config('cy.fin_api', '1', true);
  if exists (select 1 from fin.currency c where c.code = v_code) then
    if v_active is not null then
      if v_code = 'TRY' and not v_active then perform fin._fail('bad_currency'); end if;
      update fin.currency c set active = v_active where c.code = v_code and c.active is distinct from v_active;
    end if;
  else
    select max(r.bulletin_date) into v_b from fin.fx_rate r;
    select btrim(r.name_tr) into v_name from fin.fx_rate r where r.bulletin_date = v_b and r.currency = v_code;
    if not found then perform fin._fail('not_in_tcmb'); end if;
    v_exp := fin._iso_exponent(v_code);
    if v_exp is null then perform fin._fail('bad_currency'); end if;
    if not fin._exponent_enabled(v_exp) then perform fin._fail('exponent_not_supported', jsonb_build_object('exponent', v_exp)); end if;
    insert into fin.currency(code, name, minor_exponent, active, added_by)
    values (v_code, left(coalesce(nullif(v_name, ''), v_code), 80), v_exp, coalesce(v_active, true), v_uid);
  end if;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return fin.currencies();
end $$;

-- GET fin/settings (her aktif kullanıcı: form oranları görür)
create or replace function fin.settings() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; l fin.setting;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  select s.* into l from fin.setting s order by s.updated_at desc, s.key limit 1;
  return jsonb_build_object(
    'fx_margin_pct', fin._setting_num('fx_margin_pct'),
    'card_fee_individual_pct', fin._setting_num('card_fee_individual_pct'),
    'card_fee_corporate_pct', fin._setting_num('card_fee_corporate_pct'),
    'card_fee_individual_channels', coalesce((select s.value from fin.setting s where s.key = 'card_fee_individual_channels'), '[]'::jsonb),
    'updated_at', l.updated_at, 'updated_by', l.updated_by);
end $$;

-- POST fin/settings: yönetici (S3). Yalnız gönderilen anahtarlar; değişmeyen değer yazılmaz.
create or replace function fin.settings_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; k text; v numeric; v_lim numeric; v_new jsonb;
  v_prev text := current_setting('cy.fin_api', true);
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Döviz ayarlarını yalnız yönetici değiştirebilir.'); end if;
  if p is null or jsonb_typeof(p) <> 'object' then perform fin._fail('bad_request'); end if;
  perform set_config('cy.fin_api', '1', true);
  foreach k in array array['fx_margin_pct', 'card_fee_individual_pct', 'card_fee_corporate_pct'] loop
    if p ? k then
      begin v := (p ->> k)::numeric; exception when others then v := null; end;
      v_lim := case when k = 'fx_margin_pct' then 10 else 30 end;
      if v is null or v < 0 or v > v_lim or v * 100 <> trunc(v * 100) then
        perform fin._fail('bad_setting', jsonb_build_object('key', k));
      end if;
      v_new := to_jsonb(trim_scale(v));
      insert into fin.setting(key, value, updated_by, updated_at) values (k, v_new, v_uid, now())
      on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
        where fin.setting.value is distinct from excluded.value;
    end if;
  end loop;
  if p ? 'card_fee_individual_channels' then
    v_new := p -> 'card_fee_individual_channels';
    if jsonb_typeof(v_new) <> 'array' or jsonb_array_length(v_new) > 50
       or exists (select 1 from jsonb_array_elements(v_new) e
                   where jsonb_typeof(e) <> 'string'
                      or e #>> '{}' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                      or not exists (select 1 from public.channels c where c.id = (e #>> '{}')::uuid)) then
      perform fin._fail('bad_setting', jsonb_build_object('key', 'card_fee_individual_channels'));
    end if;
    v_new := coalesce((select jsonb_agg(distinct lower(e #>> '{}')) from jsonb_array_elements(v_new) e), '[]'::jsonb);
    insert into fin.setting(key, value, updated_by, updated_at) values ('card_fee_individual_channels', v_new, v_uid, now())
    on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
      where fin.setting.value is distinct from excluded.value;
  end if;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return fin.settings();
end $$;

-- Tahsilat planı (PARCA-F5 §4.2, §4.4, §4.5): bacakların tamamı + kalan + öneriler. YAZMAZ.
-- p: fin.collect_fx girdisi; p_s: bu tahsilattan önceki S (rezervasyon para biriminde).
create or replace function fin._collect_fx_plan(b public.bookings, p jsonb, p_role text, p_admin boolean, p_s bigint) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_bcur text := b.currency;
  v_cur text := coalesce(nullif(p ->> 'currency', ''), b.currency);
  v_method text := p ->> 'method';
  v_ch text := fin._channel_col(p ->> 'method');
  v_date date := coalesce(nullif(p ->> 'business_date', '')::date, fin._today());
  v_m numeric := fin._setting_num('fx_margin_pct');
  v_man jsonb := coalesce(p -> 'manual_rates', '{}'::jsonb);
  v_brate jsonb;
  v_needs text[] := '{}';
  v_far jsonb := '[]';
  v_amt bigint; rc jsonb; rb jsonb; v_coll jsonb; v_legs jsonb := '[]';
  v_chg jsonb; v_ccur text; v_camt bigint; rcc jsonb; rcb jsonb; v_chleg jsonb;
  v_tip jsonb; v_tcur text; v_tamt bigint; rtc jsonb; rtb jsonb; v_tipleg jsonb;
  v_cf jsonb; v_def_apply boolean; v_def_seg text; v_apply boolean; v_seg text; v_pct numeric; v_fee bigint; v_feeleg jsonb;
  v_p bigint; v_rem bigint; v_rem_c bigint; v_net bigint; v_excess bigint; v_sugg bigint; v_sugg_cur text; v_tneed bigint;
  k text; x numeric; v_t jsonb;
  v_privileged boolean := coalesce(p_admin, false) or coalesce(p_role in ('partner', 'captain'), false);
begin
  if v_method is null or v_method not in ('cash', 'transfer', 'card', 'other') then perform fin._fail('bad_method'); end if;
  if not exists (select 1 from fin.currency c where c.code = v_cur and c.active) then perform fin._fail('bad_currency'); end if;
  -- elle kur: biçim ve yetki (yönetici, ortak, kaptan)
  if jsonb_typeof(v_man) <> 'object' then perform fin._fail('bad_manual_rate'); end if;
  if v_man <> '{}'::jsonb then
    if not v_privileged then
      perform fin._deny('crm_guard_fin_manual_rate', 'Kuru elle yalnız yönetici, ortak ya da kaptan girebilir.');
    end if;
    for k in select jsonb_object_keys(v_man) loop
      begin x := (v_man ->> k)::numeric; exception when others then x := null; end;
      if k !~ '^[A-Z]{3}$' or k = 'TRY' or x is null or x <= 0 then perform fin._fail('bad_manual_rate'); end if;
    end loop;
  end if;
  v_amt := fin._amount_minor_exp(p ->> 'amount', 'amount', fin._cur_exp(v_cur));

  -- rezervasyon kuru (aynı para biriminde bülten yoksa F1 davranışı)
  v_brate := jsonb_build_object('currency', v_bcur, 'rate', case when v_bcur = 'TRY' then 1 else b.exchange_rate end, 'source', 'booking');
  if v_bcur <> 'TRY' and (b.exchange_rate is null or b.exchange_rate <= 0) then perform fin._fail('bad_rate'); end if;

  -- tahsilat bacağı (s > 0)
  if v_cur = v_bcur then
    if v_cur <> 'TRY' then rc := coalesce(fin._fx_side(v_date, v_cur, v_ch, 'value', 0, v_man), v_brate); end if;
  elsif v_cur = 'TRY' then
    rb := fin._fx_side(v_date, v_bcur, v_ch, 'out', v_m, v_man);
    if rb is null then v_needs := v_needs || v_bcur; end if;
  elsif v_bcur = 'TRY' then
    rc := fin._fx_side(v_date, v_cur, v_ch, 'in', v_m, v_man);
    if rc is null then v_needs := v_needs || v_cur; end if;
  else
    rc := fin._fx_side(v_date, v_cur, v_ch, 'in', v_m, v_man);
    rb := fin._fx_side(v_date, v_bcur, v_ch, 'out', v_m, v_man);
    if rc is null then v_needs := v_needs || v_cur; end if;
    if rb is null then v_needs := v_needs || v_bcur; end if;
  end if;
  if cardinality(v_needs) = 0 then
    v_coll := fin._fx_leg(v_amt, v_cur, v_bcur, rc, rb) || jsonb_build_object('kind', 'collection', 'method', v_method);
    v_legs := v_legs || jsonb_build_array(v_coll);
  end if;

  -- para üstü (yalnız nakit), s < 0
  v_chg := nullif(p -> 'change', 'null'::jsonb);
  v_sugg_cur := 'TRY';
  if v_chg is not null then
    if jsonb_typeof(v_chg) <> 'object' then perform fin._fail('bad_change'); end if;
    if v_method <> 'cash' then perform fin._fail('change_not_cash'); end if;
    v_ccur := coalesce(nullif(v_chg ->> 'currency', ''), 'TRY');
    v_sugg_cur := v_ccur;
    if not exists (select 1 from fin.currency c where c.code = v_ccur and c.active) then perform fin._fail('bad_currency'); end if;
  elsif nullif(p ->> 'change_currency', '') is not null then
    -- para üstü tutarı yazılmadan önce öneri istenen para birimi (yalnız öneri; bacak yazılmaz)
    v_sugg_cur := p ->> 'change_currency';
    if not exists (select 1 from fin.currency c where c.code = v_sugg_cur and c.active) then perform fin._fail('bad_currency'); end if;
  end if;
  v_ccur := v_sugg_cur;
  if v_method = 'cash' then
    -- para üstü tarafının kurları (öneri için para üstü verilmese de)
    if v_ccur = v_bcur then
      if v_ccur <> 'TRY' then rcc := coalesce(fin._fx_side(v_date, v_ccur, 'cash', 'value', 0, v_man), v_brate); end if;
    elsif v_ccur = 'TRY' then
      rcb := fin._fx_side(v_date, v_bcur, 'cash', 'in', v_m, v_man);
    elsif v_bcur = 'TRY' then
      rcc := fin._fx_side(v_date, v_ccur, 'cash', 'out', v_m, v_man);
    else
      rcc := fin._fx_side(v_date, v_ccur, 'cash', 'out', v_m, v_man);
      rcb := fin._fx_side(v_date, v_bcur, 'cash', 'in', v_m, v_man);
    end if;
  end if;
  if v_chg is not null then
    v_camt := fin._amount_minor_exp(v_chg ->> 'amount', 'change', fin._cur_exp(v_ccur));
    if (v_ccur <> v_bcur and v_ccur <> 'TRY' and rcc is null) then v_needs := v_needs || v_ccur; end if;
    if (v_ccur <> v_bcur and v_bcur <> 'TRY' and rcb is null) then v_needs := v_needs || v_bcur; end if;
    if cardinality(v_needs) = 0 then
      v_chleg := fin._fx_leg(-v_camt, v_ccur, v_bcur, rcc, rcb) || jsonb_build_object('kind', 'change', 'method', 'cash');
      v_net := (v_coll ->> 'amount_bc_minor')::bigint + (v_chleg ->> 'amount_bc_minor')::bigint;
      if v_net <= 0 then perform fin._fail('bad_change'); end if;
      v_legs := v_legs || jsonb_build_array(v_chleg);
    end if;
  end if;

  -- kart farkı (yalnız kart; varsayılan: önceden para alınmışsa = kalan ödemesi)
  v_def_apply := v_method = 'card' and p_s > 0;
  v_def_seg := case when b.channel_id is not null and exists (
                   select 1 from fin.setting s, jsonb_array_elements_text(s.value) e
                    where s.key = 'card_fee_individual_channels' and jsonb_typeof(s.value) = 'array' and lower(e) = b.channel_id::text)
                 then 'individual' else 'corporate' end;
  v_cf := nullif(p -> 'card_fee', 'null'::jsonb);
  v_apply := v_def_apply; v_seg := v_def_seg;
  if v_cf is not null then
    if jsonb_typeof(v_cf) <> 'object' then perform fin._fail('bad_request'); end if;
    if v_method <> 'card' and coalesce((v_cf ->> 'apply')::boolean, false) then perform fin._fail('card_fee_not_card'); end if;
    if v_method = 'card' then
      v_apply := coalesce((v_cf ->> 'apply')::boolean, v_def_apply);
      v_seg := coalesce(nullif(v_cf ->> 'segment', ''), v_def_seg);
      if v_seg not in ('individual', 'corporate') then perform fin._fail('bad_request'); end if;
      if not v_privileged and (v_apply is distinct from v_def_apply or (v_apply and v_seg <> v_def_seg)) then
        perform fin._deny('crm_guard_fin_card_fee', 'Kart farkını yalnız yönetici, ortak ya da kaptan değiştirebilir.');
      end if;
    end if;
  end if;
  v_pct := case when v_seg = 'individual' then fin._setting_num('card_fee_individual_pct') else fin._setting_num('card_fee_corporate_pct') end;
  if v_method = 'card' and v_apply and v_pct > 0 and v_coll is not null then
    v_fee := fin.convert_minor(v_amt, v_pct / 100, false, fin._cur_exp(v_cur), fin._cur_exp(v_cur));
    if v_fee > 0 then
      v_feeleg := fin._fx_leg(v_fee, v_cur, v_bcur, rc, rb)
                  || jsonb_build_object('kind', 'card_fee', 'method', 'card', 'fee_pct', v_pct, 'fee_segment', v_seg);
      v_legs := v_legs || jsonb_build_array(v_feeleg);
    end if;
  end if;

  -- bahşiş (değerleme, marj yok; S'ye girmez)
  v_tip := nullif(p -> 'tip', 'null'::jsonb);
  if v_tip is not null then
    if jsonb_typeof(v_tip) <> 'object' then perform fin._fail('bad_tip'); end if;
    v_tcur := coalesce(nullif(v_tip ->> 'currency', ''), v_cur);
    if not exists (select 1 from fin.currency c where c.code = v_tcur and c.active) then perform fin._fail('bad_currency'); end if;
    v_tamt := fin._amount_minor_exp(v_tip ->> 'amount', 'tip', fin._cur_exp(v_tcur));
    if v_tcur = v_bcur then
      if v_tcur <> 'TRY' then rtc := coalesce(fin._fx_side(v_date, v_tcur, v_ch, 'value', 0, v_man), v_brate); end if;
    else
      if v_tcur <> 'TRY' then
        rtc := fin._fx_side(v_date, v_tcur, v_ch, 'value', 0, v_man);
        if rtc is null then v_needs := v_needs || v_tcur; end if;
      end if;
      if v_bcur <> 'TRY' then
        rtb := fin._fx_side(v_date, v_bcur, v_ch, 'value', 0, v_man);
        if rtb is null then v_needs := v_needs || v_bcur; end if;
      end if;
    end if;
    if cardinality(v_needs) = 0 then
      v_tipleg := fin._fx_leg(v_tamt, v_tcur, v_bcur, rtc, rtb) || jsonb_build_object('kind', 'tip', 'method', v_method);
      v_legs := v_legs || jsonb_build_array(v_tipleg);
    end if;
  end if;

  -- elle kurun TCMB'den sapması (%10)
  for k in select jsonb_object_keys(v_man) loop
    v_t := fin.fx_pick(v_date, k, v_ch, 'value', 0);
    if v_t is not null and abs((v_man ->> k)::numeric / (v_t ->> 'base')::numeric - 1) > 0.10 then
      v_far := v_far || jsonb_build_array(jsonb_build_object('code', k, 'tcmb_rate', (v_t ->> 'base')::numeric));
    end if;
  end loop;

  -- kalan ve öneriler
  v_p := case when round(coalesce(b.total_price, 0) * 100) = 0 and nullif(p ->> 'price', '') is not null
              then round((p ->> 'price')::numeric * 100)::bigint else round(coalesce(b.total_price, 0) * 100)::bigint end;
  v_rem := greatest(v_p - p_s, 0);
  if cardinality(v_needs) = 0 then
    v_rem_c := case
      when v_cur = v_bcur then fin.convert_minor(v_rem, 1, false, fin._cur_exp(v_bcur), fin._cur_exp(v_cur))
      when v_cur = 'TRY' then fin.convert_minor(v_rem, (rb ->> 'rate')::numeric, false, fin._cur_exp(v_bcur), 2)
      when v_bcur = 'TRY' then fin.convert_minor(v_rem, (rc ->> 'rate')::numeric, true, 2, fin._cur_exp(v_cur))
      else fin.convert_minor(fin.convert_minor(v_rem, (rb ->> 'rate')::numeric, false, fin._cur_exp(v_bcur), 2),
                             (rc ->> 'rate')::numeric, true, 2, fin._cur_exp(v_cur)) end;
    v_excess := case when v_p > 0 then (v_coll ->> 'amount_bc_minor')::bigint - v_rem else 0 end;
    if v_method = 'cash' and v_excess > 0
       and (v_ccur = v_bcur or v_ccur = 'TRY' or rcc is not null) and (v_ccur = v_bcur or v_bcur = 'TRY' or rcb is not null) then
      v_tneed := case when v_bcur = 'TRY' or v_ccur = v_bcur then v_excess
                      else fin.convert_minor(v_excess, (rcb ->> 'rate')::numeric, false, fin._cur_exp(v_bcur), 2) end;
      v_sugg := case when v_ccur = v_bcur then fin.convert_minor(v_excess, 1, false, fin._cur_exp(v_bcur), fin._cur_exp(v_ccur))
                     when v_ccur = 'TRY' then v_tneed
                     else fin.convert_minor(v_tneed, (rcc ->> 'rate')::numeric, true, 2, fin._cur_exp(v_ccur)) end;
    end if;
  end if;

  return jsonb_build_object(
    'booking_id', b.id, 'booking_currency', v_bcur, 'booking_rate', (v_brate ->> 'rate')::numeric,
    'currency', v_cur, 'method', v_method, 'business_date', v_date, 'margin_pct', v_m,
    'legs', v_legs, 'net_bc', coalesce(v_net, (v_coll ->> 'amount_bc_minor')::bigint),
    'S', p_s, 'P', v_p, 'remaining_minor', v_rem, 'remaining_in_currency_minor', v_rem_c,
    'change_currency', v_sugg_cur, 'change_suggest_minor', v_sugg,
    'card_fee_default', jsonb_build_object('apply', v_def_apply, 'segment', v_def_seg,
                          'pct', case when v_def_seg = 'individual' then fin._setting_num('card_fee_individual_pct')
                                      else fin._setting_num('card_fee_corporate_pct') end),
    'card_fee', jsonb_build_object('apply', v_method = 'card' and v_apply, 'segment', v_seg, 'pct', v_pct),
    'needs_manual', to_jsonb(array(select distinct x2 from unnest(v_needs) x2 order by 1)),
    'manual_far', v_far,
    'health', fin.fx_health(v_date));
end $$;

-- POST fin/collect/quote: fin.collect_fx ile aynı rol kuralı; kilit yok, yazmaz.
create or replace function fin.collect_quote(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_role text; b public.bookings; v_date date; v_today date := fin._today();
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if nullif(p ->> 'booking_id', '') is null then perform fin._fail('bad_request'); end if;
  select * into b from public.bookings bk where bk.id = (p ->> 'booking_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role in ('partner','captain','crew')) then
    perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde tahsilat yetkin yok.');
  end if;
  v_date := coalesce(nullif(p ->> 'business_date', '')::date, v_today);
  if v_date > v_today then perform fin._deny('crm_guard_fin_date', 'İleri tarihli tahsilat girilemez.'); end if;
  return fin._collect_fx_plan(b, p, v_role, v_admin, fin._s_or_legacy(b));
end $$;

-- Döviz tahsilatı sonucu: F1 _result + bacaklar.
create or replace function fin._fx_result(v fin.movement, p_booking uuid, p_extra jsonb) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select fin._result(v, p_booking, coalesce(p_extra, '{}'::jsonb) || jsonb_build_object('legs', coalesce((
    select jsonb_agg(fin._row_json(m) order by m.created_at,
                     case m.kind when 'collection' then 0 when 'change' then 1 when 'card_fee' then 2 when 'tip' then 3 else 4 end, m.id)
      from fin.movement m
     where (v.pair_id is not null and m.pair_id = v.pair_id and m.kind <> 'reversal') or m.id = v.id), '[]'::jsonb)))
$$;

-- POST fin/collect (FIN_FX açık): PARCA-F5 §4.6. F1 fin.collect kuralları + kur yönü/marj, bahşiş, para üstü, kart farkı.
create or replace function fin.collect_fx(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_bid uuid := (p ->> 'booking_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_method text := p ->> 'method';
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
  v_date date; v_today date := fin._today();
  v_price bigint; v_class text := nullif(p ->> 'overpay_class', '');
  v_dup boolean := coalesce((p ->> 'dup_ok')::boolean, false);
  b public.bookings; v_cur text; v_amt bigint; v_rate numeric;
  v_plan jsonb; v_coll jsonb; v_p bigint; v_s bigint; v_net bigint; v_over bigint := 0; v_newp numeric; v_mig int := 0;
  v_pair uuid; v_prev text; leg jsonb; r fin.movement; v fin.movement; c fin.movement; d fin.movement;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_bid is null or v_key is null then perform fin._fail('bad_request'); end if;
  if v_method is null or v_method not in ('cash','transfer','card','other') then perform fin._fail('bad_method'); end if;

  b := fin._lock_booking(v_bid, true);
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role in ('partner','captain','crew')) then
    perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde tahsilat yetkin yok.');
  end if;
  v_cur := coalesce(nullif(p ->> 'currency', ''), b.currency);
  if not exists (select 1 from fin.currency x where x.code = v_cur and x.active) then perform fin._fail('bad_currency'); end if;
  v_amt := fin._amount_minor_exp(p ->> 'amount', 'amount', fin._cur_exp(v_cur));

  -- 2: aynı client_key → aynı satırlar (bacaklar yeniden yazılmaz)
  v := fin._replay(v_key, b.id, 'collection', v_amt, v_cur, v_uid);
  if v.id is not null then
    return fin._fx_result(v, b.id, jsonb_build_object('replay', true, 'migrated', 0));
  end if;

  -- 3: drift, tarih, tahsil eden (F1 birebir)
  perform fin._check_drift(b.id);
  v_date := coalesce(nullif(p ->> 'business_date', '')::date, v_today);
  if v_date > v_today then perform fin._deny('crm_guard_fin_date', 'İleri tarihli tahsilat girilemez.'); end if;
  if not v_admin and v_date < v_today - 7 then
    perform fin._deny('crm_guard_fin_date', 'En çok 7 gün geriye tarihli tahsilat girilebilir.');
  end if;
  if v_holder is not null and v_holder <> v_uid then
    if not (v_admin or v_role = 'partner') then
      perform fin._deny('crm_guard_fin_holder', 'Tahsil eden olarak yalnız kendini yazabilirsin.');
    end if;
    if not exists (select 1 from public.profiles pr
                    where pr.id = v_holder and pr.active is true
                      and pr.role::text in ('super_admin','partner','accountant','captain','crew')
                      and (pr.role::text = 'super_admin'
                           or exists (select 1 from public.boat_assignments ba where ba.user_id = v_holder and ba.boat_id = b.boat_id))) then
      perform fin._fail('bad_holder');
    end if;
  end if;
  v_holder := coalesce(v_holder, v_uid);

  -- 4: S1 ilk fiyat (F1 birebir; TL karşılığı rezervasyon kuruyla) + tembel taşıma
  v_rate := case when b.currency = 'TRY' then 1 else b.exchange_rate end;
  if v_rate is null or v_rate <= 0 then perform fin._fail('bad_rate'); end if;
  if nullif(p ->> 'price', '') is not null then
    v_price := fin._amount_minor(p ->> 'price', 'price');
    if round(b.total_price * 100) <> 0 then perform fin._fail('price_already_set'); end if;
    if not (v_admin or v_role in ('partner','captain')) then
      perform fin._deny('crm_guard_fin_price', 'Tur fiyatını tayfa giremez; kaptana ya da ortağa bildir.');
    end if;
    perform set_config('cy.fin_mirror', '1', true);
    update public.bookings bk set
      total_price = v_price::numeric / 100,
      total_price_try = round(v_price::numeric / 100 * v_rate, 2),
      our_share = case when bk.our_share = 0 then v_price::numeric / 100 else bk.our_share end,
      our_share_try = case when bk.our_share = 0 then round(v_price::numeric / 100 * v_rate, 2) else bk.our_share_try end
     where bk.id = b.id;
    perform set_config('cy.fin_mirror', '', true);
    select * into b from public.bookings bk where bk.id = v_bid;
  end if;
  v_mig := fin._migrate_legacy(b, v_uid);

  -- 5: plan (kurlar, bacaklar)
  v_s := fin._s(b.id);
  v_plan := fin._collect_fx_plan(b, (p - 'price') || jsonb_build_object('business_date', v_date), v_role, v_admin, v_s);
  if jsonb_array_length(v_plan -> 'needs_manual') > 0 then
    perform fin._fail('rate_unavailable', jsonb_build_object('needs_manual', v_plan -> 'needs_manual', 'health', v_plan -> 'health'));
  end if;
  v_coll := v_plan -> 'legs' -> 0;
  if p -> 'expect' is not null and jsonb_typeof(p -> 'expect') = 'object' then
    if (p -> 'expect' ? 'rate' and (p -> 'expect' ->> 'rate')::numeric is distinct from (v_coll ->> 'rate')::numeric)
       or (p -> 'expect' ? 'bc_rate' and (p -> 'expect' ->> 'bc_rate')::numeric is distinct from (v_coll ->> 'bc_rate')::numeric) then
      perform fin._fail('rate_changed', v_plan);
    end if;
  end if;
  -- 6: elle kur sapması
  if jsonb_array_length(v_plan -> 'manual_far') > 0 and not coalesce((p ->> 'manual_confirm')::boolean, false) then
    perform fin._fail('manual_rate_far', jsonb_build_object('far', v_plan -> 'manual_far'));
  end if;

  -- 7: fiyatın üstünde tutar (F1 9. adım, net_bc ile)
  v_net := (v_plan ->> 'net_bc')::bigint;
  v_p := round(b.total_price * 100)::bigint;
  if v_p > 0 and v_net > v_p - v_s then
    if not v_admin and v_role = 'crew' then
      perform fin._deny('crm_guard_fin_overpay_crew', 'Fiyatın üstünde tutar giremezsin; kaptana ya da ortağa bildir.');
    end if;
    if v_class is null then
      perform fin._fail('overpay_class_required', jsonb_build_object('remaining', greatest(v_p - v_s, 0), 'P', v_p, 'S', v_s, 'amount_bc', v_net));
    end if;
    if v_class not in ('price_update','tip','extra','to_refund') then perform fin._fail('bad_overpay_class'); end if;
    v_over := v_net - greatest(v_p - v_s, 0);
    if v_class = 'price_update' then
      v_newp := (v_s + v_net)::numeric / 100;
      perform set_config('cy.fin_mirror', '1', true);
      update public.bookings bk set
        total_price = v_newp,
        total_price_try = round(v_newp * v_rate, 2),
        our_share = case when bk.our_share = bk.total_price then v_newp else bk.our_share end,
        our_share_try = case when bk.our_share = bk.total_price then round(v_newp * v_rate, 2) else bk.our_share_try end
       where bk.id = b.id;
      perform set_config('cy.fin_mirror', '', true);
    end if;
  else
    v_class := null;
  end if;

  -- 8: 10 dakika içinde aynı tutar (tahsilat bacağı)
  if not v_dup then
    select m.* into d from fin.movement m
     where m.booking_id = b.id and m.kind = 'collection' and m.amount_minor = v_amt and m.currency = v_cur
       and m.created_by = v_uid and m.created_at > now() - interval '10 minutes'
       and not exists (select 1 from fin.movement x where x.reverses_id = m.id)
     order by m.created_at desc limit 1;
    if d.id is not null then
      perform fin._fail('possible_duplicate', jsonb_build_object('movement_id', d.id, 'created_at', d.created_at));
    end if;
  end if;

  -- 9: yaz (bacaklar sırayla; birden çok bacak → ortak pair_id)
  update public.bookings bk set collection_skipped_at = null, collection_skipped_by = null,
         collection_skip_reason = null, collection_skip_note = null
   where bk.id = b.id and bk.collection_skip_reason is not null;
  select * into b from public.bookings bk where bk.id = v_bid;
  v_prev := current_setting('cy.fin_fx', true);
  perform set_config('cy.fin_fx', '1', true);
  if jsonb_array_length(v_plan -> 'legs') > 1 then v_pair := gen_random_uuid(); end if;
  for leg in select e from jsonb_array_elements(v_plan -> 'legs') with ordinality x(e, o) order by o loop
    r := fin._fx_row(b, leg);
    r.pair_id := v_pair; r.holder_profile_id := v_holder; r.business_date := v_date; r.created_by := v_uid;
    if r.kind = 'collection' then
      r.client_key := v_key; r.overpay_class := v_class; r.overpay_minor := v_over;
    else
      r.client_key := public.uuid_generate_v5(fin._ns(), 'leg:' || r.kind || ':' || v_key::text);
    end if;
    -- emanet teknesi yazıldığı anda sabitlenir (rezervasyon sonra başka tekneye alınsa da emanet bu teknede kalır)
    if r.kind = 'tip' or (r.kind = 'collection' and v_class = 'tip' and v_over > 0) then r.escrow_boat_id := b.boat_id; end if;
    v := fin._insert(r);
    if r.kind = 'collection' then c := v; end if;
  end loop;
  perform set_config('cy.fin_fx', coalesce(v_prev, ''), true);
  perform fin.apply_booking_summary(b.id);
  return fin._fx_result(c, b.id, jsonb_build_object('migrated', v_mig,
    'fx', jsonb_build_object('net_bc', v_net, 'card_fee', v_plan -> 'card_fee', 'health', v_plan -> 'health')));
end $$;

-- POST fin/reverse (FIN_FX açık): pair_id'siz rezervasyon satırı → F1 fin.reverse birebir; grup → bütün canlı bacaklar;
-- tip_payout (tekneye bağlı) → tek satır. Emanetten düşen her ters kayıt (bahşiş bacağı ya da "bahşiş" sınıflı fazla
-- tahsilat; F1 satırı dahil) emaneti eksiye düşürecekse escrow_would_go_negative (önce dağıtım kaydı ters kaydedilir).
create or replace function fin.reverse_fx(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_mid uuid := (p ->> 'movement_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  o fin.movement; leg fin.movement; r fin.movement; v fin.movement; b public.bookings;
  v_prev_fx text; v_prev_pr text; v_out jsonb := '[]'; v_k uuid; v_bal bigint; v_n int := 0;
  v_ecur text; v_eamt bigint;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_mid is null or v_key is null then perform fin._fail('bad_request'); end if;
  select m.* into o from fin.movement m where m.id = v_mid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if o.booking_id is not null and o.pair_id is null then
    -- "bahşiş" sınıflı fazla tahsilat emanettedir: ters kaydı dağıtılmış bahşişi eksiye düşürmesin. Denetim yalnız F1'in
    -- kendi kontrolleri (gerekçe, rol, tekrar, ters kaydın tersi) geçecekken; gerisi F1 fin.reverse birebir.
    if v_reason is not null and o.kind = 'collection' and o.overpay_class = 'tip' and o.overpay_minor > 0
       and o.holder_profile_id is not null and not exists (select 1 from fin.movement x where x.reverses_id = o.id) then
      b := fin._lock_booking(o.booking_id, false);
      if v_admin or public.app_boat_role(b.boat_id)::text = 'partner' then
        perform pg_advisory_xact_lock(hashtextextended('fin_escrow:' || o.holder_profile_id::text || b.currency, 0));
        v_bal := fin._escrow_balance(o.holder_profile_id, coalesce(o.escrow_boat_id, b.boat_id), b.currency);
        if v_bal - o.overpay_minor < 0 then
          perform fin._fail('escrow_would_go_negative', jsonb_build_object('balance_minor', v_bal));
        end if;
      end if;
    end if;
    return fin.reverse(p);
  end if;
  if v_reason is null then perform fin._fail('bad_reason'); end if;

  if o.booking_id is null then
    -- tip_payout: tek satır; ortak = app_boat_role(boat) = 'partner'
    if o.kind not in ('tip_payout', 'reversal') then raise exception 'not_found' using errcode = 'P0002'; end if;
    v_role := public.app_boat_role(o.boat_id)::text;
    if not (v_admin or v_role = 'partner') then
      perform fin._deny('crm_guard_fin_role', 'Ters kaydı yalnız yönetici ya da teknenin ortağı yapabilir.');
    end if;
    v := fin._replay(v_key, null, 'reversal', null, null, v_uid, v_mid);
    if v.id is not null then return jsonb_build_object('ok', true, 'replay', true, 'movements', jsonb_build_array(fin._row_json(v)), 'summary', null); end if;
    if o.kind = 'reversal' then perform fin._fail('reverse_instead'); end if;
    perform pg_advisory_xact_lock(hashtextextended('fin_escrow:' || o.holder_profile_id::text || o.currency, 0));
    if exists (select 1 from fin.movement x where x.reverses_id = o.id) then perform fin._fail('already_reversed'); end if;
    r := o;
    r.id := null; r.kind := 'reversal'; r.reverses_id := o.id; r.reason := v_reason;
    r.amount_minor := -o.amount_minor; r.amount_try_minor := -o.amount_try_minor; r.amount_bc_minor := -o.amount_bc_minor;
    r.overpay_class := null; r.overpay_minor := 0; r.holder_note := null;
    r.business_date := fin._today(); r.created_at := null; r.created_by := v_uid; r.client_key := v_key; r.derived := false;
    v := fin._insert(r);
    return jsonb_build_object('ok', true, 'movements', jsonb_build_array(fin._row_json(v)), 'summary', null);
  end if;

  -- grup (pair_id): bütün canlı bacaklar birlikte
  b := fin._lock_booking(o.booking_id, false);
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role = 'partner') then
    perform fin._deny('crm_guard_fin_role', 'Ters kaydı yalnız yönetici ya da teknenin ortağı yapabilir.');
  end if;
  if o.kind = 'reversal' then perform fin._fail('reverse_instead'); end if;
  -- tekrar: bu anahtarla yazılmış ters kayıtlar
  if exists (select 1 from fin.movement m where m.client_key = public.uuid_generate_v5(fin._ns(), 'rev:' || v_key::text || ':' || o.id::text)) then
    if exists (select 1 from fin.movement m where m.client_key = public.uuid_generate_v5(fin._ns(), 'rev:' || v_key::text || ':' || o.id::text)
                and (m.created_by <> v_uid or m.reverses_id <> o.id)) then
      perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
    end if;
    return jsonb_build_object('ok', true, 'replay', true, 'movements', coalesce((
      select jsonb_agg(fin._row_json(m) order by m.created_at, m.id) from fin.movement m join fin.movement x on x.id = m.reverses_id
       where x.pair_id = o.pair_id and m.client_key = public.uuid_generate_v5(fin._ns(), 'rev:' || v_key::text || ':' || x.id::text)), '[]'),
      'summary', fin.expected_summary(b.id));
  end if;
  if exists (select 1 from fin.movement m where m.client_key = v_key) then
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  perform fin._check_drift(b.id);
  v_prev_fx := current_setting('cy.fin_fx', true);
  v_prev_pr := current_setting('cy.fin_pair_reverse', true);
  perform set_config('cy.fin_fx', '1', true);
  perform set_config('cy.fin_pair_reverse', '1', true);
  for leg in select m.* from fin.movement m
              where m.pair_id = o.pair_id and m.kind <> 'reversal'
                and not exists (select 1 from fin.movement x where x.reverses_id = m.id)
              order by m.created_at, m.id loop
    -- emanetten düşen bacak: bahşiş (bacak para biriminde) ya da "bahşiş" sınıflı fazla tahsilat (rezervasyon para biriminde)
    v_ecur := null; v_eamt := null;
    if leg.kind = 'tip' then v_ecur := leg.currency; v_eamt := leg.amount_minor;
    elsif leg.kind = 'collection' and leg.overpay_class = 'tip' and leg.overpay_minor > 0 and leg.holder_profile_id is not null then
      v_ecur := b.currency; v_eamt := leg.overpay_minor;
    end if;
    if v_ecur is not null then
      perform pg_advisory_xact_lock(hashtextextended('fin_escrow:' || leg.holder_profile_id::text || v_ecur, 0));
      v_bal := fin._escrow_balance(leg.holder_profile_id, coalesce(leg.escrow_boat_id, b.boat_id), v_ecur);
      if v_bal - v_eamt < 0 then perform fin._fail('escrow_would_go_negative', jsonb_build_object('balance_minor', v_bal)); end if;
    end if;
    v_k := public.uuid_generate_v5(fin._ns(), 'rev:' || v_key::text || ':' || leg.id::text);
    r := leg;
    r.id := null; r.kind := 'reversal'; r.reverses_id := leg.id; r.reason := v_reason;
    r.amount_minor := -leg.amount_minor; r.amount_try_minor := -leg.amount_try_minor; r.amount_bc_minor := -leg.amount_bc_minor;
    r.overpay_class := null; r.overpay_minor := 0; r.holder_note := null;
    r.business_date := fin._today(); r.created_at := null; r.created_by := v_uid; r.client_key := v_k; r.derived := false;
    v := fin._insert(r);
    v_out := v_out || jsonb_build_array(fin._row_json(v));
    v_n := v_n + 1;
  end loop;
  perform set_config('cy.fin_fx', coalesce(v_prev_fx, ''), true);
  perform set_config('cy.fin_pair_reverse', coalesce(v_prev_pr, ''), true);
  if v_n = 0 then perform fin._fail('already_reversed'); end if;
  perform fin.apply_booking_summary(b.id);
  return jsonb_build_object('ok', true, 'movements', v_out, 'summary', fin.expected_summary(b.id));
end $$;

-- GET fin/ledger (FIN_FX açık): fin.ledger (yetki orada) + satır başına kur farkı + fx bloğu.
create or replace function fin.ledger_fx(p_booking uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare l jsonb; b public.bookings;
begin
  l := fin.ledger(p_booking);
  select * into b from public.bookings bk where bk.id = p_booking;
  return jsonb_set(l, '{rows}', coalesce((
      select jsonb_agg(e || jsonb_build_object('fx_diff_try_minor', fin._fx_diff(m, b.currency, b.exchange_rate)) order by o)
        from jsonb_array_elements(l -> 'rows') with ordinality x(e, o) join fin.movement m on m.id = (e ->> 'id')::uuid), '[]'::jsonb))
    || jsonb_build_object('fx', jsonb_build_object(
      'fx_diff_try_minor', (select sum(fin._fx_diff(m, b.currency, b.exchange_rate)) from fin.movement m where m.booking_id = b.id),
      'card_fee', coalesce((select jsonb_agg(jsonb_build_object('currency', t.currency, 'amount_minor', t.a) order by t.currency)
                              from (select m.currency, sum(m.amount_minor) a from fin.movement m
                                     where m.booking_id = b.id and m.kind = 'card_fee'
                                       and not exists (select 1 from fin.movement r where r.reverses_id = m.id) group by 1) t), '[]'::jsonb),
      'tips', coalesce((select jsonb_agg(jsonb_build_object('holder_profile_id', t.h, 'currency', t.currency, 'amount_minor', t.a)
                                         order by t.currency, t.h)
                          from (select m.holder_profile_id h, m.currency, sum(m.amount_minor) a from fin.movement m
                                 where m.booking_id = b.id and m.kind = 'tip'
                                   and not exists (select 1 from fin.movement r where r.reverses_id = m.id) group by 1, 2) t), '[]'::jsonb),
      'health', fin.fx_health(fin._today())));
end $$;

-- GET fin/movements (FIN_FX açık): fin.movements (yetki ve sayfa orada) + satır başına kur farkı/kur + totals.fx (aynı süzgeç).
create or replace function fin.movements_fx(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  l jsonb; v_admin boolean := public.app_is_admin(); v_boats uuid[];
  v_from date; v_to date;
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
  v_kind text := nullif(p ->> 'kind', '');
begin
  l := fin.movements(p);
  v_from := (l ->> 'from')::date; v_to := (l ->> 'to')::date;
  if not v_admin then v_boats := public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]); end if;
  return jsonb_set(l, '{rows}', coalesce((
      select jsonb_agg(e || jsonb_build_object('fx_diff_try_minor', fin._fx_diff(m, bk.currency, bk.exchange_rate),
                                               'exchange_rate', bk.exchange_rate) order by o)
        from jsonb_array_elements(l -> 'rows') with ordinality x(e, o) join fin.movement m on m.id = (e ->> 'id')::uuid
        left join public.bookings bk on bk.id = m.booking_id), '[]'::jsonb))
    || jsonb_build_object('totals', (l -> 'totals') || jsonb_build_object('fx', (
      with scope as materialized (
        select m.*, bk.currency as bcur, bk.exchange_rate as brate
          from fin.movement m left join public.bookings bk on bk.id = m.booking_id
         where m.business_date between v_from and v_to
           and (v_boats is null or coalesce(m.boat_id, bk.boat_id) = any(v_boats))
           and (v_boat is null or coalesce(m.boat_id, bk.boat_id) = v_boat)
           and (v_holder is null or m.holder_profile_id = v_holder)
           and (v_kind is null or m.kind = v_kind)
      ), live as (
        select s.* from scope s where s.kind <> 'reversal' and not exists (select 1 from fin.movement r where r.reverses_id = s.id)
      )
      select jsonb_build_object(
        'fx_diff_try_minor', coalesce((select sum(fin._fx_diff(mm, s.bcur, s.brate)) from scope s join fin.movement mm on mm.id = s.id), 0),
        'card_fee', coalesce((select jsonb_agg(jsonb_build_object('currency', t.c, 'count', t.n, 'amount_minor', t.a) order by t.c)
                                from (select l2.currency c, count(*) n, sum(l2.amount_minor) a from live l2 where l2.kind = 'card_fee' group by 1) t), '[]'::jsonb),
        'tip', coalesce((select jsonb_agg(jsonb_build_object('currency', t.c, 'count', t.n, 'amount_minor', t.a) order by t.c)
                           from (select l2.currency c, count(*) n, sum(l2.amount_minor) a from live l2 where l2.kind = 'tip' group by 1) t), '[]'::jsonb),
        'tip_payout', coalesce((select jsonb_agg(jsonb_build_object('currency', t.c, 'count', t.n, 'amount_minor', t.a) order by t.c)
                           from (select l2.currency c, count(*) n, sum(l2.amount_minor) a from live l2 where l2.kind = 'tip_payout' group by 1) t), '[]'::jsonb),
        'change', coalesce((select jsonb_agg(jsonb_build_object('currency', t.c, 'count', t.n, 'amount_minor', t.a) order by t.c)
                           from (select l2.currency c, count(*) n, sum(l2.amount_minor) a from live l2 where l2.kind = 'change' group by 1) t), '[]'::jsonb))
    )));
end $$;

-- GET fin/escrow {boat_id?, holder_id?}: kişi × tekne × para birimi. Yönetici hepsi; ortak/muhasebeci/kaptan kendi
-- tekneleri; tayfa yalnız kendi satırları; başkası 42501.
create or replace function fin.escrow(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[]; v_crew boolean;
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then
    v_boats := public.app_boat_ids_with('{partner,accountant,captain}'::public.boat_role[]);
    v_crew := cardinality(public.app_boat_ids_with('{crew}'::public.boat_role[])) > 0;
    if cardinality(v_boats) = 0 and not v_crew then
      perform fin._deny('crm_guard_fin_role', 'Emanetler yalnız teknede görevli kişiler içindir.');
    end if;
  end if;
  return jsonb_build_object('rows', coalesce((
    with src as (
      select m.holder_profile_id h, coalesce(m.escrow_boat_id, m.boat_id, bk.boat_id, ob.boat_id) bt, m.currency cur,
             case when m.kind = 'tip' or (m.kind = 'reversal' and o.kind = 'tip') then m.amount_minor else 0 end tips,
             0::bigint ovp,
             case when m.kind = 'tip_payout' or (m.kind = 'reversal' and o.kind = 'tip_payout') then m.amount_minor else 0 end pay,
             m.created_at at_
        from fin.movement m left join fin.movement o on o.id = m.reverses_id
        left join public.bookings bk on bk.id = m.booking_id
        left join public.bookings ob on ob.id = o.booking_id
       where m.kind in ('tip', 'tip_payout') or (m.kind = 'reversal' and o.kind in ('tip', 'tip_payout'))
      union all
      select m.holder_profile_id, coalesce(m.escrow_boat_id, bk.boat_id), bk.currency, 0, m.overpay_minor, 0, m.created_at
        from fin.movement m join public.bookings bk on bk.id = m.booking_id
       where m.overpay_class = 'tip' and m.kind <> 'reversal' and m.holder_profile_id is not null
         and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
    ), agg as (
      select s.h, s.bt, s.cur, sum(s.tips)::bigint tips, sum(s.ovp)::bigint ovp, sum(s.pay)::bigint pay, max(s.at_) last_at
        from src s
       where (v_admin or s.bt = any(v_boats) or s.h = v_uid)
         and (v_boat is null or s.bt = v_boat) and (v_holder is null or s.h = v_holder)
       group by 1, 2, 3
    )
    select jsonb_agg(jsonb_build_object('holder_profile_id', a.h, 'holder_name', hp.full_name, 'boat_id', a.bt, 'boat_name', bo.name,
                                        'currency', a.cur, 'tips_minor', a.tips, 'overpay_tips_minor', a.ovp, 'payouts_minor', a.pay,
                                        'balance_minor', a.tips + a.ovp + a.pay, 'last_at', a.last_at)
                     order by bo.name, hp.full_name, a.cur)
      from agg a left join public.profiles hp on hp.id = a.h left join public.boats bo on bo.id = a.bt), '[]'::jsonb));
end $$;

-- POST fin/escrow/payout: "bahşiş dağıtıldı". Yönetici ya da o teknede ortak/kaptan.
create or replace function fin.tip_payout(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
  v_cur text := p ->> 'currency';
  v_key uuid := (p ->> 'client_key')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_date date; v_today date := fin._today();
  v_amt bigint; v_bal bigint; v_r jsonb; v_prev text;
  r fin.movement; v fin.movement;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_boat is null or v_holder is null or v_key is null or v_cur is null then perform fin._fail('bad_request'); end if;
  v_role := public.app_boat_role(v_boat)::text;
  if not (v_admin or v_role in ('partner', 'captain')) then
    perform fin._deny('crm_guard_fin_role', 'Bahşiş dağıtımını yalnız yönetici, ortak ya da kaptan girebilir.');
  end if;
  if not exists (select 1 from fin.currency c where c.code = v_cur) then perform fin._fail('bad_currency'); end if;
  v_amt := fin._amount_minor_exp(p ->> 'amount', 'amount', fin._cur_exp(v_cur));
  v := fin._replay(v_key, null, 'tip_payout', -v_amt, v_cur, v_uid);
  if v.id is not null then
    return jsonb_build_object('ok', true, 'replay', true, 'movement', fin._row_json(v),
                              'balance_minor', fin._escrow_balance(v_holder, v_boat, v_cur));
  end if;
  if v_note is null or char_length(v_note) < 3 or char_length(v_note) > 500 then perform fin._fail('bad_note'); end if;
  v_date := coalesce(nullif(p ->> 'business_date', '')::date, v_today);
  if v_date > v_today then perform fin._deny('crm_guard_fin_date', 'İleri tarihli kayıt girilemez.'); end if;
  if not v_admin and v_date < v_today - 7 then
    perform fin._deny('crm_guard_fin_date', 'En çok 7 gün geriye tarihli kayıt girilebilir.');
  end if;
  -- kilit kişi × para birimi (bütün teknelerin bakiyesi birlikte okunur); dağıtılabilir = tekne bakiyesi, kişinin toplam
  -- bakiyesini aşamaz (F1'in tekneye sabitlenmemiş bahşişi rezervasyonla başka tekneye geçse de aynı bahşiş iki kez dağıtılmaz)
  perform pg_advisory_xact_lock(hashtextextended('fin_escrow:' || v_holder::text || v_cur, 0));
  v_bal := least(fin._escrow_balance(v_holder, v_boat, v_cur), fin._escrow_balance(v_holder, null, v_cur));
  if v_amt > v_bal then perform fin._fail('escrow_insufficient', jsonb_build_object('balance_minor', greatest(v_bal, 0))); end if;
  v_r := fin._fx_side(v_date, v_cur, 'cash', 'value', 0, '{}'::jsonb);
  if v_r is null then perform fin._fail('rate_unavailable', jsonb_build_object('needs_manual', jsonb_build_array(v_cur),
                                                                               'health', fin.fx_health(v_date))); end if;
  r.kind := 'tip_payout'; r.booking_id := null; r.boat_id := v_boat; r.currency := v_cur;
  r.amount_minor := -v_amt;
  r.amount_try_minor := -fin.convert_minor(v_amt, (v_r ->> 'rate')::numeric, false, fin._cur_exp(v_cur), 2);
  r.rate := (v_r ->> 'rate')::numeric; r.rate_source := v_r ->> 'source';
  if r.rate_source <> 'booking' then
    r.rate_base := (v_r ->> 'base')::numeric; r.margin_pct := 0; r.bulletin_date := (v_r ->> 'bulletin_date')::date;
    r.rate_fetched_at := (v_r ->> 'fetched_at')::timestamptz;
  end if;
  r.method := 'cash'; r.cash_effect := true; r.holder_profile_id := v_holder; r.reason := v_note;
  r.business_date := v_date; r.created_by := v_uid; r.client_key := v_key; r.derived := false;
  v_prev := current_setting('cy.fin_fx', true);
  perform set_config('cy.fin_fx', '1', true);
  v := fin._insert(r);
  perform set_config('cy.fin_fx', coalesce(v_prev, ''), true);
  return jsonb_build_object('ok', true, 'movement', fin._row_json(v), 'balance_minor', fin._escrow_balance(v_holder, v_boat, v_cur));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7 F1 fonksiyon değişikliği (tek): fin._counted_kinds() + 'change' (kurulu dilimlerin türleri korunur)
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare v_k text[] := fin._counted_kinds();
begin
  if not ('change' = any(v_k)) then v_k := v_k || 'change'::text; end if;
  execute 'create or replace function fin._counted_kinds() returns text[] language sql immutable security definer '
       || 'set search_path = pg_catalog, pg_temp as '
       || quote_literal(E'\n  select array[' || (select string_agg(quote_literal(k), ',' order by o) from unnest(v_k) with ordinality u(k, o))
                        || E']::text[]\n');
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 8 Bekçiler
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin.fx_table_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then return coalesce(new, old); end if;
  if tg_table_name in ('currency', 'setting') then
    if (coalesce(current_setting('cy.fin_api', true), '') = '1' or coalesce(current_setting('cy.undoing', true), '') = '1')
       and coalesce(public.app_is_admin(), false) then
      return coalesce(new, old);
    end if;
    raise exception 'Döviz ayarları yalnız Ayarlar''dan değişir.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  if tg_op <> 'INSERT' then
    raise exception 'Kur kayıtları değiştirilemez ve silinemez.' using errcode = '42501', constraint = 'crm_guard_fin_immutable';
  end if;
  if coalesce(current_setting('cy.fin_api', true), '') <> '1' then
    raise exception 'Kur kayıtları yalnız kur çekiminden yazılır.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  return new;
end $$;

-- fin.movement üstünde F1 bekçisinden ÖNCE (ad sırası): F5 satırlarını yalnız F5 fonksiyonları yazar; ters kayıt F5
-- sütunlarını birebir kopyalar; grup bacağı tek başına ters kaydedilemez.
create or replace function fin.movement_fx_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o fin.movement;
begin
  if session_user = 'postgres' then return new; end if;
  if new.kind = 'reversal' then
    select m.* into o from fin.movement m where m.id = new.reverses_id;
    if found then
      if (new.rate_base, new.margin_pct, new.rate_fetched_at, new.rate_entered_by, new.bulletin_date, new.bc_rate, new.bc_rate_source,
          new.bc_rate_base, new.fee_pct, new.fee_segment, new.pair_id, new.escrow_boat_id)
         is distinct from
         (o.rate_base, o.margin_pct, o.rate_fetched_at, o.rate_entered_by, o.bulletin_date, o.bc_rate, o.bc_rate_source,
          o.bc_rate_base, o.fee_pct, o.fee_segment, o.pair_id, o.escrow_boat_id) then
        raise exception 'Ters kayıt aslının birebir tersi olmalı.' using errcode = '42501', constraint = 'crm_guard_fin_reversal';
      end if;
      if o.pair_id is not null and coalesce(current_setting('cy.fin_pair_reverse', true), '') <> '1' then
        raise exception 'Bu tahsilatın bacakları var; ters kaydı bütün olarak alın.'
          using errcode = '42501', constraint = 'crm_guard_fin_pair';
      end if;
    end if;
    return new;
  end if;
  if (new.kind in ('tip', 'tip_payout', 'change', 'card_fee') or new.pair_id is not null or new.rate_source <> 'booking'
      or num_nonnulls(new.rate_base, new.margin_pct, new.rate_fetched_at, new.rate_entered_by, new.bulletin_date, new.bc_rate,
                      new.bc_rate_source, new.bc_rate_base, new.fee_pct, new.fee_segment, new.escrow_boat_id) > 0)
     and coalesce(current_setting('cy.fin_fx', true), '') <> '1' then
    raise exception 'Döviz hareketi yalnız döviz uçlarından yazılır.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  if new.kind = 'tip_payout' and not (coalesce(public.app_is_admin(), false)
                                      or coalesce(public.app_boat_role(new.boat_id)::text in ('partner', 'captain'), false)) then
    raise exception 'Bahşiş dağıtımını yalnız yönetici, ortak ya da kaptan girebilir.' using errcode = '42501', constraint = 'crm_guard_fin_role';
  end if;
  return new;
end $$;

-- Yetkiler: 0036 fonksiyonları yalnız sahibine (constantine_user) açık. ADLA (0029/0032/0037'ninkilere dokunulmaz).
do $$
declare f text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  foreach f in array array[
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
    'fin.movements_fx(jsonb)', 'fin.escrow(jsonb)', 'fin.tip_payout(jsonb)', 'fin.fx_table_guard()', 'fin.movement_fx_guard()',
    'fin._counted_kinds()'] loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 9 S4-1: acente onayı gövdesi (0031 metin takası yöntemi; satır sonları korunur; beklenen satır yoksa durur)
-- ─────────────────────────────────────────────────────────────────────────────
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

do $$ begin raise notice '0036: %', pg_temp.fin0036_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  'payment_status, status, approval_status, notes, channel_id, created_by',
  'payment_status, status, approval_status, notes, channel_id, created_by, currency, exchange_rate, total_price_try',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;
do $$ begin raise notice '0036: %', pg_temp.fin0036_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then ''TRY'' else fin._agency_fx(p_total_price) ->> ''currency'' end, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then 1 else (fin._agency_fx(p_total_price) ->> ''rate'')::numeric end, case when coalesce(current_setting(''cy.fin_fx_agency'', true), '''') = '''' then 0 else (fin._agency_fx(p_total_price) ->> ''total_try'')::numeric end',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 10 Denetim ve koruma (postgres olarak)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable) values
  ('fin', 'currency', '{code}', 'IUD', true),            -- S3: sahip geri alabilir
  ('fin', 'setting', '{key}', 'IUD', true),
  ('fin', 'fx_rate', '{bulletin_date,currency}', 'IUD', false),
  ('fin', 'fx_fetch_log', '{id}', 'IUD', false)
on conflict (table_schema, table_name) do update set undoable = excluded.undoable, enabled = true
  where audit.tracked_table.undoable is distinct from excluded.undoable or audit.tracked_table.enabled is distinct from true;

do $$
declare t text;
begin
  foreach t in array array['currency', 'setting', 'fx_rate', 'fx_fetch_log'] loop
    execute format('drop trigger if exists fin_fx_guard on fin.%I', t);
    execute format('create trigger fin_fx_guard before insert or update or delete on fin.%I
                      for each row execute function fin.fx_table_guard()', t);
    execute format('drop trigger if exists zz_audit_change on fin.%I', t);
    execute format('create trigger zz_audit_change after insert or update or delete on fin.%I
                      for each row execute function audit.log_change()', t);
    execute format('drop trigger if exists zz_audit_truncate on fin.%I', t);
    execute format('create trigger zz_audit_truncate before truncate on fin.%I
                      for each statement execute function audit.forbid_truncate()', t);
  end loop;
end $$;
drop trigger if exists fin_movement_fx_guard on fin.movement;
create trigger fin_movement_fx_guard before insert on fin.movement
  for each row execute function fin.movement_fx_guard();

do $$
declare f text; t text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  foreach t in array array['currency', 'setting', 'fx_rate', 'fx_fetch_log'] loop
    perform audit._guard_put('table', 'fin', t, '0036');
    perform audit._guard_put('trigger', 'fin', t || '.fin_fx_guard', '0036');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_change', '0036');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_truncate', '0036');
  end loop;
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_fx_guard', '0036');
  -- adlarıyla açık liste (0029'daki pronamespace döngüsü başka dilimlerin fonksiyonlarını yeniden etiketlerdi)
  foreach f in array array[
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
    'fin.movements_fx(jsonb)', 'fin.escrow(jsonb)', 'fin.tip_payout(jsonb)', 'fin.fx_table_guard()', 'fin.movement_fx_guard()',
    'fin._counted_kinds()'] loop
    perform audit._guard_put('function', 'fin', f, '0036');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0036: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
