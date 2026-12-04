-- 0034 — Finans F4 tabanı: iptal, iade, iadesiz kapora ve onay talepleri (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 4 §7 (F4), §12 S3–S6; PARCA-F4-UYGULAMA.md §4.1–§4.5.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027 (audit.undo_apply, public.notify_unique),
--   F1 tabanı 0029 (fin.movement, fin.reverse, fin._row_bc, fin._migrate_legacy, fin.apply_booking_summary).
--   F3/F6'ya bağımlı değil (0033 kuruluysa "Geri al" çakışma kontrolünden geçer; değilse geçmez: ikisi de doğru).
--
-- NE YAPAR (davranış DEĞİŞMEZ: public tablolarına tetikleyici bağlamaz; bayrak kapalıyken hiçbir kod bunu çağırmaz)
--   1  fin.movement türleri: 'refund' (iade; negatif, nakit, S'ye girer) ve 'forfeit' (iadesiz kapora; cash_effect=false,
--      S'ye ve hiçbir nakit toplamına girmez). İki adlı CHECK (movement_kind_check, movement_kind_rules) genişletilir;
--      fin._counted_kinds() 'refund' alır ('forfeit' ALMAZ). Bugün bu türlerde satır yok.
--   2  fin.cancel_request (rezervasyon / gider iptal talebi; doğrudan iptal de 'approved, direct' satırı yazar) ve
--      fin.change_request (tahsilatlı rezervasyonda tutar / kur / tekne değişikliği talebi). Hedef başına tek bekleyen
--      talep (iki tablo arasında da: fonksiyonlar kontrol eder; tablo içinde kısmi unique index).
--   3  Uç fonksiyonları: fin.cancel_open, fin.cancel_state, fin.request_decide (approve | reject | withdraw),
--      fin.cancel_revert ("Geri al"), fin.change_open, fin.requests_list, fin.cancel_report. Yardımcılar fin._cx_*.
--      İade / iadesiz satırları YALNIZ F1 ilkelleriyle yazılır (fin._lock_booking, fin._migrate_legacy, fin._check_drift,
--      fin._row_bc, fin._insert, fin.apply_booking_summary); "Geri al" ve "kayıt hatası" F1'in fin.reverse'ünü çağırır.
--   4  Bekçiler: iki talep tablosunda fin_request_guard (yalnız uç fonksiyonları yazar, silinmez, durum geçişleri sabit);
--      fin.movement'ta fin_movement_cancel_guard (refund/forfeit ve onların ters kaydı yalnız iptal akışıyla).
--   5  Denetim: audit.tracked_table +2 (undoable = false: talep satırı ile yazdığı para hareketleri ayrı geri alınamaz;
--      sahip geri alması aynı iadeyi iki kez yazdırabilirdi. İş düzeyinde düzeltme "Geri al" ya da yeni talep);
--      0034 nesneleri ADLA audit.guarded_object'e (0029/0032/0037 fonksiyonlarına '0034' basılmaz; yalnız
--      fin._counted_kinds() damgası '0034' olur, down '0029'a döndürür).
--   6  F5 (0036) ile birleşim (iki migration her iki sırada kurulur; PARCA-F5 §3.4 ortak sözleşme):
--      tür listeleri kurulu listeden birleşir, movement_kind_rules açık biçim + movement_kind_rules_cancel;
--      S_cash para üstünü ('change') düşer; TCMB / elle kurlu döviz tahsilatının iadesi tahsilatın PARA BİRİMİNDE ve ASIL
--      KURUYLA yazılır (kur alanları kopya, tutar aslının oranıyla; fin._cx_src_amount) — F1 satırının iadesi rezervasyon
--      para biriminde kalır; iadesiz kapora her zaman rezervasyon para birimi ve rezervasyon kuru (hesaplaşma kuru, spec §8.2);
--      "kayıt hatası" ters kaydı 0036 kuruluysa fin.reverse_fx ile (bacaklı grup bütün olarak; dağıtılmış bahşişte
--      escrow_would_go_negative). Kart farkı ve bahşiş bacakları iadeye girmez (S dışı).
-- Hata: bekçi 42501 + constraint crm_guard_fin_*; iş kuralı P0001 + message = kod; bulunamadı P0002 (API mapFinDbError).
-- Milat: iadesiz kapora hesaplaşmaya ve rapor kartına yalnız tur tarihi >= fin._cx_milat() (2026-12-01) olan
--   rezervasyonlarda girer; milat öncesi paralı iptali yalnız yönetici onaylar.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0034_fin_cancel.sql
-- Geri alma: 0034_fin_cancel.down.sql (önce 0035 down; talep tabloları doluysa -v fin_drop_ok=1 + dışa aktarım;
--   iade/iadesiz satırı varsa HER ZAMAN durur: taban yerinde kalır, 0035 down yeterli).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0034: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0034: sahip katmanı (0027) yok';
  end if;
  if to_regclass('fin.movement') is null or to_regprocedure('fin.apply_booking_summary(uuid)') is null
     or to_regprocedure('fin.reverse(jsonb)') is null or to_regprocedure('fin._row_bc(public.bookings,bigint)') is null
     or to_regprocedure('fin._migrate_legacy(public.bookings,uuid)') is null then
    raise exception '0034: önce 0029';
  end if;
  if to_regprocedure('public.notify_unique(uuid,uuid,text,text,text,text,text)') is null then
    raise exception '0034: public.notify_unique yok';
  end if;
end $$;

set local role constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- (a) fin.movement türleri — F5 ile ortak sözleşme (PARCA-F5 §3.4; 0034 ile 0036 HER İKİ SIRADA kurulur):
--   movement_kind_check: kurulu listeden; F4 türleri F1 türlerinin hemen arkasına (F5 türleri varsa onlardan önce) →
--     iki kurulum sırası aynı metni verir. movement_kind_rules: açık biçim (0036'daki metinle BAYT BAYT aynı);
--     F4 kuralı ayrı adlı movement_kind_rules_cancel. Down 0029 metnine yalnız F5 kurulu değilse döner.
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare v_def text; v_kinds text[];
  f1 constant text[] := array['collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount','reversal'];
  f4 constant text[] := array['refund','forfeit'];
begin
  select pg_get_constraintdef(c.oid) into v_def from pg_constraint c
   where c.conrelid = 'fin.movement'::regclass and c.conname = 'movement_kind_check';
  v_kinds := array(select m[1] from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') with ordinality x(m, o) order by o);
  if cardinality(v_kinds) = 0 then raise exception '0034: movement_kind_check okunamadı'; end if;
  v_kinds := array(select k from unnest(v_kinds) with ordinality u(k, o) where k = any(f1) order by o)
          || f4
          || array(select k from unnest(v_kinds) with ordinality u(k, o) where not (k = any(f1) or k = any(f4)) order by o);
  alter table fin.movement drop constraint if exists movement_kind_check;
  execute format('alter table fin.movement add constraint movement_kind_check check (kind in (%s))',
                 (select string_agg(quote_literal(k), ',' order by o) from unnest(v_kinds) with ordinality u(k, o)));
end $$;
-- F1 tür kuralı açık biçime (F1 türleri için anlamı birebir; 0029:72-79). 0036 aynı metni kurar (ortak sözleşme §3.4).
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
alter table fin.movement drop constraint if exists movement_kind_rules_cancel;
alter table fin.movement add constraint movement_kind_rules_cancel check (kind not in ('refund','forfeit') or (
     (kind = 'refund' and amount_minor < 0 and booking_id is not null and method in ('cash','transfer','card','other')
        and cash_effect and not derived and reason is not null and overpay_minor = 0)
  or (kind = 'forfeit' and amount_minor > 0 and booking_id is not null and method is null
        and not cash_effect and not derived and reason is not null and overpay_minor = 0)));

-- (b) Özet hesabında sayılan türler: iade S'yi düşürür (negatif, yuva değil). İadesiz kapora SAYILMAZ.
--     Kurulu listeden (F5 kuruluysa 'change' korunur); 'refund' F1 türlerinin hemen arkasına (iki kurulum sırası aynı gövde).
do $$
declare v_k text[] := fin._counted_kinds();
  f1 constant text[] := array['collection','legacy_deposit','legacy_paid','legacy_adjust','agency','discount'];
begin
  v_k := array(select k from unnest(v_k) with ordinality u(k, o) where k = any(f1) order by o)
      || array['refund']::text[]
      || array(select k from unnest(v_k) with ordinality u(k, o) where not (k = any(f1) or k = 'refund') order by o);
  execute 'create or replace function fin._counted_kinds() returns text[] language sql immutable security definer '
       || 'set search_path = pg_catalog, pg_temp as '
       || quote_literal(E'\n  select array[' || (select string_agg(quote_literal(k), ',' order by o) from unnest(v_k) with ordinality u(k, o))
                        || E']::text[]\n');
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- (c) Talep tabloları (FK yok: hedef silinebilir, kişiler ve tekne talep anının değeri; F3 §4.1 gerekçesi)
-- ─────────────────────────────────────────────────────────────────────────────
-- change_request.field_changes anahtar kuralı (CHECK alt sorgu alamaz).
create or replace function fin._cx_fields_ok(p jsonb) returns boolean
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_typeof(p) = 'object' and p <> '{}'::jsonb
     and not exists (select 1 from jsonb_object_keys(p) k
                      where k not in ('total_price','our_share','currency','exchange_rate','boat_id'))
$$;

create table if not exists fin.cancel_request (
  id uuid primary key default gen_random_uuid(),
  target_kind text not null check (target_kind in ('booking','expense')),
  target_id uuid not null,
  boat_id uuid,                          -- talep anındaki tekne (liste / yetki)
  target_date date,                      -- rezervasyon / gider tarihi (liste süzgeci, rapor, milat)
  refund_type text not null check (refund_type in ('full','partial','none','void')),
  refund_minor bigint not null default 0 check (refund_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),   -- rezervasyon / gider para birimi (F5: fin.currency kodları)
  reason_code text not null check (reason_code in ('guest','weather','duplicate','wrong_entry','other')),
  note text check (note is null or char_length(note) <= 500),
  prev_status text not null,             -- iptal öncesi durum ("Geri al" buraya döner)
  money_sig text,                        -- bayatlık imzası (fin._cx_money_sig / fin._cx_expense_sig)
  s_cash_minor bigint not null default 0,
  forfeit_minor bigint not null default 0 check (forfeit_minor >= 0),
  movement_ids uuid[] not null default '{}',          -- onayda yazılan refund / forfeit (void'de ters kayıtlar)
  direct boolean not null default false,              -- parasız doğrudan iptal / bekleyen giderin doğrudan iptali
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  client_key uuid not null unique,
  status text not null default 'pending' check (status in ('pending','approved','rejected','withdrawn','reverted')),
  decided_by uuid,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  reverted_by uuid,
  reverted_at timestamptz,
  revert_reason text check (revert_reason is null or char_length(revert_reason) <= 500),
  revert_movement_ids uuid[] not null default '{}',
  constraint cancel_request_note check (reason_code <> 'other' or nullif(btrim(coalesce(note, '')), '') is not null),
  constraint cancel_request_refund check (
       (refund_type = 'partial' and refund_minor > 0)
    or (refund_type in ('none','void') and refund_minor = 0)
    or refund_type = 'full'),
  constraint cancel_request_void check (refund_type <> 'void' or (target_kind = 'booking' and reason_code in ('duplicate','wrong_entry'))),
  constraint cancel_request_expense check (target_kind = 'booking' or (refund_type = 'none' and refund_minor = 0)),
  constraint cancel_request_decided check (
       (status = 'pending' and decided_by is null and decided_at is null)
    or (status = 'withdrawn' and decided_at is not null)
    or (status in ('approved','rejected','reverted') and decided_by is not null and decided_at is not null)),
  constraint cancel_request_reverted check ((status = 'reverted') = (reverted_by is not null and reverted_at is not null))
);
create unique index if not exists cancel_request_one_pending on fin.cancel_request (target_kind, target_id) where status = 'pending';
create index if not exists cancel_request_target on fin.cancel_request (target_kind, target_id, requested_at desc);
create index if not exists cancel_request_status on fin.cancel_request (status, requested_at desc, id);
revoke all on fin.cancel_request from public;

create table if not exists fin.change_request (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null,
  boat_id uuid not null,                  -- talep anındaki tekne
  target_date date,
  field_changes jsonb not null,           -- {"total_price":{"from":"500.00","to":"650.00"}, ...}
  note text check (note is null or char_length(note) <= 500),
  money_sig text,
  requested_by uuid not null,
  requested_at timestamptz not null default now(),
  client_key uuid not null unique,
  status text not null default 'pending' check (status in ('pending','approved','rejected','withdrawn')),
  decided_by uuid,
  decided_at timestamptz,
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  constraint change_request_fields check (fin._cx_fields_ok(field_changes)),
  constraint change_request_decided check (
       (status = 'pending' and decided_by is null and decided_at is null)
    or (status = 'withdrawn' and decided_at is not null)
    or (status in ('approved','rejected') and decided_by is not null and decided_at is not null))
);
create unique index if not exists change_request_one_pending on fin.change_request (booking_id) where status = 'pending';
create index if not exists change_request_status on fin.change_request (status, requested_at desc, id);
revoke all on fin.change_request from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- (d) Yardımcılar
-- ─────────────────────────────────────────────────────────────────────────────
-- Milat (Mert, 1 Ara 2026): F4'ün eklediği iadesiz kapora bu tarihten önceki turların rakamlarına girmez. Tek yer.
create or replace function fin._cx_milat() returns date
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select date '2026-12-01'
$$;

create or replace function fin._cx_reason_label(p text) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case p when 'guest' then 'Misafir iptali' when 'weather' then 'Hava/deniz durumu' when 'duplicate' then 'Çift kayıt'
                when 'wrong_entry' then 'Yanlış giriş' when 'other' then 'Diğer' else coalesce(p, '') end
$$;

create or replace function fin._cx_refund_label(p text) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case p when 'full' then 'Tam iade' when 'partial' then 'Kısmi iade' when 'none' then 'İadesiz'
                when 'void' then 'Kayıt hatası (ters kayıt)' else coalesce(p, '') end
$$;

-- Ondalık dize → gösterim (1234.5 → "1234,50"); bildirim gövdesi için.
create or replace function fin._cx_fmt(p numeric, p_scale int default 2) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select replace(trim(to_char(p, 'FM9999999990.' || repeat('0', greatest(p_scale, 1)))), '.', ',')
$$;

-- Canlı hareket var mı (0030 v_live ile aynı tanım: ters kayıt değil ve ters kaydı yok).
create or replace function fin._cx_live(p_booking uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from fin.movement m where m.booking_id = p_booking and m.kind <> 'reversal'
                   and not exists (select 1 from fin.movement r where r.reverses_id = m.id))
$$;

-- Parası var mı: canlı hareket; ya da hiç hareket yokken eski ödeme sütunları. Bütünüyle ters kaydedilmiş = parasız (S-6).
create or replace function fin._cx_has_money(b public.bookings) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select fin._cx_live(b.id)
      or (not exists (select 1 from fin.movement m where m.booking_id = b.id)
          and (b.payment_status::text <> 'pending' or coalesce(b.deposit_amount, 0) <> 0))
$$;

-- Silme engeli (0035 DELETE bekçisi ve cancel_state.deletable AYNI koşul; inceleme R3/R4): hiç hareket satırı (ters
-- kaydedilmiş dahil; FK restrict) ya da eski ödeme sütunu → 'crm_guard_fin_delete_money'; bekleyen iptal / değişiklik talebi →
-- 'crm_guard_fin_delete_pending' (silinen hedefin talebi sonuçlanamazdı); yoksa null. Yönetici şartı çağıranda.
create or replace function fin._cx_delete_block(b public.bookings) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when exists (select 1 from fin.movement m where m.booking_id = b.id)
         or b.payment_status::text <> 'pending' or coalesce(b.deposit_amount, 0) <> 0 then 'crm_guard_fin_delete_money'
    when exists (select 1 from fin.cancel_request c where c.target_kind = 'booking' and c.target_id = b.id and c.status = 'pending')
         or exists (select 1 from fin.change_request x where x.booking_id = b.id and x.status = 'pending') then 'crm_guard_fin_delete_pending'
  end
$$;

-- Nakit S (rezervasyon para biriminde; acente, indirim ve fiyat dışı fazla hariç; iade düşer).
-- F5 (0036) kuruluysa döviz tahsilatının para üstü bacağı ('change', negatif, S'ye sayılır) da düşer: aksi halde para üstü
-- verilmiş tahsilatta iade alınandan fazla olurdu. Bahşiş / kart farkı S dışı (iadeye girmez).
create or replace function fin._cx_s_cash(p_booking uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(sum(fin._price_part(m)), 0)::bigint
    from fin.movement m
   where m.booking_id = p_booking and m.cash_effect
     and m.kind in ('collection','legacy_deposit','legacy_paid','legacy_adjust','refund','change')
     and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
$$;

-- Önizleme (hareketsiz eski kayıt): tembel taşımanın yazacağı nakit. Fiyatsız "ödendi" → null. Yetkili tutar taşımadan sonra.
create or replace function fin._cx_legacy_s_cash(b public.bookings) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_p bigint := round(coalesce(b.total_price, 0) * 100)::bigint;
  v_dep bigint := round(coalesce(b.deposit_amount, 0) * 100)::bigint;
begin
  if b.payment_status::text = 'deposit' then return v_dep; end if;
  if b.payment_status::text = 'paid' then
    if b.payment_method = 'agency_collected' then return v_dep; end if;
    if v_p = 0 then return null; end if;
    return v_dep + greatest(v_p - v_dep, 0);
  end if;
  return 0;
end $$;

-- Bayatlık imzası: tahsilat, ters kayıt, fiyat, kur, para birimi, ödeme sütunları, durum ya da tekne değişirse değişir.
create or replace function fin._cx_money_sig(b public.bookings) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select md5(concat_ws('|', b.total_price, b.our_share, b.currency, b.exchange_rate, b.payment_status, b.deposit_amount,
                       b.payment_method, b.status, b.boat_id,
                       (select string_agg(m.id::text, ',' order by m.id) from fin.movement m where m.booking_id = b.id)))
$$;

create or replace function fin._cx_expense_sig(e public.expenses) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select md5(concat_ws('|', e.amount, e.currency, e.status, e.date, e.boat_id, e.category))
$$;

-- Dağıtım (PARCA-F4 §4.2): kaynak = canlı nakit yuva satırları, sondan başa; held = min(fiyata sayılan, kalan bütçe);
-- iade sondan başa; iadesiz = held − iade. Σ held = S_cash, Σ iade = R, Σ iadesiz = S_cash − R.
create or replace function fin._cx_alloc(p_booking uuid, p_refund bigint)
returns table(src_id uuid, holder uuid, method text, held bigint, refund bigint, forfeit bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_budget bigint := fin._cx_s_cash(p_booking);
  v_left bigint := greatest(coalesce(p_refund, 0), 0);
  m fin.movement;
  v_h bigint; v_r bigint;
begin
  for m in
    select x.* from fin.movement x
     where x.booking_id = p_booking and x.cash_effect
       and x.kind in ('collection','legacy_deposit','legacy_paid','legacy_adjust') and fin._is_slot(x)
       and not exists (select 1 from fin.movement r where r.reverses_id = x.id)
     order by x.business_date desc, x.created_at desc, x.id desc
  loop
    v_h := least(fin._price_part(m), v_budget);
    if v_h <= 0 then continue; end if;
    v_budget := v_budget - v_h;
    v_r := least(v_h, v_left);
    v_left := v_left - v_r;
    src_id := m.id; holder := m.holder_profile_id; method := coalesce(m.method, 'other');
    held := v_h; refund := v_r; forfeit := v_h - v_r;
    return next;
  end loop;
end $$;

-- F5 (0036) birleşimi: kur kaynağı rezervasyon kuru olmayan (TCMB / elle) tahsilat satırının iadesi satırın KENDİ para
-- biriminde ve asıl kuruyla yazılır; p_bc (rezervasyon para biriminde, pozitif) → kaynak para biriminde tutar. F1 satırında null
-- (iade rezervasyon para biriminde, fin._row_bc). Onay çekirdeği ve cancel_state önizlemesi aynı hesabı kullanır.
create or replace function fin._cx_src_amount(src fin.movement, p_bc bigint) returns bigint
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select case when src.rate_source <> 'booking' and src.amount_bc_minor > 0
              then fin.convert_minor(p_bc, src.amount_minor::numeric / src.amount_bc_minor, false) end
$$;

-- Onaycı: yönetici ya da teknenin ortağı (F1 tanımı: app_boat_role = 'partner').
create or replace function fin._cx_can_approve(p_boat uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(public.app_is_admin(), false)
      or (p_boat is not null and coalesce(public.app_boat_role(p_boat)::text = 'partner', false))
$$;

-- Bildirim alıcıları: aktif yöneticiler ∪ teknede ortak atamalı aktif kişiler (tek yer; PARCA-F4 §11).
create or replace function fin._cx_approvers(p_boat uuid) returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.id from public.profiles p where p.active is true and p.role::text = 'super_admin'
  union
  select ba.user_id from public.boat_assignments ba join public.profiles p on p.id = ba.user_id
   where ba.boat_id = p_boat and ba.role::text = 'partner' and p.active is true
$$;

create or replace function fin._cx_notify(p_req uuid, p_kind text, p_boat uuid, p_title text, p_body text, p_to uuid[]) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare u uuid;
begin
  foreach u in array coalesce(p_to, '{}'::uuid[]) loop
    perform public.notify_unique(u, p_boat, p_kind, p_title, p_body, '/finans/onaylar', p_kind || ':' || p_req::text);
  end loop;
end $$;

-- Rezervasyon / gider durumu yalnız bu iki noktadan (cy.fin_cancel = '1' altında; 0035 bekçisi bunu arar).
create or replace function fin._cx_set_booking_status(p_id uuid, p_status public.booking_status) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_prev text := current_setting('cy.fin_cancel', true);
begin
  perform set_config('cy.fin_cancel', '1', true);
  update public.bookings bk set status = p_status where bk.id = p_id and bk.status is distinct from p_status;
  perform set_config('cy.fin_cancel', coalesce(v_prev, ''), true);
end $$;

create or replace function fin._cx_set_expense_status(p_id uuid, p_status public.expense_status) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_prev text := current_setting('cy.fin_cancel', true);
begin
  perform set_config('cy.fin_cancel', '1', true);
  update public.expenses e set status = p_status where e.id = p_id and e.status is distinct from p_status;
  perform set_config('cy.fin_cancel', coalesce(v_prev, ''), true);
end $$;

-- Talep satırı yazımı (cy.fin_api = '1' altında; 0029 fin._insert deseni). INSERT ya da id'ye göre tam UPDATE.
create or replace function fin._cx_save_cancel(r fin.cancel_request, p_new boolean) returns fin.cancel_request
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_prev text := current_setting('cy.fin_api', true); v fin.cancel_request;
begin
  perform set_config('cy.fin_api', '1', true);
  if p_new then
    r.id := coalesce(r.id, gen_random_uuid());
    r.requested_at := coalesce(r.requested_at, now());
    r.movement_ids := coalesce(r.movement_ids, '{}'); r.revert_movement_ids := coalesce(r.revert_movement_ids, '{}');
    r.refund_minor := coalesce(r.refund_minor, 0); r.s_cash_minor := coalesce(r.s_cash_minor, 0);
    r.forfeit_minor := coalesce(r.forfeit_minor, 0); r.direct := coalesce(r.direct, false);
    r.status := coalesce(r.status, 'pending');
    insert into fin.cancel_request values (r.*) returning * into v;
  else
    update fin.cancel_request c set
      refund_minor = r.refund_minor, money_sig = r.money_sig, s_cash_minor = r.s_cash_minor, forfeit_minor = r.forfeit_minor,
      movement_ids = r.movement_ids, status = r.status, decided_by = r.decided_by, decided_at = r.decided_at,
      decision_note = r.decision_note, reverted_by = r.reverted_by, reverted_at = r.reverted_at,
      revert_reason = r.revert_reason, revert_movement_ids = r.revert_movement_ids
     where c.id = r.id returning * into v;
  end if;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return v;
end $$;

create or replace function fin._cx_save_change(r fin.change_request, p_new boolean) returns fin.change_request
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_prev text := current_setting('cy.fin_api', true); v fin.change_request;
begin
  perform set_config('cy.fin_api', '1', true);
  if p_new then
    r.id := coalesce(r.id, gen_random_uuid());
    r.requested_at := coalesce(r.requested_at, now());
    r.status := coalesce(r.status, 'pending');
    insert into fin.change_request values (r.*) returning * into v;
  else
    update fin.change_request c set status = r.status, decided_by = r.decided_by, decided_at = r.decided_at,
           decision_note = r.decision_note
     where c.id = r.id returning * into v;
  end if;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return v;
end $$;

create or replace function fin._cx_req_json(r fin.cancel_request) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(r) || jsonb_build_object('kind', 'cancel')
$$;

create or replace function fin._cx_chg_json(r fin.change_request) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select to_jsonb(r) || jsonb_build_object('kind', 'change')
$$;

-- Hedefte bekleyen talep (iki tablo). Yoksa null.
create or replace function fin._cx_pending(p_target_kind text, p_target uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    (select jsonb_build_object('request_id', c.id, 'kind', 'cancel', 'requested_by', c.requested_by)
       from fin.cancel_request c where c.target_kind = p_target_kind and c.target_id = p_target and c.status = 'pending' limit 1),
    (select jsonb_build_object('request_id', x.id, 'kind', 'change', 'requested_by', x.requested_by)
       from fin.change_request x where p_target_kind = 'booking' and x.booking_id = p_target and x.status = 'pending' limit 1))
$$;

-- Hedef başlığı (bildirim): "<tekne adı> <DD.MM.YYYY>" (misafir adı YOK).
create or replace function fin._cx_title_of(p_boat uuid, p_date date) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select bo.name from public.boats bo where bo.id = p_boat), 'tekne')
      || case when p_date is null then '' else ' ' || to_char(p_date, 'DD.MM.YYYY') end
$$;

-- Ondalık dize → numeric (≥ 0 ya da > 0, en çok p_scale ondalık); uymuyorsa fin._fail(bad_request {field}).
create or replace function fin._cx_num(p text, p_scale int, p_positive boolean, p_field text) returns numeric
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v numeric;
begin
  begin v := btrim(p)::numeric; exception when others then v := null; end;
  if v is null or v < 0 or (p_positive and v = 0) or v * power(10::numeric, p_scale) <> trunc(v * power(10::numeric, p_scale)) or v >= 100000000 then
    perform fin._fail('bad_request', jsonb_build_object('field', p_field));
  end if;
  return v;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Onay çekirdekleri (çağıran: fin.request_decide ya da approve_now). Hedef kilidi → talep kilidi.
-- ─────────────────────────────────────────────────────────────────────────────
-- p_link: "kayda bağla" (bayrak penceresinde REST'ten iptal edilmiş paralı kayıt; durum zaten cancelled, değişmez).
create or replace function fin._cx_approve_booking(r fin.cancel_request, p_note text, p_link boolean default false) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean;
  v_prev text := current_setting('cy.fin_cancel', true);
  b public.bookings; c fin.cancel_request;
  v_s bigint; v_r bigint; v_ids uuid[] := '{}'; v_label text;
  a record; x fin.movement; m fin.movement; src fin.movement; v jsonb; v_fxrow boolean; v_prev_fx text;
  v_arg jsonb; v_fx boolean;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  b := fin._lock_booking(r.target_id, false);
  select * into c from fin.cancel_request q where q.id = r.id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if c.status <> 'pending' then perform fin._fail('request_closed'); end if;
  if not fin._cx_can_approve(b.boat_id) then
    perform fin._deny('crm_guard_fin_role', 'İptali yalnız yönetici ya da teknenin ortağı onaylar.');
  end if;
  if c.requested_by = v_uid and not v_admin then
    perform fin._deny('crm_guard_fin_self_approve', 'Kendi talebini onaylayamazsın.');
  end if;
  if c.target_date < fin._cx_milat() and not v_admin then
    perform fin._deny('crm_guard_fin_role', 'Kapanmış döneme ait iptali yalnız yönetici onaylar.');
  end if;
  -- Yeniden kontrol: talep açıldıktan sonra tahsilat / tutar / durum değiştiyse talep bayattır (bekliyor kalır).
  if b.status::text = 'cancelled' and not p_link then
    perform fin._fail('request_stale', jsonb_build_object('reason', 'already_cancelled'));
  end if;
  if fin._cx_money_sig(b) is distinct from c.money_sig then
    perform fin._fail('request_stale', jsonb_build_object('reason', 'money_changed'));
  end if;
  if exists (select 1 from fin.movement q where q.booking_id = b.id) then perform fin._check_drift(b.id); end if;

  v_s := fin._cx_s_cash(b.id);
  v_r := case c.refund_type when 'full' then v_s when 'partial' then c.refund_minor else 0 end;
  if c.refund_type = 'partial' and v_r >= v_s then
    perform fin._fail('bad_refund', jsonb_build_object('s_cash_minor', v_s));
  end if;
  v_label := 'İptal: ' || fin._cx_reason_label(c.reason_code);

  perform set_config('cy.fin_cancel', '1', true);
  if c.refund_type = 'void' then
    -- Kayıt hatası: para gerçekte iki kez alınmadı → sayılan canlı satırlar F1 ters kaydıyla sıfırlanır.
    -- F5 (0036) kuruluysa ters kayıt fin.reverse_fx ile: bacaklı döviz tahsilatı (para üstü / kart farkı / bahşiş) bütün grup
    -- olarak ters kaydedilir (F1 fin.reverse tek bacağı crm_guard_fin_pair ile reddeder) ve dağıtılmış bahşiş emaneti eksiye
    -- düşecekse escrow_would_go_negative ile durur (talep bekliyor kalır). Grubun bir bacağı ters kaydedilince diğerleri atlanır.
    v_fx := to_regprocedure('fin.reverse_fx(jsonb)') is not null;
    for m in
      select q.* from fin.movement q
       where q.booking_id = b.id and q.kind = any(fin._counted_kinds()) and q.kind <> 'refund'
         and not exists (select 1 from fin.movement z where z.reverses_id = q.id)
       order by q.business_date, q.created_at, q.id
    loop
      continue when exists (select 1 from fin.movement z where z.reverses_id = m.id);
      v_arg := jsonb_build_object('movement_id', m.id, 'reason', v_label,
             'client_key', public.uuid_generate_v5(fin._ns(), 'void:' || c.id::text || ':' || m.id::text));
      if v_fx then
        execute 'select fin.reverse_fx($1)' into v using v_arg;
      else
        v := fin.reverse(v_arg);
      end if;
      if jsonb_typeof(v -> 'movements') = 'array' then
        v_ids := v_ids || array(select (e ->> 'id')::uuid from jsonb_array_elements(v -> 'movements') e);
      else
        v_ids := v_ids || ((v -> 'movement' ->> 'id')::uuid);
      end if;
    end loop;
  else
    for a in select * from fin._cx_alloc(b.id, v_r) loop
      if a.refund > 0 then
        select q.* into src from fin.movement q where q.id = a.src_id;
        v_fxrow := fin._cx_src_amount(src, a.refund) is not null;
        if v_fxrow then
          -- F5 döviz satırı (TCMB / elle kur): iade tahsilatın para biriminde ve ASIL kuruyla (kur alanları birebir kopya;
          -- tutarlar aslının oranıyla: bc = −iade, para birimi ve TL tutarı aynı oranda, fin.convert_minor ile).
          -- F1 satırı (rezervasyon kuru) aşağıdaki gibi rezervasyon para biriminde kalır (PARCA-F4 §4.2 bilinen sınır).
          x := src;
          x.id := null; x.created_at := null; x.pair_id := null; x.reverses_id := null; x.account_id := null; x.holder_note := null;
          x.overpay_class := null; x.overpay_minor := 0;
          x := jsonb_populate_record(x, '{"escrow_boat_id": null, "fee_pct": null, "fee_segment": null}'::jsonb);
          x.amount_bc_minor := -a.refund;
          x.amount_minor := -fin._cx_src_amount(src, a.refund);
          x.amount_try_minor := -fin.convert_minor(a.refund, src.amount_try_minor::numeric / src.amount_bc_minor, false);
          v_prev_fx := current_setting('cy.fin_fx', true);
          perform set_config('cy.fin_fx', '1', true);      -- 0036 bekçisi: kur alanlı satır yalnız bu yollardan
        else
          x := fin._row_bc(b, -a.refund);
        end if;
        x.kind := 'refund'; x.method := a.method; x.cash_effect := true; x.holder_profile_id := a.holder;
        x.reason := v_label; x.business_date := fin._today(); x.created_by := v_uid; x.derived := false;
        x.client_key := public.uuid_generate_v5(fin._ns(), 'refund:' || c.id::text || ':' || a.src_id::text);
        x := fin._insert(x);
        if v_fxrow then perform set_config('cy.fin_fx', coalesce(v_prev_fx, ''), true); end if;
        v_ids := v_ids || x.id;
      end if;
      if a.forfeit > 0 then
        x := fin._row_bc(b, a.forfeit);
        x.kind := 'forfeit'; x.method := null; x.cash_effect := false; x.holder_profile_id := a.holder;
        x.reason := v_label; x.business_date := fin._today(); x.created_by := v_uid; x.derived := false;
        x.client_key := public.uuid_generate_v5(fin._ns(), 'forfeit:' || c.id::text || ':' || a.src_id::text);
        x := fin._insert(x);
        v_ids := v_ids || x.id;
      end if;
    end loop;
  end if;
  perform fin._cx_set_booking_status(b.id, 'cancelled');
  perform fin.apply_booking_summary(b.id);
  perform set_config('cy.fin_cancel', coalesce(v_prev, ''), true);

  c.status := 'approved'; c.decided_by := v_uid; c.decided_at := now();
  c.decision_note := nullif(btrim(coalesce(p_note, '')), '');
  c.s_cash_minor := v_s; c.refund_minor := v_r;
  c.forfeit_minor := case when c.refund_type = 'void' then 0 else v_s - v_r end;
  c.movement_ids := v_ids;
  c := fin._cx_save_cancel(c, false);
  if c.requested_by <> v_uid then
    perform fin._cx_notify(c.id, 'fin_request_decided', c.boat_id, 'İptal talebin onaylandı',
      fin._cx_title_of(c.boat_id, c.target_date) || ' · ' || fin._cx_reason_label(c.reason_code), array[c.requested_by]);
  end if;
  return jsonb_build_object('ok', true, 'mode', 'approved', 'request', fin._cx_req_json(c),
                            'summary', fin.expected_summary(b.id), 'booking_id', b.id, 'calendar_booking', b.id);
end $$;

create or replace function fin._cx_approve_expense(r fin.cancel_request, p_note text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; e public.expenses; c fin.cancel_request;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  select * into e from public.expenses x where x.id = r.target_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  select * into c from fin.cancel_request q where q.id = r.id for update;
  if c.status <> 'pending' then perform fin._fail('request_closed'); end if;
  if not fin._cx_can_approve(e.boat_id) then
    perform fin._deny('crm_guard_fin_role', 'Gider iptalini yalnız yönetici ya da teknenin ortağı onaylar.');
  end if;
  if c.requested_by = v_uid and not v_admin then
    perform fin._deny('crm_guard_fin_self_approve', 'Kendi talebini onaylayamazsın.');
  end if;
  if e.status::text = 'rejected' then
    perform fin._fail('request_stale', jsonb_build_object('reason', 'already_cancelled'));
  end if;
  if fin._cx_expense_sig(e) is distinct from c.money_sig then
    perform fin._fail('request_stale', jsonb_build_object('reason', 'money_changed'));
  end if;
  perform fin._cx_set_expense_status(e.id, 'rejected');   -- approved_by / approved_at korunur
  c.status := 'approved'; c.decided_by := v_uid; c.decided_at := now();
  c.decision_note := nullif(btrim(coalesce(p_note, '')), '');
  c := fin._cx_save_cancel(c, false);
  if c.requested_by <> v_uid then
    perform fin._cx_notify(c.id, 'fin_request_decided', c.boat_id, 'Gider iptal talebin onaylandı',
      fin._cx_title_of(c.boat_id, c.target_date) || ' · ' || fin._cx_reason_label(c.reason_code), array[c.requested_by]);
  end if;
  return jsonb_build_object('ok', true, 'mode', 'approved', 'request', fin._cx_req_json(c), 'expense_id', e.id);
end $$;

create or replace function fin._cx_approve_change(r fin.change_request, p_note text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; b public.bookings; c fin.change_request;
  v_prev text := current_setting('cy.fin_change', true);
  k text; f jsonb := r.field_changes;
  v_tp numeric; v_os numeric; v_cur text; v_rate numeric; v_boat uuid; v_eff numeric; v_money boolean;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  b := fin._lock_booking(r.booking_id, false);
  select * into c from fin.change_request q where q.id = r.id for update;
  if c.status <> 'pending' then perform fin._fail('request_closed'); end if;
  f := c.field_changes;
  if not fin._cx_can_approve(b.boat_id)
     or (f ? 'boat_id' and not fin._cx_can_approve((f -> 'boat_id' ->> 'to')::uuid)) then
    perform fin._deny('crm_guard_fin_role', 'Değişikliği yalnız yönetici ya da teknenin ortağı onaylar.');
  end if;
  if c.requested_by = v_uid and not v_admin then
    perform fin._deny('crm_guard_fin_self_approve', 'Kendi talebini onaylayamazsın.');
  end if;
  if b.status::text = 'cancelled' then
    perform fin._fail('request_stale', jsonb_build_object('reason', 'already_cancelled'));
  end if;
  for k in select jsonb_object_keys(f) loop
    if (to_jsonb(b) ->> k) is distinct from (f -> k ->> 'from') then
      perform fin._fail('request_stale', jsonb_build_object('reason', 'money_changed', 'field', k));
    end if;
  end loop;
  v_tp := coalesce((f -> 'total_price' ->> 'to')::numeric, b.total_price);
  v_os := coalesce((f -> 'our_share' ->> 'to')::numeric, b.our_share);
  v_cur := coalesce(f -> 'currency' ->> 'to', b.currency);
  v_rate := coalesce((f -> 'exchange_rate' ->> 'to')::numeric, b.exchange_rate);
  v_boat := coalesce((f -> 'boat_id' ->> 'to')::uuid, b.boat_id);
  v_money := f ?| array['total_price','our_share','currency','exchange_rate'];
  v_eff := case when v_cur = 'TRY' then 1 else v_rate end;
  perform set_config('cy.fin_change', '1', true);
  update public.bookings bk set
    total_price = v_tp, our_share = v_os, currency = v_cur, exchange_rate = v_rate, boat_id = v_boat,
    total_price_try = case when v_money then round(v_tp * v_eff, 2) else bk.total_price_try end,
    our_share_try = case when v_money then round(v_os * v_eff, 2) else bk.our_share_try end
   where bk.id = b.id;
  perform set_config('cy.fin_change', coalesce(v_prev, ''), true);
  c.status := 'approved'; c.decided_by := v_uid; c.decided_at := now();
  c.decision_note := nullif(btrim(coalesce(p_note, '')), '');
  c := fin._cx_save_change(c, false);
  if c.requested_by <> v_uid then
    perform fin._cx_notify(c.id, 'fin_request_decided', c.boat_id, 'Değişiklik talebin onaylandı',
      fin._cx_title_of(c.boat_id, c.target_date), array[c.requested_by]);
  end if;
  return jsonb_build_object('ok', true, 'mode', 'approved', 'request', fin._cx_chg_json(c),
                            'summary', fin.expected_summary(b.id), 'booking_id', b.id);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Uç fonksiyonları
-- ─────────────────────────────────────────────────────────────────────────────
-- fin.cancel_open: {target_kind, target_id, refund_type?, refund_amount? (ondalık dize, partial), reason_code, note?,
-- client_key, approve_now?}. Dönüş {mode: 'cancelled' | 'requested' | 'approved', request, summary?, calendar_booking?}.
create or replace function fin.cancel_open(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_kind text := p ->> 'target_kind';
  v_tid uuid := nullif(p ->> 'target_id', '')::uuid;
  v_type text := nullif(p ->> 'refund_type', '');
  v_reason text := p ->> 'reason_code';
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_key uuid := nullif(p ->> 'client_key', '')::uuid;
  v_now boolean := coalesce((p ->> 'approve_now')::boolean, false);
  b public.bookings; e public.expenses; r fin.cancel_request; x fin.cancel_request;
  v_pend jsonb; v_s bigint; v_r bigint := 0; v_mig int; v_link boolean := false; v_closed boolean;
  v_title text; v_out jsonb; v_prev_cx text := current_setting('cy.fin_cancel', true);
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_kind is null or v_kind not in ('booking','expense') then perform fin._fail('bad_request', '{"field":"target_kind"}'); end if;
  if v_tid is null then perform fin._fail('bad_request', '{"field":"target_id"}'); end if;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  if v_reason is null or v_reason not in ('guest','weather','duplicate','wrong_entry','other') then
    perform fin._fail('bad_request', '{"field":"reason_code"}');
  end if;
  if v_reason = 'other' and v_note is null then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  if v_note is not null and char_length(v_note) > 500 then perform fin._fail('bad_request', '{"field":"note"}'); end if;

  if v_kind = 'booking' then
    b := fin._lock_booking(v_tid, false);
    v_role := public.app_boat_role(b.boat_id)::text;
    if not (v_admin or v_role is not null) then
      perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde yetkin yok.');
    end if;
  else
    select * into e from public.expenses q where q.id = v_tid for update;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    v_role := public.app_boat_role(e.boat_id)::text;
    if not (v_admin or v_role is not null or e.created_by = v_uid) then
      perform fin._deny('crm_guard_fin_role', 'Bu gideri iptal etme yetkin yok.');
    end if;
    if v_reason not in ('duplicate','wrong_entry','other') then perform fin._fail('bad_request', '{"field":"reason_code"}'); end if;
  end if;

  -- client_key tekrarı: aynı hedef + aynı kişi → mevcut satır; farklı → ret.
  select * into x from fin.cancel_request q where q.client_key = v_key;
  if found then
    if x.target_kind = v_kind and x.target_id = v_tid and x.requested_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'request', fin._cx_req_json(x),
        'mode', case when x.status = 'pending' then 'requested' when x.direct then 'cancelled' else 'approved' end);
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;

  r.id := gen_random_uuid(); r.target_kind := v_kind; r.target_id := v_tid; r.reason_code := v_reason; r.note := v_note;
  r.requested_by := v_uid; r.requested_at := now(); r.client_key := v_key; r.status := 'pending';
  r.refund_type := 'none'; r.refund_minor := 0;

  -- ── Gider ──
  if v_kind = 'expense' then
    if e.status::text = 'rejected' then perform fin._fail('already_cancelled'); end if;
    v_pend := fin._cx_pending('expense', e.id);
    if v_pend is not null then perform fin._fail('request_pending', v_pend); end if;
    r.boat_id := e.boat_id; r.target_date := e.date; r.currency := e.currency; r.prev_status := e.status::text;
    r.money_sig := fin._cx_expense_sig(e);
    v_title := 'Gider iptal talebi: ' || fin._cx_title_of(e.boat_id, e.date);
    if e.status::text = 'pending' and (e.created_by = v_uid or fin._cx_can_approve(e.boat_id)) then
      perform fin._cx_set_expense_status(e.id, 'rejected');
      r.status := 'approved'; r.direct := true; r.decided_by := v_uid; r.decided_at := now();
      r := fin._cx_save_cancel(r, true);
      return jsonb_build_object('ok', true, 'mode', 'cancelled', 'request', fin._cx_req_json(r), 'expense_id', e.id);
    end if;
    r := fin._cx_save_cancel(r, true);
    if e.status::text = 'approved' and v_now and v_admin then
      return fin._cx_approve_expense(r, null);
    end if;
    perform fin._cx_notify(r.id, 'fin_request', e.boat_id, v_title, fin._cx_reason_label(v_reason),
      array(select a from fin._cx_approvers(e.boat_id) a where a <> v_uid));
    return jsonb_build_object('ok', true, 'mode', 'requested', 'request', fin._cx_req_json(r));
  end if;

  -- ── Rezervasyon ──
  if b.status::text = 'cancelled' then
    -- "Kayda bağla": bayrak penceresinde REST'ten iptal edilmiş paralı kayıt (yalnız yönetici, anında onay).
    if v_admin and fin._cx_has_money(b)
       and not exists (select 1 from fin.cancel_request q where q.target_kind = 'booking' and q.target_id = b.id
                        and q.status = 'approved') then
      if not v_now then perform fin._fail('bad_request', '{"field":"approve_now"}'); end if;
      v_link := true;
    else
      perform fin._fail('already_cancelled');
    end if;
  end if;
  v_pend := fin._cx_pending('booking', b.id);
  if v_pend is not null then perform fin._fail('request_pending', v_pend); end if;
  r.boat_id := b.boat_id; r.target_date := b.date; r.currency := b.currency;
  r.prev_status := case when v_link then 'confirmed' else b.status::text end;
  v_closed := b.date < fin._cx_milat();
  v_title := 'İptal talebi: ' || fin._cx_title_of(b.boat_id, b.date);

  if not fin._cx_has_money(b) then
    r.money_sig := fin._cx_money_sig(b);
    if v_admin or v_role in ('partner','captain') then
      perform fin._cx_set_booking_status(b.id, 'cancelled');
      r.status := 'approved'; r.direct := true; r.decided_by := v_uid; r.decided_at := now();
      r := fin._cx_save_cancel(r, true);
      return jsonb_build_object('ok', true, 'mode', 'cancelled', 'request', fin._cx_req_json(r),
                                'booking_id', b.id, 'calendar_booking', b.id);
    end if;
    r := fin._cx_save_cancel(r, true);
    perform fin._cx_notify(r.id, 'fin_request', b.boat_id, v_title,
      fin._cx_reason_label(v_reason) || ' · ' || fin._cx_refund_label('none'),
      array(select a from fin._cx_approvers(b.boat_id) a where a <> v_uid));
    return jsonb_build_object('ok', true, 'mode', 'requested', 'request', fin._cx_req_json(r), 'booking_id', b.id);
  end if;

  -- Paralı: tembel taşıma şimdi (fiyatsız eski "ödendi" → crm_guard_fin_legacy_no_price).
  if exists (select 1 from fin.movement q where q.booking_id = b.id) then
    perform fin._check_drift(b.id);
  else
    -- "Kayda bağla"da rezervasyon zaten iptal: 0035 fin_movement_cancelled_guard iptal edilmiş rezervasyona hareketi yalnız
    -- iptal akışında (cy.fin_cancel) geçirir → taşıma da o bağlamda (inceleme R1; onay çekirdeği aynı GUC'u kurar).
    if v_link then perform set_config('cy.fin_cancel', '1', true); end if;
    v_mig := fin._migrate_legacy(b, v_uid);
    if v_mig > 0 then perform fin.apply_booking_summary(b.id); end if;
    if v_link then perform set_config('cy.fin_cancel', coalesce(v_prev_cx, ''), true); end if;
    select * into b from public.bookings q where q.id = v_tid;
  end if;
  v_s := fin._cx_s_cash(b.id);
  if v_type is null or v_type not in ('full','partial','none','void') then
    perform fin._fail('bad_request', '{"field":"refund_type"}');
  end if;
  if v_type = 'void' and v_reason not in ('duplicate','wrong_entry') then
    perform fin._fail('bad_request', '{"field":"refund_type"}');
  end if;
  if v_type = 'partial' then
    if nullif(p ->> 'refund_amount', '') is null then perform fin._fail('bad_request', '{"field":"refund_amount"}'); end if;
    v_r := fin._amount_minor(p ->> 'refund_amount', 'refund');
  end if;
  if (v_type = 'full' and v_s <= 0) or (v_type = 'partial' and not (v_r > 0 and v_r < v_s)) then
    perform fin._fail('bad_refund', jsonb_build_object('s_cash_minor', v_s));
  end if;
  r.refund_type := v_type;
  r.refund_minor := case v_type when 'full' then v_s when 'partial' then v_r else 0 end;
  r.s_cash_minor := v_s;
  r.money_sig := fin._cx_money_sig(b);
  r := fin._cx_save_cancel(r, true);
  if v_now and v_admin then
    v_out := fin._cx_approve_booking(r, null, v_link);
    return v_out || case when v_link then jsonb_build_object('linked', true) else '{}'::jsonb end;
  end if;
  perform fin._cx_notify(r.id, 'fin_request', b.boat_id, v_title,
    fin._cx_reason_label(v_reason) || ' · ' || fin._cx_refund_label(v_type),
    array(select a from fin._cx_approvers(b.boat_id) a where a <> v_uid));
  return jsonb_build_object('ok', true, 'mode', 'requested', 'request', fin._cx_req_json(r), 'booking_id', b.id,
                            'detail', jsonb_build_object('closed_period', v_closed));
end $$;

-- fin.request_decide: {id, action: approve | reject | withdraw, note?}. İki tablo.
create or replace function fin.request_decide(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean;
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_action text := p ->> 'action';
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  c fin.cancel_request; x fin.change_request; b public.bookings; e public.expenses;
  v_boat uuid; v_is_cancel boolean;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_id is null then perform fin._fail('bad_request', '{"field":"id"}'); end if;
  if v_action is null or v_action not in ('approve','reject','withdraw') then perform fin._fail('bad_request', '{"field":"action"}'); end if;
  if v_note is not null and char_length(v_note) > 500 then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  select * into c from fin.cancel_request q where q.id = v_id;
  v_is_cancel := found;
  if not v_is_cancel then
    select * into x from fin.change_request q where q.id = v_id;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  end if;

  if v_action = 'approve' then
    if v_is_cancel and c.target_kind = 'booking' then return fin._cx_approve_booking(c, v_note); end if;
    if v_is_cancel then return fin._cx_approve_expense(c, v_note); end if;
    return fin._cx_approve_change(x, v_note);
  end if;

  -- reject / withdraw: hedef kilidi → talep kilidi. Hedef silinmişse (sahip geri alması / sistem; inceleme R3) talep yine
  -- sonuçlanır: tekne talepteki anlık değerden (gider dalı bugün de böyle).
  if v_is_cancel and c.target_kind = 'booking' then
    select * into b from public.bookings q where q.id = c.target_id for update;
    v_boat := coalesce(b.boat_id, c.boat_id);
  elsif v_is_cancel then
    select * into e from public.expenses q where q.id = c.target_id for update;
    v_boat := coalesce(e.boat_id, c.boat_id);
  else
    select * into b from public.bookings q where q.id = x.booking_id for update;
    v_boat := coalesce(b.boat_id, x.boat_id);
  end if;
  if v_is_cancel then
    select * into c from fin.cancel_request q where q.id = v_id for update;
    if c.status <> 'pending' then perform fin._fail('request_closed'); end if;
  else
    select * into x from fin.change_request q where q.id = v_id for update;
    if x.status <> 'pending' then perform fin._fail('request_closed'); end if;
  end if;

  if v_action = 'withdraw' then
    if (case when v_is_cancel then c.requested_by else x.requested_by end) <> v_uid then
      perform fin._deny('crm_guard_fin_role', 'Talebi yalnız açan kişi geri çekebilir.');
    end if;
    if v_is_cancel then
      c.status := 'withdrawn'; c.decided_at := now(); c.decided_by := null; c.decision_note := v_note;
      c := fin._cx_save_cancel(c, false);
      return jsonb_build_object('ok', true, 'request', fin._cx_req_json(c));
    end if;
    x.status := 'withdrawn'; x.decided_at := now(); x.decided_by := null; x.decision_note := v_note;
    x := fin._cx_save_change(x, false);
    return jsonb_build_object('ok', true, 'request', fin._cx_chg_json(x));
  end if;

  -- reject
  if not fin._cx_can_approve(v_boat) then
    perform fin._deny('crm_guard_fin_role', 'Talebi yalnız yönetici ya da teknenin ortağı reddeder.');
  end if;
  if (case when v_is_cancel then c.requested_by else x.requested_by end) = v_uid and not v_admin then
    perform fin._deny('crm_guard_fin_self_approve', 'Kendi talebini reddedemezsin; geri çekebilirsin.');
  end if;
  if v_note is null or char_length(v_note) < 5 then perform fin._fail('bad_reason'); end if;
  if v_is_cancel then
    c.status := 'rejected'; c.decided_by := v_uid; c.decided_at := now(); c.decision_note := v_note;
    c := fin._cx_save_cancel(c, false);
    if c.requested_by <> v_uid then
      perform fin._cx_notify(c.id, 'fin_request_decided', c.boat_id, 'İptal talebin reddedildi',
        fin._cx_title_of(c.boat_id, c.target_date), array[c.requested_by]);
    end if;
    return jsonb_build_object('ok', true, 'request', fin._cx_req_json(c));
  end if;
  x.status := 'rejected'; x.decided_by := v_uid; x.decided_at := now(); x.decision_note := v_note;
  x := fin._cx_save_change(x, false);
  if x.requested_by <> v_uid then
    perform fin._cx_notify(x.id, 'fin_request_decided', x.boat_id, 'Değişiklik talebin reddedildi',
      fin._cx_title_of(x.boat_id, x.target_date), array[x.requested_by]);
  end if;
  return jsonb_build_object('ok', true, 'request', fin._cx_chg_json(x));
end $$;

-- fin.cancel_revert ("Geri al", S4): {id (iptal talebi), reason (5–500), client_key}. Yönetici + teknenin ortağı.
create or replace function fin.cancel_revert(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean;
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_prev text := current_setting('cy.fin_cancel', true);
  c fin.cancel_request; b public.bookings; e public.expenses; m fin.movement;
  v jsonb; v_ids uuid[] := '{}'; v_to text;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_id is null then perform fin._fail('bad_request', '{"field":"id"}'); end if;
  if v_reason is null or char_length(v_reason) < 5 or char_length(v_reason) > 500 then perform fin._fail('bad_reason'); end if;
  select * into c from fin.cancel_request q where q.id = v_id;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;

  if c.target_kind = 'expense' then
    select * into e from public.expenses q where q.id = c.target_id for update;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    select * into c from fin.cancel_request q where q.id = v_id for update;
    if c.status <> 'approved' then perform fin._fail('request_closed'); end if;
    if not fin._cx_can_approve(e.boat_id) then
      perform fin._deny('crm_guard_fin_role', 'Gider iptalini yalnız yönetici ya da teknenin ortağı geri alır.');
    end if;
    if e.status::text <> 'rejected' then perform fin._fail('not_cancelled'); end if;
    if exists (select 1 from fin.cancel_request q where q.target_kind = 'expense' and q.target_id = e.id
                and q.status = 'approved' and q.id <> c.id and q.decided_at > c.decided_at) then
      perform fin._fail('revert_not_last');
    end if;
    perform fin._cx_set_expense_status(e.id, (case when c.prev_status in ('pending','approved') then c.prev_status else 'approved' end)::public.expense_status);
    c.status := 'reverted'; c.reverted_by := v_uid; c.reverted_at := now(); c.revert_reason := v_reason;
    c := fin._cx_save_cancel(c, false);
    return jsonb_build_object('ok', true, 'request', fin._cx_req_json(c), 'expense_id', e.id);
  end if;

  b := fin._lock_booking(c.target_id, false);
  select * into c from fin.cancel_request q where q.id = v_id for update;
  if c.status <> 'approved' then perform fin._fail('request_closed'); end if;
  if not fin._cx_can_approve(b.boat_id) then
    perform fin._deny('crm_guard_fin_role', 'İptali yalnız yönetici ya da teknenin ortağı geri alır.');
  end if;
  if b.status::text <> 'cancelled' then perform fin._fail('not_cancelled'); end if;
  if exists (select 1 from fin.cancel_request q where q.target_kind = 'booking' and q.target_id = b.id
              and q.status = 'approved' and q.id <> c.id and q.decided_at > c.decided_at) then
    perform fin._fail('revert_not_last');
  end if;
  perform fin._check_drift(b.id);
  perform set_config('cy.fin_cancel', '1', true);
  -- Önce durum: 0033 kuruluysa iptalden çıkış çakışma kontrolünü tetikler (23P01 → bütün işlem geri alınır).
  v_to := coalesce(nullif(c.prev_status, 'cancelled'), 'confirmed');
  perform fin._cx_set_booking_status(b.id, v_to::public.booking_status);
  for m in
    select q.* from fin.movement q
     where q.id = any(c.movement_ids) and q.kind in ('refund','forfeit')
       and not exists (select 1 from fin.movement z where z.reverses_id = q.id)
     order by q.created_at, q.id
  loop
    v := fin.reverse(jsonb_build_object('movement_id', m.id, 'reason', 'İptal geri alındı: ' || v_reason,
           'client_key', public.uuid_generate_v5(fin._ns(), 'revert:' || m.id::text)));
    v_ids := v_ids || ((v -> 'movement' ->> 'id')::uuid);
  end loop;
  perform fin.apply_booking_summary(b.id);
  perform set_config('cy.fin_cancel', coalesce(v_prev, ''), true);
  c.status := 'reverted'; c.reverted_by := v_uid; c.reverted_at := now(); c.revert_reason := v_reason;
  c.revert_movement_ids := v_ids;
  c := fin._cx_save_cancel(c, false);
  return jsonb_build_object('ok', true, 'request', fin._cx_req_json(c), 'summary', fin.expected_summary(b.id),
                            'booking_id', b.id, 'calendar_booking', b.id)
      || case when c.refund_type = 'void' then jsonb_build_object('void_note', 'Tahsilatlar yeniden girilmeli') else '{}'::jsonb end;
end $$;

-- fin.change_open: {booking_id, changes: {total_price?, our_share?, exchange_rate?, currency?, boat_id?}, note?, client_key}.
create or replace function fin.change_open(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_bid uuid := nullif(p ->> 'booking_id', '')::uuid;
  v_key uuid := nullif(p ->> 'client_key', '')::uuid;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_in jsonb := p -> 'changes';
  b public.bookings; r fin.change_request; x fin.change_request;
  k text; v_out jsonb := '{}'; v_num numeric; v_txt text; v_pend jsonb; v_warn jsonb := '[]'; v_body text := '';
  v_lbl text; v_tp numeric;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_bid is null then perform fin._fail('bad_request', '{"field":"booking_id"}'); end if;
  if v_key is null then perform fin._fail('bad_request', '{"field":"client_key"}'); end if;
  if v_in is null or jsonb_typeof(v_in) <> 'object' or v_in = '{}'::jsonb or not fin._cx_fields_ok(v_in) then
    perform fin._fail('bad_request', '{"field":"changes"}');
  end if;
  if v_note is not null and char_length(v_note) > 500 then perform fin._fail('bad_request', '{"field":"note"}'); end if;
  b := fin._lock_booking(v_bid, false);
  v_role := public.app_boat_role(b.boat_id)::text;
  if v_admin then perform fin._fail('not_needed'); end if;
  if v_role is null or v_role not in ('partner','accountant','captain') then
    perform fin._deny('crm_guard_fin_role', 'Değişiklik talebini yalnız ortak, muhasebeci ya da kaptan açar.');
  end if;
  select * into x from fin.change_request q where q.client_key = v_key;
  if found then
    if x.booking_id = b.id and x.requested_by = v_uid then
      return jsonb_build_object('ok', true, 'replay', true, 'request', fin._cx_chg_json(x));
    end if;
    perform fin._deny('crm_guard_fin_client_key', 'Bu istek anahtarı başka bir kayıtta kullanılmış.');
  end if;
  if b.status::text = 'cancelled' then perform fin._fail('bad_target'); end if;
  if not fin._cx_live(b.id) then perform fin._fail('not_needed'); end if;
  v_pend := fin._cx_pending('booking', b.id);
  if v_pend is not null then perform fin._fail('request_pending', v_pend); end if;

  for k in select jsonb_object_keys(v_in) order by 1 loop
    v_txt := v_in ->> k;
    if v_txt is null then perform fin._fail('bad_request', jsonb_build_object('field', 'changes.' || k)); end if;
    if k in ('total_price','our_share') then
      v_num := fin._cx_num(v_txt, 2, false, 'changes.' || k);
      if v_num = (to_jsonb(b) ->> k)::numeric then continue; end if;
      v_out := v_out || jsonb_build_object(k, jsonb_build_object('from', to_jsonb(b) ->> k, 'to', v_num::text));
      v_lbl := case k when 'total_price' then 'Fiyat' else 'Bizim pay' end;
      v_body := v_body || case when v_body = '' then '' else ' · ' end || v_lbl || ' '
             || fin._cx_fmt((to_jsonb(b) ->> k)::numeric) || ' → ' || fin._cx_fmt(v_num) || ' ' || b.currency;
    elsif k = 'exchange_rate' then
      v_num := fin._cx_num(v_txt, 4, true, 'changes.exchange_rate');
      if v_num = b.exchange_rate then continue; end if;
      if exists (select 1 from fin.movement m where m.booking_id = b.id and m.kind <> 'reversal' and m.currency <> b.currency
                    and not exists (select 1 from fin.movement z where z.reverses_id = m.id)) then
        perform fin._fail('rate_locked');
      end if;
      v_out := v_out || jsonb_build_object(k, jsonb_build_object('from', to_jsonb(b) ->> k, 'to', v_num::text));
      v_body := v_body || case when v_body = '' then '' else ' · ' end || 'Kur '
             || fin._cx_fmt(b.exchange_rate, 4) || ' → ' || fin._cx_fmt(v_num, 4);
    elsif k = 'currency' then
      if v_txt not in ('TRY','EUR','USD') then perform fin._fail('bad_request', '{"field":"changes.currency"}'); end if;
      if v_txt = b.currency then continue; end if;
      perform fin._fail('currency_locked');     -- canlı hareket varken para birimi değişmez (0030; S-9)
    else  -- boat_id
      if v_txt !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         or not exists (select 1 from public.boats bo where bo.id = v_txt::uuid) then
        perform fin._fail('bad_boat');
      end if;
      if v_txt::uuid = b.boat_id then continue; end if;
      v_out := v_out || jsonb_build_object(k, jsonb_build_object('from', to_jsonb(b) ->> k, 'to', lower(v_txt)));
      v_body := v_body || case when v_body = '' then '' else ' · ' end || 'Tekne '
             || fin._cx_title_of(b.boat_id, null) || ' → ' || fin._cx_title_of(v_txt::uuid, null);
    end if;
  end loop;
  if v_out = '{}'::jsonb then perform fin._fail('nothing_to_change'); end if;

  v_tp := coalesce((v_out -> 'total_price' ->> 'to')::numeric, b.total_price);
  if round(v_tp * 100)::bigint < fin._s(b.id) then v_warn := v_warn || '"below_collected"'::jsonb; end if;

  r.id := gen_random_uuid(); r.booking_id := b.id; r.boat_id := b.boat_id; r.target_date := b.date;
  r.field_changes := v_out; r.note := v_note; r.money_sig := fin._cx_money_sig(b);
  r.requested_by := v_uid; r.requested_at := now(); r.client_key := v_key; r.status := 'pending';
  r := fin._cx_save_change(r, true);
  perform fin._cx_notify(r.id, 'fin_request', b.boat_id, 'Değişiklik talebi: ' || fin._cx_title_of(b.boat_id, b.date),
    left(v_body, 300), array(select a from fin._cx_approvers(b.boat_id) a where a <> v_uid));
  return jsonb_build_object('ok', true, 'request', fin._cx_chg_json(r), 'warnings', v_warn);
end $$;

-- fin.cancel_state: {target_kind, target_id, refund_amount?}. İptal penceresinin taze durumu (PARCA-F4 §5.2).
create or replace function fin.cancel_state(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_role text;
  v_kind text := p ->> 'target_kind';
  v_tid uuid := nullif(p ->> 'target_id', '')::uuid;
  b public.bookings; e public.expenses;
  v_money boolean; v_has_mov boolean; v_legacy boolean; v_s bigint; v_can boolean; v_pend jsonb; v_last jsonb;
  v_alloc jsonb := '[]'; v_r bigint; lc fin.cancel_request;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_kind is null or v_kind not in ('booking','expense') then perform fin._fail('bad_request', '{"field":"target_kind"}'); end if;
  if v_tid is null then perform fin._fail('bad_request', '{"field":"target_id"}'); end if;

  select * into lc from fin.cancel_request q
   where q.target_kind = v_kind and q.target_id = v_tid and q.status in ('approved','reverted')
   order by q.decided_at desc, q.id desc limit 1;

  if v_kind = 'expense' then
    select * into e from public.expenses q where q.id = v_tid;
    if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
    v_role := public.app_boat_role(e.boat_id)::text;
    if not (v_admin or v_role is not null or e.created_by = v_uid) then
      perform fin._deny('crm_guard_fin_role', 'Bu gidere erişimin yok.');
    end if;
    v_can := fin._cx_can_approve(e.boat_id);
    v_pend := fin._cx_pending('expense', e.id);
    return jsonb_build_object(
      'target_kind', 'expense', 'target_id', e.id, 'status', e.status, 'date', e.date, 'currency', e.currency,
      'money', false, 'amount', e.amount, 'deletable', v_admin,
      'direct_allowed', e.status::text = 'pending' and v_pend is null and (e.created_by = v_uid or v_can),
      'can_request', e.status::text in ('pending','approved') and v_pend is null,
      'can_approve', v_can, 'closed_period', false,
      'pending', case when v_pend is null then null else v_pend || jsonb_build_object('id', v_pend -> 'request_id',
                   'mine', (v_pend ->> 'requested_by')::uuid = v_uid) end,
      'last_cancel', case when lc.id is null then null else jsonb_build_object('id', lc.id, 'status', lc.status,
                   'refund_type', lc.refund_type, 'refund_minor', lc.refund_minor, 'forfeit_minor', lc.forfeit_minor,
                   'reason_code', lc.reason_code, 'note', lc.note, 'decided_at', lc.decided_at, 'decided_by', lc.decided_by,
                   'direct', lc.direct,
                   'can_revert', lc.status = 'approved' and e.status::text = 'rejected' and v_can) end,
      'allocation', '[]'::jsonb);
  end if;

  select * into b from public.bookings q where q.id = v_tid;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  v_role := public.app_boat_role(b.boat_id)::text;
  if not (v_admin or v_role is not null) then
    perform fin._deny('crm_guard_fin_role', 'Bu rezervasyonun teknesinde yetkin yok.');
  end if;
  v_money := fin._cx_has_money(b);
  v_has_mov := exists (select 1 from fin.movement q where q.booking_id = b.id);
  v_legacy := v_money and not v_has_mov;
  v_s := case when v_has_mov then fin._cx_s_cash(b.id) when v_legacy then fin._cx_legacy_s_cash(b) else 0 end;
  v_can := fin._cx_can_approve(b.boat_id);
  v_pend := fin._cx_pending('booking', b.id);
  if v_can and v_money and v_has_mov and b.status::text <> 'cancelled' then
    v_r := case when nullif(p ->> 'refund_amount', '') is null then v_s
                else least(fin._amount_minor(p ->> 'refund_amount', 'refund'), v_s) end;
    -- refund_currency / refund_in_currency_minor: iadenin gerçekte yazılacağı para birimi ve tutar (F5 döviz satırında
    -- tahsilatın para birimi, asıl kurla; aksi halde rezervasyon para birimi = refund_minor).
    select coalesce(jsonb_agg(jsonb_build_object('holder_id', a.holder, 'holder_name', pr.full_name, 'method', a.method,
                    'held_minor', a.held, 'refund_minor', a.refund, 'forfeit_minor', a.forfeit,
                    'refund_currency', case when fin._cx_src_amount(sm, a.refund) is null then b.currency else sm.currency end,
                    'refund_in_currency_minor', coalesce(fin._cx_src_amount(sm, a.refund), a.refund))), '[]'::jsonb)
      into v_alloc
      from fin._cx_alloc(b.id, v_r) a left join public.profiles pr on pr.id = a.holder
      left join fin.movement sm on sm.id = a.src_id;
  end if;
  return jsonb_build_object(
    'target_kind', 'booking', 'target_id', b.id, 'status', b.status, 'approval_status', b.approval_status,
    'date', b.date, 'currency', b.currency, 'money', v_money, 'legacy', v_legacy,
    'deletable', v_admin and fin._cx_delete_block(b) is null,
    'legacy_no_price', v_legacy and v_s is null, 's_cash_minor', coalesce(v_s, 0),
    'direct_allowed', not v_money and b.status::text <> 'cancelled' and v_pend is null
                      and (v_admin or coalesce(v_role in ('partner','captain'), false)),
    'can_request', b.status::text <> 'cancelled' and v_pend is null,
    'can_approve', v_can,
    'closed_period', b.date < fin._cx_milat(),
    'pending', case when v_pend is null then null else v_pend || jsonb_build_object('id', v_pend -> 'request_id',
                 'mine', (v_pend ->> 'requested_by')::uuid = v_uid) end,
    'last_cancel', case when lc.id is null then null else jsonb_build_object('id', lc.id, 'status', lc.status,
                 'refund_type', lc.refund_type, 'refund_minor', lc.refund_minor, 'forfeit_minor', lc.forfeit_minor,
                 'reason_code', lc.reason_code, 'note', lc.note, 'decided_at', lc.decided_at, 'decided_by', lc.decided_by,
                 'direct', lc.direct,
                 'can_revert', lc.status = 'approved' and b.status::text = 'cancelled' and v_can) end,
    'allocation', v_alloc);
end $$;

-- fin.requests_list: {status: pending|decided|all, kind: cancel|change|all, target_kind?, target_id?, boat_id?, from?, to?,
-- mine?, cursor? ("<requested_at ISO>|<id>"), limit? (1–200)}. Görünürlük: yönetici hepsi; diğerleri kendi tekneleri ya da
-- kendi talepleri. Misafir adı yalnız app_can_access_boat ile.
create or replace function fin.requests_list(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[]; v_pboats uuid[];
  v_status text := coalesce(nullif(p ->> 'status', ''), 'pending');
  v_kind text := coalesce(nullif(p ->> 'kind', ''), 'all');
  v_tkind text := nullif(p ->> 'target_kind', '');
  v_tid uuid := nullif(p ->> 'target_id', '')::uuid;
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_from date := nullif(p ->> 'from', '')::date;
  v_to date := nullif(p ->> 'to', '')::date;
  v_mine boolean := coalesce((p ->> 'mine')::boolean, false);
  v_limit int := least(greatest(coalesce(nullif(p ->> 'limit', '')::int, 50), 1), 200);
  v_cursor text := nullif(p ->> 'cursor', '');
  c_t timestamptz; c_i uuid;
  v_rows jsonb; v_n int; v_next text; v_pc int;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if v_status not in ('pending','decided','all') then perform fin._fail('bad_request', '{"field":"status"}'); end if;
  if v_kind not in ('cancel','change','all') then perform fin._fail('bad_request', '{"field":"kind"}'); end if;
  if v_cursor is not null then
    c_t := split_part(v_cursor, '|', 1)::timestamptz; c_i := split_part(v_cursor, '|', 2)::uuid;
  end if;
  v_boats := case when v_admin then null else public.app_boat_ids() end;
  v_pboats := case when v_admin then null else public.app_boat_ids_with('{partner}'::public.boat_role[]) end;

  with base as (
    select 'cancel'::text as kind, c.id, c.target_kind, c.target_id, c.boat_id, c.target_date, c.refund_type, c.refund_minor,
           c.s_cash_minor, c.forfeit_minor, c.currency, c.reason_code, c.note, null::jsonb as field_changes, c.status,
           c.requested_by, c.requested_at, c.decided_by, c.decided_at, c.decision_note, c.direct, c.reverted_by, c.reverted_at,
           c.revert_reason
      from fin.cancel_request c where v_kind in ('cancel','all')
    union all
    select 'change', x.id, 'booking', x.booking_id, x.boat_id, x.target_date, null, 0, 0, 0, null, null, x.note, x.field_changes,
           x.status, x.requested_by, x.requested_at, x.decided_by, x.decided_at, x.decision_note, false, null, null, null
      from fin.change_request x where v_kind in ('change','all')
  ), vis as materialized (
    select s.* from base s
     where (v_admin or s.boat_id = any(v_boats) or s.requested_by = v_uid)
       and (v_status = 'all' or (v_status = 'pending' and s.status = 'pending') or (v_status = 'decided' and s.status <> 'pending'))
       and (v_tkind is null or s.target_kind = v_tkind)
       and (v_tid is null or s.target_id = v_tid)
       and (v_boat is null or s.boat_id = v_boat)
       and (v_from is null or s.target_date >= v_from)
       and (v_to is null or s.target_date <= v_to)
       and (not v_mine or s.requested_by = v_uid)
  ), pg as (
    select s.*, row_number() over (order by s.requested_at desc, s.id desc) as rn
      from vis s
     where v_cursor is null or (s.requested_at, s.id) < (c_t, c_i)
     order by s.requested_at desc, s.id desc
     limit v_limit + 1
  )
  select
    coalesce((select jsonb_agg(jsonb_build_object(
        'id', g.id, 'kind', g.kind, 'target_kind', g.target_kind, 'target_id', g.target_id, 'boat_id', g.boat_id,
        'boat_name', bo.name, 'target_date', g.target_date,
        'target_label', case when g.target_kind = 'booking'
                             then concat_ws(' · ', pd.name, to_char(bk.start_time, 'HH24:MI'))
                             else concat_ws(' · ', ex.category, fin._cx_fmt(ex.amount) || ' ' || ex.currency) end,
        'guest_name', case when g.target_kind = 'booking' and public.app_can_access_boat(g.boat_id) then bk.guest_name end,
        'target_status', coalesce(bk.status::text, ex.status::text),
        'target_missing', bk.id is null and ex.id is null,
        'refund_type', g.refund_type, 'refund_minor', g.refund_minor, 's_cash_minor', g.s_cash_minor,
        'forfeit_minor', g.forfeit_minor, 'currency', coalesce(g.currency, bk.currency), 'reason_code', g.reason_code,
        'note', g.note, 'field_changes', g.field_changes, 'status', g.status, 'direct', g.direct,
        'requested_by', g.requested_by, 'requested_by_name', rq.full_name, 'requested_at', g.requested_at,
        'decided_by', g.decided_by, 'decided_by_name', dc.full_name, 'decided_at', g.decided_at,
        'decision_note', g.decision_note, 'reverted_at', g.reverted_at, 'revert_reason', g.revert_reason,
        'can_approve', g.status = 'pending' and fin._cx_can_approve(g.boat_id) and (v_admin or g.requested_by <> v_uid),
        'can_withdraw', g.status = 'pending' and g.requested_by = v_uid,
        'can_revert', g.kind = 'cancel' and g.status = 'approved' and fin._cx_can_approve(coalesce(bk.boat_id, ex.boat_id, g.boat_id))
                      and coalesce(bk.status::text, ex.status::text) in ('cancelled','rejected')
                      and not exists (select 1 from fin.cancel_request z where z.target_kind = g.target_kind
                                        and z.target_id = g.target_id and z.status = 'approved' and z.id <> g.id
                                        and z.decided_at > g.decided_at),
        'mismatch', g.kind = 'cancel' and g.status = 'approved'
                    and coalesce(bk.status::text, ex.status::text, '') not in ('cancelled','rejected'))
        order by g.rn)
      from pg g
      left join public.boats bo on bo.id = g.boat_id
      left join public.bookings bk on g.target_kind = 'booking' and bk.id = g.target_id
      left join public.products pd on pd.id = bk.product_id
      left join public.expenses ex on g.target_kind = 'expense' and ex.id = g.target_id
      left join public.profiles rq on rq.id = g.requested_by
      left join public.profiles dc on dc.id = g.decided_by
     where g.rn <= v_limit), '[]'::jsonb),
    (select count(*) from pg),
    (select to_char(g.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || g.id::text from pg g where g.rn = v_limit)
    into v_rows, v_n, v_next;
  if v_n <= v_limit then v_next := null; end if;

  select count(*) into v_pc from (
    select c.boat_id, c.requested_by from fin.cancel_request c where c.status = 'pending'
    union all
    select x.boat_id, x.requested_by from fin.change_request x where x.status = 'pending') s
   where v_admin or (s.boat_id = any(v_pboats) and s.requested_by <> v_uid);
  return jsonb_build_object('rows', v_rows, 'next_cursor', v_next, 'pending_count', v_pc);
end $$;

-- fin.cancel_report: {from, to, boat_id?} (en çok 400 gün). "İptal nedenleri" (onaylı, geri alınmamış rezervasyon
-- iptalleri, tur tarihine göre) + iadesiz kapora kartı (yalnız tur tarihi >= milat). Yönetici; ortak / muhasebeci kendi tekneleri.
create or replace function fin.cancel_report(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[];
  v_from date := coalesce(nullif(p ->> 'from', '')::date, date_trunc('month', fin._today())::date);
  v_to date := coalesce(nullif(p ->> 'to', '')::date, fin._today());
  v_boat uuid := nullif(p ->> 'boat_id', '')::uuid;
  v_rows jsonb; v_total bigint; v_count int;
begin
  select q.uid, q.is_admin into v_uid, v_admin from fin._actor() q;
  if not v_admin then
    v_boats := public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]);
    if cardinality(v_boats) = 0 then
      perform fin._deny('crm_guard_fin_role', 'İptal raporu yalnız yönetici, ortak ve muhasebeci içindir.');
    end if;
    if v_boat is not null and not (v_boat = any(v_boats)) then
      perform fin._deny('crm_guard_fin_role', 'Bu teknenin raporunu göremezsin.');
    end if;
  end if;
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;

  with req as materialized (
    select c.* from fin.cancel_request c
     where c.target_kind = 'booking' and c.status = 'approved'
       and c.target_date between v_from and v_to
       and (v_boats is null or c.boat_id = any(v_boats))
       and (v_boat is null or c.boat_id = v_boat)
  ), mv as (
    select r.reason_code, m.kind, m.currency, m.amount_minor, m.amount_try_minor, r.target_date
      from req r join fin.movement m on m.id = any(r.movement_ids)
     where m.kind in ('refund','forfeit') and not exists (select 1 from fin.movement z where z.reverses_id = m.id)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'reason_code', t.reason_code, 'label', fin._cx_reason_label(t.reason_code), 'count', t.n,
           'refund', coalesce((select jsonb_agg(jsonb_build_object('currency', y.currency, 'amount_minor', y.a) order by y.currency)
                                 from (select v.currency, -sum(v.amount_minor)::bigint a from mv v
                                        where v.reason_code = t.reason_code and v.kind = 'refund' group by 1) y), '[]'::jsonb),
           'forfeit_try_minor', coalesce((select sum(v.amount_try_minor) from mv v
                                           where v.reason_code = t.reason_code and v.kind = 'forfeit'), 0)::bigint)
           order by t.n desc, t.reason_code), '[]'::jsonb),
         coalesce((select sum(v.amount_try_minor) from mv v where v.kind = 'forfeit' and v.target_date >= fin._cx_milat()), 0)::bigint,
         coalesce((select count(*) from req), 0)::int
    into v_rows, v_total, v_count
    from (select r.reason_code, count(*) n from req r group by 1) t;
  return jsonb_build_object('from', v_from, 'to', v_to, 'rows', v_rows, 'count', v_count,
                            'forfeit_total_try_minor', v_total, 'milat', fin._cx_milat());
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- (e) Bekçiler
-- ─────────────────────────────────────────────────────────────────────────────
-- İki talep tablosu: yalnız uç fonksiyonları (cy.fin_api) yazar; silinmez; kimlik/istek sütunları değişmez;
-- geçişler pending → approved | rejected | withdrawn ve (iptal talebinde) approved → reverted.
create or replace function fin.request_table_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare o jsonb; n jsonb; k text;
begin
  if session_user = 'postgres' then return coalesce(new, old); end if;
  if coalesce(current_setting('cy.fin_api', true), '') <> '1' then
    raise exception 'Talepler yalnız Finans › Onaylar akışından yazılır.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Talepler silinemez.' using errcode = '42501', constraint = 'crm_guard_fin_immutable';
  end if;
  if tg_op = 'UPDATE' then
    o := to_jsonb(old); n := to_jsonb(new);
    foreach k in array array['id','target_kind','target_id','booking_id','boat_id','requested_by','requested_at','client_key',
                             'refund_type','reason_code','field_changes','prev_status'] loop
      if (o -> k) is distinct from (n -> k) then
        raise exception 'Talebin kimlik ve istek alanları değişmez.' using errcode = '42501', constraint = 'crm_guard_fin_request_state';
      end if;
    end loop;
    if old.status is distinct from new.status
       and not ((old.status = 'pending' and new.status in ('approved','rejected','withdrawn'))
                or (tg_table_name = 'cancel_request' and old.status = 'approved' and new.status = 'reverted')) then
      raise exception 'Talep durumu bu yönde değişemez.' using errcode = '42501', constraint = 'crm_guard_fin_request_state';
    end if;
    if old.status = new.status and old.status <> 'pending' then
      raise exception 'Sonuçlanmış talep değişmez.' using errcode = '42501', constraint = 'crm_guard_fin_request_state';
    end if;
  end if;
  return new;
end $$;

-- fin.movement: iade / iadesiz kapora satırı ve onların ters kaydı yalnız iptal akışıyla (cy.fin_cancel). Ad sırası:
-- fin_movement_cancel_guard < fin_movement_guard → önce çalışır. Bugün bu türlerde satır yok (davranış değişmez).
create or replace function fin.movement_cancel_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then return new; end if;
  if coalesce(current_setting('cy.fin_cancel', true), '') = '1' then return new; end if;
  if new.kind in ('refund','forfeit') then
    raise exception 'İade ve iadesiz kapora satırı yalnız iptal onayıyla yazılır.'
      using errcode = '42501', constraint = 'crm_guard_fin_cancel_rows';
  end if;
  if new.kind = 'reversal' and exists (select 1 from fin.movement m where m.id = new.reverses_id and m.kind in ('refund','forfeit')) then
    raise exception 'İade ve iadesiz kapora satırı yalnız ''Geri al'' ile ters kaydedilir.'
      using errcode = '42501', constraint = 'crm_guard_fin_cancel_rows';
  end if;
  return new;
end $$;

-- Yetkiler: 0034 fonksiyonları yalnız sahibine (constantine_user) açık. ADLA süzülür.
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cx\_%' or p.proname in ('cancel_open','cancel_state','request_decide','cancel_revert',
                 'change_open','requests_list','cancel_report','request_table_guard','movement_cancel_guard')) loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- (f) Denetim ve koruma (postgres olarak)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
-- undoable = false (PARCA-F4 §4.1 f, S-17): talep satırı ile yazdığı para hareketleri ayrı geri alınamaz.
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable) values
  ('fin', 'cancel_request', '{id}', 'IUD', false),
  ('fin', 'change_request', '{id}', 'IUD', false)
on conflict (table_schema, table_name) do update set undoable = excluded.undoable, enabled = true
  where audit.tracked_table.undoable is distinct from excluded.undoable or audit.tracked_table.enabled is distinct from true;

do $$
declare t text;
begin
  foreach t in array array['cancel_request', 'change_request'] loop
    execute format('drop trigger if exists fin_request_guard on fin.%I', t);
    execute format('create trigger fin_request_guard before insert or update or delete on fin.%I
                      for each row execute function fin.request_table_guard()', t);
    execute format('drop trigger if exists zz_audit_change on fin.%I', t);
    execute format('create trigger zz_audit_change after insert or update or delete on fin.%I
                      for each row execute function audit.log_change()', t);
    execute format('drop trigger if exists zz_audit_truncate on fin.%I', t);
    execute format('create trigger zz_audit_truncate before truncate on fin.%I
                      for each statement execute function audit.forbid_truncate()', t);
  end loop;
end $$;
drop trigger if exists fin_movement_cancel_guard on fin.movement;
create trigger fin_movement_cancel_guard before insert on fin.movement
  for each row execute function fin.movement_cancel_guard();

do $$
declare f text; t text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  foreach t in array array['cancel_request', 'change_request'] loop
    perform audit._guard_put('table', 'fin', t, '0034');
    perform audit._guard_put('trigger', 'fin', t || '.fin_request_guard', '0034');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_change', '0034');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_truncate', '0034');
  end loop;
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_cancel_guard', '0034');
  perform audit._guard_put('function', 'fin', 'fin._counted_kinds()', '0034');
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cx\_%' or p.proname in ('cancel_open','cancel_state','request_decide','cancel_revert',
                 'change_open','requests_list','cancel_report','request_table_guard','movement_cancel_guard'))
            order by 1 loop
    perform audit._guard_put('function', 'fin', f, '0034');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0034: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
