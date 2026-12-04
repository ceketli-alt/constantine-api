-- 0038 — Finans F7 tabanı: kasa (hesaplar, bakiye, teslim, sayım, düzeltme, transfer, bozdurma, gider ödemesi) (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 6 §2, §10 (F7); PARCA-F7-UYGULAMA.md §3.1, §4.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027 (audit.undo_apply), F1 tabanı 0029
--   (fin.movement, fin.collect), F5 tabanı 0036 (fin.currency, fin.convert_minor 5'li, fin.fx_pick; spec §2.2: F7 → F5).
--   F4'e (0034) bağlı DEĞİL: kuruluysa 'refund' satırları da kasaya girer (0039 damgası), değilse o tür yoktur.
--
-- NE YAPAR (davranış DEĞİŞMEZ: public tablolarına tetikleyici bağlamaz; F1/F4/F5 fonksiyon gövdelerine dokunmaz)
--   1  Tablolar: fin.account (tekne / Merkez / kişi emaneti / kişi avansı × para birimi × nakit|banka), fin.count (iki taraflı
--      sayım), fin.adjust_request (düzeltme talebi; fark talep anındaki bakiyeye göre, birikmez), fin.handover (emanetten tekne
--      kasasına iki taraflı teslim), fin.merkez_allocation (Merkez giderinin teknelere elle dağıtımı; F8 okur),
--      fin.expense_source (bekleyen giderin planlanan ödeme kaynağı; ödemenin kendisi hareket).
--   2  Tohum: her aktif ve acente olmayan tekne × aktif para birimi × {Nakit, Banka} + Merkez × aktif para birimi × {Nakit,
--      Banka} (varsayılan). Açılış sayımı YOK ("1 Aralık milat": her kasa 2026-12-01'de 0).
--   3  fin.movement: expense_id (FK, on delete restrict), negative_ok, account_id FK'si, milat kısıtı (hesaplı satır iş günü
--      >= 2026-12-01), beş yeni tür (transfer, exchange, handover, adjust, expense_payment; F4/F5 ortak tür listesi sözleşmesi,
--      ayrı adlı kural movement_kind_rules_kasa), movement_scope Merkez satırına (teknesiz, rezervasyonsuz, hesaplı) açılır.
--   4  fin.balance görünümü: hesap başına bakiye = hesaba yazılmış, nakit etkili, iş günü >= milat satırların kasa tutarı.
--   5  Uç fonksiyonları (fin.kasa_*, fin.expense_*, fin.merkez_*) ve iç yardımcılar (fin._kasa_*, fin._expense_pay/_unpay).
--   6  Bekçiler: fin.kasa_table_guard (6 tablo), fin.movement_kasa_guard (fin.movement BEFORE INSERT; kasa satırını yalnız
--      kasa fonksiyonları yazar). Denetim: 6 tablo audit.tracked_table'a (account / count / adjust_request / handover
--      undoable = false; merkez_allocation / expense_source true), korunan nesneler ADLA (added_by '0038').
-- Hata: bekçi 42501 + constraint crm_guard_fin_* (kasa_direct, immutable, role, negative, self_confirm, merkez, client_key);
--   iş kuralı P0001 + message = kod (API mapFinDbError): would_go_negative{balance_minor, shortfall_minor, currency},
--   escrow_not_spendable, escrow_insufficient{currency, balance_minor}, currency_mismatch, account_inactive, account_not_empty,
--   bad_account, same_account, route_not_allowed, handover_pending, count_pending, adjust_pending, not_pending, already_approved,
--   allocation_exceeds, not_merkez, before_milat, nothing_to_reverse, bad_lines, bad_date, rate_unavailable, reverse_instead,
--   already_reversed, nothing_to_change, bad_request{field}.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0038_fin_kasa.sql
-- Geri alma: 0038_fin_kasa.down.sql (önce 0039 down; kasa hareketi varsa DURUR; tohum dışı satır varsa fin_drop_ok=1 ister).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0038: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0038: sahip katmanı (0027) yok';
  end if;
  if to_regclass('fin.movement') is null or to_regprocedure('fin.collect(jsonb)') is null then
    raise exception '0038: önce 0029 (F1 tabanı)';
  end if;
  if to_regclass('fin.currency') is null
     or to_regprocedure('fin.convert_minor(bigint,numeric,boolean,integer,integer)') is null
     or to_regprocedure('fin.fx_pick(date,text,text,text,numeric)') is null then
    raise exception '0038: önce 0036 (F5 döviz tabanı; spec §2.2 F7 → F5)';
  end if;
  if to_regprocedure('public.app_is_owner()') is null or to_regprocedure('public.app_owner_id()') is null then
    raise exception '0038: sahip kimliği (0024 app_is_owner / app_owner_id) yok';
  end if;
  if to_regprocedure('public.uuid_generate_v5(uuid,text)') is null then
    raise exception '0038: uuid-ossp (public.uuid_generate_v5) yok';
  end if;
end $$;

set local role constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1 Tablolar
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists fin.account (
  id uuid primary key default gen_random_uuid(),
  owner_kind text not null check (owner_kind in ('boat','merkez','escrow','advance')),
  boat_id uuid references public.boats(id),
  holder_profile_id uuid references public.profiles(id),
  currency text not null references fin.currency(code),
  kind text not null check (kind in ('cash','bank')),
  label text not null check (char_length(label) between 1 and 60),
  is_default boolean not null default false,          -- Merkez'de para birimi × tür başına varsayılan
  active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by uuid,                                     -- tohum ve tembel açılışta null
  constraint account_shape check (
       (owner_kind = 'boat'   and boat_id is not null and holder_profile_id is null)
    or (owner_kind = 'merkez' and boat_id is null     and holder_profile_id is null)
    or (owner_kind in ('escrow','advance') and boat_id is not null and holder_profile_id is not null and kind = 'cash'))
);
create unique index if not exists account_boat_uq   on fin.account (boat_id, currency, kind) where owner_kind = 'boat';
create unique index if not exists account_person_uq on fin.account (holder_profile_id, boat_id, currency, owner_kind) where owner_kind in ('escrow','advance');
create unique index if not exists account_merkez_label_uq on fin.account (currency, kind, lower(label)) where owner_kind = 'merkez';
create unique index if not exists account_merkez_default_uq on fin.account (currency, kind) where owner_kind = 'merkez' and is_default;

create table if not exists fin.count (                 -- iki taraflı sayım; kapsam = kasa grubu (S-7)
  id uuid primary key default gen_random_uuid(),
  owner_kind text not null check (owner_kind in ('boat','merkez','escrow','advance')),
  boat_id uuid references public.boats(id),
  holder_profile_id uuid references public.profiles(id),
  kind text not null check (kind in ('cash','bank')),
  lines jsonb not null,           -- {"TRY":{"account_id":uuid,"expected":bigint,"counted":bigint}, ...}; expected = açılış anındaki bakiye
  counted_at timestamptz not null default now(),
  counted_by uuid not null references public.profiles(id),
  confirmed_by uuid references public.profiles(id),
  confirmed_at timestamptz,
  status text not null default 'pending' check (status in ('pending','confirmed','rejected','withdrawn')),
  note text check (note is null or char_length(note) <= 500),
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  adjust_ids uuid[] not null default '{}',              -- onayda açılan düzeltme talepleri
  client_key uuid not null unique,
  constraint count_confirm check ((status = 'confirmed') = (confirmed_by is not null and confirmed_at is not null)),
  constraint count_two_people check (confirmed_by is null or confirmed_by <> counted_by)
);
create unique index if not exists count_one_pending on fin.count
  (owner_kind, coalesce(boat_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(holder_profile_id, '00000000-0000-0000-0000-000000000000'::uuid), kind) where status = 'pending';

create table if not exists fin.adjust_request (         -- A1/A2: fark talep anındaki bakiyeye göre, onayda AYNEN yazılır
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references fin.account(id),
  target_minor bigint not null,
  base_balance_minor bigint not null,
  delta_minor bigint not null check (delta_minor <> 0),
  source text not null check (source in ('count','manual')),
  count_id uuid references fin.count(id),
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  late_entries integer not null default 0,
  requested_by uuid not null references public.profiles(id),
  requested_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending','approved','rejected','withdrawn','superseded')),
  decided_by uuid references public.profiles(id),
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  movement_id uuid,
  client_key uuid not null unique,
  constraint adjust_delta check (delta_minor = target_minor - base_balance_minor),
  constraint adjust_count check ((source = 'count') = (count_id is not null))
);
create unique index if not exists adjust_one_pending on fin.adjust_request (account_id) where status = 'pending';

create table if not exists fin.handover (               -- emanetten tekne kasasına iki taraflı teslim (S-9)
  id uuid primary key default gen_random_uuid(),        -- yazılan bacakların pair_id'si = bu id
  boat_id uuid not null references public.boats(id),
  holder_profile_id uuid not null references public.profiles(id),
  source_kind text not null check (source_kind in ('escrow','advance')),
  lines jsonb not null,                                -- [{"currency":"TRY","amount_minor":500000}, ...]
  requested_by uuid not null references public.profiles(id),
  requested_side text not null check (requested_side in ('giver','receiver')),
  requested_at timestamptz not null default now(),
  confirmed_by uuid references public.profiles(id),
  confirmed_at timestamptz,
  status text not null default 'pending' check (status in ('pending','confirmed','rejected','withdrawn','reversed')),
  note text check (note is null or char_length(note) <= 500),
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  client_key uuid not null unique,
  constraint handover_two_people check (confirmed_by is null or confirmed_by <> requested_by)
);
create unique index if not exists handover_one_pending on fin.handover (holder_profile_id, boat_id, source_kind) where status = 'pending';

create table if not exists fin.merkez_allocation (      -- S8 elle dağıtım (F7'de yalnız kayıt; F8 hesaplaşmada okur)
  expense_id uuid not null references public.expenses(id) on delete cascade,
  boat_id uuid not null references public.boats(id),
  amount_minor bigint not null check (amount_minor > 0),   -- gider para biriminde
  set_by uuid not null,
  set_at timestamptz not null default now(),
  primary key (expense_id, boat_id)
);

create table if not exists fin.expense_source (          -- bekleyen giderin PLANLANAN ödeme kaynağı (S-8)
  expense_id uuid primary key references public.expenses(id) on delete cascade,
  account_id uuid references fin.account(id),           -- null = "henüz ödenmedi / onayda seçilir"
  set_by uuid not null,
  set_at timestamptz not null default now()
);
revoke all on fin.account, fin.count, fin.adjust_request, fin.handover, fin.merkez_allocation, fin.expense_source from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2 fin.movement genişletme (hepsi boş bırakılabilir: F1'in `insert ... values (r.*)` kalıbı açıkça NULL geçer)
-- ─────────────────────────────────────────────────────────────────────────────
alter table fin.movement
  add column if not exists expense_id uuid references public.expenses(id) on delete restrict,
  add column if not exists negative_ok boolean;
alter table fin.movement drop constraint if exists movement_expense;
alter table fin.movement add constraint movement_expense check (expense_id is null or kind in ('expense_payment','reversal'));
do $$ begin
  if not exists (select 1 from pg_constraint c where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_account_fk') then
    alter table fin.movement add constraint movement_account_fk foreign key (account_id) references fin.account(id) not valid;
    alter table fin.movement validate constraint movement_account_fk;
  end if;
end $$;
-- "1 Aralık milat" (Mert, S-4): hesaba yazılmış satırın iş günü milattan önce olamaz.
alter table fin.movement drop constraint if exists movement_kasa_milat;
alter table fin.movement add constraint movement_kasa_milat check (account_id is null or business_date >= date '2026-12-01');

-- Tür beyaz listesi (F4/F5 ortak sözleşmesi, PARCA-F5 §3.4): kurulu liste + kasa türleri sona (olmayanlar, bu sırayla).
do $$
declare v_def text; v_kinds text[];
begin
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
  v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
  if cardinality(v_kinds) = 0 then raise exception '0038: movement_kind_check okunamadı'; end if;
  v_kinds := v_kinds || array(select k from unnest(array['transfer','exchange','handover','adjust','expense_payment']) with ordinality u(k, o)
                               where not (k = any(v_kinds)) order by o);
  alter table fin.movement drop constraint if exists movement_kind_check;
  execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                 (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
end $$;
alter table fin.movement drop constraint if exists movement_kind_rules_kasa;
alter table fin.movement add constraint movement_kind_rules_kasa check (kind not in ('transfer','exchange','handover','adjust','expense_payment') or (
     booking_id is null and account_id is not null and cash_effect and not derived and amount_minor <> 0
 and ((kind in ('transfer','exchange','handover') and pair_id is not null and expense_id is null)
   or (kind = 'adjust' and pair_id is null and expense_id is null and reason is not null)
   or (kind = 'expense_payment' and pair_id is null and expense_id is not null and amount_minor < 0))));
-- Kapsam (S-16): Merkez satırında tekne ve rezervasyon ikisi de boş, hesap dolu.
alter table fin.movement drop constraint if exists movement_scope;
alter table fin.movement add constraint movement_scope check (num_nonnulls(booking_id, boat_id) = 1 or (booking_id is null and account_id is not null));
create index if not exists movement_account on fin.movement (account_id) where account_id is not null;
create index if not exists movement_expense on fin.movement (expense_id) where expense_id is not null;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3 Tohum (bekçiler tohumdan SONRA bağlanır)
-- ─────────────────────────────────────────────────────────────────────────────
insert into fin.account(owner_kind, boat_id, currency, kind, label)
select 'boat', b.id, c.code, k.kind, k.label
  from public.boats b cross join fin.currency c cross join (values ('cash','Nakit',1), ('bank','Banka',2)) k(kind, label, o)
 where b.active is true and b.agency_only is not true and c.active
 order by b.name, c.code, k.o
on conflict do nothing;
insert into fin.account(owner_kind, currency, kind, label, is_default)
select 'merkez', c.code, k.kind, k.label, true
  from fin.currency c cross join (values ('cash','Nakit',1), ('bank','Banka',2)) k(kind, label, o)
 where c.active
 order by c.code, k.o
on conflict do nothing;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4 Yardımcılar
-- ─────────────────────────────────────────────────────────────────────────────
-- Milat (Mert, 1 Ara 2026). F4'ün fin._cx_milat()'ı ile aynı değer (F7 F4'e bağlı değil; eşitlik testte).
create or replace function fin._kasa_milat() returns date
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select date '2026-12-01'
$$;

-- Satırın kasaya giren tutarı (hareketin KENDİ para biriminde). o = ters kaydın aslı (yoksa null).
-- "bahşiş" sınıflı fazla tahsilatın bahşiş kısmı F5 emanetidir, kasaya girmez (S-3).
create or replace function fin._kasa_amount(m fin.movement, o fin.movement) returns bigint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when m.kind = 'reversal' then
      case when o.id is null then m.amount_minor
           else -(o.amount_minor - case when o.kind = 'collection' and o.overpay_class = 'tip' and o.overpay_minor > 0
                                             and coalesce(o.amount_bc_minor, 0) <> 0
                                        then round(o.overpay_minor::numeric * o.amount_minor / o.amount_bc_minor)::bigint
                                        else 0 end) end
    when m.kind = 'collection' and m.overpay_class = 'tip' and m.overpay_minor > 0 and coalesce(m.amount_bc_minor, 0) <> 0 then
      m.amount_minor - round(m.overpay_minor::numeric * m.amount_minor / m.amount_bc_minor)::bigint
    else m.amount_minor end
$$;

-- Hesap yoksa açar (tembel; tohum dışı). Merkez hesabı tembel açılmaz (varsayılan yoksa null).
create or replace function fin._kasa_account(p_owner text, p_boat uuid, p_holder uuid, p_cur text, p_kind text) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v uuid; v_prev text;
begin
  if p_owner = 'merkez' then
    select a.id into v from fin.account a
     where a.owner_kind = 'merkez' and a.currency = p_cur and a.kind = p_kind and a.is_default;
    return v;
  end if;
  select a.id into v from fin.account a
   where a.owner_kind = p_owner and a.boat_id = p_boat and a.holder_profile_id is not distinct from p_holder
     and a.currency = p_cur and a.kind = p_kind;
  if v is not null then return v; end if;
  if p_boat is null or (p_owner in ('escrow','advance') and (p_holder is null or p_kind <> 'cash'))
     or not exists (select 1 from fin.currency c where c.code = p_cur) then
    return null;
  end if;
  v_prev := current_setting('cy.fin_kasa', true);
  perform set_config('cy.fin_kasa', '1', true);
  insert into fin.account(owner_kind, boat_id, holder_profile_id, currency, kind, label)
  values (p_owner, p_boat, case when p_owner in ('escrow','advance') then p_holder end, p_cur, p_kind,
          case p_owner when 'escrow' then 'Emanet' when 'advance' then 'Avans' else case p_kind when 'cash' then 'Nakit' else 'Banka' end end)
  on conflict do nothing;
  perform set_config('cy.fin_kasa', coalesce(v_prev, ''), true);
  select a.id into v from fin.account a
   where a.owner_kind = p_owner and a.boat_id = p_boat and a.holder_profile_id is not distinct from p_holder
     and a.currency = p_cur and a.kind = p_kind;
  return v;
end $$;

-- Damga kuralı (PARCA-F7 §4.2): F1/F4/F5 satırının yazılacağı hesap; damgalanmayacaksa null. 0039 tetikleyicisi çağırır.
create or replace function fin._kasa_pocket(m fin.movement) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_boat uuid;
begin
  if m.account_id is not null then return m.account_id; end if;
  if not m.cash_effect then return null; end if;
  if m.kind = 'reversal' then
    return (select o.account_id from fin.movement o where o.id = m.reverses_id);
  end if;
  if m.kind in ('tip', 'tip_payout') then return null; end if;
  if m.kind in ('transfer','exchange','handover','adjust','expense_payment') then return null; end if;
  if m.business_date < fin._kasa_milat() then return null; end if;
  v_boat := coalesce(m.escrow_boat_id, m.boat_id, (select bk.boat_id from public.bookings bk where bk.id = m.booking_id));
  if v_boat is null then return null; end if;
  if m.method in ('transfer', 'card') then
    return fin._kasa_account('boat', v_boat, null, m.currency, 'bank');
  end if;
  if m.holder_profile_id is not null then
    return fin._kasa_account('escrow', v_boat, m.holder_profile_id, m.currency, 'cash');
  end if;
  return fin._kasa_account('boat', v_boat, null, m.currency, 'cash');
end $$;

-- Hesapları id sırasıyla kilitler (kilitlenme yok).
create or replace function fin._kasa_lock(p_ids uuid[]) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform 1 from fin.account a where a.id = any(p_ids) order by a.id for update;
end $$;

-- Çağıranın teknedeki rolü ('admin' | partner | accountant | captain | crew | null).
create or replace function fin._kasa_boat_role(p_boat uuid) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when coalesce(public.app_is_admin(), false) then 'admin'
              when p_boat is null then null
              else public.app_boat_role(p_boat)::text end
$$;

-- Çağıranın bu hesaptaki görme yetkisi (§4.7): admin | partner | accountant | captain (tekne nakdi) | holder (kendi hesabı) | null.
create or replace function fin._kasa_role(a fin.account) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid := public.app_active_uid(); r text;
begin
  if v_uid is null or a.id is null then return null; end if;
  if coalesce(public.app_is_admin(), false) then return 'admin'; end if;
  if a.owner_kind = 'merkez' then return null; end if;
  r := public.app_boat_role(a.boat_id)::text;
  if r in ('partner', 'accountant') then return r; end if;
  if a.owner_kind = 'boat' then
    return case when r = 'captain' and a.kind = 'cash' then 'captain' end;
  end if;
  if a.holder_profile_id = v_uid then return 'holder'; end if;
  return null;
end $$;

-- Onaylayıcı (eksi onayı, düzeltme onayı): yönetici; Merkez dışında teknenin ortağı.
create or replace function fin._kasa_can_approve(a fin.account) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(coalesce(public.app_is_admin(), false)
      or (a.owner_kind <> 'merkez' and a.boat_id is not null and coalesce(public.app_boat_role(a.boat_id)::text = 'partner', false)), false)
$$;

-- Teslim alan taraf / teknede kasa işi yapabilen: yönetici, ortak, kaptan.
create or replace function fin._kasa_receiver(p_boat uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(fin._kasa_boat_role(p_boat) in ('admin', 'partner', 'captain'), false)
$$;

-- Gider onaylayıcısı: yönetici ya da gider teknesinin ortağı; Merkez gideri yalnız yönetici (F4 _cx_can_approve ile aynı).
create or replace function fin._kasa_exp_can_approve(p_boat uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(public.app_is_admin(), false)
      or (p_boat is not null and coalesce(public.app_boat_role(p_boat)::text = 'partner', false))
$$;

-- Hesap etiketi: "CONSTANTINE · Nakit · EUR", "Merkez · Banka · TRY", "Emanet · <kişi> · TRY".
create or replace function fin._kasa_label(a fin.account) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case a.owner_kind
    when 'merkez' then 'Merkez · ' || a.label
    when 'boat' then coalesce((select b.name from public.boats b where b.id = a.boat_id), 'Tekne') || ' · ' || a.label
    else case a.owner_kind when 'escrow' then 'Emanet' else 'Avans' end || ' · '
         || coalesce((select p.full_name from public.profiles p where p.id = a.holder_profile_id), 'kişi')
  end || ' · ' || a.currency
$$;

-- fin.balance görünümü (spec §10.3; adım 5): hesap başına bakiye = hesaba yazılmış, nakit etkili, iş günü >= milat satırların
-- kasa tutarı. agency / discount / forfeit nakit etkisiz; tip / tip_payout damgalanmaz (S-3).
create or replace view fin.balance as
select a.id as account_id, a.owner_kind, a.boat_id, a.holder_profile_id, a.currency, a.kind, a.label, a.active,
       coalesce(sum(fin._kasa_amount(m, o)) filter (where m.id is not null), 0)::bigint as balance_minor,
       count(m.id)::int as movement_count, max(m.created_at) as last_movement_at
  from fin.account a
  left join fin.movement m on m.account_id = a.id and m.cash_effect and m.business_date >= fin._kasa_milat()
  left join fin.movement o on o.id = m.reverses_id
 group by a.id;
revoke all on fin.balance from public;

-- Tek bakiye kaynağı.
create or replace function fin._kasa_balance(p_account uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select b.balance_minor from fin.balance b where b.account_id = p_account), 0)::bigint
$$;

-- F7 bacaklarının kur alanları (§4.5): TRY → 1/booking; döviz → TCMB döviz alışı (değerleme, marj yok) + F5 meta.
create or replace function fin._kasa_rate(p_cur text, p_date date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v jsonb;
begin
  if p_cur = 'TRY' then return jsonb_build_object('rate', 1, 'rate_source', 'booking'); end if;
  v := fin.fx_pick(p_date, p_cur, 'bank', 'value', 0);
  if v is null then
    perform fin._fail('rate_unavailable', jsonb_build_object('currency', p_cur, 'health', fin.fx_health(p_date)));
  end if;
  return jsonb_build_object('rate', (v ->> 'rate')::numeric, 'rate_source', v ->> 'source', 'rate_base', (v ->> 'base')::numeric,
                            'margin_pct', 0, 'bulletin_date', v ->> 'bulletin_date', 'rate_fetched_at', v ->> 'fetched_at');
end $$;

-- F7 bacağı (hesaptan; rezervasyonsuz). p_rate = fin._kasa_rate biçimi.
create or replace function fin._kasa_leg(a fin.account, p_kind text, p_amount bigint, p_try bigint, p_rate jsonb, p_date date,
                                         p_uid uuid, p_key uuid, p_pair uuid, p_reason text) returns fin.movement
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.movement;
begin
  r := jsonb_populate_record(null::fin.movement, p_rate);
  r.kind := p_kind; r.account_id := a.id; r.boat_id := a.boat_id; r.booking_id := null;
  r.holder_profile_id := case when a.owner_kind in ('escrow','advance') then a.holder_profile_id end;
  r.currency := a.currency; r.amount_minor := p_amount; r.amount_try_minor := p_try; r.amount_bc_minor := null;
  r.method := case a.kind when 'cash' then 'cash' else 'transfer' end;
  r.cash_effect := true; r.derived := false; r.overpay_minor := 0;
  r.business_date := p_date; r.created_by := p_uid; r.client_key := p_key; r.pair_id := p_pair; r.reason := p_reason;
  return r;
end $$;

-- Ters kayıt satırı (F1 kopya kuralı: aslının birebir tersi; bekçiler eşitliği denetler).
create or replace function fin._kasa_rev_row(o fin.movement, p_uid uuid, p_key uuid, p_reason text) returns fin.movement
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.movement;
begin
  r := o;
  r.id := null; r.kind := 'reversal'; r.reverses_id := o.id; r.reason := p_reason;
  r.amount_minor := -o.amount_minor; r.amount_try_minor := -o.amount_try_minor; r.amount_bc_minor := -o.amount_bc_minor;
  r.overpay_class := null; r.overpay_minor := 0; r.holder_note := null; r.negative_ok := null;
  r.business_date := fin._today(); r.created_at := null; r.created_by := p_uid; r.client_key := p_key; r.derived := false;
  return r;
end $$;

-- Tek yazma noktası (0029 fin._insert deseni): cy.fin_api + cy.fin_kasa + cy.fin_fx (F5 bekçisi pair_id / TCMB kurlu satırı
-- yalnız bununla kabul eder) ve ters kayıtta cy.fin_pair_reverse; önceki değerler geri konur.
create or replace function fin._kasa_insert(r fin.movement) returns fin.movement
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_api text := current_setting('cy.fin_api', true);
  v_kasa text := current_setting('cy.fin_kasa', true);
  v_fx text := current_setting('cy.fin_fx', true);
  v_pr text := current_setting('cy.fin_pair_reverse', true);
  v fin.movement;
begin
  r.id := coalesce(r.id, gen_random_uuid());
  r.created_at := coalesce(r.created_at, now());
  r.overpay_minor := coalesce(r.overpay_minor, 0);
  r.derived := coalesce(r.derived, false);
  perform set_config('cy.fin_api', '1', true);
  perform set_config('cy.fin_kasa', '1', true);
  perform set_config('cy.fin_fx', '1', true);
  if r.kind = 'reversal' then perform set_config('cy.fin_pair_reverse', '1', true); end if;
  insert into fin.movement values (r.*) returning * into v;
  perform set_config('cy.fin_api', coalesce(v_api, ''), true);
  perform set_config('cy.fin_kasa', coalesce(v_kasa, ''), true);
  perform set_config('cy.fin_fx', coalesce(v_fx, ''), true);
  perform set_config('cy.fin_pair_reverse', coalesce(v_pr, ''), true);
  return v;
end $$;

-- Kasa tablosu yazımı (cy.fin_kasa = '1' altında; bekçi başka yolu reddeder).
create or replace function fin._kasa_with(p_on boolean) returns text
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v text := current_setting('cy.fin_kasa', true);
begin
  perform set_config('cy.fin_kasa', case when p_on then '1' else '' end, true);
  return v;
end $$;

-- Eksi kontrolü (§4.4): bakiye − çıkış < 0 → onaylayıcı + allow_negative (true döner: negative_ok); değilse ret.
-- Hesap çağıranda kilitli olmalı.
create or replace function fin._kasa_check_out(a fin.account, p_out bigint, p_allow boolean) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_bal bigint := fin._kasa_balance(a.id);
begin
  if p_out <= 0 or v_bal - p_out >= 0 then return false; end if;
  if not fin._kasa_can_approve(a) then
    perform fin._deny('crm_guard_fin_negative', 'Kasa eksiye düşer; yönetici ya da teknenin ortağı yapmalı.');
  end if;
  if not coalesce(p_allow, false) then
    perform fin._fail('would_go_negative', jsonb_build_object('balance_minor', v_bal, 'shortfall_minor', p_out - v_bal,
                                                              'currency', a.currency, 'account_id', a.id));
  end if;
  return true;
end $$;

-- Satır JSON'u (+ kasa tutarı).
create or replace function fin._kasa_row_json(m fin.movement) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select fin._row_json(m) || jsonb_build_object('kasa_minor',
    fin._kasa_amount(m, (select o from fin.movement o where o.id = m.reverses_id)))
$$;

create or replace function fin._kasa_acc_json(a fin.account) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('id', a.id, 'owner_kind', a.owner_kind, 'boat_id', a.boat_id,
    'boat_name', (select b.name from public.boats b where b.id = a.boat_id),
    'holder_id', a.holder_profile_id, 'holder_name', (select p.full_name from public.profiles p where p.id = a.holder_profile_id),
    'currency', a.currency, 'kind', a.kind, 'label', a.label, 'full_label', fin._kasa_label(a), 'is_default', a.is_default,
    'active', a.active)
$$;

-- İş günü (F7 uçları): varsayılan bugün; ileri tarih yok; milattan önce yok (bad_date); yönetici dışı en çok 7 gün geri.
create or replace function fin._kasa_date(p text, p_admin boolean) returns date
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v date; v_today date := fin._today();
begin
  begin v := nullif(p, '')::date; exception when others then perform fin._fail('bad_date'); end;
  v := coalesce(v, v_today);
  if v > v_today then perform fin._deny('crm_guard_fin_date', 'İleri tarihli kasa hareketi girilemez.'); end if;
  if v < fin._kasa_milat() then perform fin._fail('bad_date', jsonb_build_object('milat', fin._kasa_milat())); end if;
  if not p_admin and v < v_today - 7 then
    perform fin._deny('crm_guard_fin_date', 'En çok 7 gün geriye tarihli kasa hareketi girilebilir.');
  end if;
  return v;
end $$;

-- Ondalık dize (>= 0; "0" geçerli) → en küçük birim; değilse bad_request{field}.
create or replace function fin._kasa_minor0(p text, p_field text, p_exp int) returns bigint
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v numeric; s numeric := power(10::numeric, p_exp);
begin
  begin v := btrim(p)::numeric; exception when others then v := null; end;
  if v is null or v < 0 or v * s <> trunc(v * s) or v >= 100000000 then
    perform fin._fail('bad_request', jsonb_build_object('field', p_field));
  end if;
  return (v * s)::bigint;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6 Gider ödemesi iç fonksiyonları (0039 eşitleme tetikleyicisi de çağırır)
-- ─────────────────────────────────────────────────────────────────────────────
-- Giderin canlı ödemesi (ters kayıt değil, ters kaydı yok). En çok bir tane beklenir.
create or replace function fin._expense_live(p_expense uuid) returns fin.movement
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m from fin.movement m
   where m.expense_id = p_expense and m.kind = 'expense_payment'
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
   order by m.created_at desc, m.id desc limit 1
$$;

-- Kaynak hesap uygun mu (§4.8). Hata kodu ya da null. p_mode: 'plan' (bekleyen gider) | 'pay' (onaylayıcı).
create or replace function fin._kasa_source_err(a fin.account, p_boat uuid, p_cur text, p_creator uuid, p_mode text) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_admin boolean := coalesce(public.app_is_admin(), false);
begin
  if a.id is null then return 'bad_account'; end if;
  if a.owner_kind = 'escrow' then return 'escrow_not_spendable'; end if;
  if not a.active then return 'account_inactive'; end if;
  if a.currency <> p_cur then return 'currency_mismatch'; end if;
  if a.owner_kind = 'merkez' then return case when v_admin then null else 'bad_account' end; end if;
  if p_boat is null or a.boat_id <> p_boat then return 'bad_account'; end if;
  if a.owner_kind = 'advance' then
    return case when a.holder_profile_id = p_creator then null else 'bad_account' end;
  end if;
  if p_mode = 'plan' and a.kind = 'bank' and not (v_admin or coalesce(public.app_boat_role(p_boat)::text = 'partner', false)) then
    return 'bad_account';
  end if;
  return null;
end $$;

-- Ödeme hareketi (kilit ve eksi kontrolü çağıranda). Tutar 0 ya da gider tarihi milattan önceyse yazmaz (null döner).
create or replace function fin._expense_pay(e public.expenses, p_account uuid, p_uid uuid, p_key uuid, p_neg boolean) returns fin.movement
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  a fin.account; r fin.movement; v fin.movement;
  v_exp int := fin._cur_exp(e.currency);
  v_amt bigint := round(e.amount * power(10::numeric, v_exp))::bigint;
  v_rate numeric := case when e.currency = 'TRY' then 1 else nullif(e.exchange_rate, 0) end;
  v_date date := least(e.date, fin._today());
begin
  if p_account is null or v_amt <= 0 or v_date < fin._kasa_milat() then return null; end if;
  select * into a from fin.account x where x.id = p_account;
  if v_rate is null or v_rate <= 0 then perform fin._fail('bad_rate'); end if;
  r := fin._kasa_leg(a, 'expense_payment', -v_amt,
         -(case when e.currency = 'TRY' then v_amt
                when coalesce(e.amount_try, 0) > 0 then round(e.amount_try * 100)::bigint
                else fin.convert_minor(v_amt, v_rate, false, v_exp, 2) end),
         jsonb_build_object('rate', v_rate, 'rate_source', 'booking'), v_date, p_uid, p_key, null, null);
  r.boat_id := coalesce(e.boat_id, a.boat_id);
  r.expense_id := e.id;
  r.negative_ok := case when p_neg then true end;
  v := fin._kasa_insert(r);
  return v;
end $$;

-- Canlı ödemeleri ters kaydeder (bakiye kontrolü yok: para kasaya geri girer). Kaç satır yazıldı.
create or replace function fin._expense_unpay(e public.expenses, p_uid uuid, p_reason text, p_ns text) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare m fin.movement; n int := 0;
begin
  for m in select x.* from fin.movement x
            where x.expense_id = e.id and x.kind = 'expense_payment'
              and not exists (select 1 from fin.movement r where r.reverses_id = x.id)
            order by x.created_at, x.id loop
    perform fin._kasa_insert(fin._kasa_rev_row(m, coalesce(p_uid, m.created_by),
                             public.uuid_generate_v5(fin._ns(), p_ns || ':' || m.id::text), p_reason));
    n := n + 1;
  end loop;
  return n;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7 Uç fonksiyonları — hesaplar ve bakiyeler
-- ─────────────────────────────────────────────────────────────────────────────
-- GET fin/accounts {boat_id?, all?}: görünen hesaplar (pasifler yalnız yöneticiye ve all=1).
create or replace function fin.kasa_accounts(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_all boolean := coalesce((p ->> 'all')::boolean, false);
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(fin._kasa_acc_json(a) order by a.owner_kind <> 'merkez', bo.name nulls first, a.owner_kind, hp.full_name, a.currency, a.kind, a.label)
      from fin.account a left join public.boats bo on bo.id = a.boat_id left join public.profiles hp on hp.id = a.holder_profile_id
     where (v_boat is null or a.boat_id = v_boat)
       and (a.active or (v_all and v_admin))
       and fin._kasa_role(a) is not null), '[]'::jsonb));
end $$;

-- POST fin/accounts (yönetici): Merkez hesabı ekle {owner_kind:'merkez', kind, currency, label, is_default?} ya da değiştir
-- {id, label?, is_default?, active?}. Pasif yapma yalnız bakiye 0 iken (account_not_empty).
create or replace function fin.kasa_account_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare v_uid uuid; v_admin boolean; v_id uuid := nullif(p ->> 'id', '')::uuid; a fin.account; v_prev text;
  v_label text := nullif(btrim(coalesce(p ->> 'label', '')), '');
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Kasa hesaplarını yalnız yönetici düzenler.'); end if;
  if v_label is not null and char_length(v_label) > 60 then perform fin._fail('bad_request', '{"field":"label"}'); end if;
  v_prev := fin._kasa_with(true);
  if v_id is null then
    if coalesce(p ->> 'owner_kind', 'merkez') <> 'merkez' then perform fin._fail('bad_account'); end if;
    if coalesce(p ->> 'kind', '') not in ('cash','bank') then perform fin._fail('bad_request', '{"field":"kind"}'); end if;
    if not exists (select 1 from fin.currency c where c.code = p ->> 'currency' and c.active) then perform fin._fail('bad_currency'); end if;
    if v_label is null then perform fin._fail('bad_request', '{"field":"label"}'); end if;
    if exists (select 1 from fin.account x where x.owner_kind = 'merkez' and x.currency = p ->> 'currency' and x.kind = p ->> 'kind'
                and lower(x.label) = lower(v_label)) then
      perform fin._fail('bad_request', '{"field":"label"}');
    end if;
    if coalesce((p ->> 'is_default')::boolean, false) then
      update fin.account x set is_default = false where x.owner_kind = 'merkez' and x.currency = p ->> 'currency' and x.kind = p ->> 'kind' and x.is_default;
    end if;
    insert into fin.account(owner_kind, currency, kind, label, is_default, created_by)
    values ('merkez', p ->> 'currency', p ->> 'kind', v_label,
            coalesce((p ->> 'is_default')::boolean, false)
              or not exists (select 1 from fin.account x where x.owner_kind = 'merkez' and x.currency = p ->> 'currency' and x.kind = p ->> 'kind' and x.is_default),
            v_uid)
    returning * into a;
  else
    select * into a from fin.account x where x.id = v_id for update;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    if a.owner_kind <> 'merkez' and (p ? 'is_default') then perform fin._fail('bad_account'); end if;
    if (p ? 'active') and not coalesce((p ->> 'active')::boolean, true) and fin._kasa_balance(a.id) <> 0 then
      perform fin._fail('account_not_empty', jsonb_build_object('balance_minor', fin._kasa_balance(a.id)));
    end if;
    if coalesce((p ->> 'is_default')::boolean, false) and not a.is_default then
      update fin.account x set is_default = false where x.owner_kind = 'merkez' and x.currency = a.currency and x.kind = a.kind and x.is_default;
    end if;
    update fin.account x set label = coalesce(v_label, x.label),
           is_default = case when p ? 'is_default' then coalesce((p ->> 'is_default')::boolean, x.is_default) else x.is_default end,
           active = case when p ? 'active' then coalesce((p ->> 'active')::boolean, x.active) else x.active end
     where x.id = a.id returning * into a;
  end if;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'account', fin._kasa_acc_json(a));
end $$;

-- GET fin/balances {boat_id?}
create or replace function fin.kasa_balances(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin and v_boat is not null and fin._kasa_boat_role(v_boat) is null
     and not exists (select 1 from fin.account a where a.boat_id = v_boat and a.holder_profile_id = v_uid) then
    perform fin._deny('crm_guard_fin_role', 'Bu teknenin kasasını göremezsin.');
  end if;
  return jsonb_build_object(
    'as_of', now(), 'milat', fin._kasa_milat(),
    'accounts', coalesce((
      select jsonb_agg(fin._kasa_acc_json(a) || jsonb_build_object('balance_minor', b.balance_minor, 'negative', b.balance_minor < 0,
                                                                  'movement_count', b.movement_count, 'last_movement_at', b.last_movement_at)
                       order by a.owner_kind <> 'merkez', bo.name nulls first, a.currency, a.kind, a.label)
        from fin.account a join fin.balance b on b.account_id = a.id left join public.boats bo on bo.id = a.boat_id
       where a.owner_kind in ('boat','merkez') and (a.active or b.balance_minor <> 0)
         and (v_boat is null or a.boat_id = v_boat) and fin._kasa_role(a) is not null), '[]'::jsonb),
    'people', coalesce((
      select jsonb_agg(jsonb_build_object('holder_id', t.holder, 'holder_name', hp.full_name, 'boat_id', t.boat, 'boat_name', bo.name,
                                          'currency', t.currency, 'escrow_minor', t.escrow, 'advance_minor', t.advance,
                                          'escrow_account_id', t.escrow_id, 'advance_account_id', t.advance_id,
                                          'tip_minor', fin._escrow_balance(t.holder, t.boat, t.currency))
                       order by bo.name, hp.full_name, t.currency)
        from (select a.holder_profile_id holder, a.boat_id boat, a.currency,
                     coalesce(sum(b.balance_minor) filter (where a.owner_kind = 'escrow'), 0)::bigint escrow,
                     coalesce(sum(b.balance_minor) filter (where a.owner_kind = 'advance'), 0)::bigint advance,
                     (array_agg(a.id) filter (where a.owner_kind = 'escrow'))[1] escrow_id,
                     (array_agg(a.id) filter (where a.owner_kind = 'advance'))[1] advance_id
                from fin.account a join fin.balance b on b.account_id = a.id
               where a.owner_kind in ('escrow','advance') and (v_boat is null or a.boat_id = v_boat)
                 and fin._kasa_role(a) is not null
               group by 1, 2, 3) t
        left join public.profiles hp on hp.id = t.holder left join public.boats bo on bo.id = t.boat), '[]'::jsonb),
    -- "Avans ver" hedefleri (inceleme R5): avans verebilenin (yönetici, ortak, kaptan) teknelerindeki aktif kaptan/tayfa atamaları;
    -- hesabı olmasa da (avans hesabı transferde sunucuda açılır, to_advance_holder_id).
    'staff', coalesce((
      select jsonb_agg(jsonb_build_object('holder_id', x.user_id, 'holder_name', x.full_name, 'boat_id', x.boat_id, 'boat_name', x.boat_name)
                       order by x.boat_name, x.full_name)
        from (select distinct ba.user_id, pr.full_name, ba.boat_id, bo.name as boat_name
                from public.boat_assignments ba join public.profiles pr on pr.id = ba.user_id join public.boats bo on bo.id = ba.boat_id
               where ba.role::text in ('captain','crew') and (v_boat is null or ba.boat_id = v_boat)
                 -- oturum açabilen kişi (public.app_role() koşulu: aktif + CRM rolü)
                 and pr.active is true and pr.role::text in ('super_admin','partner','accountant','captain','crew')
                 and coalesce(fin._kasa_boat_role(ba.boat_id) in ('admin','partner','captain'), false)) x), '[]'::jsonb),
    'pending', jsonb_build_object(
      'handover', (select count(*) from fin.handover h where h.status = 'pending' and h.requested_by <> v_uid
                     and (v_boat is null or h.boat_id = v_boat)
                     and case when h.requested_side = 'giver' then fin._kasa_receiver(h.boat_id) and h.holder_profile_id <> v_uid
                              else h.holder_profile_id = v_uid end),
      'count', (select count(*) from fin.count c where c.status = 'pending' and c.counted_by <> v_uid
                  and (v_boat is null or c.boat_id = v_boat)
                  and exists (select 1 from fin.account a where a.id::text = any(array(select l ->> 'account_id' from jsonb_each(c.lines) e(k, l)))
                                and fin._kasa_role(a) in ('admin','partner','captain','holder'))),
      'adjust', (select count(*) from fin.adjust_request r join fin.account a on a.id = r.account_id
                  where r.status = 'pending' and (v_boat is null or a.boat_id = v_boat) and fin._kasa_can_approve(a)
                    and (r.requested_by <> v_uid or v_admin)),
      'mine', (select count(*) from fin.handover h where h.status = 'pending' and h.requested_by = v_uid)
            + (select count(*) from fin.count c where c.status = 'pending' and c.counted_by = v_uid)
            + (select count(*) from fin.adjust_request r where r.status = 'pending' and r.requested_by = v_uid)));
end $$;

-- GET fin/accounts/:id/movements {account_id, from?, to?, cursor?, limit?}: artan sırada, yürüyen bakiye.
create or replace function fin.kasa_account_movements(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; a fin.account;
  v_from date := greatest(coalesce(nullif(p ->> 'from', '')::date, fin._kasa_milat()), fin._kasa_milat());
  v_to date := coalesce(nullif(p ->> 'to', '')::date, fin._today());
  v_limit int := least(greatest(coalesce(nullif(p ->> 'limit', '')::int, 200), 1), 500);
  v_cursor text := nullif(p ->> 'cursor', '');
  c_d date; c_t timestamptz; c_i uuid;
  v_open bigint; v_rows jsonb; v_n int; v_next text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  select * into a from fin.account x where x.id = (p ->> 'account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if fin._kasa_role(a) is null then perform fin._deny('crm_guard_fin_role', 'Bu kasayı göremezsin.'); end if;
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  if v_cursor is not null then
    c_d := split_part(v_cursor, '|', 1)::date; c_t := split_part(v_cursor, '|', 2)::timestamptz; c_i := split_part(v_cursor, '|', 3)::uuid;
  end if;
  select coalesce(sum(fin._kasa_amount(m, o)), 0)::bigint into v_open
    from fin.movement m left join fin.movement o on o.id = m.reverses_id
   where m.account_id = a.id and m.cash_effect and m.business_date >= fin._kasa_milat() and m.business_date < v_from;
  with s as materialized (
    select m.*, fin._kasa_amount(m, o) as kasa,
           v_open + sum(fin._kasa_amount(m, o)) over (order by m.business_date, m.created_at, m.id) as running,
           row_number() over (order by m.business_date, m.created_at, m.id) as rn0
      from fin.movement m left join fin.movement o on o.id = m.reverses_id
     where m.account_id = a.id and m.cash_effect and m.business_date between v_from and v_to
  ), pg as (
    select s.*, row_number() over (order by s.business_date, s.created_at, s.id) as rn
      from s where v_cursor is null or (s.business_date, s.created_at, s.id) > (c_d, c_t, c_i)
     order by s.business_date, s.created_at, s.id limit v_limit + 1
  )
  select coalesce((select jsonb_agg(fin._row_json(m) || jsonb_build_object(
            'kasa_minor', pg.kasa, 'running_minor', pg.running,
            'booking_date', bk.date,
            'guest_name', case when bk.id is not null and (v_admin or public.app_boat_role(bk.boat_id) is not null) then bk.guest_name end,
            -- gider kategorisi / açıklaması yalnız gideri görebilene (P7 crm_expenses_sel ile aynı koşul: maaş satırı personelden gizli)
            'expense_category', case when ex_vis.ok then ex.category end,
            'expense_description', case when ex_vis.ok then ex.description end,
            'created_by_name', cp.full_name,
            'counterpart_label', (select string_agg(fin._kasa_label(xa), ', ' order by x.created_at)
                                    from fin.movement x join fin.account xa on xa.id = x.account_id
                                   where pg.pair_id is not null and x.pair_id = pg.pair_id and x.id <> pg.id
                                     and x.kind = pg.kind))
            order by pg.rn)
           from pg join fin.movement m on m.id = pg.id
           left join public.bookings bk on bk.id = m.booking_id
           left join public.expenses ex on ex.id = m.expense_id
           left join lateral (select ex.id is not null and (
                  coalesce(public.app_is_admin(), false)
                  or ex.boat_id = any (public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]))
                  or (ex.boat_id = any (public.app_expense_staff_boat_ids())
                      and not coalesce(lower(btrim(ex.category)) = any (public.app_salary_categories()), false))
                  or ex.created_by = public.app_active_uid()) as ok) ex_vis on true
           left join public.profiles cp on cp.id = m.created_by
          where pg.rn <= v_limit), '[]'::jsonb),
         (select count(*) from pg),
         (select pg.business_date::text || '|' || to_char(pg.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || pg.id::text
            from pg where pg.rn = v_limit)
    into v_rows, v_n, v_next;
  if v_n <= v_limit then v_next := null; end if;
  return jsonb_build_object('account', fin._kasa_acc_json(a), 'rows', v_rows, 'opening_minor', v_open, 'next_cursor', v_next,
                            'from', v_from, 'to', v_to, 'balance_minor', fin._kasa_balance(a.id));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 8 Teslim (iki taraflı; §4.5)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._kasa_handover_json(h fin.handover) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(h) || jsonb_build_object(
    'boat_name', (select b.name from public.boats b where b.id = h.boat_id),
    'holder_name', (select p.full_name from public.profiles p where p.id = h.holder_profile_id),
    'requested_by_name', (select p.full_name from public.profiles p where p.id = h.requested_by),
    'confirmed_by_name', (select p.full_name from public.profiles p where p.id = h.confirmed_by))
$$;

-- POST fin/handover {boat_id, holder_id, source_kind, lines:[{currency, amount}], note?, client_key}
create or replace function fin.kasa_handover_open(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean;
  v_boat uuid := (p ->> 'boat_id')::uuid; v_holder uuid := (p ->> 'holder_id')::uuid;
  v_src text := coalesce(p ->> 'source_kind', 'escrow'); v_key uuid := (p ->> 'client_key')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  h fin.handover; l jsonb; v_lines jsonb := '[]'; v_cur text; v_amt bigint; v_acc uuid; v_bal bigint; v_side text; v_prev text;
  v_seen text[] := '{}';
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_boat is null or v_holder is null or v_key is null then perform fin._fail('bad_request', '{"field":"body"}'); end if;
  if v_src not in ('escrow','advance') then perform fin._fail('bad_request', '{"field":"source_kind"}'); end if;
  select * into h from fin.handover x where x.client_key = v_key;
  if found then
    if h.requested_by = v_uid and h.boat_id = v_boat and h.holder_profile_id = v_holder then
      return jsonb_build_object('ok', true, 'replay', true, 'handover', fin._kasa_handover_json(h));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if v_holder = v_uid then v_side := 'giver';
  elsif fin._kasa_receiver(v_boat) then v_side := 'receiver';
  else perform fin._deny('crm_guard_fin_role', 'Teslimi emanet sahibi ya da teknenin yöneticisi, ortağı veya kaptanı açar.');
  end if;
  if jsonb_typeof(p -> 'lines') <> 'array' or jsonb_array_length(p -> 'lines') = 0 or jsonb_array_length(p -> 'lines') > 8 then
    perform fin._fail('bad_lines');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('fin_handover:' || v_holder::text || v_boat::text || v_src, 0));
  if exists (select 1 from fin.handover x where x.holder_profile_id = v_holder and x.boat_id = v_boat and x.source_kind = v_src
              and x.status = 'pending') then
    perform fin._fail('handover_pending');
  end if;
  for l in select e from jsonb_array_elements(p -> 'lines') e loop
    v_cur := l ->> 'currency';
    if v_cur is null or v_cur = any(v_seen) or not exists (select 1 from fin.currency c where c.code = v_cur) then perform fin._fail('bad_lines'); end if;
    v_seen := v_seen || v_cur;
    v_amt := fin._amount_minor_exp(l ->> 'amount', 'amount', fin._cur_exp(v_cur));
    select a.id into v_acc from fin.account a where a.owner_kind = v_src and a.boat_id = v_boat and a.holder_profile_id = v_holder
       and a.currency = v_cur and a.kind = 'cash';
    v_bal := case when v_acc is null then 0 else fin._kasa_balance(v_acc) end;
    if v_amt > v_bal then perform fin._fail('escrow_insufficient', jsonb_build_object('currency', v_cur, 'balance_minor', v_bal)); end if;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('currency', v_cur, 'amount_minor', v_amt));
  end loop;
  v_prev := fin._kasa_with(true);
  insert into fin.handover(boat_id, holder_profile_id, source_kind, lines, requested_by, requested_side, note, client_key)
  values (v_boat, v_holder, v_src, v_lines, v_uid, v_side, v_note, v_key) returning * into h;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'handover', fin._kasa_handover_json(h));
end $$;

-- POST fin/handover/:id/confirm|reject|withdraw {id, action, note?}
create or replace function fin.kasa_handover_decide(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_id uuid := (p ->> 'id')::uuid; v_action text := p ->> 'action';
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  h fin.handover; l jsonb; src fin.account; dst fin.account; v_amt bigint; v_bal bigint; v_rate jsonb; v_try bigint;
  v_date date := fin._today(); v_ids uuid[] := '{}'; v_out jsonb := '[]'; v fin.movement; v_prev text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_id is null or v_action not in ('confirm','reject','withdraw') then perform fin._fail('bad_request', '{"field":"action"}'); end if;
  select * into h from fin.handover x where x.id = v_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if h.status <> 'pending' then
    if v_action = 'confirm' and h.status = 'confirmed' and h.confirmed_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'handover', fin._kasa_handover_json(h), 'movements', coalesce((
        select jsonb_agg(fin._kasa_row_json(m) order by m.created_at, m.id) from fin.movement m where m.pair_id = h.id and m.kind = 'handover'), '[]'));
    end if;
    perform fin._fail('request_closed');
  end if;
  if v_action = 'withdraw' then
    if h.requested_by <> v_uid then perform fin._deny('crm_guard_fin_role', 'Teslimi yalnız açan geri çeker.'); end if;
  else
    if h.requested_by = v_uid then
      perform fin._deny('crm_guard_fin_self_confirm', 'Teslimi karşı taraf onaylar; kendi açtığın teslimi onaylayamazsın.');
    end if;
    if h.requested_side = 'giver' then
      if not fin._kasa_receiver(h.boat_id) or h.holder_profile_id = v_uid then
        perform fin._deny('crm_guard_fin_role', 'Teslimi teknenin yöneticisi, ortağı ya da kaptanı teslim alır.');
      end if;
    elsif h.holder_profile_id <> v_uid then
      perform fin._deny('crm_guard_fin_role', 'Teslimi emanet sahibi onaylar.');
    end if;
    if v_action = 'reject' and v_note is null then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  end if;
  v_prev := fin._kasa_with(true);
  if v_action = 'confirm' then
    for l in select e from jsonb_array_elements(h.lines) e loop
      v_ids := v_ids || fin._kasa_account(h.source_kind, h.boat_id, h.holder_profile_id, l ->> 'currency', 'cash')
                     || fin._kasa_account('boat', h.boat_id, null, l ->> 'currency', 'cash');
    end loop;
    perform fin._kasa_lock(v_ids);
    for l in select e from jsonb_array_elements(h.lines) e loop
      select * into src from fin.account a where a.id = fin._kasa_account(h.source_kind, h.boat_id, h.holder_profile_id, l ->> 'currency', 'cash');
      select * into dst from fin.account a where a.id = fin._kasa_account('boat', h.boat_id, null, l ->> 'currency', 'cash');
      v_amt := (l ->> 'amount_minor')::bigint;
      v_bal := fin._kasa_balance(src.id);
      if v_amt > v_bal then
        perform fin._fail('escrow_insufficient', jsonb_build_object('currency', src.currency, 'balance_minor', v_bal));
      end if;
      v_rate := fin._kasa_rate(src.currency, v_date);
      v_try := fin.convert_minor(v_amt, (v_rate ->> 'rate')::numeric, false, fin._cur_exp(src.currency), 2);
      v := fin._kasa_insert(fin._kasa_leg(src, 'handover', -v_amt, -v_try, v_rate, v_date, v_uid,
             public.uuid_generate_v5(fin._ns(), 'ho-out:' || h.id::text || ':' || src.currency), h.id, h.note));
      v_out := v_out || jsonb_build_array(fin._kasa_row_json(v));
      v := fin._kasa_insert(fin._kasa_leg(dst, 'handover', v_amt, v_try, v_rate, v_date, v_uid,
             public.uuid_generate_v5(fin._ns(), 'ho-in:' || h.id::text || ':' || src.currency), h.id, h.note));
      v_out := v_out || jsonb_build_array(fin._kasa_row_json(v));
    end loop;
    update fin.handover x set status = 'confirmed', confirmed_by = v_uid, confirmed_at = now(), decision_note = v_note
     where x.id = h.id returning * into h;
  else
    update fin.handover x set status = case v_action when 'reject' then 'rejected' else 'withdrawn' end, decision_note = v_note
     where x.id = h.id returning * into h;
  end if;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'handover', fin._kasa_handover_json(h), 'movements', v_out);
end $$;

-- GET fin/handovers {status?, boat_id?, mine?}
create or replace function fin.kasa_handovers(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_status text := nullif(p ->> 'status', ''); v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_mine boolean := coalesce((p ->> 'mine')::boolean, false);
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(fin._kasa_handover_json(h) order by h.requested_at desc)
      from (select * from fin.handover x
             where (v_status is null or x.status = v_status) and (v_boat is null or x.boat_id = v_boat)
               and (not v_mine or x.requested_by = v_uid or x.holder_profile_id = v_uid)
               and (v_admin or x.holder_profile_id = v_uid or x.requested_by = v_uid
                    or fin._kasa_boat_role(x.boat_id) in ('partner','accountant','captain'))
             order by x.requested_at desc limit 200) h), '[]'::jsonb));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 9 Sayım ve düzeltme (A1/A2; §4.6)
-- ─────────────────────────────────────────────────────────────────────────────
-- Kapsama katılabilir mi (açan ya da onaylayan olarak).
create or replace function fin._kasa_count_party(p_owner text, p_boat uuid, p_holder uuid, p_kind text) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r text := fin._kasa_boat_role(p_boat); v_uid uuid := public.app_active_uid();
begin
  if coalesce(public.app_is_admin(), false) then return true; end if;
  if p_owner = 'merkez' then return false; end if;
  if p_owner = 'boat' then
    return coalesce(r = 'partner' or (r = 'captain' and p_kind = 'cash'), false);
  end if;
  return p_holder = v_uid or coalesce(r in ('partner', 'captain'), false);
end $$;

create or replace function fin._kasa_count_json(c fin.count) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(c) || jsonb_build_object(
    'boat_name', (select b.name from public.boats b where b.id = c.boat_id),
    'holder_name', (select p.full_name from public.profiles p where p.id = c.holder_profile_id),
    'counted_by_name', (select p.full_name from public.profiles p where p.id = c.counted_by),
    'confirmed_by_name', (select p.full_name from public.profiles p where p.id = c.confirmed_by))
$$;

-- POST fin/count {owner_kind, boat_id?, holder_id?, account_id?, kind, lines:[{currency, counted}], note?, client_key}
create or replace function fin.kasa_count_open(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean;
  v_owner text := p ->> 'owner_kind'; v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_holder uuid := nullif(p ->> 'holder_id', '')::uuid; v_acct uuid := nullif(p ->> 'account_id', '')::uuid;
  v_kind text := coalesce(p ->> 'kind', 'cash'); v_key uuid := (p ->> 'client_key')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  c fin.count; l jsonb; v_cur text; v_id uuid; v_lines jsonb := '{}'; v_prev text; a fin.account;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null or v_owner not in ('boat','merkez','escrow','advance') or v_kind not in ('cash','bank') then
    perform fin._fail('bad_request', '{"field":"body"}');
  end if;
  select * into c from fin.count x where x.client_key = v_key;
  if found then
    if c.counted_by = v_uid then return jsonb_build_object('ok', true, 'replay', true, 'count', fin._kasa_count_json(c)); end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if v_owner = 'merkez' then v_boat := null; v_holder := null;
  elsif v_boat is null then perform fin._fail('bad_request', '{"field":"boat_id"}');
  end if;
  if v_owner in ('escrow','advance') then
    if v_holder is null then perform fin._fail('bad_request', '{"field":"holder_id"}'); end if;
    v_kind := 'cash';
  elsif v_owner = 'boat' then v_holder := null;
  end if;
  if not fin._kasa_count_party(v_owner, v_boat, v_holder, v_kind) then
    perform fin._deny('crm_guard_fin_role', 'Bu kasanın sayımına katılamazsın.');
  end if;
  if jsonb_typeof(p -> 'lines') <> 'array' or jsonb_array_length(p -> 'lines') = 0 or jsonb_array_length(p -> 'lines') > 8 then
    perform fin._fail('bad_lines');
  end if;
  if v_owner = 'merkez' and v_acct is not null and jsonb_array_length(p -> 'lines') <> 1 then perform fin._fail('bad_lines'); end if;
  perform pg_advisory_xact_lock(hashtextextended('fin_count:' || v_owner || coalesce(v_boat::text, '') || coalesce(v_holder::text, '') || v_kind, 0));
  if exists (select 1 from fin.count x where x.status = 'pending' and x.owner_kind = v_owner and x.boat_id is not distinct from v_boat
              and x.holder_profile_id is not distinct from v_holder and x.kind = v_kind) then
    perform fin._fail('count_pending');
  end if;
  v_prev := fin._kasa_with(true);
  for l in select e from jsonb_array_elements(p -> 'lines') e loop
    v_cur := l ->> 'currency';
    if v_cur is null or v_lines ? v_cur or not exists (select 1 from fin.currency x where x.code = v_cur) then perform fin._fail('bad_lines'); end if;
    if v_owner = 'merkez' and v_acct is not null then
      select * into a from fin.account x where x.id = v_acct;
      if not found or a.owner_kind <> 'merkez' or a.kind <> v_kind or a.currency <> v_cur then perform fin._fail('bad_account'); end if;
      v_id := a.id;
    else
      v_id := fin._kasa_account(v_owner, v_boat, v_holder, v_cur, v_kind);
      if v_id is null then perform fin._fail('bad_account'); end if;
    end if;
    v_lines := v_lines || jsonb_build_object(v_cur, jsonb_build_object('account_id', v_id, 'expected', fin._kasa_balance(v_id),
                                             'counted', fin._kasa_minor0(l ->> 'counted', 'counted', fin._cur_exp(v_cur))));
  end loop;
  insert into fin.count(owner_kind, boat_id, holder_profile_id, kind, lines, counted_by, note, client_key)
  values (v_owner, v_boat, v_holder, v_kind, v_lines, v_uid, v_note, v_key) returning * into c;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'count', fin._kasa_count_json(c));
end $$;

-- Bekleyen eski düzeltmeyi "superseded" yapıp yeni talep açar (birikmez, A2).
-- Talep eden = sayımı açan (iki taraflı sayımın onaylayanı düzeltmeyi onaylayabilsin); geçersiz kılan = sayımı onaylayan.
create or replace function fin._kasa_adjust_new(p_account uuid, p_target bigint, p_base bigint, p_source text, p_count uuid,
                                                p_reason text, p_uid uuid, p_key uuid, p_late int, p_by uuid) returns fin.adjust_request
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.adjust_request;
begin
  update fin.adjust_request x set status = 'superseded', decided_by = p_by, decided_at = now(),
         decision_note = 'Yeni sayımla geçersiz'
   where x.account_id = p_account and x.status = 'pending';
  insert into fin.adjust_request(account_id, target_minor, base_balance_minor, delta_minor, source, count_id, reason, late_entries,
                                 requested_by, client_key)
  values (p_account, p_target, p_base, p_target - p_base, p_source, p_count, p_reason, coalesce(p_late, 0), p_uid, p_key)
  returning * into r;
  return r;
end $$;

-- Sayımdan sonra girilmiş, sayım gününe ya da öncesine tarihli satır sayısı (onaylayıcıya uyarı).
create or replace function fin._kasa_late(p_account uuid, p_at timestamptz) returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select count(*)::int from fin.movement m
   where m.account_id = p_account and m.created_at > p_at and m.business_date <= (p_at at time zone 'Europe/Istanbul')::date
$$;

-- POST fin/count/:id/confirm|reject|withdraw
create or replace function fin.kasa_count_decide(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_id uuid := (p ->> 'id')::uuid; v_action text := p ->> 'action';
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  c fin.count; k text; l jsonb; r fin.adjust_request; v_adj uuid[] := '{}'; v_out jsonb := '[]'; v_prev text;
  v_owner uuid := public.app_owner_id(); a fin.account; v_approver boolean; v_base bigint;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_id is null or v_action not in ('confirm','reject','withdraw') then perform fin._fail('bad_request', '{"field":"action"}'); end if;
  select * into c from fin.count x where x.id = v_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if c.status <> 'pending' then
    if v_action = 'confirm' and c.status = 'confirmed' and c.confirmed_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'count', fin._kasa_count_json(c));
    end if;
    perform fin._fail('request_closed');
  end if;
  if v_action = 'withdraw' then
    if c.counted_by <> v_uid then perform fin._deny('crm_guard_fin_role', 'Sayımı yalnız açan geri çeker.'); end if;
  else
    if c.counted_by = v_uid then
      perform fin._deny('crm_guard_fin_self_confirm', 'Sayımı ikinci kişi onaylar; kendi sayımını onaylayamazsın.');
    end if;
    if not fin._kasa_count_party(c.owner_kind, c.boat_id, c.holder_profile_id, c.kind) then
      perform fin._deny('crm_guard_fin_role', 'Bu kasanın sayımına katılamazsın.');
    end if;
    if v_action = 'confirm' then
      if c.owner_kind = 'merkez' then
        -- Merkez kasa sorumlusu = sahip (Mert kararı, S-15): iki taraftan biri sahip olmalı.
        if v_owner is null or (v_owner <> v_uid and v_owner <> c.counted_by) then
          perform fin._deny('crm_guard_fin_role', 'Merkez sayımında kasa sorumlusu (sahip) taraflardan biri olmalı.');
        end if;
      elsif c.owner_kind in ('escrow','advance') then
        if c.holder_profile_id <> v_uid and c.holder_profile_id <> c.counted_by then
          perform fin._deny('crm_guard_fin_role', 'Emanet sayımında emanet sahibi taraflardan biri olmalı.');
        end if;
      else
        -- tekne kasası: en az bir taraf onaylayıcı (yönetici / ortak)
        select * into a from fin.account x where x.id = (select (e.l ->> 'account_id')::uuid from jsonb_each(c.lines) e(k, l) limit 1);
        v_approver := coalesce(fin._kasa_can_approve(a), false);
        if not v_approver and not exists (select 1 from public.profiles pr where pr.id = c.counted_by and pr.role::text = 'super_admin')
           and not exists (select 1 from public.boat_assignments ba where ba.user_id = c.counted_by and ba.boat_id = c.boat_id
                             and ba.role::text = 'partner') then
          perform fin._deny('crm_guard_fin_role', 'Tekne kasası sayımında taraflardan biri yönetici ya da ortak olmalı.');
        end if;
      end if;
    end if;
    if v_action = 'reject' and v_note is null then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  end if;
  v_prev := fin._kasa_with(true);
  if v_action = 'confirm' then
    for k, l in select e.k, e.l from jsonb_each(c.lines) e(k, l) order by e.k loop
      -- Taban = sayım açılışındaki beklenen + o hesaba sayım AÇILDIKTAN sonra yazılan düzeltme ('adjust') hareketleri. Düzeltme
      -- fiziksel para hareketi değil, aynı farkın kitaba işlenmesidir: arada onaylanan eski talep (ya da elle düzeltme) farkı zaten
      -- kapattıysa yeniden açılmaz (A2 "birikmez"). Gerçek hareketler (tahsilat, gider, transfer) tabana girmez, korunur (S-12).
      v_base := (l ->> 'expected')::bigint + coalesce((select sum(m.amount_minor) from fin.movement m
                  where m.account_id = (l ->> 'account_id')::uuid and m.kind = 'adjust' and m.created_at > c.counted_at), 0)::bigint;
      if (l ->> 'counted')::bigint <> v_base then
        r := fin._kasa_adjust_new((l ->> 'account_id')::uuid, (l ->> 'counted')::bigint, v_base, 'count', c.id,
               'Sayım farkı' || coalesce(' · ' || c.note, ''), c.counted_by,
               public.uuid_generate_v5(fin._ns(), 'count-adj:' || c.id::text || ':' || k),
               fin._kasa_late((l ->> 'account_id')::uuid, c.counted_at), v_uid);
        v_adj := v_adj || r.id;
        v_out := v_out || jsonb_build_array(to_jsonb(r));
      end if;
    end loop;
    update fin.count x set status = 'confirmed', confirmed_by = v_uid, confirmed_at = now(), decision_note = v_note, adjust_ids = v_adj
     where x.id = c.id returning * into c;
  else
    update fin.count x set status = case v_action when 'reject' then 'rejected' else 'withdrawn' end, decision_note = v_note
     where x.id = c.id returning * into c;
  end if;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'count', fin._kasa_count_json(c), 'adjusts', v_out);
end $$;

-- GET fin/counts {status?, boat_id?}
create or replace function fin.kasa_counts(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_status text := nullif(p ->> 'status', ''); v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(fin._kasa_count_json(c) order by c.counted_at desc)
      from (select * from fin.count x
             where (v_status is null or x.status = v_status) and (v_boat is null or x.boat_id = v_boat)
               and (v_admin or x.counted_by = v_uid or x.holder_profile_id = v_uid
                    or (x.owner_kind <> 'merkez' and fin._kasa_boat_role(x.boat_id) in ('partner','accountant'))
                    or (x.owner_kind = 'boat' and x.kind = 'cash' and fin._kasa_boat_role(x.boat_id) = 'captain'))
             order by x.counted_at desc limit 200) c), '[]'::jsonb));
