-- 0020 — Zorlamadan önce kapanacaklar (UYGULAMA-NOTU-v2 sonu, 8 madde; 1 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/yetki/v3/DB-SPEC.md (bölüm numaraları oradaki §'lerle aynı),
--          uygulama raporu v3/DB-IMPL-RAPOR.md. Önkoşul: 0019 (app_guard_version() = 1 ya da 2).
--
-- MADDELER
--   1  record_collection 'full': Q2 collection_only (tayfa) tutar ≠ rezervasyon fiyatı → red (§6.3)
--   2  Guard v2 (app_guard_version() = 2): agency_requests sütun guard'ı (reviewed_by := ben),
--      talep satırında tahsilat alanları boş, time_off yönetilen personel adına approved_by := ben (§3)
--   3  time_off 'cancelled': CHECK + kendi pending → cancelled (policy + guard) (§2, §3.4, §4.1)
--   4  boat_assignments U/D: hedefin PROFİLİ captain/crew olmalı (§4.2)
--   5  tayfa yalnız aktif (confirmed + approved) rezervasyonu completed yapar (§3.1)
--   6  partner 'active'i yalnız bütün aktif atamaları kendi teknelerinde olan personelde değiştirir (§3.2)
--   7  P6: daraltılmış bookings_cross_calendar, v_boats_public, v_boat_busy, check_booking_conflicts,
--      §7 RPC iç kontrolleri (app_rpc_check / app_rpc_enforce), delete_busy_slot / delete_boat_photo /
--      delete_pricing_row (§5, §6)
--   8  HEAD = okuma: kod değişikliği yok (yalnız belge)
--   v3 düzeltmeleri (FIX-RAPOR.md): talep satırı durum sınırı, Q2 iptal/red satırında tahsilat yok,
--      record_collection reddedilmiş satır, complete_past_bookings enforce yalnız approved,
--      app_busy_source Google kopyası tekilleştirme, staff_manage_flags (madde 6 / F15 ekranı)
--
-- NE ZAMAN DEVREYE GİRER (constantine_user = BYPASSRLS; canlı API RLS_MODE=off|shadow):
--   * Guard/policy değişiklikleri: yalnız `current_user = crm_rest` (REST enforce ya da shadow savepoint'i).
--   * 21 RPC adını koruyan sarmala geçer; eski gövde `_rpc0020_<ad>` olarak BİREBİR durur. Sarmal
--     yalnız `cy.rpc_checks = 'enforce'` GUC'u varken kontrol yapar (API bunu yalnız
--     RLS_RPC_CHECKS=enforce iken RPC transaction'ında set eder; cron/worker/ham sql asla).
--     app_rpc_check saf ve yan etkisizdir: shadow'da API onu ayrıca çağırıp [rls-shadow] loglar.
--   * Yeni RPC'ler (check_booking_conflicts, delete_*, staff_manage_flags) kendi yetkilerini HER MODDA uygular
--     (korunacak eski davranış yok); RPC_ALLOWLIST'e eklenene kadar REST'ten çağrılamaz.
--   * time_off CHECK'ine 'cancelled' eklenir (yeni değer; bugünkü hiçbir yazmayı reddetmez).
--   * approve/reject_time_off 'cancelled' satırı her modda reddeder (yeni durum; bugün yok).
--   * GÖRÜNÜR TEK DEĞİŞİKLİK: bookings_cross_calendar daralır (diğer tekne = "Dolu", pax/kanal/paket
--     yok; eski PWA da çalışır: isRedactedBooking, pax toplamı null → 0).
--
-- Hata mesajları Türkçe ve kişiye gösterilebilir; değer taşımaz (API 400/403 ile aynen iletir).
--
-- UYGULAMA (tek transaction; iki kez çalıştırılabilir; lock_timeout 3 sn → kilit alınamazsa durur):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0020_rls_pre_enforce.sql
-- Geri alma: 0020_rls_pre_enforce.down.sql (0019 down'dan ÖNCE). api-vayo'nun DB'sine (vayo) UYGULANMAZ.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';
set local role constantine_user;

-- §0 Ön koşul: 0019 uygulanmış olmalı.
do $$
begin
  if to_regprocedure('public.app_guard_version()') is null
     or to_regrole('crm_rest') is null
     or public.app_guard_version() not in (1, 2) then
    raise exception '0020: 0019 (app_guard_version 1) bulunamadı';
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- §1 Yeni yardımcılar
-- ─────────────────────────────────────────────────────────────────────────────

-- Madde 4: profili captain/crew olan kişiler (aktif/pasif fark etmez). InitPlan dizisi.
create or replace function public.app_staff_user_ids() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(p.id), '{}'::uuid[])
  from public.profiles p
  where p.role in ('captain', 'crew') and (select public.app_role()) is not null
$$;

-- Madde 6: kişinin AKTİF teknelerdeki bütün atamaları, partner olduğum teknelerde mi?
-- (satır başına; yalnız guard'da). Atama yoksa true.
create or replace function public.app_sole_managed_user(p_user uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select not exists (
    select 1 from public.boat_assignments ba
    join public.boats b on b.id = ba.boat_id
    where ba.user_id = p_user and b.active is true
      and not (ba.boat_id = any(public.app_boat_ids_with('{partner}'::public.boat_role[]))))
$$;

-- Madde 5: "aktif rezervasyon" (tayfa yalnız buradan completed'a geçirir).
create or replace function public.app_booking_is_active(p_status public.booking_status, p_approval text)
returns boolean language sql immutable set search_path = public, pg_temp as $$
  select p_status = 'confirmed' and coalesce(p_approval, 'approved') = 'approved'
$$;

-- Guard sürümü 2 (API REQUIRED_GUARD_VERSION = 2).
create or replace function public.app_guard_version() returns integer
language sql immutable set search_path = public, pg_temp as $$
  select 2
$$;
revoke all on function public.app_guard_version() from public;

do $$
declare f text;
begin
  foreach f in array array['app_staff_user_ids()', 'app_sole_managed_user(uuid)',
    'app_booking_is_active(public.booking_status, text)'] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to crm_rest', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- §2 time_off: 'cancelled' (madde 3)
-- ─────────────────────────────────────────────────────────────────────────────
alter table public.time_off drop constraint if exists time_off_status_check;
alter table public.time_off add constraint time_off_status_check
  check (status = any (array['pending'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text]));

-- ─────────────────────────────────────────────────────────────────────────────
-- §3 Guard v2
-- ─────────────────────────────────────────────────────────────────────────────

-- §3.1 bookings (v1 + madde 2b talep satırı tahsilat alanları + madde 5 aktif → completed)
create or replace function public.crm_guard_bookings() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  me uuid;
  r_old public.boat_role;
  r_new public.boat_role;
  bad text[];
  collection_cols constant text[] := array[
    'payment_status', 'payment_method', 'payment_date', 'deposit_amount', 'deposit_method',
    'deposit_date', 'remaining_due_date', 'remaining_method', 'remaining_collector',
    'payment_collector_id', 'deposit_collector_id', 'collection_skipped_at', 'collection_skipped_by',
    'collection_skip_reason', 'collection_skip_note', 'status'];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  me := public.app_active_uid();
  r_new := public.app_boat_role(new.boat_id);

  if tg_op = 'INSERT' then
    if r_new is distinct from 'partner' or new.created_by is null then
      new.created_by := me;
    end if;
    if r_new is distinct from 'partner'
       and (new.approved_by is not null or new.approved_at is not null
            or new.rejection_reason is not null or new.approval_status = 'rejected') then
      raise exception 'Yetki yok: onay alanları' using errcode = '42501',
        constraint = 'crm_guard_bookings_approval';
    end if;
    -- v2 (madde 2): talep satırı (bu teknede rolüm yok) → tahsilat alanları boş/varsayılan.
    if r_new is null then
      new.payment_status := 'pending';
      new.payment_method := null;  new.payment_date := null;
      new.deposit_amount := 0;     new.deposit_method := null; new.deposit_date := null;
      new.remaining_due_date := null; new.remaining_method := null; new.remaining_collector := null;
      new.payment_collector_id := null; new.deposit_collector_id := null;
      new.collection_skipped_at := null; new.collection_skipped_by := null;
      new.collection_skip_reason := null; new.collection_skip_note := null;
      -- v3 düzeltmesi: talep yalnız taslak ya da onaylı (kesin değil) açılır; completed/cancelled
      -- talep açmak takvim/tahsilat ekranlarını kirletir (approve_booking completed'ı olduğu gibi bırakır).
      if new.status not in ('draft', 'confirmed') then
        raise exception 'Talep yalnız taslak ya da onaylı durumda açılabilir.' using errcode = '42501',
          constraint = 'crm_guard_bookings_request_status', column = 'status';
      end if;
    end if;
    return new;
  end if;

  r_old := public.app_boat_role(old.boat_id);
  if new.created_by is distinct from old.created_by or new.requested_by is distinct from old.requested_by then
    raise exception 'Yetki yok: oluşturan/talep eden değişmez' using errcode = '42501',
      constraint = 'crm_guard_bookings_owner';
  end if;
  if (new.approval_status, new.approved_by, new.approved_at, new.rejection_reason)
     is distinct from (old.approval_status, old.approved_by, old.approved_at, old.rejection_reason)
     and (r_old is distinct from 'partner' or r_new is distinct from 'partner') then
    raise exception 'Yetki yok: onay alanları' using errcode = '42501',
      constraint = 'crm_guard_bookings_approval';
  end if;
  if r_old is null and new.boat_id is distinct from old.boat_id then
    raise exception 'Yetki yok: talebin teknesi değişmez' using errcode = '42501',
      constraint = 'crm_guard_bookings_request_boat', column = 'boat_id';
  end if;
  -- v2 (madde 2): talep satırında (eski teknede rolüm yok) tahsilat alanları değişmez.
  if r_old is null then
    bad := array(select c from unnest(collection_cols) c
                 where c <> 'status' and (to_jsonb(new) -> c) is distinct from (to_jsonb(old) -> c));
    if cardinality(bad) > 0 then
      raise exception 'Talep ettiğin rezervasyonda tahsilat alanları değiştirilemez; tahsilatı teknenin ekibi girer.' using errcode = '42501',
        constraint = 'crm_guard_bookings_request_payment', column = bad[1];
    end if;
    -- v3 düzeltmesi: talep sahibi durumu yalnız taslak/onaylı arasında değiştirir ya da geri çeker
    -- (→ cancelled). completed'a çekme, iptali geri alma yok.
    if new.status is distinct from old.status
       and not (old.status in ('draft', 'confirmed') and new.status in ('draft', 'confirmed', 'cancelled')) then
      raise exception 'Talebin durumu yalnız taslak/onaylı arasında değişir ya da talep iptal edilir.' using errcode = '42501',
        constraint = 'crm_guard_bookings_request_status', column = 'status';
    end if;
  end if;
  if public.app_booking_collection_only(old.boat_id) then
    bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), collection_cols);
    if cardinality(bad) > 0 then
      raise exception 'Yetki yok: yalnız tahsilat alanları' using errcode = '42501',
        constraint = 'crm_guard_bookings_q2_columns', column = bad[1];
    end if;
    -- v3 düzeltmesi (madde 1 ile tutarlı; RPC'deki crm_rpc_collection_cancelled/_rejected aynası):
    -- iptal edilmiş ya da reddedilmiş satırda tahsilat alanı değişmez. Taslakta kaparo serbest.
    if old.status = 'cancelled' or old.approval_status = 'rejected' then
      bad := array(select c from unnest(collection_cols) c
                   where c <> 'status' and (to_jsonb(new) -> c) is distinct from (to_jsonb(old) -> c));
      if cardinality(bad) > 0 then
        raise exception 'İptal edilmiş ya da reddedilmiş rezervasyona tahsilat girilemez.' using errcode = '42501',
          constraint = 'crm_guard_bookings_q2_inactive', column = bad[1];
      end if;
    end if;
    if new.status is distinct from old.status then
      if new.status <> 'completed' then
        raise exception 'Yetki yok: durum yalnız tamamlandı' using errcode = '42501',
          constraint = 'crm_guard_bookings_q2_status', column = 'status';
      end if;
      -- v2 (madde 5): yalnız aktif (confirmed + approved) satırdan.
      if not public.app_booking_is_active(old.status, old.approval_status) then
        raise exception 'Yalnız onaylı ve iptal edilmemiş bir rezervasyon tamamlandı yapılabilir.' using errcode = '42501',
          constraint = 'crm_guard_bookings_q2_status_from', column = 'status';
      end if;
    end if;
  end if;
  return new;
end $$;

-- §3.2 profiles (v1 + madde 6: active yalnız "tek ortaklı" personelde)
create or replace function public.crm_guard_profiles() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  me uuid;
  allowed text[];
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  me := public.app_active_uid();
  if me is not null and old.id = me then
    allowed := array['full_name', 'daily_digest_enabled'];
  elsif old.id = any(public.app_managed_user_ids()) then
    allowed := array['full_name', 'active', 'role'];
    if new.role is distinct from old.role
       and not (old.role in ('captain', 'crew') and new.role in ('captain', 'crew')) then
      raise exception 'Yetki yok: yalnız kaptan ↔ tayfa' using errcode = '42501',
        constraint = 'crm_guard_profiles_role', column = 'role';
    end if;
    -- v2 (madde 6): başka ortağın (aktif) teknesinde de ataması olan kişiyi pasife/aktife alma SA işi.
    if new.active is distinct from old.active and not public.app_sole_managed_user(old.id) then
      raise exception 'Bu kişi başka bir ortağın teknesinde de çalışıyor; aktif/pasif yapmak yöneticinin işi.' using errcode = '42501',
        constraint = 'crm_guard_profiles_active', column = 'active';
    end if;
  else
    raise exception 'Yetki yok: profil' using errcode = '42501',
      constraint = 'crm_guard_profiles_scope';
  end if;
  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), allowed);
  if cardinality(bad) > 0 then
    raise exception 'Yetki yok: profil alanı' using errcode = '42501',
      constraint = 'crm_guard_profiles_columns', column = bad[1];
  end if;
  return new;
end $$;

-- §3.3 agency_requests (madde 2a; yeni). Masa yalnız durum/not/satış alanlarını değiştirir.
create or replace function public.crm_guard_agency_requests() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), array[
    'status', 'reviewed_by', 'reviewed_at', 'notes',
    'sale_amount', 'sale_currency', 'commission_pct', 'commission_amount']);
  if cardinality(bad) > 0 then   -- converted_booking_id, boat_id, date, misafir/acente alanları …
    raise exception 'Acente talebinde yalnız durum, not ve satış/komisyon alanları değiştirilebilir.' using errcode = '42501',
      constraint = 'crm_guard_agency_requests_columns', column = bad[1];
  end if;
  if new.status is distinct from old.status then
    if not (old.status in ('pending', 'approved') and new.status in ('rejected', 'forwarded')) then
      raise exception 'Bu acente talebi bu duruma getirilemez (onay yalnız Onayla düğmesiyle).' using errcode = '42501',
        constraint = 'crm_guard_agency_requests_status', column = 'status';
    end if;
    new.reviewed_by := public.app_active_uid();   -- başkası adına yazılamaz
    new.reviewed_at := now();
  elsif (new.reviewed_by, new.reviewed_at) is distinct from (old.reviewed_by, old.reviewed_at) then
    raise exception 'İnceleyen bilgisi elle değiştirilemez.' using errcode = '42501',
      constraint = 'crm_guard_agency_requests_reviewer', column = 'reviewed_by';
  end if;
  if (new.sale_amount, new.sale_currency, new.commission_pct, new.commission_amount)
     is distinct from (old.sale_amount, old.sale_currency, old.commission_pct, old.commission_amount)
     and not (new.status = 'forwarded' and old.status is distinct from 'forwarded') then
    raise exception 'Satış ve komisyon yalnız talep yönlendirilirken girilir.' using errcode = '42501',
      constraint = 'crm_guard_agency_requests_sale', column = 'sale_amount';
  end if;
  return new;
end $$;

-- §3.4 time_off (madde 2 + 3; yeni).
create or replace function public.crm_guard_time_off() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  me uuid;
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;
  me := public.app_active_uid();
  if tg_op = 'INSERT' then
    if new.status = 'cancelled' then
      raise exception 'Geri çekilmiş durumda izin eklenemez.' using errcode = '42501',
        constraint = 'crm_guard_time_off_status', column = 'status';
    end if;
    new.created_by := me;
    if new.status in ('approved', 'rejected') then
      new.approved_by := me;        -- yönetilen personel adına: onaylayan = ben
      new.approved_at := now();
    else
      new.approved_by := null;
      new.approved_at := null;
    end if;
    return new;
  end if;
  -- UPDATE: yalnız kendi bekleyen talebini geri çekme (pending → cancelled), başka alan değişmez.
  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), array['status']);
  if not (old.user_id = me and old.status = 'pending' and new.status = 'cancelled')
     or cardinality(bad) > 0 then
    raise exception 'Yalnız kendi bekleyen izin talebini geri çekebilirsin; başka alan değiştirilemez.' using errcode = '42501',
      constraint = 'crm_guard_time_off_cancel', column = coalesce(bad[1], 'status');
  end if;
  return new;
