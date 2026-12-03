-- 0029 — Finans F1 tabanı: tahsilat hareket kaydı (2 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 3 §2, §4 (Sürüm 3: §4.3 fiyata sayılan kısım + acente yuvası); PARCA-1-UYGULAMA.md §3.2.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027 (audit.undo_apply).
--
-- NE YAPAR (davranış DEĞİŞMEZ: mevcut hiçbir tabloya tetikleyici bağlamaz; bayrak kapalıyken hiçbir kod bunu çağırmaz)
--   1  fin şeması (sahibi constantine_user, public'e kapalı). REST katmanı tablo adını tek tanımlayıcı olarak
--      tırnakladığı için fin.* /rest/v1'den erişilemez; okuma/yazma yalnız /functions/v1/fin/* uçlarından.
--   2  fin.movement: tek hareket tablosu (tutarlar en küçük birimde bigint). Satır değişmez/silinmez (bekçi);
--      düzeltme ters kayıtla (kind = 'reversal').
--   3  fin.expected_summary: rezervasyon özet sütunlarının (§4.3) TEK hesabı; apply / drift / reconcile bunu çağırır.
--   4  Yazma: fin.collect, fin.reverse, fin.mark_agency, fin.close_remaining, fin.adopt (ilk iş rezervasyon kilidi;
--      yetki DB'de, istek claim'inden: app_is_admin / app_boat_role). Okuma: fin.ledger, fin.movements, fin.reconcile, fin.drift.
--   5  Denetim: audit.tracked_table ('fin','movement', undoable = false) + zz_audit_change / zz_audit_truncate;
--      bütün fin fonksiyonları ve tetikleyicileri audit.guarded_object'e (DDL bekçisi).
-- Hata: bekçi 42501 + constraint crm_guard_fin_*; iş kuralı P0001 + message = kod (API mapFinDbError).
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0029_fin_ledger.sql
-- Geri alma: 0029_fin_ledger.down.sql (önce 0030 down; fin.movement doluysa -v fin_drop_ok=1 + dışa aktarım).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0029: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0029: sahip katmanı (0027) yok';
  end if;
  if to_regprocedure('public.uuid_generate_v5(uuid,text)') is null then
    raise exception '0029: uuid-ossp (public.uuid_generate_v5) yok';
  end if;
  -- 3 Ara 2026 (F4): 0034 kuruluyken yeniden çalıştırma fin._counted_kinds()'i ve fonksiyon damgalarını 0029'a döndürürdü.
  if to_regclass('fin.cancel_request') is not null then
    raise exception '0029: F4 (0034) kurulu; yeniden çalıştırma _counted_kinds''i bozar (önce 0035/0034 down)';
  end if;
  -- 3 Ara 2026 (F5): 0036 kuruluyken yeniden çalışırsa fin._counted_kinds()'i F1 gövdesine döndürür (para üstü S'den çıkar)
  -- ve 0036 fonksiyonlarını added_by '0029' diye yeniden etiketlerdi.
  if to_regclass('fin.currency') is not null then
    raise exception '0029: 0036 kurulu; 0029 yeniden çalıştırılmaz (önce 0036 down)';
  end if;
end $$;

set local role constantine_user;
create schema if not exists fin;
revoke all on schema fin from public;
-- Sahip katmanının DDL bekçisi (audit._guard_put / _guard_is_broken, sahibi crm_audit) fin nesnelerini adla çözebilsin.
-- Yalnız USAGE: crm_audit fin tablolarını okuyamaz/yazamaz.
grant usage on schema fin to crm_audit;

create table if not exists fin.movement (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount','reversal')),
  booking_id uuid references public.bookings(id) on delete restrict,
  boat_id uuid references public.boats(id),
  amount_minor bigint not null,
  currency text not null check (currency in ('TRY','EUR','USD')),
  rate numeric not null check (rate > 0),
  rate_source text not null check (rate_source in ('booking','manual')),
  amount_try_minor bigint not null,
  amount_bc_minor bigint,
  method text check (method in ('cash','transfer','card','other','agency')),
  cash_effect boolean not null,
  holder_profile_id uuid references public.profiles(id),
  holder_note text,
  account_id uuid,
  pair_id uuid,
  reverses_id uuid unique references fin.movement(id),
  reason text,
  overpay_class text check (overpay_class in ('price_update','tip','extra','to_refund')),
  overpay_minor bigint not null default 0 check (overpay_minor >= 0),
  business_date date not null,
  created_at timestamptz not null default now(),
  created_by uuid not null,
  client_key uuid not null unique,
  derived boolean not null default false,
  constraint movement_scope check (num_nonnulls(booking_id, boat_id) = 1),
  constraint movement_bc check (booking_id is null or amount_bc_minor is not null),
  constraint movement_overpay check (overpay_minor = 0 or overpay_class is not null),
  constraint movement_kind_rules check (
    (kind = 'collection' and amount_minor > 0 and booking_id is not null
       and method in ('cash','transfer','card','other') and cash_effect and not derived)
 or (kind in ('legacy_deposit','legacy_paid') and amount_minor >= 0 and derived and cash_effect)
 or (kind = 'legacy_adjust' and derived and reason is not null and cash_effect)
 or (kind = 'agency' and method = 'agency' and not cash_effect and amount_minor >= 0)
 or (kind = 'discount' and amount_minor > 0 and method is null and not cash_effect and reason is not null)
 or (kind = 'reversal' and reverses_id is not null and reason is not null))
);
create unique index if not exists movement_legacy_once on fin.movement (booking_id, kind)
  where kind in ('legacy_deposit','legacy_paid');
create index if not exists movement_booking on fin.movement (booking_id);
create index if not exists movement_bdate on fin.movement (business_date);
create index if not exists movement_holder on fin.movement (holder_profile_id);
revoke all on fin.movement from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- Sabitler ve küçük yardımcılar
-- ─────────────────────────────────────────────────────────────────────────────
-- Türetilmiş satır client_key ad alanı (tek yer). client_key = uuid_generate_v5(fin._ns(), '<tür>:' || booking_id).
create or replace function fin._ns() returns uuid
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select 'c0f1d2e3-0f1e-4a51-9b7e-5e6f7a8b9c01'::uuid
$$;

-- Özet hesabında sayılan türler (ve bunların ters kayıtları). F4/F5/F7 burayı genişletir.
create or replace function fin._counted_kinds() returns text[]
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select array['collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount']::text[]
$$;

-- Rezervasyon satırındaki ödeme (özet) sütunları; 0030 bekçisi ve drift aynı listeyi kullanır.
create or replace function fin._ledger_cols() returns text[]
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select array['payment_status','payment_method','payment_date','payment_collector_id','deposit_amount',
               'deposit_method','deposit_date','deposit_collector_id','remaining_method','remaining_collector']::text[]
$$;

-- İstanbul günü (iş günü).
create or replace function fin._today() returns date
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (now() at time zone 'Europe/Istanbul')::date
$$;

-- Tek para çevirme noktası (spec §2.6): numeric yuvarlama, yarım değer sıfırdan uzağa. F5'te üs parametresi eklenir.
create or replace function fin.convert_minor(p_amount bigint, p_factor numeric, p_divide boolean) returns bigint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case when p_divide then round(p_amount::numeric / p_factor) else round(p_amount::numeric * p_factor) end::bigint
$$;

-- Eski yöntem değeri → hareket yöntemi (spec §4.4). null kalır; bilinmeyen → 'other'.
create or replace function fin._map_method(p text) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case when p is null then null
              when p in ('cash','transfer','card','other') then p
              when p = 'we_collected_cash' then 'cash'
              else 'other' end
$$;

-- Hareket yöntemi → rezervasyon sütunu yöntemi (agency → agency_collected).
create or replace function fin._col_method(p text) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case when p = 'agency' then 'agency_collected' else p end
$$;

-- Hata yardımcıları
create or replace function fin._deny(p_constraint text, p_message text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  raise exception '%', p_message using errcode = '42501', constraint = p_constraint;
end $$;

create or replace function fin._fail(p_code text, p_detail jsonb default null) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_detail is null then
    raise exception '%', p_code using errcode = 'P0001';
  end if;
  raise exception '%', p_code using errcode = 'P0001', detail = p_detail::text;
end $$;

-- Satırın fiyata sayılan kısmı (spec §4.3 Sürüm 3): bahşiş / ekstra / iade edilecek fazlası (overpay_minor) fiyata
-- sayılmaz; "fiyat güncellemesi" fazlası fiyatı yükselttiği için sayılır. Tutar rezervasyon para biriminde.
create or replace function fin._price_part(m fin.movement) returns bigint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select m.amount_bc_minor - case when m.overpay_class in ('tip','extra','to_refund') then m.overpay_minor else 0 end
$$;

-- Yuva satırı mı (Ly): indirim değil, fiyata sayılan kısmı >= 0 ve yalnız fazladan (bahşiş/ekstra/iade) oluşmuyor.
create or replace function fin._is_slot(m fin.movement) returns boolean
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select m.kind <> 'discount' and fin._price_part(m) >= 0
     and not (m.overpay_class in ('tip','extra','to_refund') and fin._price_part(m) = 0)
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Özet hesabı (spec §4.3) — TEK hesap
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin.expected_summary(p_booking uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  k constant text[] := fin._counted_kinds();
  v_cur text; v_price numeric;
  v_p bigint; v_s bigint; v_tol int; v_agency boolean; v_live int; v_ly int; v_n int; v_nsum bigint;
  v_status text;
  f fin.movement; l fin.movement; a fin.movement;
  v_dep numeric := 0;
  d_m text; d_c uuid; d_d date; p_m text; p_c uuid; p_d date; r_m text; r_c uuid;
begin
  select bk.currency, bk.total_price into v_cur, v_price from public.bookings bk where bk.id = p_booking;
  if not found then return null; end if;
  if not exists (select 1 from fin.movement m where m.booking_id = p_booking) then return null; end if;
  v_p := round(coalesce(v_price, 0) * 100)::bigint;

  -- Canlı satırlar L: sayılan tür, kendisi ters kayıt değil, ters kaydı yok. Ters kayıt aslını birebir sıfırladığı
  -- için S = Σ_L fiyata sayılan kısım (Sürüm 3: bahşiş/ekstra/iade edilecek fazlası S'ye girmez).
  select coalesce(sum(fin._price_part(m)), 0)::bigint, count(*) filter (where m.currency <> v_cur),
         coalesce(bool_or(m.kind = 'agency'), false), count(*)
    into v_s, v_tol, v_agency, v_live
    from fin.movement m
   where m.booking_id = p_booking and m.kind = any(k)
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id);

  -- Yuva satırları Ly (fin._is_slot); sıra (business_date, created_at, id). Acente canlıysa acente satırları
  -- kapora yuvasına seçilmez (N = Ly − acente).
  select count(*), count(*) filter (where m.kind <> 'agency'),
         coalesce(sum(fin._price_part(m)) filter (where m.kind <> 'agency'), 0)::bigint
    into v_ly, v_n, v_nsum
    from fin.movement m
   where m.booking_id = p_booking and m.kind = any(k) and fin._is_slot(m)
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id);
  select m.* into f
    from fin.movement m
   where m.booking_id = p_booking and m.kind = any(k) and fin._is_slot(m) and (not v_agency or m.kind <> 'agency')
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
   order by m.business_date, m.created_at, m.id limit 1;
  select m.* into l
    from fin.movement m
   where m.booking_id = p_booking and m.kind = any(k) and fin._is_slot(m)
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
   order by m.business_date desc, m.created_at desc, m.id desc limit 1;

  if v_agency then v_status := 'paid';
  elsif v_s <= 0 then v_status := 'pending';
  elsif v_p = 0 then v_status := 'deposit';
  elsif v_s >= v_p - v_tol then v_status := 'paid';
  else v_status := 'deposit';
  end if;

  if v_agency then
    -- Acente tahsil etti (Sürüm 3): ödeme yuvası her zaman acente (payment_method = 'agency_collected', tahsil eden
    -- boş), sonradan girilen bahşiş ya da tahsilat bunu ezmez. Kapora yuvası yalnız acente dışı yuva satırları:
    -- tutar Σ fiyata sayılan kısım (fiyat > 0 ise en çok fiyat), yöntem/tahsil eden ilk acente dışı satır.
    select m.* into a from fin.movement m
     where m.booking_id = p_booking and m.kind = 'agency' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
     order by m.business_date desc, m.created_at desc, m.id desc limit 1;
    p_m := 'agency_collected'; p_c := null; p_d := a.business_date;
    if v_n > 0 then
      v_dep := round((case when v_p > 0 then least(v_nsum, v_p) else v_nsum end)::numeric / 100, 2);
      d_m := fin._col_method(f.method); d_c := f.holder_profile_id; d_d := f.business_date;
      r_m := 'agency_collected'; r_c := null;
    end if;
  elsif v_status = 'deposit' then
    v_dep := round(v_s::numeric / 100, 2);
    if v_ly > 0 then
      d_m := fin._col_method(f.method); d_c := f.holder_profile_id; d_d := f.business_date;
    end if;
  elsif v_status = 'paid' then
    if v_ly = 1 then
      p_m := fin._col_method(l.method); p_c := l.holder_profile_id; p_d := l.business_date;
    elsif v_ly >= 2 then
      -- Sürüm 3: kapora yuvası en çok fiyat (fiyat sonradan düştüyse iki parça toplamı yine payımız)
      v_dep := round(least(greatest(v_s - fin._price_part(l), 0), v_p)::numeric / 100, 2);
      d_m := fin._col_method(f.method); d_c := f.holder_profile_id; d_d := f.business_date;
      p_m := fin._col_method(l.method); p_c := l.holder_profile_id; p_d := l.business_date;
      r_m := p_m; r_c := p_c;
    end if;
  end if;

  return jsonb_build_object(
    'payment_status', v_status,
    'deposit_amount', round(v_dep, 2),
    'deposit_method', d_m, 'deposit_collector_id', d_c, 'deposit_date', d_d,
    'payment_method', p_m, 'payment_collector_id', p_c, 'payment_date', p_d,
    'remaining_method', r_m, 'remaining_collector', r_c,
    'S', v_s, 'P', v_p, 'tol', v_tol, 'live_count', v_live, 'slot_count', v_ly, 'agency', v_agency,
    'currency', v_cur, 'remaining', greatest(v_p - v_s, 0));
end $$;

-- Sütunlar ≠ beklenen olan rezervasyonlar (yalnız hareketi olanlar). Karşılaştırma jsonb alan alan (sayı numeric).
create or replace function fin.drift(p_booking uuid default null) returns table(booking_id uuid, cols text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with ids as (
    select distinct m.booking_id as bid from fin.movement m
     where m.booking_id is not null and (p_booking is null or m.booking_id = p_booking)
  ), x as (
    select i.bid, fin.expected_summary(i.bid) as e,
           jsonb_build_object(
             'payment_status', bk.payment_status, 'deposit_amount', coalesce(bk.deposit_amount, 0),
             'deposit_method', bk.deposit_method, 'deposit_collector_id', bk.deposit_collector_id, 'deposit_date', bk.deposit_date,
             'payment_method', bk.payment_method, 'payment_collector_id', bk.payment_collector_id, 'payment_date', bk.payment_date,
             'remaining_method', bk.remaining_method, 'remaining_collector', bk.remaining_collector) as cur
      from ids i join public.bookings bk on bk.id = i.bid
  ), d as (
    select x.bid, array(select c from unnest(fin._ledger_cols()) with ordinality u(c, o)
                         where coalesce(x.e -> c, 'null'::jsonb) is distinct from coalesce(x.cur -> c, 'null'::jsonb)
                         order by o) as cols
      from x
  )
  select d.bid, d.cols from d where cardinality(d.cols) > 0 order by d.bid
$$;

-- Beklenen özeti rezervasyon satırına yazar (cy.fin_mirror = '1' altında; çıkarken önceki değere döner).
-- total_price / our_share / para birimi / kur YAZILMAZ. Acente satırı canlıysa collection_skip_* 'agency' olur,
-- değilse ve neden 'agency' ise temizlenir. Taslak rezervasyon tahsilatla 'confirmed' olur.
create or replace function fin.apply_booking_summary(p_booking uuid) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  e jsonb := fin.expected_summary(p_booking);
  v_prev text := current_setting('cy.fin_mirror', true);
  a fin.movement;
begin
  if e is null then return; end if;
  perform set_config('cy.fin_mirror', '1', true);
  update public.bookings bk set
    payment_status = (e ->> 'payment_status')::public.payment_status,
    deposit_amount = (e ->> 'deposit_amount')::numeric,
    deposit_method = e ->> 'deposit_method',
    deposit_collector_id = (e ->> 'deposit_collector_id')::uuid,
    deposit_date = (e ->> 'deposit_date')::date,
    payment_method = e ->> 'payment_method',
    payment_collector_id = (e ->> 'payment_collector_id')::uuid,
    payment_date = (e ->> 'payment_date')::date,
    remaining_method = e ->> 'remaining_method',
    remaining_collector = (e ->> 'remaining_collector')::uuid,
    status = case when bk.status = 'draft' and (e ->> 'payment_status') <> 'pending' then 'confirmed'::public.booking_status else bk.status end
   where bk.id = p_booking
     and (bk.payment_status::text, coalesce(bk.deposit_amount, 0), bk.deposit_method, bk.deposit_collector_id, bk.deposit_date,
          bk.payment_method, bk.payment_collector_id, bk.payment_date, bk.remaining_method, bk.remaining_collector,
          bk.status = 'draft' and (e ->> 'payment_status') <> 'pending')
         is distinct from
         (e ->> 'payment_status', (e ->> 'deposit_amount')::numeric, e ->> 'deposit_method', (e ->> 'deposit_collector_id')::uuid,
          (e ->> 'deposit_date')::date, e ->> 'payment_method', (e ->> 'payment_collector_id')::uuid, (e ->> 'payment_date')::date,
          e ->> 'remaining_method', (e ->> 'remaining_collector')::uuid, false);
  if (e ->> 'agency')::boolean then
    select m.* into a from fin.movement m
     where m.booking_id = p_booking and m.kind = 'agency' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
     order by m.created_at desc, m.id desc limit 1;
    update public.bookings bk set collection_skip_reason = 'agency', collection_skipped_at = a.created_at,
           collection_skipped_by = a.created_by, collection_skip_note = nullif(btrim(coalesce(a.reason, '')), '')
     where bk.id = p_booking and bk.collection_skip_reason is distinct from 'agency';
  else
    update public.bookings bk set collection_skip_reason = null, collection_skipped_at = null,
           collection_skipped_by = null, collection_skip_note = null
     where bk.id = p_booking and bk.collection_skip_reason = 'agency';
  end if;
  perform set_config('cy.fin_mirror', coalesce(v_prev, ''), true);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- İç yardımcılar (yazma yolu)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._actor() returns table(uid uuid, is_admin boolean)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v uuid := public.app_active_uid();
begin
  if v is null then
    perform fin._deny('crm_guard_fin_auth', 'Hesabın aktif değil ya da oturum yok.');
  end if;
  return query select v, public.app_is_admin();
end $$;

-- Rezervasyonu kilitler (ilk iş). p_require_active: tahsilat yolları için iptal / bekleyen / reddedilmiş red.
create or replace function fin._lock_booking(p_booking uuid, p_require_active boolean default true) returns public.bookings
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare b public.bookings;
begin
  select * into b from public.bookings bk where bk.id = p_booking for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if p_require_active and (b.status::text = 'cancelled' or b.approval_status in ('pending', 'rejected')) then
    perform fin._deny('crm_guard_fin_inactive', 'İptal edilmiş, onay bekleyen ya da reddedilmiş rezervasyona tahsilat girilemez.');
  end if;
  return b;
end $$;

-- Tek yazma noktası: cy.fin_api = '1' altında INSERT (bekçi başka yoldan INSERT'i reddeder).
create or replace function fin._insert(r fin.movement) returns fin.movement
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_prev text := current_setting('cy.fin_api', true);
  v fin.movement;
begin
  r.id := coalesce(r.id, gen_random_uuid());
  r.created_at := coalesce(r.created_at, now());
  r.overpay_minor := coalesce(r.overpay_minor, 0);
  r.derived := coalesce(r.derived, false);
  perform set_config('cy.fin_api', '1', true);
  insert into fin.movement values (r.*) returning * into v;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return v;
end $$;

-- Türetilmiş satır (taşıma): aynı client_key ikinci kez yazılmaz.
create or replace function fin._insert_derived(r fin.movement) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_prev text := current_setting('cy.fin_api', true); n int;
begin
  r.id := coalesce(r.id, gen_random_uuid());
  r.created_at := coalesce(r.created_at, now());
  r.overpay_minor := coalesce(r.overpay_minor, 0);
  r.derived := true;
  perform set_config('cy.fin_api', '1', true);
  insert into fin.movement values (r.*) on conflict (client_key) do nothing;
  get diagnostics n = row_count;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return n;
end $$;

-- Rezervasyon para birimindeki tutardan hareket satırı alanları (F1: kur = rezervasyon kuru).
create or replace function fin._row_bc(b public.bookings, p_amount_bc bigint) returns fin.movement
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.movement; v_rate numeric := case when b.currency = 'TRY' then 1 else b.exchange_rate end;
begin
  if v_rate is null or v_rate <= 0 then perform fin._fail('bad_rate'); end if;
  r.booking_id := b.id; r.currency := b.currency; r.rate := v_rate; r.rate_source := 'booking';
  r.amount_minor := p_amount_bc; r.amount_bc_minor := p_amount_bc;
  r.amount_try_minor := case when b.currency = 'TRY' then p_amount_bc else fin.convert_minor(p_amount_bc, v_rate, false) end;
  return r;
end $$;

-- Eski kaydın tembel taşınması (spec §4.4). Hareket varsa 0. Kilit çağıranda.
create or replace function fin._migrate_legacy(b public.bookings, p_actor uuid) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p bigint := round(coalesce(b.total_price, 0) * 100)::bigint;
  v_dep bigint := round(coalesce(b.deposit_amount, 0) * 100)::bigint;
  v_fallback date := (b.created_at at time zone 'Europe/Istanbul')::date;
  v_agency boolean := b.payment_method = 'agency_collected';
  r fin.movement;
  n int := 0;
  v_m text;
begin
  if exists (select 1 from fin.movement m where m.booking_id = b.id) then return 0; end if;
  if b.payment_status::text = 'pending' then return 0; end if;
  if b.payment_status::text = 'paid' and v_p = 0 and not v_agency then
    perform fin._deny('crm_guard_fin_legacy_no_price', 'Bu eski kayıt fiyatsız ''ödendi''; önce kaptan ya da ortak fiyatı girsin.');
  end if;

  -- legacy_deposit: durum deposit, ya da paid + kapora > 0
  if b.payment_status::text = 'deposit' or v_dep > 0 then
    r := fin._row_bc(b, v_dep);
    r.kind := 'legacy_deposit'; r.cash_effect := true;
    v_m := fin._map_method(b.deposit_method);
    r.method := v_m;
    if b.deposit_method is not null and b.deposit_method not in ('cash','transfer','card','other','we_collected_cash') then
      r.holder_note := 'eski yöntem: ' || left(b.deposit_method, 64);
    end if;
    r.holder_profile_id := b.deposit_collector_id;
    r.business_date := coalesce(b.deposit_date, b.payment_date, v_fallback);
    r.created_at := now() - interval '2 microseconds';
    r.created_by := p_actor;
    r.client_key := public.uuid_generate_v5(fin._ns(), 'legacy_deposit:' || b.id::text);
    n := n + fin._insert_derived(r);
  end if;

  if b.payment_status::text = 'paid' then
    r := fin._row_bc(b, greatest(v_p - v_dep, 0));
    r.business_date := coalesce(b.payment_date, b.deposit_date, v_fallback);
    r.created_at := now() - interval '1 microsecond';
    r.created_by := p_actor;
    if v_agency then
      r.kind := 'agency'; r.method := 'agency'; r.cash_effect := false; r.holder_profile_id := null;
      r.reason := nullif(btrim(coalesce(b.collection_skip_note, '')), '');
      r.derived := true;
      r.client_key := public.uuid_generate_v5(fin._ns(), 'agency:' || b.id::text);
    else
      r.kind := 'legacy_paid'; r.cash_effect := true;
      v_m := coalesce(b.remaining_method, b.payment_method);
      r.method := fin._map_method(v_m);
      if v_m is not null and v_m not in ('cash','transfer','card','other','we_collected_cash') then
        r.holder_note := 'eski yöntem: ' || left(v_m, 64);
      end if;
      r.holder_profile_id := case when v_dep > 0 then coalesce(b.remaining_collector, b.payment_collector_id) else b.payment_collector_id end;
      r.client_key := public.uuid_generate_v5(fin._ns(), 'legacy_paid:' || b.id::text);
    end if;
    n := n + fin._insert_derived(r);
  end if;
  return n;
end $$;

-- client_key tekrarı: aynı içerik → satır; farklı → 42501 crm_guard_fin_client_key. Satır yoksa null.
create or replace function fin._replay(p_key uuid, p_booking uuid, p_kind text, p_amount bigint, p_currency text, p_uid uuid,
                                       p_reverses uuid default null) returns fin.movement
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v fin.movement;
begin
  select m.* into v from fin.movement m where m.client_key = p_key;
  if not found then return null; end if;
  if v.booking_id is not distinct from p_booking and v.kind = p_kind and v.created_by = p_uid
     and (p_amount is null or v.amount_minor = p_amount) and (p_currency is null or v.currency = p_currency)
     and (p_reverses is null or v.reverses_id = p_reverses) then
    return v;
  end if;
  perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  return null;
end $$;

create or replace function fin._s(p_booking uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((fin.expected_summary(p_booking) ->> 'S')::bigint, 0)
$$;

create or replace function fin._check_drift(p_booking uuid) returns void
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from fin.drift(p_booking)) then
    perform fin._deny('crm_guard_fin_reconcile', 'Bu rezervasyonun ödeme alanları kayıttan farklı; yönetici bağlamalı.');
  end if;
end $$;

create or replace function fin._amount_minor(p text, p_field text) returns bigint
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v numeric;
begin
  begin v := p::numeric; exception when others then v := null; end;
  if v is null or v <= 0 or v * 100 <> trunc(v * 100) or v >= 100000000 then
    perform fin._fail('bad_' || p_field);
  end if;
  return (v * 100)::bigint;
end $$;

create or replace function fin._result(v fin.movement, p_booking uuid, p_extra jsonb default '{}') returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('ok', true, 'movement', to_jsonb(v), 'summary', fin.expected_summary(p_booking)) || coalesce(p_extra, '{}')
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Yazma fonksiyonları
-- ─────────────────────────────────────────────────────────────────────────────
-- fin.collect (PARCA-1 §3.2.1). Girdi: booking_id, amount (ondalık dize), currency, method, holder_id?,
-- business_date?, client_key, price? (ondalık dize), overpay_class?, dup_ok?
create or replace function fin.collect(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_bid uuid := (p ->> 'booking_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_amt bigint := fin._amount_minor(p ->> 'amount', 'amount');
  v_cur text; v_method text := p ->> 'method';
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
  v_date date; v_today date := fin._today();
  v_price bigint; v_class text := nullif(p ->> 'overpay_class', '');
  v_dup boolean := coalesce((p ->> 'dup_ok')::boolean, false);
  b public.bookings;
  v_rate numeric; v_bc bigint; v_try bigint;
  v_p bigint; v_s bigint; v_over bigint := 0; v_newp numeric;
  v_mig int := 0;
  r fin.movement; v fin.movement; d fin.movement;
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
  -- 1: aynı client_key
  v := fin._replay(v_key, b.id, 'collection', v_amt, v_cur, v_uid);
  if v.id is not null then
    return fin._result(v, b.id, jsonb_build_object('replay', true, 'migrated', 0));
  end if;

  -- 3: eski akışın değiştirdiği hareketli rezervasyon
  perform fin._check_drift(b.id);

  -- 4: tarih
  v_date := coalesce(nullif(p ->> 'business_date', '')::date, v_today);
  if v_date > v_today then perform fin._deny('crm_guard_fin_date', 'İleri tarihli tahsilat girilemez.'); end if;
  if not v_admin and v_date < v_today - 7 then
    perform fin._deny('crm_guard_fin_date', 'En çok 7 gün geriye tarihli tahsilat girilebilir.');
  end if;

  -- 5: tahsil eden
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

  -- 6: para birimi ve çevirme (tek yer: convert_minor)
  if v_cur not in (b.currency, 'TRY') then perform fin._fail('bad_currency'); end if;
  v_rate := case when b.currency = 'TRY' then 1 else b.exchange_rate end;
  if v_rate is null or v_rate <= 0 then perform fin._fail('bad_rate'); end if;
  if v_cur = b.currency then
    v_bc := v_amt;
    v_try := case when v_cur = 'TRY' then v_amt else fin.convert_minor(v_amt, v_rate, false) end;
  else
    v_try := v_amt;
    v_bc := fin.convert_minor(v_amt, v_rate, true);
  end if;

  -- 7: S1 ilk fiyat (yönetici, ortak, kaptan; tayfa değil)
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

  -- 8: tembel taşıma (fiyattan sonra)
  v_mig := fin._migrate_legacy(b, v_uid);

  -- 9: fiyatın üstünde tutar
  v_p := round(b.total_price * 100)::bigint;
  v_s := fin._s(b.id);
  if v_p > 0 and v_bc > v_p - v_s then
    if not v_admin and v_role = 'crew' then
      perform fin._deny('crm_guard_fin_overpay_crew', 'Fiyatın üstünde tutar giremezsin; kaptana ya da ortağa bildir.');
    end if;
    if v_class is null then
      perform fin._fail('overpay_class_required', jsonb_build_object('remaining', greatest(v_p - v_s, 0), 'P', v_p, 'S', v_s, 'amount_bc', v_bc));
    end if;
    if v_class not in ('price_update','tip','extra','to_refund') then perform fin._fail('bad_overpay_class'); end if;
    v_over := v_bc - greatest(v_p - v_s, 0);
    if v_class = 'price_update' then
      v_newp := (v_s + v_bc)::numeric / 100;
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

  -- 10: 10 dakika içinde aynı tutar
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

  -- 11: yaz + özet (bugünkü RPC gibi "takibe al" işareti temizlenir)
  update public.bookings bk set collection_skipped_at = null, collection_skipped_by = null,
         collection_skip_reason = null, collection_skip_note = null
   where bk.id = b.id and bk.collection_skip_reason is not null;
  select * into b from public.bookings bk where bk.id = v_bid;
  r := fin._row_bc(b, v_bc);
  r.kind := 'collection'; r.amount_minor := v_amt; r.currency := v_cur; r.amount_try_minor := v_try; r.amount_bc_minor := v_bc;
  r.rate := v_rate;
  r.method := v_method; r.cash_effect := true; r.holder_profile_id := v_holder;
  r.overpay_class := v_class; r.overpay_minor := v_over;
  r.business_date := v_date; r.created_by := v_uid; r.client_key := v_key; r.derived := false;
  v := fin._insert(r);
  perform fin.apply_booking_summary(b.id);
  return fin._result(v, b.id, jsonb_build_object('migrated', v_mig));
end $$;

-- fin.reverse: {movement_id, reason, client_key}. Yönetici ve teknenin ortağı. Aslının birebir negatif kopyası.
create or replace function fin.reverse(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_mid uuid := (p ->> 'movement_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  o fin.movement; v fin.movement; r fin.movement;
  b public.bookings;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_mid is null or v_key is null then perform fin._fail('bad_request'); end if;
  if v_reason is null then perform fin._fail('bad_reason'); end if;
  select m.* into o from fin.movement m where m.id = v_mid;
  if not found or o.booking_id is null then raise exception 'not_found' using errcode = 'P0002'; end if;
  b := fin._lock_booking(o.booking_id, false);
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role = 'partner') then
    perform fin._deny('crm_guard_fin_role', 'Ters kaydı yalnız yönetici ya da teknenin ortağı yapabilir.');
  end if;
  v := fin._replay(v_key, b.id, 'reversal', null, null, v_uid, v_mid);
  if v.id is not null then return fin._result(v, b.id, jsonb_build_object('replay', true)); end if;
  if o.kind = 'reversal' then perform fin._fail('reverse_instead'); end if;
  if exists (select 1 from fin.movement x where x.reverses_id = o.id) then perform fin._fail('already_reversed'); end if;
  perform fin._check_drift(b.id);
  r := o;
  r.id := null; r.kind := 'reversal'; r.reverses_id := o.id; r.reason := v_reason;
  r.amount_minor := -o.amount_minor; r.amount_try_minor := -o.amount_try_minor; r.amount_bc_minor := -o.amount_bc_minor;
  r.overpay_class := null; r.overpay_minor := 0; r.holder_note := null;
  r.business_date := fin._today(); r.created_at := null; r.created_by := v_uid; r.client_key := v_key; r.derived := false;
  v := fin._insert(r);
  perform fin.apply_booking_summary(b.id);
  return fin._result(v, b.id);
end $$;

-- fin.mark_agency: {booking_id, note?, client_key}. Nakit olmayan "acente" satırı, tutar max(0, P − S).
create or replace function fin.mark_agency(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_bid uuid := (p ->> 'booking_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  b public.bookings; v fin.movement; r fin.movement; v_mig int; e jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_bid is null or v_key is null then perform fin._fail('bad_request'); end if;
  b := fin._lock_booking(v_bid, true);
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role in ('partner','captain','crew')) then
    perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde yetkin yok.');
  end if;
  v := fin._replay(v_key, b.id, 'agency', null, null, v_uid);
  if v.id is not null then return fin._result(v, b.id, jsonb_build_object('replay', true)); end if;
  perform fin._check_drift(b.id);
  if b.payment_status::text = 'paid' and not exists (select 1 from fin.movement m where m.booking_id = b.id) then
    perform fin._fail('already_paid');
  end if;
  v_mig := fin._migrate_legacy(b, v_uid);
  e := fin.expected_summary(b.id);
  if e is not null and e ->> 'payment_status' = 'paid' then perform fin._fail('already_paid'); end if;
  r := fin._row_bc(b, greatest(round(b.total_price * 100)::bigint - fin._s(b.id), 0));
  r.kind := 'agency'; r.method := 'agency'; r.cash_effect := false; r.holder_profile_id := null; r.reason := v_note;
  r.business_date := fin._today(); r.created_by := v_uid; r.client_key := v_key; r.derived := false;
  v := fin._insert(r);
  perform fin.apply_booking_summary(b.id);
  return fin._result(v, b.id, jsonb_build_object('migrated', v_mig));
end $$;

-- fin.close_remaining: {booking_id, reason, client_key}. Yönetici ve teknenin ortağı. "discount" satırı tutar P − S.
create or replace function fin.close_remaining(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_bid uuid := (p ->> 'booking_id')::uuid;
  v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  b public.bookings; v fin.movement; r fin.movement; v_mig int; v_p bigint; v_s bigint;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_bid is null or v_key is null then perform fin._fail('bad_request'); end if;
  if v_reason is null then perform fin._fail('bad_reason'); end if;
  b := fin._lock_booking(v_bid, true);
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role = 'partner') then
    perform fin._deny('crm_guard_fin_role', 'Kalanı yalnız yönetici ya da teknenin ortağı kapatabilir.');
  end if;
  v := fin._replay(v_key, b.id, 'discount', null, null, v_uid);
  if v.id is not null then return fin._result(v, b.id, jsonb_build_object('replay', true)); end if;
  perform fin._check_drift(b.id);
  v_mig := fin._migrate_legacy(b, v_uid);
  v_p := round(b.total_price * 100)::bigint;
  v_s := fin._s(b.id);
  if v_p <= 0 or v_p - v_s <= 0 then perform fin._fail('nothing_to_close'); end if;
  r := fin._row_bc(b, v_p - v_s);
  r.kind := 'discount'; r.method := null; r.cash_effect := false; r.reason := v_reason; r.holder_profile_id := null;
  r.business_date := fin._today(); r.created_by := v_uid; r.client_key := v_key; r.derived := false;
  v := fin._insert(r);
  perform fin.apply_booking_summary(b.id);
  return fin._result(v, b.id, jsonb_build_object('migrated', v_mig));
end $$;

-- fin.adopt: {booking_id, reason}. Yalnız yönetici. Bayrak kapalıyken eski akışın yazdığı farkı legacy_adjust
-- (sütunlar acente diyorsa agency) satırıyla kapatır, özeti yeniden yazar; sonrasında drift boş olmalı.
create or replace function fin.adopt(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean;
  v_bid uuid := (p ->> 'booking_id')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  b public.bookings; r fin.movement; v fin.movement;
  v_p bigint; v_s bigint; v_amt bigint;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if v_bid is null then perform fin._fail('bad_request'); end if;
  if v_reason is null then perform fin._fail('bad_reason'); end if;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Bağlamayı yalnız yönetici yapabilir.'); end if;
  b := fin._lock_booking(v_bid, false);
  if not exists (select 1 from fin.drift(b.id)) then perform fin._fail('no_drift'); end if;
  v_p := round(b.total_price * 100)::bigint;
  v_s := fin._s(b.id);
  if b.payment_status::text = 'pending' then perform fin._fail('reverse_instead'); end if;
  if b.payment_status::text = 'deposit' then
    v_amt := round(coalesce(b.deposit_amount, 0) * 100)::bigint - v_s;
    r := fin._row_bc(b, v_amt);
    r.kind := 'legacy_adjust'; r.cash_effect := true;
    r.method := fin._map_method(b.deposit_method); r.holder_profile_id := b.deposit_collector_id;
    r.business_date := coalesce(b.deposit_date, fin._today());
  elsif b.payment_method = 'agency_collected' then
    v_amt := greatest(v_p - v_s, 0);
    r := fin._row_bc(b, v_amt);
    r.kind := 'agency'; r.method := 'agency'; r.cash_effect := false; r.holder_profile_id := null;
    r.business_date := coalesce(b.payment_date, fin._today());
  else
    v_amt := greatest(v_p - v_s, 0);
    r := fin._row_bc(b, v_amt);
    r.kind := 'legacy_adjust'; r.cash_effect := true;
    r.method := fin._map_method(coalesce(b.remaining_method, b.payment_method));
    r.holder_profile_id := coalesce(b.remaining_collector, b.payment_collector_id);
    r.business_date := coalesce(b.payment_date, fin._today());
  end if;
  r.reason := v_reason; r.created_by := v_uid; r.client_key := gen_random_uuid(); r.derived := true;
  v := fin._insert(r);
  perform fin.apply_booking_summary(b.id);
  if exists (select 1 from fin.drift(b.id)) then
    raise exception 'adopt: fark kapanmadı' using errcode = 'P0001';
  end if;
  return jsonb_build_object('ok', true, 'movements', jsonb_build_array(to_jsonb(v)), 'summary', fin.expected_summary(b.id));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Okuma fonksiyonları
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._row_json(m fin.movement) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(m) || jsonb_build_object('reversed_by', (select r.id from fin.movement r where r.reverses_id = m.id))
$$;

-- fin.ledger: rezervasyonun hareketleri + beklenen özet + drift. Yönetici ya da teknede herhangi bir rol.
create or replace function fin.ledger(p_booking uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; b public.bookings;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  select * into b from public.bookings bk where bk.id = p_booking;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if not (v_admin or public.app_boat_role(b.boat_id) is not null) then
    perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde yetkin yok.');
  end if;
  return jsonb_build_object(
    'booking_id', b.id,
    'booking', jsonb_build_object('total_price', b.total_price, 'currency', b.currency, 'exchange_rate', b.exchange_rate,
                                  'payment_status', b.payment_status, 'deposit_amount', coalesce(b.deposit_amount, 0),
                                  'boat_id', b.boat_id, 'status', b.status, 'approval_status', b.approval_status),
    'rows', coalesce((select jsonb_agg(fin._row_json(m) order by m.business_date, m.created_at, m.id)
                        from fin.movement m where m.booking_id = b.id), '[]'::jsonb),
    'summary', fin.expected_summary(b.id),
    'drift', coalesce((select to_jsonb(d.cols) from fin.drift(b.id) d), '[]'::jsonb));
end $$;

-- fin.movements: {from, to, boat_id?, holder_id?, kind?, cursor?, limit?}. Yönetici tümü; ortak/muhasebeci kendi tekneleri.
create or replace function fin.movements(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[];
  v_from date := coalesce(nullif(p ->> 'from', '')::date, date_trunc('month', fin._today())::date);
  v_to date := coalesce(nullif(p ->> 'to', '')::date, fin._today());
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid;
  v_kind text := nullif(p ->> 'kind', '');
  v_limit int := least(greatest(coalesce(nullif(p ->> 'limit', '')::int, 200), 1), 500);
  v_cursor text := nullif(p ->> 'cursor', '');
  c_d date; c_t timestamptz; c_i uuid;
  v_rows jsonb; v_n int; v_next text; v_tot jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then
    v_boats := public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]);
    if cardinality(v_boats) = 0 then
      perform fin._deny('crm_guard_fin_role', 'Hareketler sayfası yalnız yönetici, ortak ve muhasebeci içindir.');
    end if;
    if v_boat is not null and not (v_boat = any(v_boats)) then
      perform fin._deny('crm_guard_fin_role', 'Bu teknenin hareketlerini göremezsin.');
    end if;
  end if;
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  if v_cursor is not null then
    c_d := split_part(v_cursor, '|', 1)::date; c_t := split_part(v_cursor, '|', 2)::timestamptz; c_i := split_part(v_cursor, '|', 3)::uuid;
  end if;

  with scope as materialized (
    select m.*, coalesce(m.boat_id, bk.boat_id) as eff_boat, bk.date as booking_date, bk.guest_name, bk.currency as booking_currency
      from fin.movement m left join public.bookings bk on bk.id = m.booking_id
     where m.business_date between v_from and v_to
       and (v_boats is null or coalesce(m.boat_id, bk.boat_id) = any(v_boats))
       and (v_boat is null or coalesce(m.boat_id, bk.boat_id) = v_boat)
       and (v_holder is null or m.holder_profile_id = v_holder)
       and (v_kind is null or m.kind = v_kind)
  ), pg as (
    select s.*, row_number() over (order by s.business_date desc, s.created_at desc, s.id desc) as rn
      from scope s
     where v_cursor is null or (s.business_date, s.created_at, s.id) < (c_d, c_t, c_i)
     order by s.business_date desc, s.created_at desc, s.id desc
     limit v_limit + 1
  ), live as (
    select s.* from scope s
     where s.kind <> 'reversal' and not exists (select 1 from fin.movement r where r.reverses_id = s.id)
  )
  select
    coalesce((select jsonb_agg(fin._row_json(m) || jsonb_build_object(
               'boat_id', pg.eff_boat, 'boat_name', bo.name, 'booking_date', pg.booking_date,
               'guest_name', pg.guest_name, 'booking_currency', pg.booking_currency,
               'holder_name', hp.full_name, 'created_by_name', cp.full_name)
               order by pg.rn)
                from pg join fin.movement m on m.id = pg.id left join public.boats bo on bo.id = pg.eff_boat
                left join public.profiles hp on hp.id = m.holder_profile_id
                left join public.profiles cp on cp.id = m.created_by
               where pg.rn <= v_limit), '[]'::jsonb),
    (select count(*) from pg),
    (select pg.business_date::text || '|' || to_char(pg.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || pg.id::text
       from pg where pg.rn = v_limit),
    jsonb_build_object(
      'by_kind', coalesce((select jsonb_agg(jsonb_build_object('kind', t.kind, 'currency', t.currency, 'count', t.n,
                                     'amount_minor', t.a, 'amount_try_minor', t.t) order by t.kind, t.currency)
                            from (select s.kind, s.currency, count(*) n, sum(s.amount_minor) a, sum(s.amount_try_minor) t
                                    from scope s group by 1, 2) t), '[]'::jsonb),
      'overpay', coalesce((select jsonb_agg(jsonb_build_object('class', t.c, 'currency', t.cur, 'count', t.n, 'amount_minor', t.a)
                                     order by t.c, t.cur)
                            from (select l.overpay_class c, coalesce(l.booking_currency, l.currency) cur, count(*) n, sum(l.overpay_minor) a
                                    from live l where l.overpay_class is not null group by 1, 2) t), '[]'::jsonb),
      'discount', coalesce((select jsonb_agg(jsonb_build_object('currency', t.cur, 'count', t.n, 'amount_minor', t.a) order by t.cur)
                            from (select l.currency cur, count(*) n, sum(l.amount_minor) a
                                    from live l where l.kind = 'discount' group by 1) t), '[]'::jsonb))
    into v_rows, v_n, v_next, v_tot;
  if v_n <= v_limit then v_next := null; end if;
  return jsonb_build_object('rows', v_rows, 'totals', v_tot, 'next_cursor', v_next, 'from', v_from, 'to', v_to);
end $$;

-- fin.reconcile: yalnız yönetici. (1) drift; (2) hareketsiz ama hareket kaydı başladıktan sonra ödeme sütunu değişmiş
-- rezervasyonlar (audit.change okuma yetkisi gerekir; uygulama rolünde yoksa null, tam hali ops/fin-reconcile.sql);
-- (3) 3+ farklı tahsil edenli rezervasyonlar; (4) sınıflandırılmış fazla tahsilat ve indirim toplamları.
create or replace function fin.reconcile() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_untracked jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Mutabakat yalnız yönetici içindir.'); end if;
  if has_table_privilege('audit.change', 'select') then
    execute $q$
      select coalesce(jsonb_agg(distinct c.row_key), '[]'::jsonb)
        from audit.change c
       where c.table_schema = 'public' and c.table_name = 'bookings' and c.op in ('U', 'I')
         and c.changed_cols && fin._ledger_cols()
         and c.tx_time > (select min(m.created_at) from fin.movement m)
         and not exists (select 1 from fin.movement m where m.booking_id::text = c.row_key)$q$ into v_untracked;
  end if;
  return jsonb_build_object(
    'drift', coalesce((select jsonb_agg(jsonb_build_object('booking_id', d.booking_id, 'cols', d.cols)) from fin.drift() d), '[]'::jsonb),
    'untracked_changes', v_untracked,
    'three_plus', coalesce((
      select jsonb_agg(jsonb_build_object('booking_id', t.booking_id, 'holders', t.n))
        from (select m.booking_id, count(distinct m.holder_profile_id) n
                from fin.movement m
               where m.kind = any(fin._counted_kinds()) and fin._is_slot(m)
                 and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
               group by 1 having count(distinct m.holder_profile_id) >= 3) t), '[]'::jsonb),
    'overpay_totals', coalesce((
      select jsonb_agg(jsonb_build_object('class', t.c, 'currency', t.cur, 'count', t.n, 'amount_minor', t.a) order by t.c, t.cur)
        from (select m.overpay_class c, coalesce(bk.currency, m.currency) cur, count(*) n, sum(m.overpay_minor) a
                from fin.movement m left join public.bookings bk on bk.id = m.booking_id
               where m.overpay_class is not null and m.kind <> 'reversal'
                 and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
               group by 1, 2) t), '[]'::jsonb),
    'discount_totals', coalesce((
      select jsonb_agg(jsonb_build_object('currency', t.cur, 'count', t.n, 'amount_minor', t.a) order by t.cur)
        from (select m.currency cur, count(*) n, sum(m.amount_minor) a
                from fin.movement m
               where m.kind = 'discount' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
               group by 1) t), '[]'::jsonb));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Bekçi (PARCA-1 §3.2.2)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin.movement_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o fin.movement; v_boat uuid;
begin
  if tg_op in ('UPDATE', 'DELETE') then
    if session_user <> 'postgres' then
      raise exception 'Para hareketi değiştirilemez ve silinemez; ters kayıtla düzeltin.'
        using errcode = '42501', constraint = 'crm_guard_fin_immutable';
    end if;
    return coalesce(new, old);
  end if;
  if session_user = 'postgres' then return new; end if;
  if coalesce(current_setting('cy.fin_api', true), '') <> '1' then
    raise exception 'Para hareketi yalnız finans uçlarından yazılır.'
      using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  -- Rol kuralı ikinci kez (spec §4.8): yazan istek kimliği, aktif ve teknede rolü var (ya da yönetici).
  if new.created_by is distinct from public.app_active_uid() then
    raise exception 'Hareketi yazan oturumdaki kullanıcı olmalı.' using errcode = '42501', constraint = 'crm_guard_fin_auth';
  end if;
  select coalesce(new.boat_id, bk.boat_id) into v_boat from public.bookings bk where bk.id = new.booking_id;
  v_boat := coalesce(v_boat, new.boat_id);
  if not (public.app_is_admin() or public.app_boat_role(v_boat) is not null) then
    raise exception 'Bu teknede yetkin yok.' using errcode = '42501', constraint = 'crm_guard_fin_role';
  end if;
  if new.kind = 'reversal' then
    select m.* into o from fin.movement m where m.id = new.reverses_id for update;
    if not found or o.kind = 'reversal'
       or new.amount_minor is distinct from -o.amount_minor
       or new.amount_try_minor is distinct from -o.amount_try_minor
       or new.amount_bc_minor is distinct from -o.amount_bc_minor
       or (new.currency, new.rate, new.rate_source, new.booking_id, new.boat_id, new.holder_profile_id, new.method,
           new.cash_effect, new.account_id)
          is distinct from
          (o.currency, o.rate, o.rate_source, o.booking_id, o.boat_id, o.holder_profile_id, o.method, o.cash_effect, o.account_id) then
      raise exception 'Ters kayıt aslının birebir tersi olmalı; ters kaydın tersi alınmaz.'
        using errcode = '42501', constraint = 'crm_guard_fin_reversal';
    end if;
  end if;
  return new;
end $$;

-- Yetkiler: fonksiyonlar yalnız sahibine (constantine_user) açık.
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Denetim ve koruma (postgres olarak)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable)
values ('fin', 'movement', '{id}', 'IUD', false)
on conflict (table_schema, table_name) do update set undoable = false, enabled = true
  where audit.tracked_table.undoable is distinct from false or audit.tracked_table.enabled is distinct from true;
drop trigger if exists fin_movement_guard on fin.movement;
create trigger fin_movement_guard before insert or update or delete on fin.movement
  for each row execute function fin.movement_guard();
drop trigger if exists zz_audit_change on fin.movement;
create trigger zz_audit_change after insert or update or delete on fin.movement
  for each row execute function audit.log_change();
drop trigger if exists zz_audit_truncate on fin.movement;
create trigger zz_audit_truncate before truncate on fin.movement
  for each statement execute function audit.forbid_truncate();

do $$
declare f text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  perform audit._guard_put('table', 'fin', 'movement', '0029');
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_guard', '0029');
  perform audit._guard_put('trigger', 'fin', 'movement.zz_audit_change', '0029');
  perform audit._guard_put('trigger', 'fin', 'movement.zz_audit_truncate', '0029');
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and p.proname not in ('bookings_ledger_guard', 'bookings_ledger_resync') order by 1 loop
    perform audit._guard_put('function', 'fin', f, '0029');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0029: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