end $$;

create or replace function fin._kasa_adjust_json(r fin.adjust_request) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(r) || jsonb_build_object(
    'account', (select fin._kasa_acc_json(a) from fin.account a where a.id = r.account_id),
    'requested_by_name', (select p.full_name from public.profiles p where p.id = r.requested_by),
    'decided_by_name', (select p.full_name from public.profiles p where p.id = r.decided_by))
$$;

-- POST fin/adjust {account_id, target, reason, client_key}: hedef bakiye; fark = hedef − o anki bakiye.
create or replace function fin.kasa_adjust_open(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  a fin.account; r fin.adjust_request; v_target bigint; v_base bigint; v_role text; v_prev text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  if v_reason is null or char_length(v_reason) > 500 then perform fin._fail('bad_reason'); end if;
  select * into r from fin.adjust_request x where x.client_key = v_key;
  if found then
    if r.requested_by = v_uid and r.account_id = (p ->> 'account_id')::uuid then
      return jsonb_build_object('ok', true, 'replay', true, 'adjust', fin._kasa_adjust_json(r));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  select * into a from fin.account x where x.id = (p ->> 'account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  v_role := fin._kasa_role(a);
  if not coalesce(v_role in ('admin','partner') or (v_role = 'captain' and a.owner_kind = 'boat' and a.kind = 'cash'), false) then
    perform fin._deny('crm_guard_fin_role', 'Bu kasa için düzeltme talebi açamazsın.');
  end if;
  if not a.active then perform fin._fail('account_inactive'); end if;
  perform fin._kasa_lock(array[a.id]);
  if exists (select 1 from fin.adjust_request x where x.account_id = a.id and x.status = 'pending') then
    perform fin._fail('adjust_pending');
  end if;
  -- hedef işaretli olabilir (emanet hesabı para üstü/iade yüzünden eksi olabilir): "-100" → −100,00
  v_target := case when left(btrim(coalesce(p ->> 'target', '')), 1) = '-'
                   then -fin._kasa_minor0(substr(btrim(p ->> 'target'), 2), 'target', fin._cur_exp(a.currency))
                   else fin._kasa_minor0(p ->> 'target', 'target', fin._cur_exp(a.currency)) end;
  v_base := fin._kasa_balance(a.id);
  if v_target = v_base then perform fin._fail('nothing_to_change'); end if;
  v_prev := fin._kasa_with(true);
  insert into fin.adjust_request(account_id, target_minor, base_balance_minor, delta_minor, source, reason, requested_by, client_key)
  values (a.id, v_target, v_base, v_target - v_base, 'manual', v_reason, v_uid, v_key) returning * into r;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'adjust', fin._kasa_adjust_json(r));
end $$;

-- POST fin/adjust/:id/approve|reject|withdraw {allow_negative?, note?}: onayda fark AYNEN 'adjust' hareketi.
create or replace function fin.kasa_adjust_decide(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_id uuid := (p ->> 'id')::uuid; v_action text := p ->> 'action';
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_allow boolean := coalesce((p ->> 'allow_negative')::boolean, false);
  r fin.adjust_request; a fin.account; v_neg boolean := false; v_rate jsonb; v_try bigint; v fin.movement; v_prev text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_id is null or v_action not in ('approve','reject','withdraw') then perform fin._fail('bad_request', '{"field":"action"}'); end if;
  select * into r from fin.adjust_request x where x.id = v_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into a from fin.account x where x.id = r.account_id;
  if r.status <> 'pending' then
    if v_action = 'approve' and r.status = 'approved' and r.decided_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'adjust', fin._kasa_adjust_json(r),
        'movement', (select fin._kasa_row_json(m) from fin.movement m where m.id = r.movement_id));
    end if;
    perform fin._fail('request_closed');
  end if;
  if v_action = 'withdraw' then
    if r.requested_by <> v_uid then perform fin._deny('crm_guard_fin_role', 'Talebi yalnız açan geri çeker.'); end if;
  else
    if not fin._kasa_can_approve(a) then
      perform fin._deny('crm_guard_fin_role', 'Düzeltmeyi yalnız yönetici ya da teknenin ortağı onaylar (Merkez: yönetici).');
    end if;
    if r.requested_by = v_uid and not v_admin then
      perform fin._deny('crm_guard_fin_self_approve', 'Kendi talebini onaylayamazsın.');
    end if;
    if v_action = 'reject' and v_note is null then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  end if;
  v_prev := fin._kasa_with(true);
  if v_action = 'approve' then
    perform fin._kasa_lock(array[a.id]);
    if r.delta_minor < 0 then v_neg := fin._kasa_check_out(a, -r.delta_minor, v_allow); end if;
    v_rate := fin._kasa_rate(a.currency, fin._today());
    v_try := fin.convert_minor(r.delta_minor, (v_rate ->> 'rate')::numeric, false, fin._cur_exp(a.currency), 2);
    v := fin._kasa_leg(a, 'adjust', r.delta_minor, v_try, v_rate, fin._today(), v_uid,
                       public.uuid_generate_v5(fin._ns(), 'adjust:' || r.id::text), null, 'Kasa düzeltmesi: ' || r.reason);
    v.negative_ok := case when v_neg then true end;
    v := fin._kasa_insert(v);
    update fin.adjust_request x set status = 'approved', decided_by = v_uid, decided_at = now(), decision_note = v_note,
           movement_id = v.id, late_entries = greatest(x.late_entries, fin._kasa_late(a.id, x.requested_at))
     where x.id = r.id returning * into r;
  else
    update fin.adjust_request x set status = case v_action when 'reject' then 'rejected' else 'withdrawn' end,
           decided_by = v_uid, decided_at = now(), decision_note = v_note
     where x.id = r.id returning * into r;
  end if;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'adjust', fin._kasa_adjust_json(r),
                            'movement', case when v.id is not null then fin._kasa_row_json(v) end);