end $$;

do $$
declare f text;
begin
  foreach f in array array['crm_guard_bookings()', 'crm_guard_profiles()',
    'crm_guard_agency_requests()', 'crm_guard_time_off()'] loop
    execute format('revoke all on function public.%s from public', f);
  end loop;
end $$;

drop trigger if exists crm_guard_rls on public.agency_requests;
create trigger crm_guard_rls before update on public.agency_requests
  for each row execute function public.crm_guard_agency_requests();
drop trigger if exists crm_guard_rls on public.time_off;
create trigger crm_guard_rls before insert or update on public.time_off
  for each row execute function public.crm_guard_time_off();

-- ─────────────────────────────────────────────────────────────────────────────
-- §4 Policy'ler
-- ─────────────────────────────────────────────────────────────────────────────

-- §4.1 time_off U: yalnız pending → cancelled (madde 3). Sütunlar crm_guard_time_off'ta.
drop policy if exists crm_time_off_upd on public.time_off;
create policy crm_time_off_upd on public.time_off for update to crm_rest
  using ((select public.app_is_admin())
         or (user_id = (select public.app_active_uid()) and status = 'pending'))
  with check ((select public.app_is_admin())
              or (user_id = (select public.app_active_uid()) and status = 'cancelled'));

-- §4.2 boat_assignments U/D: hedefin PROFİLİ de captain/crew olmalı (madde 4).
drop policy if exists crm_boat_assignments_upd on public.boat_assignments;
create policy crm_boat_assignments_upd on public.boat_assignments for update to crm_rest
  using (
    (select public.app_is_admin())
    or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
        and role in ('captain', 'crew')
        and user_id is distinct from (select public.app_uid())
        and user_id = any ((select public.app_staff_user_ids())::uuid[])))
  with check (
    (select public.app_is_admin())
    or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
        and role in ('captain', 'crew')
        and user_id is distinct from (select public.app_uid())
        and user_id = any ((select public.app_staff_user_ids())::uuid[])));
drop policy if exists crm_boat_assignments_del on public.boat_assignments;
create policy crm_boat_assignments_del on public.boat_assignments for delete to crm_rest using (
  (select public.app_is_admin())
  or (boat_id = any ((select public.app_boat_ids_with('{partner}'))::uuid[])
      and role in ('captain', 'crew')
      and user_id is distinct from (select public.app_uid())
      and user_id = any ((select public.app_staff_user_ids())::uuid[])));

-- ─────────────────────────────────────────────────────────────────────────────
-- §5 View'lar (P6). Hepsi security_invoker; satırları DEFINER app_* fonksiyonu verir.
-- ─────────────────────────────────────────────────────────────────────────────

-- §5.1 Daraltılmış bookings_cross_calendar (F1). Ad, sütun adları ve tipleri aynı; sonuna `tentative`.
create or replace function public.app_cross_calendar_rows()
returns table (id uuid, boat_id uuid, date date, start_time time, duration_hours numeric,
               approval_status text, tentative boolean)
language sql stable security definer set search_path = public, pg_temp as $$
  -- MATERIALIZED: rol ve atama dizisi sorgu başına BİR kez (inline edilirse satır başına çağrılır).
  with me as materialized (select public.app_role() as role, public.app_boat_ids() as boats)
  select b.id, b.boat_id, b.date, b.start_time, b.duration_hours,
         case when b.approval_status = 'pending' then 'pending' else 'approved' end,
         (b.approval_status = 'pending' or b.status = 'draft')
  from public.bookings b, me
  where me.role is not null and me.role <> 'super_admin'
    and cardinality(me.boats) > 0
    and not (b.boat_id = any (me.boats))
    and (b.status in ('confirmed', 'completed') or b.approval_status = 'pending')
    and b.status <> 'cancelled' and b.approval_status <> 'rejected'
$$;

create or replace view public.bookings_cross_calendar with (security_invoker = true) as
  select r.id, r.boat_id, r.date, r.start_time, r.duration_hours::numeric(4,2) as duration_hours,
         null::integer as adult, null::integer as child, null::integer as infant,
         'confirmed'::public.booking_status as status, r.approval_status,
         null::uuid as channel_id, null::uuid as package_id,
         'Dolu'::text as guest_name, null::text as google_event_id, null::text as google_calendar_id,
         r.tentative
  from public.app_cross_calendar_rows() r;
comment on view public.bookings_cross_calendar is
  'Diğer teknelerin dolu saatleri (0020, F1/D6): misafir/pax/kanal/paket yok, guest_name sabit Dolu.';