end $$;

-- GET fin/adjusts {status?, boat_id?}
create or replace function fin.kasa_adjusts(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_status text := nullif(p ->> 'status', ''); v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(fin._kasa_adjust_json(r) order by r.requested_at desc)
      from (select x.* from fin.adjust_request x join fin.account a on a.id = x.account_id
             where (v_status is null or x.status = v_status) and (v_boat is null or a.boat_id = v_boat)
               and (x.requested_by = v_uid or fin._kasa_role(a) is not null)
             order by x.requested_at desc limit 200) r), '[]'::jsonb));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 10 Transfer, bozdurma, kasa ters kaydı (§4.10)
-- ─────────────────────────────────────────────────────────────────────────────
-- Transfer yolu izinli mi (§4.7). Hata: route_not_allowed (422) / escrow_not_spendable (422) / crm_guard_fin_role (403).
create or replace function fin._kasa_route(f fin.account, t fin.account) returns void
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare rf text := fin._kasa_boat_role(f.boat_id); rt text := fin._kasa_boat_role(t.boat_id);
begin
  if f.owner_kind = 'escrow' then perform fin._fail('escrow_not_spendable'); end if;
  if f.owner_kind = 'advance' then perform fin._fail('route_not_allowed'); end if;
  if t.owner_kind in ('escrow','advance') then
    if not (f.owner_kind = 'boat' and f.kind = 'cash' and f.boat_id = t.boat_id) then perform fin._fail('route_not_allowed'); end if;
    if not coalesce(rf in ('admin','partner','captain'), false) then
      perform fin._deny('crm_guard_fin_role', 'Avans / emanet tamamlama yalnız yönetici, ortak ya da kaptan.');
    end if;
    return;
  end if;
  if f.owner_kind = 'merkez' or t.owner_kind = 'merkez' then
    if not coalesce(public.app_is_admin(), false) then
      perform fin._deny('crm_guard_fin_role', 'Merkez kasasıyla transferi yalnız yönetici yapar.');
    end if;
    return;
  end if;
  if not (coalesce(rf in ('admin','partner'), false) and coalesce(rt in ('admin','partner'), false)) then
    perform fin._deny('crm_guard_fin_role', 'Bu kasalar arasında transfer yetkin yok (yönetici ya da iki teknede de ortak).');
  end if;
end $$;

-- POST fin/transfer {from_account_id, to_account_id | to_advance_holder_id, amount, note?, business_date?, allow_negative?, client_key}
-- to_advance_holder_id: kaynağın teknesinde o kişinin avans hesabı (yoksa açılır) — "Avans ver" ilk kez verilirken.
create or replace function fin.kasa_transfer(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_from uuid := (p ->> 'from_account_id')::uuid; v_to uuid := nullif(p ->> 'to_account_id', '')::uuid;
  v_adv uuid := nullif(p ->> 'to_advance_holder_id', '')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  f fin.account; t fin.account; v_amt bigint; v_date date; v_rate jsonb; v_try bigint; v_pair uuid; v_neg boolean;
  m1 fin.movement; m2 fin.movement; x fin.movement;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null or v_from is null or (v_to is null and v_adv is null) then perform fin._fail('bad_request', '{"field":"body"}'); end if;
  if v_to is null then
    select * into f from fin.account a where a.id = v_from;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    if f.owner_kind <> 'boat' or not exists (select 1 from public.profiles pr where pr.id = v_adv and pr.active is true) then
      perform fin._fail('route_not_allowed');
    end if;
    if not coalesce(fin._kasa_boat_role(f.boat_id) in ('admin','partner','captain'), false) then
      perform fin._deny('crm_guard_fin_role', 'Avans / emanet tamamlama yalnız yönetici, ortak ya da kaptan.');
    end if;
    v_to := fin._kasa_account('advance', f.boat_id, v_adv, f.currency, 'cash');
  end if;
  select * into x from fin.movement m where m.client_key = v_key;
  if found then
    if x.created_by = v_uid and x.kind = 'transfer' and x.account_id = v_from then
      return jsonb_build_object('ok', true, 'replay', true, 'pair_id', x.pair_id, 'movements', coalesce((
        select jsonb_agg(fin._kasa_row_json(m) order by m.amount_minor, m.id) from fin.movement m where m.pair_id = x.pair_id and m.kind = 'transfer'), '[]'));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if v_from = v_to then perform fin._fail('same_account'); end if;
  perform fin._kasa_lock(array[v_from, v_to]);
  select * into f from fin.account a where a.id = v_from;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into t from fin.account a where a.id = v_to;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  perform fin._kasa_route(f, t);
  if f.currency <> t.currency then perform fin._fail('currency_mismatch'); end if;
  if not f.active or not t.active then perform fin._fail('account_inactive'); end if;
  v_amt := fin._amount_minor_exp(p ->> 'amount', 'amount', fin._cur_exp(f.currency));
  v_date := fin._kasa_date(p ->> 'business_date', v_admin);
  v_neg := fin._kasa_check_out(f, v_amt, coalesce((p ->> 'allow_negative')::boolean, false));
  v_rate := fin._kasa_rate(f.currency, v_date);
  v_try := fin.convert_minor(v_amt, (v_rate ->> 'rate')::numeric, false, fin._cur_exp(f.currency), 2);
  v_pair := gen_random_uuid();
  m1 := fin._kasa_leg(f, 'transfer', -v_amt, -v_try, v_rate, v_date, v_uid, v_key, v_pair, v_note);
  m1.negative_ok := case when v_neg then true end;
  m1 := fin._kasa_insert(m1);
  m2 := fin._kasa_insert(fin._kasa_leg(t, 'transfer', v_amt, v_try, v_rate, v_date, v_uid,
                         public.uuid_generate_v5(fin._ns(), 'kasa-to:' || v_key::text), v_pair, v_note));
  return jsonb_build_object('ok', true, 'pair_id', v_pair, 'movements', jsonb_build_array(fin._kasa_row_json(m1), fin._kasa_row_json(m2)),
                            'balances', jsonb_build_object('from', fin._kasa_balance(f.id), 'to', fin._kasa_balance(t.id)));
end $$;

-- Bozdurma planı (öneri + bacak kurları). S-20: iki bacağın TL karşılığı aynı (TL tarafı varsa onun tutarı; yoksa kaynağın
-- değerlemesi); gerçek alınan tutar girilirse türetilen kur 'manual' (rate_base = TCMB değerleme kuru, karşılaştırma).
create or replace function fin._kasa_exchange_plan(f fin.account, t fin.account, p_from bigint, p_to bigint, p_date date) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  ef int := fin._cur_exp(f.currency); et int := fin._cur_exp(t.currency);
  ch text := case when f.kind = 'cash' then 'cash' else 'bank' end;
  rf jsonb := fin.fx_pick(p_date, f.currency, ch, 'value', 0);
  rt jsonb := fin.fx_pick(p_date, t.currency, ch, 'value', 0);
  v_to bigint := p_to; v_manual boolean := p_to is not null;
  tl_f bigint; tl_t bigint; v_anchor bigint; lf jsonb; lt jsonb; v_diff bigint;
begin
  if rf is not null then tl_f := fin.convert_minor(p_from, (rf ->> 'rate')::numeric, false, ef, 2); end if;
  if v_to is null then
    if rf is null or rt is null then
      perform fin._fail('rate_unavailable', jsonb_build_object('currency', case when rf is null then f.currency else t.currency end,
                                                               'health', fin.fx_health(p_date)));
    end if;
    v_to := fin.convert_minor(tl_f, (rt ->> 'rate')::numeric, true, 2, et);
    if v_to <= 0 then perform fin._fail('bad_amount'); end if;
  end if;
  if rt is not null then tl_t := fin.convert_minor(v_to, (rt ->> 'rate')::numeric, false, et, 2); end if;
  v_anchor := case when f.currency = 'TRY' then p_from when t.currency = 'TRY' then v_to else tl_f end;
  if v_anchor is null then
    perform fin._fail('rate_unavailable', jsonb_build_object('currency', f.currency, 'health', fin.fx_health(p_date)));
  end if;
  -- kaynak bacak
  if f.currency = 'TRY' then lf := jsonb_build_object('rate', 1, 'rate_source', 'booking');
  elsif v_anchor = tl_f then
    lf := jsonb_build_object('rate', (rf ->> 'rate')::numeric, 'rate_source', rf ->> 'source', 'rate_base', (rf ->> 'base')::numeric,
                             'margin_pct', 0, 'bulletin_date', rf ->> 'bulletin_date', 'rate_fetched_at', rf ->> 'fetched_at');
  else
    lf := jsonb_strip_nulls(jsonb_build_object('rate', trim_scale(round((v_anchor::numeric / 100) / (p_from::numeric / power(10::numeric, ef)), 10)),
                             'rate_source', 'manual', 'rate_base', (rf ->> 'base')::numeric, 'rate_fetched_at', now(),
                             'rate_entered_by', public.app_active_uid()));
  end if;
  -- hedef bacak
  if t.currency = 'TRY' then lt := jsonb_build_object('rate', 1, 'rate_source', 'booking');
  elsif not v_manual then
    lt := jsonb_build_object('rate', (rt ->> 'rate')::numeric, 'rate_source', rt ->> 'source', 'rate_base', (rt ->> 'base')::numeric,
                             'margin_pct', 0, 'bulletin_date', rt ->> 'bulletin_date', 'rate_fetched_at', rt ->> 'fetched_at');
  else
    lt := jsonb_strip_nulls(jsonb_build_object('rate', trim_scale(round((v_anchor::numeric / 100) / (v_to::numeric / power(10::numeric, et)), 10)),
                             'rate_source', 'manual', 'rate_base', (rt ->> 'base')::numeric, 'rate_fetched_at', now(),
                             'rate_entered_by', public.app_active_uid()));
  end if;
  if tl_f is not null and tl_t is not null then v_diff := tl_t - tl_f; end if;
  return jsonb_build_object('from_amount_minor', p_from, 'to_amount_minor', v_to, 'try_minor', v_anchor, 'manual', v_manual,
    'from_rate', lf, 'to_rate', lt, 'rate', case when rf is not null and rt is not null then trim_scale(round((rf ->> 'rate')::numeric / (rt ->> 'rate')::numeric, 8)) end,
    'rate_base', coalesce(rt ->> 'base', rf ->> 'base'), 'source', coalesce(rt ->> 'source', rf ->> 'source'),
    'bulletin_date', coalesce(rf ->> 'bulletin_date', rt ->> 'bulletin_date'), 'fx_diff_try_minor', v_diff,
    'health', fin.fx_health(p_date));
end $$;

-- Bozdurma yolu: farklı para birimi, aynı sahip (aynı tekne ya da Merkez), kişi hesabı yok; rol §4.7.
create or replace function fin._kasa_exchange_check(f fin.account, t fin.account) returns void
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r text := fin._kasa_boat_role(f.boat_id);
begin
  if f.id = t.id then perform fin._fail('same_account'); end if;
  if f.owner_kind = 'escrow' then perform fin._fail('escrow_not_spendable'); end if;
  if f.owner_kind not in ('boat','merkez') or t.owner_kind <> f.owner_kind or f.boat_id is distinct from t.boat_id then
    perform fin._fail('route_not_allowed');
  end if;
  if f.currency = t.currency then perform fin._fail('currency_mismatch'); end if;
  if f.owner_kind = 'merkez' then
    if not coalesce(public.app_is_admin(), false) then perform fin._deny('crm_guard_fin_role', 'Merkez kasasında bozdurmayı yalnız yönetici yapar.'); end if;
  elsif not coalesce(r in ('admin','partner') or (r = 'captain' and f.kind = 'cash' and t.kind = 'cash'), false) then
    perform fin._deny('crm_guard_fin_role', 'Bozdurma yetkin yok (yönetici, ortak; kaptan yalnız tekne nakit kasasında).');
  end if;
end $$;

-- GET fin/exchange/quote {from_account_id, to_account_id, from_amount}
create or replace function fin.kasa_exchange_quote(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; f fin.account; t fin.account;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  select * into f from fin.account a where a.id = (p ->> 'from_account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into t from fin.account a where a.id = (p ->> 'to_account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  perform fin._kasa_exchange_check(f, t);
  return fin._kasa_exchange_plan(f, t, fin._amount_minor_exp(p ->> 'from_amount', 'amount', fin._cur_exp(f.currency)), null, fin._today());
end $$;

-- POST fin/exchange {from_account_id, to_account_id, from_amount, to_amount?, allow_negative?, note?, client_key}
create or replace function fin.kasa_exchange(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  f fin.account; t fin.account; v_from bigint; v_to bigint; v_plan jsonb; v_date date := fin._today(); v_pair uuid; v_neg boolean;
  m1 fin.movement; m2 fin.movement; x fin.movement;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  select * into x from fin.movement m where m.client_key = v_key;
  if found then
    if x.created_by = v_uid and x.kind = 'exchange' and x.account_id = (p ->> 'from_account_id')::uuid then
      return jsonb_build_object('ok', true, 'replay', true, 'pair_id', x.pair_id, 'movements', coalesce((
        select jsonb_agg(fin._kasa_row_json(m) order by m.amount_minor, m.id) from fin.movement m where m.pair_id = x.pair_id and m.kind = 'exchange'), '[]'));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  perform fin._kasa_lock(array[(p ->> 'from_account_id')::uuid, (p ->> 'to_account_id')::uuid]);
  select * into f from fin.account a where a.id = (p ->> 'from_account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into t from fin.account a where a.id = (p ->> 'to_account_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  perform fin._kasa_exchange_check(f, t);
  if not f.active or not t.active then perform fin._fail('account_inactive'); end if;
  v_from := fin._amount_minor_exp(p ->> 'from_amount', 'amount', fin._cur_exp(f.currency));
  if nullif(p ->> 'to_amount', '') is not null then
    v_to := fin._amount_minor_exp(p ->> 'to_amount', 'to_amount', fin._cur_exp(t.currency));
  end if;
  v_neg := fin._kasa_check_out(f, v_from, coalesce((p ->> 'allow_negative')::boolean, false));
  v_plan := fin._kasa_exchange_plan(f, t, v_from, v_to, v_date);
  v_to := (v_plan ->> 'to_amount_minor')::bigint;
  v_pair := gen_random_uuid();
  m1 := fin._kasa_leg(f, 'exchange', -v_from, -(v_plan ->> 'try_minor')::bigint, v_plan -> 'from_rate', v_date, v_uid, v_key, v_pair, v_note);
  m1.negative_ok := case when v_neg then true end;
  m1 := fin._kasa_insert(m1);
  m2 := fin._kasa_insert(fin._kasa_leg(t, 'exchange', v_to, (v_plan ->> 'try_minor')::bigint, v_plan -> 'to_rate', v_date, v_uid,
                         public.uuid_generate_v5(fin._ns(), 'kasa-to:' || v_key::text), v_pair, v_note));
  return jsonb_build_object('ok', true, 'pair_id', v_pair, 'movements', jsonb_build_array(fin._kasa_row_json(m1), fin._kasa_row_json(m2)),
                            'fx_diff_try_minor', v_plan -> 'fx_diff_try_minor', 'plan', v_plan);
end $$;

-- POST fin/kasa/reverse {movement_id, reason, allow_negative?, client_key}: transfer / bozdurma / teslim grubunun bütün canlı
-- bacakları. adjust ve expense_payment bu uçla ters kaydedilmez (reverse_instead).
create or replace function fin.kasa_reverse(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_allow boolean := coalesce((p ->> 'allow_negative')::boolean, false);
  o fin.movement; leg fin.movement; a fin.account; v fin.movement; v_out jsonb := '[]'; v_ids uuid[]; v_neg boolean; v_prev text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  if v_reason is null or char_length(v_reason) > 500 then perform fin._fail('bad_reason'); end if;
  select * into o from fin.movement m where m.id = (p ->> 'movement_id')::uuid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if o.kind = 'reversal' or o.kind in ('adjust','expense_payment') then perform fin._fail('reverse_instead'); end if;
  if o.kind not in ('transfer','exchange','handover') then perform fin._fail('reverse_instead'); end if;
  -- tekrar
  if exists (select 1 from fin.movement m where m.client_key = public.uuid_generate_v5(fin._ns(), 'kasa-rev:' || v_key::text || ':' || o.id::text)) then
    return jsonb_build_object('ok', true, 'replay', true, 'movements', coalesce((
      select jsonb_agg(fin._kasa_row_json(m) order by m.created_at, m.id) from fin.movement m join fin.movement x on x.id = m.reverses_id
       where x.pair_id = o.pair_id and m.created_by = v_uid
         and m.client_key = public.uuid_generate_v5(fin._ns(), 'kasa-rev:' || v_key::text || ':' || x.id::text)), '[]'));
  end if;
  -- yetki: yönetici; ortak yalnız Merkez bacağı yoksa ve bütün bacakların teknesinde ortaksa
  if not v_admin then
    if exists (select 1 from fin.movement m join fin.account x on x.id = m.account_id
                where m.pair_id = o.pair_id and m.kind = o.kind
                  and (x.owner_kind = 'merkez' or coalesce(public.app_boat_role(x.boat_id)::text, '') <> 'partner')) then
      perform fin._deny('crm_guard_fin_role', 'Kasa ters kaydını yalnız yönetici ya da teknenin ortağı yapar (Merkez bacağı: yönetici).');
    end if;
  end if;
  v_ids := array(select m.account_id from fin.movement m where m.pair_id = o.pair_id and m.kind = o.kind);
  perform fin._kasa_lock(v_ids);
  if not exists (select 1 from fin.movement m where m.pair_id = o.pair_id and m.kind = o.kind
                  and not exists (select 1 from fin.movement r where r.reverses_id = m.id)) then
    perform fin._fail('already_reversed');
  end if;
  for leg in select m.* from fin.movement m
              where m.pair_id = o.pair_id and m.kind = o.kind and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
              order by m.amount_minor desc, m.id loop
    select * into a from fin.account x where x.id = leg.account_id;
    v_neg := false;
    if leg.amount_minor > 0 then v_neg := fin._kasa_check_out(a, leg.amount_minor, v_allow); end if;
    v := fin._kasa_rev_row(leg, v_uid, public.uuid_generate_v5(fin._ns(), 'kasa-rev:' || v_key::text || ':' || leg.id::text), v_reason);
    v.negative_ok := case when v_neg then true end;
    v := fin._kasa_insert(v);
    v_out := v_out || jsonb_build_array(fin._kasa_row_json(v));
  end loop;
  if o.kind = 'handover' then
    v_prev := fin._kasa_with(true);
    update fin.handover h set status = 'reversed' where h.id = o.pair_id and h.status = 'confirmed';
    perform fin._kasa_with(v_prev = '1');
  end if;
  return jsonb_build_object('ok', true, 'movements', v_out);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 11 Gider: ödeme kaynağı, onay, düzelt, ödeme listesi, eşitleme (§4.8)
-- ─────────────────────────────────────────────────────────────────────────────
-- GET fin/expense/sources {expense_id} | {boat_id?, currency}: seçilebilir kaynaklar (planlayan ya da onaylayan gözüyle).
create or replace function fin.kasa_sources(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; e public.expenses; v_boat uuid; v_cur text; v_creator uuid; v_mode text; v_planned uuid;
  v_adv uuid;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if nullif(p ->> 'expense_id', '') is not null then
    select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    v_boat := e.boat_id; v_cur := e.currency; v_creator := e.created_by;
    select s.account_id into v_planned from fin.expense_source s where s.expense_id = e.id;
    if not (v_admin or coalesce(e.created_by = v_uid, false) or fin._kasa_exp_can_approve(e.boat_id)) then
      perform fin._deny('crm_guard_fin_role', 'Bu giderin ödeme kaynağını göremezsin.');
    end if;
  else
    v_boat := nullif(p ->> 'boat_id', '')::uuid; v_cur := p ->> 'currency'; v_creator := v_uid;
    if v_boat is null and not v_admin then perform fin._deny('crm_guard_fin_role', 'Merkez gideri yalnız yönetici içindir.'); end if;
    if v_boat is not null and not v_admin and public.app_boat_role(v_boat) is null then
      perform fin._deny('crm_guard_fin_role', 'Bu teknede yetkin yok.');
    end if;
  end if;
  if not exists (select 1 from fin.currency c where c.code = v_cur) then perform fin._fail('bad_currency'); end if;
  v_mode := case when fin._kasa_exp_can_approve(v_boat) then 'pay' else 'plan' end;
  -- gideri girenin avans hesabı (tembel; yoksa açılır) — "Avansımdan"
  if v_boat is not null and v_creator is not null then
    v_adv := fin._kasa_account('advance', v_boat, v_creator, v_cur, 'cash');
  end if;
  if v_boat is not null then
    perform fin._kasa_account('boat', v_boat, null, v_cur, 'cash');
    perform fin._kasa_account('boat', v_boat, null, v_cur, 'bank');
  end if;
  return jsonb_build_object('planned_account_id', v_planned, 'mode', v_mode, 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('account_id', a.id, 'label', fin._kasa_label(a), 'owner_kind', a.owner_kind, 'kind', a.kind,
                                        'currency', a.currency, 'holder_id', a.holder_profile_id, 'is_default', a.is_default,
                                        'balance_minor', case when fin._kasa_role(a) is not null then fin._kasa_balance(a.id) end)
                     order by case a.owner_kind when 'advance' then 0 when 'boat' then 1 else 2 end, a.kind, a.label)
      from fin.account a
     where a.active and a.currency = v_cur
       and fin._kasa_source_err(a, v_boat, v_cur, v_creator, v_mode) is null), '[]'::jsonb));
end $$;

-- POST fin/expense/:id/payment {expense_id, account_id|null, allow_negative?, client_key}
create or replace function fin.expense_payment_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_acct uuid := nullif(p ->> 'account_id', '')::uuid; v_allow boolean := coalesce((p ->> 'allow_negative')::boolean, false);
  e public.expenses; a fin.account; live fin.movement; v fin.movement; v_err text; v_out jsonb := '[]'; v_prev text; v_neg boolean;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if v_acct is not null then select * into a from fin.account x where x.id = v_acct; end if;
  if e.status::text = 'pending' then
    if not (coalesce(e.created_by = v_uid, false) or fin._kasa_exp_can_approve(e.boat_id)) then
      perform fin._deny('crm_guard_fin_role', 'Ödeme kaynağını gideri giren ya da onaylayan seçer.');
    end if;
    if v_acct is not null then
      v_err := fin._kasa_source_err(a, e.boat_id, e.currency, e.created_by,
                                    case when fin._kasa_exp_can_approve(e.boat_id) then 'pay' else 'plan' end);
      if v_err is not null then perform fin._fail(v_err); end if;
    end if;
    v_prev := fin._kasa_with(true);
    insert into fin.expense_source(expense_id, account_id, set_by) values (e.id, v_acct, v_uid)
    on conflict (expense_id) do update set account_id = excluded.account_id, set_by = excluded.set_by, set_at = now();
    perform fin._kasa_with(v_prev = '1');
    return jsonb_build_object('ok', true, 'expense_id', e.id, 'planned', v_acct);
  end if;
  if e.status::text <> 'approved' then perform fin._fail('not_pending', jsonb_build_object('status', e.status)); end if;
  select * into v from fin.movement m where m.client_key = v_key;
  if found then
    if v.expense_id = e.id and v.created_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'movements', jsonb_build_array(fin._kasa_row_json(v)));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if not fin._kasa_exp_can_approve(e.boat_id) then
    perform fin._deny('crm_guard_fin_role', 'Onaylı giderin ödeme kaynağını yalnız yönetici ya da teknenin ortağı değiştirir.');
  end if;
  if v_acct is not null then
    v_err := fin._kasa_source_err(a, e.boat_id, e.currency, e.created_by, 'pay');
    if v_err is not null then perform fin._fail(v_err); end if;
  end if;
  live := fin._expense_live(e.id);
  if live.account_id is not distinct from v_acct then
    return jsonb_build_object('ok', true, 'unchanged', true, 'movements', '[]'::jsonb);
  end if;
  if least(e.date, fin._today()) < fin._kasa_milat() then perform fin._fail('before_milat'); end if;
  perform fin._kasa_lock(array_remove(array[live.account_id, v_acct], null));
  if live.id is not null then
    v := fin._kasa_insert(fin._kasa_rev_row(live, v_uid, public.uuid_generate_v5(fin._ns(), 'exp-src-rev:' || v_key::text), 'Ödeme kaynağı değişti'));
    v_out := v_out || jsonb_build_array(fin._kasa_row_json(v));
  end if;
  if v_acct is not null then
    v_neg := fin._kasa_check_out(a, round(e.amount * power(10::numeric, fin._cur_exp(e.currency)))::bigint, v_allow);
    v := fin._expense_pay(e, v_acct, v_uid, v_key, v_neg);
    if v.id is not null then v_out := v_out || jsonb_build_array(fin._kasa_row_json(v)); end if;
  end if;
  return jsonb_build_object('ok', true, 'expense_id', e.id, 'movements', v_out);
end $$;

-- POST fin/expense/:id/approve {expense_id, account_id?, allow_negative?, client_key}
create or replace function fin.expense_approve(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_allow boolean := coalesce((p ->> 'allow_negative')::boolean, false);
  e public.expenses; a fin.account; v fin.movement; v_src uuid; v_err text; v_neg boolean := false; v_before boolean;
  v_prev text; v_amt bigint;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into v from fin.movement m where m.client_key = v_key;
  if found then
    if v.expense_id = e.id and v.created_by = v_uid and v.kind = 'expense_payment' then
      return jsonb_build_object('ok', true, 'replay', true, 'expense_id', e.id, 'status', e.status, 'movement', fin._kasa_row_json(v), 'kasa', 'paid');
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if e.status::text <> 'pending' then perform fin._fail('not_pending', jsonb_build_object('status', e.status)); end if;
  if not fin._kasa_exp_can_approve(e.boat_id) then
    perform fin._deny('crm_guard_fin_role', 'Gideri yalnız yönetici ya da teknenin ortağı onaylar (Merkez gideri: yönetici).');
  end if;
  v_src := case when p ? 'account_id' then nullif(p ->> 'account_id', '')::uuid
                else (select s.account_id from fin.expense_source s where s.expense_id = e.id) end;
  v_before := least(e.date, fin._today()) < fin._kasa_milat();
  v_amt := round(e.amount * power(10::numeric, fin._cur_exp(e.currency)))::bigint;
  if v_src is not null then
    perform fin._kasa_lock(array[v_src]);
    select * into a from fin.account x where x.id = v_src;
    v_err := fin._kasa_source_err(a, e.boat_id, e.currency, e.created_by, 'pay');
    if v_err is not null then perform fin._fail(v_err); end if;
    if not v_before then v_neg := fin._kasa_check_out(a, v_amt, v_allow); end if;
  end if;
  v_prev := current_setting('cy.fin_expense', true);
  perform set_config('cy.fin_expense', '1', true);
  update public.expenses x set status = 'approved', approved_by = v_uid, approved_at = now() where x.id = e.id returning * into e;
  perform set_config('cy.fin_expense', coalesce(v_prev, ''), true);
  if v_src is not null and not v_before then v := fin._expense_pay(e, v_src, v_uid, v_key, v_neg); else v := null; end if;
  return jsonb_build_object('ok', true, 'expense_id', e.id, 'status', 'approved',
    'movement', case when v.id is not null then fin._kasa_row_json(v) end,
    'kasa', case when v_before then 'before_milat' when v.id is not null then 'paid' else 'unpaid' end);
end $$;

-- Merkez dağıtımını giderle tutarlı tutar (inceleme R2): gider tekneye atandıysa, para birimi değiştiyse ya da dağıtım toplamı
-- yeni tutarı aşıyorsa satırlar silinir (dağıtım yeniden yapılır). Silinen satır sayısını döner. fin.expense_amend ve
-- 0039 fin.expenses_kasa_sync (geri alma / sistem / REST yolları) çağırır. F4 iptali (status) satırlara dokunmaz ("Geri al" için).
create or replace function fin._kasa_alloc_prune(p_old_currency text, n public.expenses) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_n int := 0; v_prev text;
begin
  if not exists (select 1 from fin.merkez_allocation ma where ma.expense_id = n.id) then return 0; end if;
  if n.boat_id is not null or n.currency is distinct from p_old_currency
     or (select sum(ma.amount_minor) from fin.merkez_allocation ma where ma.expense_id = n.id)
        > round(n.amount * power(10::numeric, fin._cur_exp(n.currency)))::bigint then
    v_prev := fin._kasa_with(true);
    delete from fin.merkez_allocation ma where ma.expense_id = n.id;
    get diagnostics v_n = row_count;
    perform fin._kasa_with(v_prev = '1');
  end if;
  return v_n;
end $$;

-- POST fin/expense/:id/amend {expense_id, amount?, currency?, exchange_rate?, boat_id? | merkez?, account_id?, reason,
-- allow_negative?, client_key}: yalnız onaylı gider; canlı ödeme ters kaydedilir, yeni tutarla yeniden yazılır (A1).
create or replace function fin.expense_amend(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_key uuid := (p ->> 'client_key')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_allow boolean := coalesce((p ->> 'allow_negative')::boolean, false);
  e public.expenses; n public.expenses; live fin.movement; v fin.movement; a fin.account; o fin.account;
  v_cur text; v_rate numeric; v_amount numeric; v_boat uuid; v_acct uuid; v_err text; v_neg boolean; v_out jsonb := '[]'; v_prev text;
  v_cleared int;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  if v_reason is null or char_length(v_reason) > 500 then perform fin._fail('bad_reason'); end if;
  select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into v from fin.movement m where m.client_key = v_key;
  if found then
    if v.expense_id = e.id and v.created_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'expense', to_jsonb(e), 'movements', jsonb_build_array(fin._kasa_row_json(v)));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if e.status::text <> 'approved' then perform fin._fail('not_pending', jsonb_build_object('status', e.status)); end if;
  v_boat := case when coalesce((p ->> 'merkez')::boolean, false) then null
                 when p ? 'boat_id' then nullif(p ->> 'boat_id', '')::uuid else e.boat_id end;
  if not fin._kasa_exp_can_approve(e.boat_id) or not fin._kasa_exp_can_approve(v_boat) then
    perform fin._deny('crm_guard_fin_role', 'Onaylı gideri yalnız yönetici ya da (eski ve yeni) teknenin ortağı düzeltir.');
  end if;
  v_cur := coalesce(nullif(p ->> 'currency', ''), e.currency);
  if not exists (select 1 from fin.currency c where c.code = v_cur and c.active) then perform fin._fail('bad_currency'); end if;
  v_amount := case when nullif(p ->> 'amount', '') is null then e.amount
                   else fin._amount_minor_exp(p ->> 'amount', 'amount', 2)::numeric / 100 end;
  v_rate := case when v_cur = 'TRY' then 1
                 when nullif(p ->> 'exchange_rate', '') is not null then fin._kasa_rate_num(p ->> 'exchange_rate')
                 when v_cur = e.currency then e.exchange_rate end;
  if v_rate is null or v_rate <= 0 then perform fin._fail('bad_request', '{"field":"exchange_rate"}'); end if;
  if v_amount = e.amount and v_cur = e.currency and v_rate = e.exchange_rate and v_boat is not distinct from e.boat_id
     and not (p ? 'account_id') then
    perform fin._fail('nothing_to_change');
  end if;
  live := fin._expense_live(e.id);
  -- yeni kaynak: istekteki; yoksa canlı ödemenin hesabı (para birimi değiştiyse aynı sahip/tekne/kişinin yeni para birimindeki)
  if p ? 'account_id' then v_acct := nullif(p ->> 'account_id', '')::uuid;
  elsif live.id is not null then
    select * into o from fin.account x where x.id = live.account_id;
    v_acct := case when o.currency = v_cur then o.id
                   when o.owner_kind = 'merkez' then fin._kasa_account('merkez', null, null, v_cur, o.kind)
                   else fin._kasa_account(o.owner_kind, o.boat_id, o.holder_profile_id, v_cur, o.kind) end;
  end if;
  if v_acct is not null then
    select * into a from fin.account x where x.id = v_acct;
    -- canlı ödemenin kendi kaynağı (tekne değişse de) geçerli; yeni seçilen kaynak yeni tekneye göre denetlenir
    if not (p ? 'account_id') and live.id is not null then
      if a.id is null or not a.active then perform fin._fail(case when a.id is null then 'bad_account' else 'account_inactive' end); end if;
    else
      v_err := fin._kasa_source_err(a, v_boat, v_cur, e.created_by, 'pay');
      if v_err is not null then perform fin._fail(v_err); end if;
    end if;
  end if;
  perform fin._kasa_lock(array_remove(array[live.account_id, v_acct], null));
  v_prev := current_setting('cy.fin_expense', true);
  perform set_config('cy.fin_expense', '1', true);
  update public.expenses x set amount = v_amount, currency = v_cur, exchange_rate = v_rate, amount_try = round(v_amount * v_rate, 2),
         boat_id = v_boat
   where x.id = e.id returning * into n;
  perform set_config('cy.fin_expense', coalesce(v_prev, ''), true);
  v_cleared := fin._kasa_alloc_prune(e.currency, n);
  if live.id is not null then
    v := fin._kasa_insert(fin._kasa_rev_row(live, v_uid, public.uuid_generate_v5(fin._ns(), 'exp-amend-rev:' || v_key::text),
                          'Gider düzeltildi: ' || v_reason));
    v_out := v_out || jsonb_build_array(fin._kasa_row_json(v));
  end if;
  if v_acct is not null and least(n.date, fin._today()) >= fin._kasa_milat() then
    v_neg := fin._kasa_check_out(a, round(n.amount * power(10::numeric, fin._cur_exp(n.currency)))::bigint, v_allow);
    v := fin._expense_pay(n, v_acct, v_uid, v_key, v_neg);
    if v.id is not null then v_out := v_out || jsonb_build_array(fin._kasa_row_json(v)); end if;
  end if;
  return jsonb_build_object('ok', true, 'expense', to_jsonb(n), 'movements', v_out, 'allocations_cleared', v_cleared);
end $$;

-- Kur dizesi (en çok 6 ondalık, > 0).
create or replace function fin._kasa_rate_num(p text) returns numeric
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v numeric;
begin
  begin v := btrim(p)::numeric; exception when others then v := null; end;
  if v is null or v <= 0 or v >= 1000000 or v * 10000 <> trunc(v * 10000) then
    perform fin._fail('bad_request', '{"field":"exchange_rate"}');
  end if;
  return v;
end $$;

-- GET fin/expense/payments {from, to, boat_id?}: Giderler listesinin "Ödeme" sütunu (tek istek).
create or replace function fin.expense_payments(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_boats uuid[];
  v_from date := coalesce(nullif(p ->> 'from', '')::date, date_trunc('month', fin._today())::date);
  v_to date := coalesce(nullif(p ->> 'to', '')::date, fin._today());
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  if not v_admin then v_boats := public.app_boat_ids_with('{partner,accountant,captain,crew}'::public.boat_role[]); end if;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(jsonb_build_object('expense_id', e.id, 'account_id', lv.account_id,
                                        'account_label', (select fin._kasa_label(a) from fin.account a where a.id = lv.account_id),
                                        'live_movement_id', lv.id, 'planned_account_id', s.account_id,
                                        'planned_label', (select fin._kasa_label(a) from fin.account a where a.id = s.account_id),
                                        'allocated_minor', (select sum(ma.amount_minor) from fin.merkez_allocation ma
                                                             where ma.expense_id = e.id and e.status::text = 'approved' and e.boat_id is null)))
      from public.expenses e
      left join lateral (select m.id, m.account_id from fin.movement m
                          where m.expense_id = e.id and m.kind = 'expense_payment'
                            and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
                          order by m.created_at desc limit 1) lv on true
      left join fin.expense_source s on s.expense_id = e.id
     where e.date between v_from and v_to and (v_boat is null or e.boat_id = v_boat)
       and (v_admin or e.boat_id = any(v_boats) or e.created_by = v_uid)
       and (lv.id is not null or s.expense_id is not null or e.boat_id is null)), '[]'::jsonb));
end $$;

-- POST fin/expense/:id/resync (yönetici): giderin ödemesini durumuna eşitler (reconcile (1)/(2)).
create or replace function fin.expense_resync(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; e public.expenses; live fin.movement; o fin.account; v_acct uuid; v fin.movement; n int := 0;
  v_amt bigint;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Eşitleme yalnız yönetici içindir.'); end if;
  select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  live := fin._expense_live(e.id);
  if live.id is null then return jsonb_build_object('ok', true, 'changed', 0); end if;
  v_amt := round(e.amount * power(10::numeric, fin._cur_exp(e.currency)))::bigint;
  if e.status::text <> 'approved' then
    n := fin._expense_unpay(e, v_uid, 'Eşitleme: gider onaylı değil', 'exp-resync:' || gen_random_uuid()::text);
  elsif live.currency <> e.currency or -live.amount_minor <> v_amt then
    select * into o from fin.account x where x.id = live.account_id;
    v_acct := case when o.currency = e.currency then o.id
                   when o.owner_kind = 'merkez' then fin._kasa_account('merkez', null, null, e.currency, o.kind)
                   else fin._kasa_account(o.owner_kind, o.boat_id, o.holder_profile_id, e.currency, o.kind) end;
    perform fin._kasa_lock(array_remove(array[live.account_id, v_acct], null));
    n := fin._expense_unpay(e, v_uid, 'Eşitleme: tutar değişti', 'exp-resync:' || gen_random_uuid()::text);
    v := fin._expense_pay(e, v_acct, v_uid, gen_random_uuid(), null);
    if v.id is not null then n := n + 1; end if;
  end if;
  return jsonb_build_object('ok', true, 'changed', n);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 12 Merkez gideri dağıtımı (S8; yalnız kayıt)
-- ─────────────────────────────────────────────────────────────────────────────
-- POST fin/merkez/allocate {expense_id, lines:[{boat_id, amount}], client_key}: mevcut dağıtımı tamamen değiştirir.
create or replace function fin.merkez_allocate(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare v_uid uuid; v_admin boolean; e public.expenses; l jsonb; v_sum bigint := 0; v_amt bigint; v_seen uuid[] := '{}';
  v_prev text; v_boat uuid; v_exp int;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Merkez gideri dağıtımını yalnız yönetici yapar.'); end if;
  select * into e from public.expenses x where x.id = (p ->> 'expense_id')::uuid for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if e.boat_id is not null then perform fin._fail('not_merkez'); end if;
  if e.status::text <> 'approved' then perform fin._fail('not_pending', jsonb_build_object('status', e.status)); end if;
  if jsonb_typeof(p -> 'lines') <> 'array' or jsonb_array_length(p -> 'lines') > 50 then perform fin._fail('bad_lines'); end if;
  v_exp := fin._cur_exp(e.currency);
  v_prev := fin._kasa_with(true);
  delete from fin.merkez_allocation a where a.expense_id = e.id;
  for l in select x from jsonb_array_elements(p -> 'lines') x loop
    v_boat := (l ->> 'boat_id')::uuid;
    if v_boat is null or v_boat = any(v_seen) or not exists (select 1 from public.boats b where b.id = v_boat) then perform fin._fail('bad_lines'); end if;
    v_seen := v_seen || v_boat;
    v_amt := fin._amount_minor_exp(l ->> 'amount', 'amount', v_exp);
    v_sum := v_sum + v_amt;
    insert into fin.merkez_allocation(expense_id, boat_id, amount_minor, set_by) values (e.id, v_boat, v_amt, v_uid);
  end loop;
  if v_sum > round(e.amount * power(10::numeric, v_exp))::bigint then
    perform fin._fail('allocation_exceeds', jsonb_build_object('sum_minor', v_sum, 'amount_minor', round(e.amount * power(10::numeric, v_exp))::bigint));
  end if;
  perform fin._kasa_with(v_prev = '1');
  return jsonb_build_object('ok', true, 'expense_id', e.id, 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('boat_id', a.boat_id, 'boat_name', b.name, 'amount_minor', a.amount_minor) order by b.name)
      from fin.merkez_allocation a join public.boats b on b.id = a.boat_id where a.expense_id = e.id), '[]'::jsonb));
end $$;

-- GET fin/merkez/allocations {from?, to?}
create or replace function fin.merkez_allocations(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean;
  v_from date := coalesce(nullif(p ->> 'from', '')::date, date_trunc('month', fin._today())::date);
  v_to date := coalesce(nullif(p ->> 'to', '')::date, fin._today());
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Merkez gideri dağıtımı yalnız yönetici içindir.'); end if;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(jsonb_build_object('expense_id', a.expense_id, 'boat_id', a.boat_id, 'boat_name', b.name,
                                        'amount_minor', a.amount_minor, 'currency', e.currency, 'date', e.date)
                     order by e.date, a.expense_id, b.name)
      from fin.merkez_allocation a join public.expenses e on e.id = a.expense_id join public.boats b on b.id = a.boat_id
     where e.date between v_from and v_to and e.status::text = 'approved' and e.boat_id is null), '[]'::jsonb));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 13 Mutabakat (§5.8)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._kasa_drift_rows() returns table(item text, ref uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  -- (1) canlı ödemesi olan ama onaylı olmayan gider
  select 'unapproved_paid', e.id from public.expenses e
   where e.status::text <> 'approved' and exists (select 1 from fin.movement m where m.expense_id = e.id and m.kind = 'expense_payment'
                                                     and not exists (select 1 from fin.movement r where r.reverses_id = m.id))
  union all
  -- (2) onaylı, canlı ödemesi giderle tutmayan
  select 'payment_mismatch', e.id from public.expenses e
    join lateral (select m.* from fin.movement m where m.expense_id = e.id and m.kind = 'expense_payment'
                    and not exists (select 1 from fin.movement r where r.reverses_id = m.id) limit 1) lv on true
   where e.status::text = 'approved'
     and (lv.currency <> e.currency or -lv.amount_minor <> round(e.amount * power(10::numeric, fin._cur_exp(e.currency)))::bigint)
  union all
  -- (3) damgalanması gerekip hesapsız kalan satır (0039 down penceresi)
  select 'unstamped', m.id from fin.movement m
   where m.account_id is null and m.cash_effect and m.business_date >= fin._kasa_milat()
     and m.kind not in ('tip','tip_payout')
     and (m.kind <> 'reversal' or exists (select 1 from fin.movement o where o.id = m.reverses_id and o.account_id is not null))
     and (m.kind = 'reversal' or coalesce(m.escrow_boat_id, m.boat_id, (select bk.boat_id from public.bookings bk where bk.id = m.booking_id)) is not null)
$$;

create or replace function fin.kasa_drift() returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select count(*)::int from fin._kasa_drift_rows()
$$;

-- GET fin/kasa/reconcile (yönetici)
create or replace function fin.kasa_reconcile() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Kasa mutabakatı yalnız yönetici içindir.'); end if;
  return jsonb_build_object(
    'unapproved_paid', coalesce((select jsonb_agg(d.ref) from fin._kasa_drift_rows() d where d.item = 'unapproved_paid'), '[]'::jsonb),
    'payment_mismatch', coalesce((select jsonb_agg(d.ref) from fin._kasa_drift_rows() d where d.item = 'payment_mismatch'), '[]'::jsonb),
    'unstamped', coalesce((select jsonb_agg(d.ref) from fin._kasa_drift_rows() d where d.item = 'unstamped'), '[]'::jsonb),
    'negative', coalesce((select jsonb_agg(fin._kasa_acc_json(a) || jsonb_build_object('balance_minor', b.balance_minor) order by b.balance_minor)
                            from fin.balance b join fin.account a on a.id = b.account_id where b.balance_minor < 0), '[]'::jsonb),
    'stale', jsonb_build_object(
      'handover', (select count(*) from fin.handover h where h.status = 'pending' and h.requested_at < now() - interval '7 days'),
      'count', (select count(*) from fin.count c where c.status = 'pending' and c.counted_at < now() - interval '7 days'),
      'adjust', (select count(*) from fin.adjust_request r where r.status = 'pending' and r.requested_at < now() - interval '7 days')),
    'drift', fin.kasa_drift());
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 14 Bekçiler
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin.kasa_table_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then return coalesce(new, old); end if;
  -- Dağıtım ve planlanan kaynak ayar niteliğinde (S-23): yöneticinin sahip geri alması (audit.undo_apply, cy.undoing) geçer
  -- (F3/F5 ayar bekçileriyle aynı kural).
  if tg_table_name in ('merkez_allocation', 'expense_source') and coalesce(current_setting('cy.undoing', true), '') = '1'
     and coalesce(public.app_is_admin(), false) then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    if tg_table_name in ('merkez_allocation', 'expense_source') then
      if coalesce(current_setting('cy.fin_kasa', true), '') = '1'
         or not exists (select 1 from public.expenses e where e.id = old.expense_id) then
        return old;
      end if;
      raise exception 'Kasa kaydı yalnız Finans › Kasa / Giderler akışından değişir.'
        using errcode = '42501', constraint = 'crm_guard_fin_kasa_direct';
    end if;
    raise exception 'Kasa kayıtları silinemez.' using errcode = '42501', constraint = 'crm_guard_fin_immutable';
  end if;
  if coalesce(current_setting('cy.fin_kasa', true), '') <> '1' then
    raise exception 'Kasa kaydı yalnız Finans › Kasa / Giderler akışından değişir.'
      using errcode = '42501', constraint = 'crm_guard_fin_kasa_direct';
  end if;
  if tg_op = 'UPDATE' and tg_table_name = 'account' then
    -- jsonb üstünden: sütun adları yalnız fin.account'ta var (plpgsql ifadesi tablo başına derlenir)
    if (to_jsonb(new) - 'label' - 'is_default' - 'active') is distinct from (to_jsonb(old) - 'label' - 'is_default' - 'active') then
      raise exception 'Hesabın kimlik alanları değişmez.' using errcode = '42501', constraint = 'crm_guard_fin_immutable';
    end if;
  end if;
  return new;
end $$;

-- fin.movement: kasa satırını yalnız kasa fonksiyonları yazar (cy.fin_kasa). Ad sırası F1/F4/F5 bekçilerinden SONRA.
create or replace function fin.movement_kasa_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then return new; end if;
  if coalesce(current_setting('cy.fin_kasa', true), '') = '1' then return new; end if;
  if new.kind in ('transfer','exchange','handover','adjust','expense_payment') or new.expense_id is not null
     or (new.booking_id is null and new.account_id is not null and new.kind <> 'tip_payout')
     or (new.kind = 'reversal' and exists (select 1 from fin.movement m where m.id = new.reverses_id
                                             and m.kind in ('transfer','exchange','handover','adjust','expense_payment'))) then
    raise exception 'Kasa hareketi yalnız Finans › Kasa / Giderler akışından yazılır.'
      using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  return new;
end $$;

-- Yetkiler: 0038 fonksiyonları yalnız sahibine (constantine_user) açık.
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_kasa\_%' or p.proname like 'kasa\_%'
                 or p.proname in ('expense_approve','expense_amend','expense_payments','expense_payment_set','expense_resync',
                                  '_expense_pay','_expense_unpay','_expense_live','merkez_allocate','merkez_allocations',
                                  'movement_kasa_guard','_kasa_rate_num')) loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 15 Denetim ve koruma (postgres olarak)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