-- §5.2 v_boats_public (F3)
create or replace function public.app_boats_public()
returns table (id uuid, name text, active boolean, agency_only boolean, capacity integer,
               default_duration_hours numeric, search_priority integer, review_url text, owner_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  -- owner_id yalnız acente masasına (SA + partner, Q3 = global; boat_owners zaten onlara açık) dolu.
  with me as materialized (select public.app_role() as role, public.app_is_sales() as sales)
  select b.id, b.name, b.active, b.agency_only, b.capacity, b.default_duration_hours,
         b.search_priority, b.review_url,
         case when me.sales then b.owner_id end
  from public.boats b, me
  where me.role is not null
$$;
create or replace view public.v_boats_public with (security_invoker = true) as
  select id, name, active, agency_only, capacity, default_duration_hours, search_priority, review_url, owner_id
  from public.app_boats_public();

-- §5.3 v_boat_busy (tek "dolu" tanımı). İç kaynak fonksiyonu crm_rest'e AÇIK DEĞİL (source_id taşır).
create or replace function public.app_busy_source(p_boat_id uuid, p_from date, p_to date)
returns table (boat_id uuid, date date, all_day boolean, starts_at timestamp, ends_at timestamp,
               tentative boolean, source text, source_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select b.boat_id, b.date, (b.start_time is null),
         b.date + coalesce(b.start_time, time '00:00'),
         b.date + coalesce(b.start_time, time '00:00')
           + make_interval(mins => round(60 * case when b.start_time is null then 24
               else coalesce(nullif(b.duration_hours, 0), bo.default_duration_hours, 2) end)::int),
         (b.approval_status = 'pending' or b.status = 'draft'),
         'booking'::text, b.id
  from public.bookings b
  join public.boats bo on bo.id = b.boat_id
  where b.status <> 'cancelled' and b.approval_status <> 'rejected'
    and (p_boat_id is null or b.boat_id = p_boat_id)
    and (p_from is null or b.date >= p_from) and (p_to is null or b.date <= p_to)
  union all
  select s.boat_id, s.date, false, s.date + s.start_time, s.date + s.end_time,
         false, s.source, s.id
  from public.boat_busy_slots s
  where (p_boat_id is null or s.boat_id = p_boat_id)
    and (p_from is null or s.date >= p_from) and (p_to is null or s.date <= p_to)
    -- v3 düzeltmesi: CRM'in tekne takvimine push ettiği etkinlik freeBusy senkronuyla 'google' slotu
    -- olarak geri geliyor (olay ayrıntısı yok). Aynı teknede, aynı başlangıçlı ve tamamı o rezervasyonun
    -- dolu aralığında kalan slot = kendi kopyası → atla (rezervasyon satırı zaten dolu sayılır; bilgi
    -- kaybı yok). Böylece düzenlenen rezervasyon kendi kopyasıyla çakışmaz, v_boat_busy çift saymaz.
    -- Gece yarısını aşan rezervasyonda senkron slotu 23:59'da keser; o da kapsanır.
    and not (s.source = 'google' and exists (
      select 1 from public.bookings eb
      join public.boats ebo on ebo.id = eb.boat_id
      where eb.boat_id = s.boat_id and eb.date = s.date
        and eb.google_event_id is not null
        and eb.status <> 'cancelled' and eb.approval_status <> 'rejected'
        and coalesce(eb.start_time, time '12:00') = s.start_time   -- push saatsiz kaydı 12:00'ye yazar
        and s.date + s.end_time <= eb.date + coalesce(eb.start_time, time '00:00')
              + make_interval(mins => round(60 * case when eb.start_time is null then 24
                  else coalesce(nullif(eb.duration_hours, 0), ebo.default_duration_hours, 2) end)::int)))
  union all
  select r.boat_id, r.date, false, r.date + r.start_time,
         r.date + r.start_time + make_interval(mins => round(60 * r.duration_hours)::int),
         true, 'agency_request'::text, r.id
  from public.agency_requests r
  where r.status = 'pending'
    and (p_boat_id is null or r.boat_id = p_boat_id)
    and (p_from is null or r.date >= p_from) and (p_to is null or r.date <= p_to)
$$;

create or replace function public.app_boat_busy()
returns table (boat_id uuid, date date, all_day boolean, starts_at text, ends_at text,
               tentative boolean, source text, slot_key text)
language sql stable security definer set search_path = public, pg_temp as $$
  select x.boat_id, x.date, x.all_day,
         to_char(x.starts_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
         to_char(x.ends_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
         x.tentative, x.source, md5(x.source || ':' || x.source_id::text)
  from public.app_busy_source(null, null, null) x
  where (select public.app_role()) is not null
$$;
create or replace view public.v_boat_busy with (security_invoker = true) as
  select boat_id, date, all_day, starts_at, ends_at, tentative, source, slot_key
  from public.app_boat_busy();

do $$
declare f text;
begin
  foreach f in array array['app_cross_calendar_rows()', 'app_boats_public()', 'app_boat_busy()'] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to crm_rest', f);
  end loop;
  execute 'revoke all on function public.app_busy_source(uuid, date, date) from public';
end $$;

grant select on public.bookings_cross_calendar, public.v_boats_public, public.v_boat_busy to crm_rest;

-- ─────────────────────────────────────────────────────────────────────────────
-- §6 RPC
-- ─────────────────────────────────────────────────────────────────────────────

-- §6.1 check_booking_conflicts (F2). Tek değer (jsonb DİZİ) döner: /rest/v1/rpc yalnız ilk satırı okur.
-- Eleman: kind = 'overlap' | 'duplicate'. guest_name/booking_id yalnız erişebildiğim teknede (source='booking').
create or replace function public.check_booking_conflicts(
  p_boat_id uuid, p_date date, p_start time default null, p_duration numeric default null,
  p_guest_name text default null, p_exclude_id uuid default null)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_access boolean;
  v_s timestamp;
  v_e timestamp;
  v_conf jsonb := '[]'::jsonb;
  v_dup jsonb := '[]'::jsonb;
  v_name text := lower(btrim(coalesce(p_guest_name, '')));
begin
  if public.app_role() is null then
    raise exception 'Hesabın aktif değil.' using errcode = '42501', constraint = 'crm_rpc_inactive';
  end if;
  if p_boat_id is null or p_date is null then
    return '[]'::jsonb;
  end if;
  v_access := public.app_can_access_boat(p_boat_id);

  -- Zaman çakışması (her tekne; yalnız saat). Bugünkü istemci gibi: saat ya da süre yoksa kontrol yok.
  if p_start is not null and coalesce(p_duration, 0) > 0 then
    v_s := p_date + p_start;
    v_e := v_s + make_interval(mins => round(60 * p_duration)::int);
    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', 'overlap',
             'source', x.source,
             'starts_at', to_char(x.starts_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
             'ends_at', to_char(x.ends_at, 'YYYY-MM-DD"T"HH24:MI:SS'),
             'overlap_start', to_char(greatest(x.starts_at, v_s), 'HH24:MI'),
             'overlap_end', to_char(least(x.ends_at, v_e), 'HH24:MI'),
             'tentative', x.tentative,
             'slot_key', md5(x.source || ':' || x.source_id::text),
             'booking_id', case when v_access and x.source = 'booking' then x.source_id end,
             'guest_name', case when v_access and x.source = 'booking'
                                then (select b.guest_name from public.bookings b where b.id = x.source_id) end,
             'same_time', null)
           order by x.starts_at), '[]'::jsonb)
      into v_conf
    from public.app_busy_source(p_boat_id, p_date - 1, p_date) x
    where x.starts_at < v_e and x.ends_at > v_s
      and not (x.source = 'booking' and x.source_id is not distinct from p_exclude_id);
  end if;

  -- Mükerrer isim yalnız erişebildiğim teknede (başka teknede isim karşılaştırması = isim sızıntısı).
  if v_access and v_name <> '' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', 'duplicate',
             'source', 'booking',
             'starts_at', to_char(b.date + coalesce(b.start_time, time '00:00'), 'YYYY-MM-DD"T"HH24:MI:SS'),
             'ends_at', null,
             'overlap_start', null,
             'overlap_end', null,
             'tentative', (b.approval_status = 'pending' or b.status = 'draft'),
             'slot_key', md5('booking:' || b.id::text),
             'booking_id', b.id,
             'guest_name', b.guest_name,
             'same_time', case when p_start is null and b.start_time is null then true
                               when p_start is null or b.start_time is null then false
                               else abs(extract(epoch from (b.start_time - p_start))) <= 300 end)
           order by b.start_time), '[]'::jsonb)
      into v_dup
    from public.bookings b
    where b.boat_id = p_boat_id and b.date = p_date
      and b.status <> 'cancelled' and b.approval_status <> 'rejected'
      and lower(btrim(b.guest_name)) = v_name
      and b.id is distinct from p_exclude_id;
  end if;

  return v_conf || v_dup;
end $$;