-- S-23: hesap / sayım / düzeltme talebi / teslim para kaydının parçası (geri alınamaz); dağıtım ve planlanan kaynak ayar.
-- merkez_allocation'ın anahtarı bileşik (expense_id, boat_id): audit._undo_policy tek sütunlu anahtar ister → geri alınamaz
-- olarak kaydedilir (dürüst kayıt; dağıtım "Dağıt" ile yeniden yapılır). expense_source tek anahtarlı, geri alınır.
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable) values
  ('fin', 'account', '{id}', 'IUD', false),
  ('fin', 'count', '{id}', 'IUD', false),
  ('fin', 'adjust_request', '{id}', 'IUD', false),
  ('fin', 'handover', '{id}', 'IUD', false),
  ('fin', 'merkez_allocation', '{expense_id,boat_id}', 'IUD', false),
  ('fin', 'expense_source', '{expense_id}', 'IUD', true)
on conflict (table_schema, table_name) do update set undoable = excluded.undoable, enabled = true
  where audit.tracked_table.undoable is distinct from excluded.undoable or audit.tracked_table.enabled is distinct from true;

do $$
declare t text;
begin
  foreach t in array array['account', 'count', 'adjust_request', 'handover', 'merkez_allocation', 'expense_source'] loop
    execute format('drop trigger if exists fin_kasa_guard on fin.%I', t);
    execute format('create trigger fin_kasa_guard before insert or update or delete on fin.%I
                      for each row execute function fin.kasa_table_guard()', t);
    execute format('drop trigger if exists zz_audit_change on fin.%I', t);
    execute format('create trigger zz_audit_change after insert or update or delete on fin.%I
                      for each row execute function audit.log_change()', t);
    execute format('drop trigger if exists zz_audit_truncate on fin.%I', t);
    execute format('create trigger zz_audit_truncate before truncate on fin.%I
                      for each statement execute function audit.forbid_truncate()', t);
  end loop;
end $$;
drop trigger if exists fin_movement_kasa_guard on fin.movement;
create trigger fin_movement_kasa_guard before insert on fin.movement
  for each row execute function fin.movement_kasa_guard();

do $$
declare f text; t text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  foreach t in array array['account', 'count', 'adjust_request', 'handover', 'merkez_allocation', 'expense_source'] loop
    perform audit._guard_put('table', 'fin', t, '0038');
    perform audit._guard_put('trigger', 'fin', t || '.fin_kasa_guard', '0038');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_change', '0038');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_truncate', '0038');
  end loop;
  perform audit._guard_put('table', 'fin', 'balance', '0038');
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_kasa_guard', '0038');
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_kasa\_%' or p.proname like 'kasa\_%'
                 or p.proname in ('expense_approve','expense_amend','expense_payments','expense_payment_set','expense_resync',
                                  '_expense_pay','_expense_unpay','_expense_live','merkez_allocate','merkez_allocations',
                                  'movement_kasa_guard','_kasa_rate_num'))
            order by 1 loop
    perform audit._guard_put('function', 'fin', f, '0038');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0038: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