-- §6.2 D5 yan etkisi: dar silme RPC'leri (partner kendi teknesinde). Bulunamazsa sessiz (REST DELETE gibi).
create or replace function public.delete_busy_slot(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.boat_busy_slots%rowtype;
begin
  select * into v from public.boat_busy_slots where id = p_id for update;
  if not found then return; end if;
  if not (public.app_is_admin()
          or (v.source = 'manual'
              and v.boat_id = any (public.app_boat_ids_with('{partner}'::public.boat_role[])))) then
    raise exception 'Bu dolu saati yalnız yönetici ya da (elle girilmişse) teknenin ortağı silebilir.' using errcode = '42501', constraint = 'crm_rpc_delete_busy_slot';
  end if;
  delete from public.boat_busy_slots where id = p_id;
end $$;

create or replace function public.delete_boat_photo(p_id uuid) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.boat_photos%rowtype;
begin
  select * into v from public.boat_photos where id = p_id for update;
  if not found then return null; end if;
  if not (public.app_is_admin()
          or v.boat_id = any (public.app_boat_ids_with('{partner}'::public.boat_role[]))) then
    raise exception 'Bu fotoğrafı yalnız yönetici ya da teknenin ortağı silebilir.' using errcode = '42501', constraint = 'crm_rpc_delete_boat_photo';
  end if;
  delete from public.boat_photos where id = p_id;
  return v.url;   -- istemci depodaki dosyayı bundan SONRA siler
end $$;

create or replace function public.delete_pricing_row(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v public.boat_pricing_rows%rowtype;
begin
  select * into v from public.boat_pricing_rows where id = p_id for update;
  if not found then return; end if;
  if not (public.app_is_admin()
          or v.boat_id = any (public.app_boat_ids_with('{partner}'::public.boat_role[]))) then
    raise exception 'Bu fiyat satırını yalnız yönetici ya da teknenin ortağı silebilir.' using errcode = '42501', constraint = 'crm_rpc_delete_pricing_row';
  end if;
  delete from public.boat_pricing_rows where id = p_id;
end $$;

-- §6.2b Madde 6 / F15 ekran uygunluğu (v3 düzeltmesi). Enforce'ta partner başka ortağın teknesindeki
-- atamayı OKUYAMAZ → istemci "aktif" kutusunu ve yeni atama hücresini yanlış açık gösteriyordu.
-- Karar sunucuda: guard/policy'deki aynı yardımcılar. Yan etkisiz, her modda aynı.
-- Dönüş: jsonb dizi [{user_id, sole_managed, has_foreign_assignment}] — yalnız aktif captain/crew
-- profilleri (ben hariç), yalnız en az bir teknede partner olan çağırana; SA ve diğerleri '[]'.
--   sole_managed           = app_sole_managed_user (madde 6: aktif/pasif yapabilir miyim)
--   has_foreign_assignment = partner olmadığım bir teknede ataması var (app_assignable_user'ın tersi;
--                            yeni atama SA işi). Ad, tekne kimliği ya da rol taşımaz.
create or replace function public.staff_manage_flags() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_role text := public.app_role();
  v_pb uuid[];
begin
  if v_role is null then
    raise exception 'Hesabın aktif değil.' using errcode = '42501', constraint = 'crm_rpc_inactive';
  end if;
  if v_role = 'super_admin' then return '[]'::jsonb; end if;
  v_pb := public.app_boat_ids_with('{partner}'::public.boat_role[]);
  if cardinality(v_pb) = 0 then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'user_id', p.id,
             'sole_managed', public.app_sole_managed_user(p.id),
             'has_foreign_assignment', exists (
               select 1 from public.boat_assignments ba
               where ba.user_id = p.id and not (ba.boat_id = any (v_pb))))
           order by p.id)
    from public.profiles p
    where p.active is true and p.role in ('captain', 'crew')
      and p.id is distinct from public.app_uid()), '[]'::jsonb);
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'check_booking_conflicts(uuid, date, time, numeric, text, uuid)',
    'delete_busy_slot(uuid)', 'delete_boat_photo(uuid)', 'delete_pricing_row(uuid)',
    'staff_manage_flags()'] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('grant execute on function public.%s to crm_rest', f);
  end loop;
end $$;

-- §6.3 §7 iç kontrolleri: saf kontrol + enforce kapısı.
-- app_rpc_check: yan etkisiz; NULL = izinli, değilse red nedeni (crm_rpc_*). Listede olmayan fn → NULL.
create or replace function public.app_rpc_check(p_fn text, p_args jsonb)
returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  a jsonb := coalesce(p_args, '{}'::jsonb);
  v_role text;
  v_boat uuid;
  v_total numeric;
  v_status text;
  v_user uuid;
  v_tstatus text;
  v_approval text;
begin
  if p_fn is null or not (p_fn = any (array[
       'add_booking_extra', 'adjust_extra_stock', 'approve_agency_request', 'approve_booking',
       'approve_time_off', 'complete_past_bookings', 'gen_agency_token', 'generate_recurring_expenses',
       'generate_recurring_tasks', 'heartbeat', 'log_login', 'record_collection', 'reject_booking',
       'reject_time_off', 'remove_booking_extra', 'skip_collection', 'swap_boat_photo_order',
       'undo_skip_collection', 'send_collection_alerts', 'send_pre_tour_reminders', 'current_user_role'])) then
    return null;
  end if;
  v_role := public.app_role();
  if v_role is null then return 'crm_rpc_inactive'; end if;           -- D4
  if v_role = 'super_admin' then return null; end if;                 -- D1

  case p_fn
  when 'add_booking_extra' then
    select b.boat_id into v_boat from public.bookings b where b.id = (a ->> 'p_booking_id')::uuid;
    if v_boat is null or not (v_boat = any (public.app_boat_ids())) then return 'crm_rpc_booking_boat'; end if;
    if not exists (select 1 from public.extras e
                   where e.id = (a ->> 'p_extra_id')::uuid and e.boat_id = v_boat) then
      return 'crm_rpc_extra_boat';
    end if;
  when 'remove_booking_extra', 'send_collection_alerts', 'send_pre_tour_reminders' then
    return 'crm_rpc_admin_only';
  when 'adjust_extra_stock' then
    select e.boat_id into v_boat from public.extras e where e.id = (a ->> 'p_extra_id')::uuid;
    if v_boat is null
       or not (v_boat = any (public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]))) then
      return 'crm_rpc_extra_boat';
    end if;
  when 'approve_agency_request' then
    if v_role <> 'partner' then return 'crm_rpc_agency_desk'; end if;
    if public.app_rls_switch('q3_partner_agency_scope') <> 'global' then
      select r.boat_id into v_boat from public.agency_requests r where r.id = (a ->> 'p_request_id')::uuid;
      if v_boat is null
         or not (v_boat = any (public.app_boat_ids_with('{partner}'::public.boat_role[]))) then
        return 'crm_rpc_agency_desk';
      end if;
    end if;
    if (a ->> 'p_user_id')::uuid is distinct from public.app_uid() then return 'crm_rpc_agency_actor'; end if;
  when 'approve_booking', 'reject_booking' then
    select b.boat_id into v_boat from public.bookings b where b.id = (a ->> 'p_id')::uuid;
    if v_boat is null
       or not (v_boat = any (public.app_boat_ids_with('{partner}'::public.boat_role[]))) then
      return 'crm_rpc_booking_approver';
    end if;
  when 'approve_time_off', 'reject_time_off' then
    select t.user_id, t.status into v_user, v_tstatus from public.time_off t where t.id = (a ->> 'p_id')::uuid;
    if v_user is null or not (v_user = any (public.app_managed_user_ids())) then
      return 'crm_rpc_time_off_scope';
    end if;
    if v_tstatus <> 'pending' then return 'crm_rpc_time_off_state'; end if;
  when 'gen_agency_token' then
    if v_role <> 'partner' then return 'crm_rpc_sales_only'; end if;
  when 'record_collection', 'skip_collection', 'undo_skip_collection' then
    select b.boat_id, b.total_price, b.status::text, b.approval_status into v_boat, v_total, v_status, v_approval
    from public.bookings b where b.id = (a ->> 'p_booking_id')::uuid;
    if v_boat is null or not (v_boat = any (public.app_boat_ids())) then return 'crm_rpc_collection_boat'; end if;
    if v_status = 'cancelled' then return 'crm_rpc_collection_cancelled'; end if;
    -- v3 düzeltmesi: reject_booking status'a dokunmaz (confirmed kalır) → red ayrıca kontrol edilir.
    if v_approval = 'rejected' then return 'crm_rpc_collection_rejected'; end if;
    -- Madde 1: Q2 collection_only (tayfa) 'full' tutarıyla fiyatı değiştiremez.
    if p_fn = 'record_collection' and a ->> 'p_mode' = 'full'
       and public.app_booking_collection_only(v_boat)
       and (a ->> 'p_amount')::numeric is distinct from v_total then
      return 'crm_rpc_collection_price';
    end if;
  when 'swap_boat_photo_order' then
    if exists (select 1 from public.boat_photos p
               where p.id in ((a ->> 'p_a')::uuid, (a ->> 'p_b')::uuid)
                 and not (p.boat_id = any (public.app_boat_ids_with('{partner}'::public.boat_role[]))))
       or (select count(*) from public.boat_photos p
           where p.id in ((a ->> 'p_a')::uuid, (a ->> 'p_b')::uuid)) < 2 then
      return 'crm_rpc_photo_boat';
    end if;
  else
    null;  -- complete_past_bookings (kapsam gövdede), generate_*, heartbeat, log_login, current_user_role
  end case;
  return null;
end $$;

-- Enforce kapısı: yalnız API'nin set ettiği cy.rpc_checks = 'enforce' iken kontrol eder.
create or replace function public.app_rpc_enforce(p_fn text, p_args jsonb) returns void
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare r text;
begin
  if coalesce(current_setting('cy.rpc_checks', true), '') <> 'enforce' then return; end if;
  r := public.app_rpc_check(p_fn, p_args);
  if r is not null then
    -- Mesaj Türkçe ve gösterilebilir; değer taşımaz. Makine için ad: CONSTRAINT (crm_rpc_*).
    raise exception '%', case r
        when 'crm_rpc_inactive'             then 'Hesabın aktif değil.'
        when 'crm_rpc_admin_only'           then 'Bu işlemi yalnız yönetici yapabilir.'
        when 'crm_rpc_booking_boat'         then 'Bu rezervasyonun teknesinde yetkin yok.'
        when 'crm_rpc_extra_boat'           then 'Bu ekstra bu teknenin değil ya da teknede yetkin yok.'
        when 'crm_rpc_agency_desk'          then 'Acente taleplerini yalnız ortaklar ve yönetici onaylar.'
        when 'crm_rpc_agency_actor'         then 'Onaylayan kişi oturumdaki kullanıcı olmalı.'
        when 'crm_rpc_booking_approver'     then 'Rezervasyonu yalnız teknenin ortağı ya da yönetici onaylar/reddeder.'
        when 'crm_rpc_time_off_scope'       then 'Bu kişinin iznini onaylama yetkin yok.'
        when 'crm_rpc_time_off_state'       then 'Bu izin talebi artık beklemede değil.'
        when 'crm_rpc_sales_only'           then 'Bu işlemi yalnız ortaklar ve yönetici yapabilir.'
        when 'crm_rpc_collection_boat'      then 'Bu rezervasyonun teknesinde tahsilat yetkin yok.'
        when 'crm_rpc_collection_cancelled' then 'İptal edilmiş rezervasyona tahsilat girilemez.'
        when 'crm_rpc_collection_rejected'  then 'Reddedilmiş rezervasyona tahsilat girilemez.'
        when 'crm_rpc_collection_price'     then 'Tayfa tam tahsilatta tutarı değiştiremez: tutar rezervasyon fiyatına eşit olmalı (fiyatı kaptan ya da ortak girer).'
        when 'crm_rpc_photo_boat'           then 'Fotoğraf sırasını yalnız teknenin ortağı değiştirebilir.'
        else 'Bu işlem için yetkin yok.' end
      using errcode = '42501', constraint = r;
  end if;
end $$;
revoke all on function public.app_rpc_check(text, jsonb) from public;
revoke all on function public.app_rpc_enforce(text, jsonb) from public;

-- §6.5 Sarmallar (21 RPC; üretildi: ad → _rpc0020_<ad>, gövde birebir)
-- add_booking_extra(p_booking_id uuid, p_extra_id uuid, p_qty numeric, p_note text) → uuid
do $$ begin
  if to_regprocedure('public._rpc0020_add_booking_extra(uuid, uuid, numeric, text)') is null then
    alter function public.add_booking_extra(p_booking_id uuid, p_extra_id uuid, p_qty numeric, p_note text) rename to _rpc0020_add_booking_extra;
  end if;
end $$;
alter function public._rpc0020_add_booking_extra(p_booking_id uuid, p_extra_id uuid, p_qty numeric, p_note text) set search_path = public, pg_temp;
revoke all on function public._rpc0020_add_booking_extra(p_booking_id uuid, p_extra_id uuid, p_qty numeric, p_note text) from public;
create or replace function public.add_booking_extra(p_booking_id uuid, p_extra_id uuid, p_qty numeric, p_note text DEFAULT NULL::text)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('add_booking_extra', jsonb_build_object('p_booking_id', p_booking_id, 'p_extra_id', p_extra_id, 'p_qty', p_qty, 'p_note', p_note));
  return public._rpc0020_add_booking_extra(p_booking_id, p_extra_id, p_qty, p_note);
end $$;

-- adjust_extra_stock(p_extra_id uuid, p_delta numeric, p_reason text, p_note text) → void
do $$ begin
  if to_regprocedure('public._rpc0020_adjust_extra_stock(uuid, numeric, text, text)') is null then
    alter function public.adjust_extra_stock(p_extra_id uuid, p_delta numeric, p_reason text, p_note text) rename to _rpc0020_adjust_extra_stock;
  end if;
end $$;
alter function public._rpc0020_adjust_extra_stock(p_extra_id uuid, p_delta numeric, p_reason text, p_note text) set search_path = public, pg_temp;
revoke all on function public._rpc0020_adjust_extra_stock(p_extra_id uuid, p_delta numeric, p_reason text, p_note text) from public;
create or replace function public.adjust_extra_stock(p_extra_id uuid, p_delta numeric, p_reason text, p_note text DEFAULT NULL::text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('adjust_extra_stock', jsonb_build_object('p_extra_id', p_extra_id, 'p_delta', p_delta, 'p_reason', p_reason, 'p_note', p_note));
  perform public._rpc0020_adjust_extra_stock(p_extra_id, p_delta, p_reason, p_note);
end $$;

-- approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) → uuid
do $$ begin
  if to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is null then
    alter function public.approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) rename to _rpc0020_approve_agency_request;
  end if;
end $$;
revoke all on function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) from public;
create or replace function public.approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('approve_agency_request', jsonb_build_object('p_request_id', p_request_id, 'p_total_price', p_total_price, 'p_channel_id', p_channel_id, 'p_user_id', p_user_id));
  return public._rpc0020_approve_agency_request(p_request_id, p_total_price, p_channel_id, p_user_id);
end $$;

-- approve_booking(p_id uuid) → void
do $$ begin
  if to_regprocedure('public._rpc0020_approve_booking(uuid)') is null then
    alter function public.approve_booking(p_id uuid) rename to _rpc0020_approve_booking;
  end if;
end $$;
alter function public._rpc0020_approve_booking(p_id uuid) set search_path = public, pg_temp;
revoke all on function public._rpc0020_approve_booking(p_id uuid) from public;
create or replace function public.approve_booking(p_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('approve_booking', jsonb_build_object('p_id', p_id));
  perform public._rpc0020_approve_booking(p_id);
end $$;

-- approve_time_off(p_id uuid) → void
do $$ begin
  if to_regprocedure('public._rpc0020_approve_time_off(uuid)') is null then
    alter function public.approve_time_off(p_id uuid) rename to _rpc0020_approve_time_off;
  end if;
end $$;
alter function public._rpc0020_approve_time_off(p_id uuid) set search_path = public, pg_temp;
revoke all on function public._rpc0020_approve_time_off(p_id uuid) from public;
-- approve_time_off: özel gövde (aşağıda §6.3)

-- complete_past_bookings() → integer
do $$ begin
  if to_regprocedure('public._rpc0020_complete_past_bookings()') is null then
    alter function public.complete_past_bookings() rename to _rpc0020_complete_past_bookings;
  end if;
end $$;
revoke all on function public._rpc0020_complete_past_bookings() from public;
-- complete_past_bookings: özel gövde (aşağıda §6.3)

-- current_user_role() → user_role
do $$ begin
  if to_regprocedure('public._rpc0020_current_user_role()') is null then
    alter function public.current_user_role() rename to _rpc0020_current_user_role;
  end if;
end $$;
revoke all on function public._rpc0020_current_user_role() from public;
create or replace function public.current_user_role()
returns user_role language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('current_user_role', '{}'::jsonb);
  return public._rpc0020_current_user_role();
end $$;

-- gen_agency_token() → text
do $$ begin
  if to_regprocedure('public._rpc0020_gen_agency_token()') is null then
    alter function public.gen_agency_token() rename to _rpc0020_gen_agency_token;
  end if;
end $$;
revoke all on function public._rpc0020_gen_agency_token() from public;
create or replace function public.gen_agency_token()
returns text language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('gen_agency_token', '{}'::jsonb);
  return public._rpc0020_gen_agency_token();
end $$;

-- generate_recurring_expenses() → integer
do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_expenses()') is null then
    alter function public.generate_recurring_expenses() rename to _rpc0020_generate_recurring_expenses;
  end if;
end $$;
revoke all on function public._rpc0020_generate_recurring_expenses() from public;
create or replace function public.generate_recurring_expenses()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('generate_recurring_expenses', '{}'::jsonb);
  return public._rpc0020_generate_recurring_expenses();
end $$;

-- generate_recurring_tasks() → integer
do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_tasks()') is null then
    alter function public.generate_recurring_tasks() rename to _rpc0020_generate_recurring_tasks;
  end if;
end $$;
revoke all on function public._rpc0020_generate_recurring_tasks() from public;
create or replace function public.generate_recurring_tasks()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('generate_recurring_tasks', '{}'::jsonb);
  return public._rpc0020_generate_recurring_tasks();
end $$;

-- heartbeat(p_seconds_delta integer) → void
do $$ begin
  if to_regprocedure('public._rpc0020_heartbeat(integer)') is null then
    alter function public.heartbeat(p_seconds_delta integer) rename to _rpc0020_heartbeat;
  end if;
end $$;
revoke all on function public._rpc0020_heartbeat(p_seconds_delta integer) from public;
create or replace function public.heartbeat(p_seconds_delta integer DEFAULT 60)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('heartbeat', jsonb_build_object('p_seconds_delta', p_seconds_delta));
  perform public._rpc0020_heartbeat(p_seconds_delta);
end $$;

-- log_login() → void
do $$ begin
  if to_regprocedure('public._rpc0020_log_login()') is null then
    alter function public.log_login() rename to _rpc0020_log_login;
  end if;
end $$;
revoke all on function public._rpc0020_log_login() from public;
create or replace function public.log_login()
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('log_login', '{}'::jsonb);
  perform public._rpc0020_log_login();
end $$;

-- record_collection(p_booking_id uuid, p_mode text, p_amount numeric, p_method text) → void
do $$ begin
  if to_regprocedure('public._rpc0020_record_collection(uuid, text, numeric, text)') is null then
    alter function public.record_collection(p_booking_id uuid, p_mode text, p_amount numeric, p_method text) rename to _rpc0020_record_collection;
  end if;
end $$;
revoke all on function public._rpc0020_record_collection(p_booking_id uuid, p_mode text, p_amount numeric, p_method text) from public;
create or replace function public.record_collection(p_booking_id uuid, p_mode text, p_amount numeric, p_method text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('record_collection', jsonb_build_object('p_booking_id', p_booking_id, 'p_mode', p_mode, 'p_amount', p_amount, 'p_method', p_method));
  perform public._rpc0020_record_collection(p_booking_id, p_mode, p_amount, p_method);
end $$;

-- reject_booking(p_id uuid, p_reason text) → void
do $$ begin
  if to_regprocedure('public._rpc0020_reject_booking(uuid, text)') is null then
    alter function public.reject_booking(p_id uuid, p_reason text) rename to _rpc0020_reject_booking;
  end if;
end $$;
alter function public._rpc0020_reject_booking(p_id uuid, p_reason text) set search_path = public, pg_temp;
revoke all on function public._rpc0020_reject_booking(p_id uuid, p_reason text) from public;
create or replace function public.reject_booking(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('reject_booking', jsonb_build_object('p_id', p_id, 'p_reason', p_reason));
  perform public._rpc0020_reject_booking(p_id, p_reason);
end $$;

-- reject_time_off(p_id uuid, p_reason text) → void
do $$ begin
  if to_regprocedure('public._rpc0020_reject_time_off(uuid, text)') is null then
    alter function public.reject_time_off(p_id uuid, p_reason text) rename to _rpc0020_reject_time_off;
  end if;
end $$;
alter function public._rpc0020_reject_time_off(p_id uuid, p_reason text) set search_path = public, pg_temp;
revoke all on function public._rpc0020_reject_time_off(p_id uuid, p_reason text) from public;
-- reject_time_off: özel gövde (aşağıda §6.3)

-- remove_booking_extra(p_booking_extra_id uuid) → void
do $$ begin
  if to_regprocedure('public._rpc0020_remove_booking_extra(uuid)') is null then
    alter function public.remove_booking_extra(p_booking_extra_id uuid) rename to _rpc0020_remove_booking_extra;
  end if;
end $$;
alter function public._rpc0020_remove_booking_extra(p_booking_extra_id uuid) set search_path = public, pg_temp;
revoke all on function public._rpc0020_remove_booking_extra(p_booking_extra_id uuid) from public;
create or replace function public.remove_booking_extra(p_booking_extra_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('remove_booking_extra', jsonb_build_object('p_booking_extra_id', p_booking_extra_id));
  perform public._rpc0020_remove_booking_extra(p_booking_extra_id);
end $$;

-- send_collection_alerts() → void
do $$ begin
  if to_regprocedure('public._rpc0020_send_collection_alerts()') is null then
    alter function public.send_collection_alerts() rename to _rpc0020_send_collection_alerts;
  end if;
end $$;
revoke all on function public._rpc0020_send_collection_alerts() from public;
create or replace function public.send_collection_alerts()
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('send_collection_alerts', '{}'::jsonb);
  perform public._rpc0020_send_collection_alerts();
end $$;

-- send_pre_tour_reminders() → void
do $$ begin
  if to_regprocedure('public._rpc0020_send_pre_tour_reminders()') is null then
    alter function public.send_pre_tour_reminders() rename to _rpc0020_send_pre_tour_reminders;
  end if;
end $$;
revoke all on function public._rpc0020_send_pre_tour_reminders() from public;
create or replace function public.send_pre_tour_reminders()
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('send_pre_tour_reminders', '{}'::jsonb);
  perform public._rpc0020_send_pre_tour_reminders();
end $$;

-- skip_collection(p_booking_id uuid, p_reason text, p_note text) → void
do $$ begin
  if to_regprocedure('public._rpc0020_skip_collection(uuid, text, text)') is null then
    alter function public.skip_collection(p_booking_id uuid, p_reason text, p_note text) rename to _rpc0020_skip_collection;
  end if;
end $$;
revoke all on function public._rpc0020_skip_collection(p_booking_id uuid, p_reason text, p_note text) from public;
create or replace function public.skip_collection(p_booking_id uuid, p_reason text, p_note text DEFAULT NULL::text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('skip_collection', jsonb_build_object('p_booking_id', p_booking_id, 'p_reason', p_reason, 'p_note', p_note));
  perform public._rpc0020_skip_collection(p_booking_id, p_reason, p_note);
end $$;

-- swap_boat_photo_order(p_a uuid, p_b uuid) → void
do $$ begin
  if to_regprocedure('public._rpc0020_swap_boat_photo_order(uuid, uuid)') is null then
    alter function public.swap_boat_photo_order(p_a uuid, p_b uuid) rename to _rpc0020_swap_boat_photo_order;
  end if;
end $$;
revoke all on function public._rpc0020_swap_boat_photo_order(p_a uuid, p_b uuid) from public;
create or replace function public.swap_boat_photo_order(p_a uuid, p_b uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('swap_boat_photo_order', jsonb_build_object('p_a', p_a, 'p_b', p_b));
  perform public._rpc0020_swap_boat_photo_order(p_a, p_b);
end $$;

-- undo_skip_collection(p_booking_id uuid) → void
do $$ begin
  if to_regprocedure('public._rpc0020_undo_skip_collection(uuid)') is null then
    alter function public.undo_skip_collection(p_booking_id uuid) rename to _rpc0020_undo_skip_collection;
  end if;
end $$;
revoke all on function public._rpc0020_undo_skip_collection(p_booking_id uuid) from public;
create or replace function public.undo_skip_collection(p_booking_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.app_rpc_enforce('undo_skip_collection', jsonb_build_object('p_booking_id', p_booking_id));
  perform public._rpc0020_undo_skip_collection(p_booking_id);
end $$;


-- §6.4 Özel sarmallar
-- complete_past_bookings: off'ta eski gövde aynen; enforce'ta kapsam T (partner/accountant teknelerim, D2).
create or replace function public.complete_past_bookings() returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare affected int;
begin
  if coalesce(current_setting('cy.rpc_checks', true), '') <> 'enforce' then
    return public._rpc0020_complete_past_bookings();
  end if;
  perform public.app_rpc_enforce('complete_past_bookings', '{}'::jsonb);
  if public.app_is_admin() then
    return public._rpc0020_complete_past_bookings();
  end if;
  -- v3 düzeltmesi: yalnız aktif (confirmed + approved) satır; reddedilmiş/bekleyen talep completed olmaz.
  -- (Off ve SA yolu eski gövde: orada da aynı açık var — ayrı karar, FIX-RAPOR.)
  update public.bookings set status = 'completed'
   where status = 'confirmed' and coalesce(approval_status, 'approved') = 'approved'
     and date < current_date
     and boat_id = any (public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]));
  get diagnostics affected = row_count;
  return affected;
end $$;

-- approve/reject_time_off: 'cancelled' her modda reddedilir (yeni durum; bugün yok).
create or replace function public.approve_time_off(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from public.time_off where id = p_id and status = 'cancelled') then
    raise exception 'Bu izin talebi geri çekilmiş; onaylanamaz ya da reddedilemez.' using errcode = '22023', constraint = 'crm_rpc_time_off_cancelled';
  end if;
  perform public.app_rpc_enforce('approve_time_off', jsonb_build_object('p_id', p_id));
  perform public._rpc0020_approve_time_off(p_id);
end $$;

create or replace function public.reject_time_off(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if exists (select 1 from public.time_off where id = p_id and status = 'cancelled') then
    raise exception 'Bu izin talebi geri çekilmiş; onaylanamaz ya da reddedilemez.' using errcode = '22023', constraint = 'crm_rpc_time_off_cancelled';
  end if;
  perform public.app_rpc_enforce('reject_time_off', jsonb_build_object('p_id', p_id, 'p_reason', p_reason));
  perform public._rpc0020_reject_time_off(p_id, p_reason);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- §7 Öz-denetim
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare r record; t text; f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'constantine_user' and rolbypassrls) then
    raise exception '0020: constantine_user BYPASSRLS değil — durduruldu';
  end if;
  if public.app_guard_version() <> 2 then raise exception '0020: app_guard_version <> 2'; end if;
  foreach t in array array['bookings', 'expenses', 'tasks', 'boat_assignments', 'breakdowns',
                           'notifications', 'profiles', 'agency_requests', 'time_off'] loop
    if not exists (select 1 from pg_trigger
                   where tgrelid = ('public.' || t)::regclass and tgname = 'crm_guard_rls' and tgenabled = 'O') then
      raise exception '0020: % tablosunda crm_guard_rls tetiği yok', t;
    end if;
  end loop;
  -- crm_rest'e açık view'lar invoker (tek DEFINER istisnası public_boats).
  for r in
    select c.relname from pg_class c join pg_namespace s on s.oid = c.relnamespace
    where s.nspname = 'public' and c.relkind in ('v', 'm')
      and has_table_privilege('crm_rest', c.oid, 'SELECT')
      and c.relname <> 'public_boats'
      and not coalesce(c.reloptions @> array['security_invoker=true'], false)
  loop
    raise exception '0020: DEFINER modlu view crm_rest''e açık: %', r.relname;
  end loop;
  -- Sarmal 21 RPC: hepsi app_rpc_enforce çağırır; iç gövde yalnız sahibine açık.
  foreach f in array array[
       'add_booking_extra', 'adjust_extra_stock', 'approve_agency_request', 'approve_booking',
       'approve_time_off', 'complete_past_bookings', 'gen_agency_token', 'generate_recurring_expenses',
       'generate_recurring_tasks', 'heartbeat', 'log_login', 'record_collection', 'reject_booking',
       'reject_time_off', 'remove_booking_extra', 'skip_collection', 'swap_boat_photo_order',
       'undo_skip_collection', 'send_collection_alerts', 'send_pre_tour_reminders', 'current_user_role'] loop
    if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = f) <> 1
       or not exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = f
                      and prosrc like '%app_rpc_enforce%')
       or (select count(*) from pg_proc where pronamespace = 'public'::regnamespace
           and proname = '_rpc0020_' || f) <> 1 then
      raise exception '0020: % sarmalı eksik', f;
    end if;
  end loop;
  if exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
             and p.proname like '\_rpc0020\_%' and has_function_privilege('crm_rest', p.oid, 'EXECUTE')) then
    raise exception '0020: _rpc0020_* iç gövdesi crm_rest''e açık';
  end if;
  if not exists (select 1 from pg_constraint where conname = 'time_off_status_check'
                 and pg_get_constraintdef(oid) like '%cancelled%') then
    raise exception '0020: time_off CHECK cancelled içermiyor';
  end if;
  -- Yeni RPC'ler: PUBLIC'e kapalı, crm_rest'e açık; iç kontrol fonksiyonları kimseye açık değil.
  foreach f in array array['check_booking_conflicts(uuid, date, time, numeric, text, uuid)',
                           'delete_busy_slot(uuid)', 'delete_boat_photo(uuid)', 'delete_pricing_row(uuid)',
                           'staff_manage_flags()'] loop
    if to_regprocedure('public.' || f) is null
       or not has_function_privilege('crm_rest', ('public.' || f)::regprocedure, 'EXECUTE')
       or exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                  where p.oid = ('public.' || f)::regprocedure and a.grantee = 0) then
      raise exception '0020: % yetkileri beklenen gibi değil', f;
    end if;
  end loop;
  foreach f in array array['app_rpc_check(text, jsonb)', 'app_rpc_enforce(text, jsonb)',
                           'app_busy_source(uuid, date, date)'] loop
    if has_function_privilege('crm_rest', ('public.' || f)::regprocedure, 'EXECUTE') then
      raise exception '0020: % crm_rest''e açık', f;
    end if;
  end loop;
  -- Madde 4/6: yeni policy'ler ve guard tetikleri yerinde.
  if (select count(*) from pg_policies where schemaname = 'public' and tablename = 'boat_assignments'
        and policyname in ('crm_boat_assignments_upd', 'crm_boat_assignments_del')
        and (qual like '%app_staff_user_ids%')) <> 2 then
    raise exception '0020: boat_assignments U/D policy''leri app_staff_user_ids içermiyor';
  end if;
end $$;

commit;
