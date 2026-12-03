-- 0040 — Finans F8 tabanı: geçiş günü (1 Aralık milat) — kural kesiği, nakit esaslı hesaplaşma satırları, tahsilat / gider
--   ödeyeni / kasaya giren okumaları, geçiş anlık görüntüsü, hareketten okuyan hatırlatıcılar (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 6 §2, §11 (F8); PARCA-F8-UYGULAMA.md §3, §4.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027, F1 0029, F4 0034, F5 0036, F6 0037, F7 0038.
--   0039'a bağlı DEĞİL (0039 yokken Aralık satırları damgasızdır; hesaplaşma onları tahsil edene göre yazar, kural H2) — ama
--   API'nin fin/status.cutover'ı ve hesaplaşmanın yeni yolu 0039'u ister (fin/cutover.ts cutoverReady).
--
-- NE YAPAR (bayrak FIN_CUTOVER_DATE kapalıyken davranış DEĞİŞMEZ: public tablolarına tetikleyici bağlamaz, public fonksiyon
--   gövdelerine dokunmaz; açma (_on) migration'ı YOK — tek anahtar API bayrağıdır, F6 deseni)
--   1  fin.settlement_rule: absorb_to_profile_id boş bırakılabilir + legacy_absorb_to (geçiş sonrası kuralın eski kişisi);
--      tam olarak biri dolu (settlement_rule_absorb). Canlıdaki satırlar absorb dolu → geçerli.
--   2  fin._pship_violation ve fin.partnership_set geçiş-farkında: kural okuması coalesce(absorb, legacy); partnership_set
--      kesik varsa birleştirir → 0037 mantığı AYNEN → yeniden keser (kesik yokken sonuç 0037 ile aynı).
--   3  Geçiş kuralı: fin._cutover_split / fin._cutover_unsplit (iç), fin.settlement_cutover_set (sahip; apply | revert;
--      dry_run), fin.settlement_cutover_state (okuma; F6 görünürlüğü).
--   4  fin._settlement_lines(tekne, başlangıç, bitiş): yeni hesaplaşmanın tek kaynağı (rev, gap, agency_cash, card_fee, exp,
--      merkez, flow, adjust satırları; TL kuruş; kişisel veri yok). Yalnız API çağırır.
--   5  fin.collection_rows (Tahsilatlar ≥ geçiş), fin.expense_payers (Giderler cep süzgeci), fin.cash_in (Raporlar "Kasaya
--      giren (nakit esası)").
--   6  fin.cutover_snapshot (yönetici; kuru varsayılan; mutabakat temiz değilse reconcile_required): tur tarihi ≥ geçiş,
--      ödeme durumu pending olmayan, hareketsiz, iptal olmayan rezervasyonlara F1 fin._migrate_legacy satırları.
--   7  Hatırlatıcılar: fin._due_minor, fin._fmt_money, fin.remind_unpaid_kapora, fin.remind_outstanding,
--      fin.remind_collection_alerts, fin.reminders_run — kalan tutarı hareketten okur, YALNIZ uygulama içi bildirim
--      (public.notify_unique). public.send_* fonksiyonları DEĞİŞMEZ.
--   8  Korunan nesneler: yeni fonksiyonlar ve değişen iki F6 fonksiyonu '0040' ile audit.guarded_object'e. Yeni tablo yok
--      (audit.tracked_table değişmez; settlement_rule zaten undoable=true).
-- Hata: bekçi 42501 + constraint crm_guard_* (owner_fin_partnership, fin_role, fin_auth); iş kuralı P0001 + message = kod
--   (API mapFinDbError): bad_request{field}, cutover_before_milat, bad_boat, partnership_invariant{violation}, bad_range,
--   before_cutover, reconcile_required{drift, untracked, kasa_drift}.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0040_fin_cutover.sql
-- Geri alma: 0040_fin_cutover.down.sql (geçiş kuralı — boş absorb satırı — varken DURUR: önce sahip "Geçişi geri al"
--   ya da ops/fin-cutover-revert.sql). Anlık görüntünün yazdığı legacy_* satırları kalır (geçerli F1 satırları).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0040: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0040: önce sahip katmanı (0027)';
  end if;
  if to_regclass('fin.movement') is null or to_regprocedure('fin.collect(jsonb)') is null
     or to_regprocedure('fin._migrate_legacy(public.bookings,uuid)') is null or to_regprocedure('fin._s(uuid)') is null
     or to_regprocedure('fin._price_part(fin.movement)') is null or to_regprocedure('fin._counted_kinds()') is null then
    raise exception '0040: önce 0029 (F1 tabanı)';
  end if;
  if to_regclass('fin.cancel_request') is null or to_regprocedure('fin._cx_milat()') is null then
    raise exception '0040: önce 0034 (F4 tabanı; F8 F4''e bağlı)';
  end if;
  if to_regclass('fin.currency') is null or to_regprocedure('fin.convert_minor(bigint,numeric,boolean,integer,integer)') is null
     or to_regprocedure('fin._cur_exp(text)') is null then
    raise exception '0040: önce 0036 (F5 döviz tabanı)';
  end if;
  if to_regclass('fin.partnership') is null or to_regclass('fin.settlement_rule') is null
     or to_regprocedure('fin.partnership_set(jsonb)') is null then
    raise exception '0040: önce 0037 (F6 ortaklık tabanı)';
  end if;
  if to_regclass('fin.account') is null or to_regclass('fin.merkez_allocation') is null
     or to_regprocedure('fin._kasa_milat()') is null or to_regprocedure('fin._kasa_amount(fin.movement,fin.movement)') is null
     or to_regprocedure('fin.kasa_drift()') is null then
    raise exception '0040: önce 0038 (F7 kasa tabanı)';
  end if;
  if to_regprocedure('public.notify_unique(uuid,uuid,text,text,text,text,text)') is null
     or to_regprocedure('public.app_is_owner()') is null
     or to_regprocedure('public.app_boat_ids_with(public.boat_role[])') is null then
    raise exception '0040: public.notify_unique / app_is_owner / app_boat_ids_with yok';
  end if;
end $$;

set local role constantine_user;

-- ─────────────────────────────────────────────────────────────────────────────
-- 1 fin.settlement_rule: geçiş sonrası kural (absorb boş, eski kişi legacy_absorb_to'da)
-- ─────────────────────────────────────────────────────────────────────────────
alter table fin.settlement_rule alter column absorb_to_profile_id drop not null;
alter table fin.settlement_rule add column if not exists legacy_absorb_to uuid references public.profiles(id) on delete restrict;
do $$ begin
  if not exists (select 1 from pg_constraint c where c.conrelid = 'fin.settlement_rule'::regclass and c.conname = 'settlement_rule_absorb') then
    alter table fin.settlement_rule add constraint settlement_rule_absorb
      check ((absorb_to_profile_id is null) <> (legacy_absorb_to is null)) not valid;
    alter table fin.settlement_rule validate constraint settlement_rule_absorb;
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2 Geçiş kuralı yardımcıları (partnership_set'ten ÖNCE: gövde onları çağırır)
-- ─────────────────────────────────────────────────────────────────────────────
-- Kesik: absorb dolu ve p_date'i kapsayan/sonrasındaki her kural → p_date'ten itibaren absorb boş (eski kişi legacy'de).
-- Değişen kural sayısı; ikinci çağrı 0. Kilit (fin.partnership:<tekne>) çağıranda.
create or replace function fin._cutover_split(p_boat uuid, p_date date) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r fin.settlement_rule; n int := 0;
begin
  for r in select s.* from fin.settlement_rule s
            where s.boat_id = p_boat and s.absorb_to_profile_id is not null and (s.valid_to is null or s.valid_to >= p_date)
            order by s.valid_from loop
    if r.valid_from < p_date then
      update fin.settlement_rule s set valid_to = p_date - 1 where s.id = r.id;
      insert into fin.settlement_rule(boat_id, valid_from, valid_to, absorb_to_profile_id, legacy_absorb_to, created_by)
      values (p_boat, p_date, r.valid_to, null, r.absorb_to_profile_id, public.app_active_uid());
    else
      update fin.settlement_rule s set legacy_absorb_to = s.absorb_to_profile_id, absorb_to_profile_id = null where s.id = r.id;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- Kesiği birleştirir: boş absorb satırlarına eski kişi geri yazılır; sınırda (kesim günü) bitişik eş kurallar tek satır olur —
-- YALNIZ o sınırı kesik açtıysa. 0037'de her kural sınırı bir ortaklık dönemi sınırıdır (partnership_set ikisini birlikte yazar);
-- kesim gününde başlayan ortaklık dönemi varsa o gündeki kural sahibin kendi satırıdır (kesik onu yerinde değiştirmiştir, yeni satır
-- açmamıştır) ve birleştirilmez. Aksi halde sahibin satırı bir öncekine katılır; revert / 0040 down sonrası kural ve ortaklık
-- sınırları ayrışır ve o dönemin aynı tarihle düzeltilmesi rule:<gün>:2 ile durur (inceleme bulgusu, 3 Ara).
-- Kesim günü (en erken boş-absorb başlangıcı) ya da kesik yoksa null.
create or replace function fin._cutover_unsplit(p_boat uuid) returns date
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare d date; q fin.settlement_rule; r fin.settlement_rule;
begin
  select min(s.valid_from) into d from fin.settlement_rule s where s.boat_id = p_boat and s.absorb_to_profile_id is null;
  if d is null then return null; end if;
  update fin.settlement_rule s set absorb_to_profile_id = s.legacy_absorb_to, legacy_absorb_to = null
   where s.boat_id = p_boat and s.absorb_to_profile_id is null;
  select s.* into q from fin.settlement_rule s where s.boat_id = p_boat and s.valid_to = d - 1;
  select s.* into r from fin.settlement_rule s where s.boat_id = p_boat and s.valid_from = d;
  if q.id is not null and r.id is not null and q.absorb_to_profile_id = r.absorb_to_profile_id
     and not exists (select 1 from fin.partnership p where p.boat_id = p_boat and p.valid_from = d) then
    delete from fin.settlement_rule s where s.id = r.id;
    update fin.settlement_rule s set valid_to = r.valid_to where s.id = q.id;
  end if;
  return d;
end $$;

-- Teknenin kural listesi (kimlikler; isim FE'de).
create or replace function fin._cutover_rules(p_boat uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('valid_from', to_char(s.valid_from, 'YYYY-MM-DD'), 'valid_to', to_char(s.valid_to, 'YYYY-MM-DD'),
                                               'absorb_to', s.absorb_to_profile_id, 'legacy_absorb_to', s.legacy_absorb_to)
                            order by s.valid_from), '[]'::jsonb)
    from fin.settlement_rule s where s.boat_id = p_boat
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2b F6 fonksiyonlarının geçiş-farkında hali (gövdeler 0037 metni; yalnız işaretli satırlar farklı. .down 0037 metnini geri koyar)
-- ─────────────────────────────────────────────────────────────────────────────
-- Değişen: kural okuması coalesce(absorb, legacy_absorb_to) (boş-absorb satırı yokken sonuç 0037 ile aynı).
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
    select count(*)::int, (array_agg(coalesce(r.absorb_to_profile_id, r.legacy_absorb_to)))[1] into n, a from fin.settlement_rule r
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


-- Değişen: advisory kilitten sonra kesik birleştirilir (fin._cutover_unsplit), son kural yazıldıktan sonra yeniden kesilir.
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
  v_cut date;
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
  -- F8 (0040): geçiş kesiği varsa önce birleştir (0037 mantığı aynen), sonda yeniden kes
  v_cut := fin._cutover_unsplit(v_boat);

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
  if v_cut is not null then perform fin._cutover_split(v_boat, v_cut); end if;

  v_v := fin._pship_violation(v_boat);
  if v_v is not null then
    perform fin._pship_fail('partnership_invariant', jsonb_build_object('violation', v_v));
  end if;

  return jsonb_build_object('ok', true, 'replaced', v_replaced, 'list', fin.partnership_list(v_boat));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3 Sahip ucu: geçiş kuralı (POST fin/settlement/cutover) ve okuma (GET fin/settlement/cutover)
-- ─────────────────────────────────────────────────────────────────────────────
-- Tek tekne × tek eylem (kilit + önce/sonra + değişmez). İç; settlement_cutover_set çağırır.
create or replace function fin._cutover_boat(p_boat uuid, p_action text, p_date date) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_before jsonb; v_after jsonb; v_changed boolean; v_v text;
begin
  perform pg_advisory_xact_lock(hashtextextended('fin.partnership:' || p_boat::text, 0));
  v_before := fin._cutover_rules(p_boat);
  if p_action = 'apply' then
    v_changed := fin._cutover_split(p_boat, p_date) > 0;
  else
    v_changed := fin._cutover_unsplit(p_boat) is not null;
  end if;
  v_after := fin._cutover_rules(p_boat);
  v_v := fin._pship_violation(p_boat);
  if v_v is not null then
    perform fin._pship_fail('partnership_invariant', jsonb_build_object('violation', v_v));
  end if;
  return jsonb_build_object('boat_id', p_boat, 'boat_name', (select b.name from public.boats b where b.id = p_boat),
                            'changed', v_changed, 'before', v_before, 'after', v_after);
end $$;

-- {cutover:'YYYY-AA-GG' (API koyar), action:'apply'|'revert', boat_id?, dry_run?}. Yalnız sahip.
create or replace function fin.settlement_cutover_set(p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uuid constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_cut date; v_action text; v_boat uuid; v_dry boolean := false; v_boats uuid[]; v_out jsonb := '[]'::jsonb; b uuid;
begin
  if not public.app_is_owner() then
    raise exception 'Ortaklık tablosunu yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_fin_partnership';
  end if;
  if p is null or jsonb_typeof(p) <> 'object' then perform fin._pship_fail('bad_request', '{"field":"body"}'); end if;
  if jsonb_typeof(p -> 'cutover') is distinct from 'string' or (p ->> 'cutover') !~ '^\d{4}-\d{2}-\d{2}$' then
    perform fin._pship_fail('bad_request', '{"field":"cutover"}');
  end if;
  begin v_cut := (p ->> 'cutover')::date; exception when others then v_cut := null; end;
  if v_cut is null or to_char(v_cut, 'YYYY-MM-DD') <> (p ->> 'cutover') then perform fin._pship_fail('bad_request', '{"field":"cutover"}'); end if;
  v_action := p ->> 'action';
  if jsonb_typeof(p -> 'action') is distinct from 'string' or v_action not in ('apply', 'revert') then
    perform fin._pship_fail('bad_request', '{"field":"action"}');
  end if;
  if p ? 'boat_id' and jsonb_typeof(p -> 'boat_id') <> 'null' then
    if jsonb_typeof(p -> 'boat_id') <> 'string' or (p ->> 'boat_id') !~ v_uuid then perform fin._pship_fail('bad_request', '{"field":"boat_id"}'); end if;
    v_boat := (p ->> 'boat_id')::uuid;
  end if;
  if p ? 'dry_run' and jsonb_typeof(p -> 'dry_run') <> 'null' then
    if jsonb_typeof(p -> 'dry_run') <> 'boolean' then perform fin._pship_fail('bad_request', '{"field":"dry_run"}'); end if;
    v_dry := (p ->> 'dry_run')::boolean;
  end if;
  if v_cut < fin._kasa_milat() then
    perform fin._pship_fail('cutover_before_milat', jsonb_build_object('milat', to_char(fin._kasa_milat(), 'YYYY-MM-DD')));
  end if;
  if v_boat is not null then
    if not exists (select 1 from fin.partnership x where x.boat_id = v_boat) then perform fin._pship_fail('bad_boat'); end if;
    v_boats := array[v_boat];
  else
    v_boats := array(select b2.id from public.boats b2 where exists (select 1 from fin.partnership x where x.boat_id = b2.id)
                      order by b2.name, b2.id);
  end if;
  if v_dry then
    -- kuru çalıştırma: yazmalar iç blokta, sonuç değişkende kalır, blok özel istisnayla geri sarılır (P0004 dışarı sızmaz)
    begin
      foreach b in array v_boats loop v_out := v_out || jsonb_build_array(fin._cutover_boat(b, v_action, v_cut)); end loop;
      raise exception 'cutover_dry_run' using errcode = 'P0004';
    exception when sqlstate 'P0004' then null;
    end;
  else
    foreach b in array v_boats loop v_out := v_out || jsonb_build_array(fin._cutover_boat(b, v_action, v_cut)); end loop;
  end if;
  return jsonb_build_object('cutover', to_char(v_cut, 'YYYY-MM-DD'), 'action', v_action, 'dry_run', v_dry, 'boats', v_out);
end $$;

-- {boat_id?} → {is_owner, boats:[{boat_id, boat_name, split_at, rules}]} (F6 görünürlüğü: fin._pship_can_view).
create or replace function fin.settlement_cutover_state(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_boat uuid;
begin
  if coalesce(p ->> 'boat_id', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    v_boat := (p ->> 'boat_id')::uuid;
  end if;
  return jsonb_build_object('is_owner', public.app_is_owner(), 'boats', coalesce((
    select jsonb_agg(jsonb_build_object('boat_id', b.id, 'boat_name', b.name,
                                        'split_at', (select to_char(min(s.valid_from), 'YYYY-MM-DD') from fin.settlement_rule s
                                                      where s.boat_id = b.id and s.absorb_to_profile_id is null),
                                        'rules', fin._cutover_rules(b.id)) order by b.name, b.id)
      from public.boats b
     where exists (select 1 from fin.partnership x where x.boat_id = b.id)
       and (v_boat is null or b.id = v_boat) and fin._pship_can_view(b.id)), '[]'::jsonb));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4 Hesaplaşma satırları (yeni yolun tek kaynağı; PARCA-F8 §4.3). TL kuruş. Kişisel veri yok.
--   rev        R1 rezervasyonlarının canlı sayılan satırları (agency/discount hariç): tutulan (TL, oranlı) + taban (rez. kuru)
--   gap        R1'deki her rezervasyon: base = ödendi → our_share_try; iptal → iadesiz kapora payı; amount = base − Σ rev.base
--   agency_cash acente tahsil etmiş ödendi rezervasyonun canlı nakit sayılan satırları (oran yok)
--   card_fee   teknedeki rezervasyonların (durum ne olursa olsun) canlı kart farkı satırları
--   exp        teknenin onaylı giderleri: ödeyen = canlı gider ödemesinin hesabı, yoksa gideri giren
--   merkez     Merkez giderinin bu tekneye dağıtılan payı (TL)
--   flow       teknenin kişi hesaplarındaki (emanet/avans) teslim / transfer bacakları ve ters kayıtları: −TL (pozitif = verdi)
--   adjust     teknenin hesaplarındaki elle düzeltme ve ters kayıtları
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._settlement_lines(p_boat uuid, p_from date, p_to date)
returns table(kind text, ref_id uuid, booking_id uuid, line_date date, holder_id uuid, pool boolean,
              amount_minor bigint, base_minor bigint, meta jsonb)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with bk as materialized (
    select b.id, b.date, b.currency, b.status::text as status, b.payment_status::text as pstatus,
           coalesce(b.payment_method = 'agency_collected', false) as agency,
           coalesce(b.our_share_try, 0)::numeric as our_share_try,
           case when coalesce(b.total_price_try, 0) > 0 then coalesce(b.our_share_try, 0)::numeric / b.total_price_try else 1::numeric end as ratio,
           case when b.currency = 'TRY' then 1::numeric else coalesce(nullif(b.exchange_rate, 0), 1::numeric) end as brate
      from public.bookings b
     where b.boat_id = p_boat and b.date between p_from and p_to
  ),
  live as materialized (
    select m.id, m.booking_id, m.kind, m.method, m.currency, m.business_date, m.holder_profile_id, m.account_id, m.cash_effect,
           m.amount_minor, m.amount_try_minor, m.amount_bc_minor, fin._price_part(m) as part,
           a.owner_kind as a_owner, a.holder_profile_id as a_holder, a.kind as a_kind
      from fin.movement m
      join bk on bk.id = m.booking_id
      left join fin.account a on a.id = m.account_id
     where m.kind <> 'reversal' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
  ),
  tagged as (
    select l.*,
           case when l.account_id is not null then case when l.a_owner in ('escrow', 'advance') then l.a_holder end
                else l.holder_profile_id end as h_id,
           case when l.account_id is not null then l.a_owner in ('boat', 'merkez') else l.holder_profile_id is null end as h_pool,
           (l.kind = any(fin._counted_kinds()) and l.kind not in ('agency', 'discount')) as counted
      from live l
  ),
  r1 as (
    select bk.*, case when bk.status = 'cancelled' then 'cancelled' else 'paid' end as bstate
      from bk
     where (bk.status <> 'cancelled' and bk.pstatus = 'paid' and not bk.agency)
        or (bk.status = 'cancelled' and bk.date >= fin._cx_milat()
            and exists (select 1 from tagged t where t.booking_id = bk.id and (t.counted or t.kind = 'forfeit')))
  ),
  rev as (
    select t.id, t.booking_id, r1.date, r1.bstate, t.h_id, t.h_pool, t.kind as m_kind, t.method, t.currency, t.business_date,
           t.holder_profile_id, t.account_id, t.a_owner, t.a_kind,
           case when coalesce(t.amount_bc_minor, 0) = 0 then 0::bigint
                else round(t.amount_try_minor::numeric * t.part / t.amount_bc_minor * r1.ratio)::bigint end as amt,
           fin.convert_minor(round(t.part * r1.ratio)::bigint, r1.brate, false, fin._cur_exp(r1.currency), 2) as base
      from tagged t join r1 on r1.id = t.booking_id
     where t.counted
  )
  select 'rev'::text, v.id, v.booking_id, v.date, v.h_id, v.h_pool, v.amt, v.base,
         jsonb_build_object('m_kind', v.m_kind, 'method', v.method, 'currency', v.currency,
                            'business_date', to_char(v.business_date, 'YYYY-MM-DD'), 'collector_id', v.holder_profile_id,
                            'account_id', v.account_id, 'owner_kind', v.a_owner, 'account_kind', v.a_kind, 'booking_state', v.bstate)
    from rev v
  union all
  select 'gap', g.id, g.id, g.date, null::uuid, true, g.base - coalesce((select sum(v.base) from rev v where v.booking_id = g.id), 0)::bigint,
         g.base, jsonb_build_object('booking_state', g.bstate)
    from (select r1.*, case when r1.bstate = 'paid' then round(r1.our_share_try * 100)::bigint
                            else coalesce((select sum(round(t.amount_try_minor::numeric * r1.ratio)) from tagged t
                                            where t.booking_id = r1.id and t.kind = 'forfeit'), 0)::bigint end as base
            from r1) g
  union all
  select 'agency_cash', t.id, t.booking_id, bk.date, t.h_id, t.h_pool,
         case when coalesce(t.amount_bc_minor, 0) = 0 then 0::bigint
              else round(t.amount_try_minor::numeric * t.part / t.amount_bc_minor)::bigint end,
         case when coalesce(t.amount_bc_minor, 0) = 0 then 0::bigint
              else round(t.amount_try_minor::numeric * t.part / t.amount_bc_minor)::bigint end,
         jsonb_build_object('m_kind', t.kind, 'method', t.method, 'currency', t.currency,
                            'business_date', to_char(t.business_date, 'YYYY-MM-DD'), 'collector_id', t.holder_profile_id,
                            'account_id', t.account_id, 'owner_kind', t.a_owner, 'account_kind', t.a_kind, 'booking_state', 'paid')
    from tagged t join bk on bk.id = t.booking_id
   where bk.status <> 'cancelled' and bk.pstatus = 'paid' and bk.agency and t.counted and t.cash_effect
  union all
  select 'card_fee', t.id, t.booking_id, bk.date, t.h_id, t.h_pool, t.amount_try_minor, null::bigint,
         jsonb_build_object('m_kind', t.kind, 'currency', t.currency, 'business_date', to_char(t.business_date, 'YYYY-MM-DD'),
                            'collector_id', t.holder_profile_id, 'account_id', t.account_id, 'owner_kind', t.a_owner,
                            'account_kind', t.a_kind)
    from tagged t join bk on bk.id = t.booking_id
   where t.kind = 'card_fee'
  union all
  select 'exp', e.id, null::uuid, e.date,
         case when pay.id is not null then case when a.owner_kind in ('escrow', 'advance') then a.holder_profile_id end else e.created_by end,
         case when pay.id is not null then a.owner_kind in ('boat', 'merkez') else e.created_by is null end,
         round(coalesce(e.amount_try, 0) * 100)::bigint, null::bigint,
         jsonb_build_object('source', case when pay.id is not null then 'account' else 'creator' end,
                            'account_id', pay.account_id, 'owner_kind', a.owner_kind)
    from public.expenses e
    left join lateral (select m.id, m.account_id from fin.movement m
                        where m.expense_id = e.id and m.kind = 'expense_payment'
                          and not exists (select 1 from fin.movement r where r.reverses_id = m.id)
                        order by m.created_at desc, m.id desc limit 1) pay on true
    left join fin.account a on a.id = pay.account_id
   where e.boat_id = p_boat and e.status::text = 'approved' and e.date between p_from and p_to
  union all
  select 'merkez', e.id, null::uuid, e.date, null::uuid, true,
         fin.convert_minor(ma.amount_minor,
                           case when e.currency = 'TRY' then 1::numeric
                                else coalesce(nullif(e.exchange_rate, 0), case when coalesce(e.amount, 0) > 0 then e.amount_try / e.amount end, 1::numeric) end,
                           false, fin._cur_exp(e.currency), 2),
         null::bigint, jsonb_build_object('currency', e.currency, 'alloc_minor', ma.amount_minor)
    from fin.merkez_allocation ma join public.expenses e on e.id = ma.expense_id
   where ma.boat_id = p_boat and e.boat_id is null and e.status::text = 'approved' and e.date between p_from and p_to
  union all
  select 'flow', m.id, null::uuid, m.business_date, a.holder_profile_id, false, -m.amount_try_minor, null::bigint,
         jsonb_build_object('m_kind', m.kind, 'pair_id', m.pair_id, 'owner_kind', a.owner_kind, 'currency', m.currency)
    from fin.movement m
    join fin.account a on a.id = m.account_id
    left join fin.movement o on o.id = m.reverses_id
   where a.owner_kind in ('escrow', 'advance') and a.boat_id = p_boat
     and (m.kind in ('transfer', 'handover') or (m.kind = 'reversal' and o.kind in ('transfer', 'handover')))
     and m.business_date between p_from and p_to
  union all
  select 'adjust', m.id, null::uuid, m.business_date,
         case when a.owner_kind in ('escrow', 'advance') then a.holder_profile_id end, a.owner_kind = 'boat', m.amount_try_minor,
         null::bigint, jsonb_build_object('m_kind', m.kind, 'owner_kind', a.owner_kind, 'account_id', a.id, 'currency', m.currency)
    from fin.movement m
    join fin.account a on a.id = m.account_id
    left join fin.movement o on o.id = m.reverses_id
   where a.boat_id = p_boat and a.owner_kind in ('boat', 'escrow', 'advance')
     and (m.kind = 'adjust' or (m.kind = 'reversal' and o.kind = 'adjust'))
     and m.business_date between p_from and p_to
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5 Okuma uçları
-- ─────────────────────────────────────────────────────────────────────────────
-- Tarih alanı (YYYY-AA-GG) ya da bad_request{field}.
create or replace function fin._cutover_date(p jsonb, p_field text) returns date
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
declare v date;
begin
  if jsonb_typeof(p -> p_field) is distinct from 'string' or (p ->> p_field) !~ '^\d{4}-\d{2}-\d{2}$' then
    perform fin._fail('bad_request', jsonb_build_object('field', p_field));
  end if;
  begin v := (p ->> p_field)::date; exception when others then v := null; end;
  if v is null or to_char(v, 'YYYY-MM-DD') <> (p ->> p_field) then perform fin._fail('bad_request', jsonb_build_object('field', p_field)); end if;
  return v;
end $$;

-- GET fin/collections {from, to, boat_id?, cutover}: geçiş sonrası tahsilat satırları (Hesaplaşma "Cebine giren" ile aynı kaynak).
-- Rol: fin.movements kuralı (yönetici; ortak/muhasebeci kendi tekneleri).
create or replace function fin.collection_rows(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[]; v_cut date; v_from date; v_to date; v_boat uuid; b uuid;
  v_rows jsonb := '[]'::jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  v_boat := nullif(p ->> 'boat_id', '')::uuid;
  if not v_admin then
    v_boats := public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]);
    if cardinality(v_boats) = 0 then
      perform fin._deny('crm_guard_fin_role', 'Tahsilatlar yalnız yönetici, ortak ve muhasebeci içindir.');
    end if;
    if v_boat is not null and not (v_boat = any(v_boats)) then
      perform fin._deny('crm_guard_fin_role', 'Bu teknenin tahsilatlarını göremezsin.');
    end if;
  end if;
  v_cut := fin._cutover_date(p, 'cutover');
  v_from := fin._cutover_date(p, 'from');
  v_to := fin._cutover_date(p, 'to');
  if v_from < v_cut then perform fin._fail('before_cutover', jsonb_build_object('cutover', to_char(v_cut, 'YYYY-MM-DD'))); end if;
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  for b in select x.id from public.boats x
            where (v_boat is null or x.id = v_boat) and (v_boats is null or x.id = any(v_boats))
              and exists (select 1 from public.bookings bk where bk.boat_id = x.id and bk.date between v_from and v_to)
            order by x.id loop
    v_rows := v_rows || coalesce((
      select jsonb_agg(jsonb_build_object(
               'movement_id', l.ref_id, 'booking_id', l.booking_id, 'boat_id', b, 'date', to_char(l.line_date, 'YYYY-MM-DD'),
               'business_date', l.meta ->> 'business_date', 'guest_name', bk.guest_name, 'kind', l.meta ->> 'm_kind',
               'method', l.meta ->> 'method', 'currency', m.currency,
               'amount_minor', case when coalesce(m.amount_bc_minor, 0) = 0 then 0
                                    else round(fin._price_part(m)::numeric * m.amount_minor / m.amount_bc_minor)::bigint end,
               'amount_try_minor', case when coalesce(m.amount_bc_minor, 0) = 0 then 0
                                        else round(m.amount_try_minor::numeric * fin._price_part(m) / m.amount_bc_minor)::bigint end,
               'our_share_try_minor', l.amount_minor, 'collector_id', m.holder_profile_id,
               'pocket_holder_id', case when l.pool then null else l.holder_id end,
               'pocket_kind', case l.meta ->> 'owner_kind'
                                when 'escrow' then 'escrow' when 'advance' then 'advance' when 'merkez' then 'merkez'
                                when 'boat' then case when l.meta ->> 'account_kind' = 'bank' then 'boat_bank' else 'boat_cash' end
                                else 'none' end,
               'created_at', m.created_at)
             order by l.line_date desc, m.business_date, m.created_at, m.id)
        from fin._settlement_lines(b, v_from, v_to) l
        join fin.movement m on m.id = l.ref_id
        join public.bookings bk on bk.id = l.booking_id
       where l.kind = 'rev' and l.meta ->> 'booking_state' = 'paid'), '[]'::jsonb);
  end loop;
  return jsonb_build_object('from', to_char(v_from, 'YYYY-MM-DD'), 'to', to_char(v_to, 'YYYY-MM-DD'),
                            'cutover', to_char(v_cut, 'YYYY-MM-DD'),
                            'rows', coalesce((select jsonb_agg(x order by (x ->> 'date') desc, x ->> 'business_date', x ->> 'created_at', x ->> 'movement_id')
                                                from jsonb_array_elements(v_rows) x), '[]'::jsonb));
end $$;

-- GET fin/expense/payers {from, to, boat_id?}: giderin hesaplaşmadaki ödeyeni (exp satırları). Rol: fin.expense_payments kuralı.
create or replace function fin.expense_payers(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_boats uuid[]; v_from date; v_to date; v_boat uuid; b uuid; v_rows jsonb := '[]'::jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  v_boat := nullif(p ->> 'boat_id', '')::uuid;
  v_from := fin._cutover_date(p, 'from');
  v_to := fin._cutover_date(p, 'to');
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  if not v_admin then v_boats := public.app_boat_ids_with('{partner,accountant,captain,crew}'::public.boat_role[]); end if;
  for b in select x.id from public.boats x
            where (v_boat is null or x.id = v_boat) and (v_boats is null or x.id = any(v_boats))
              and exists (select 1 from public.expenses e where e.boat_id = x.id and e.date between v_from and v_to)
            order by x.id loop
    v_rows := v_rows || coalesce((
      select jsonb_agg(jsonb_build_object('expense_id', l.ref_id, 'boat_id', b, 'payer_id', l.holder_id, 'pool', l.pool,
                                          'source', l.meta ->> 'source') order by l.line_date, l.ref_id)
        from fin._settlement_lines(b, v_from, v_to) l where l.kind = 'exp'), '[]'::jsonb);
  end loop;
  return jsonb_build_object('rows', v_rows);
end $$;

-- GET fin/cash-in {from, to, boat_id?}: kasaya giren rezervasyon parası (nakit esası; bahşiş ve kasa içi hareketler hariç).
-- Rol: fin.cancel_report kuralı.
create or replace function fin.cash_in(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid; v_admin boolean; v_boats uuid[]; v_from date; v_to date; v_eff date; v_boat uuid;
  v_kinds constant text[] := array['collection','legacy_deposit','legacy_paid','legacy_adjust','refund','change','card_fee'];
  v_tot bigint; v_cash bigint; v_bank bigint; v_cnt int; v_cur jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  v_boat := nullif(p ->> 'boat_id', '')::uuid;
  if not v_admin then
    v_boats := public.app_boat_ids_with('{partner,accountant}'::public.boat_role[]);
    if cardinality(v_boats) = 0 then
      perform fin._deny('crm_guard_fin_role', 'Bu rapor yalnız yönetici, ortak ve muhasebeci içindir.');
    end if;
    if v_boat is not null and not (v_boat = any(v_boats)) then
      perform fin._deny('crm_guard_fin_role', 'Bu teknenin raporunu göremezsin.');
    end if;
  end if;
  v_from := fin._cutover_date(p, 'from');
  v_to := fin._cutover_date(p, 'to');
  if v_to < v_from or v_to - v_from > 400 then perform fin._fail('bad_range'); end if;
  v_eff := greatest(v_from, fin._kasa_milat());
  with x as (
    select m.currency, a.kind as akind, fin._kasa_amount(m, o) as k, m.amount_minor, m.amount_try_minor
      from fin.movement m
      join fin.account a on a.id = m.account_id
      left join fin.movement o on o.id = m.reverses_id
     where m.cash_effect and m.business_date between v_eff and v_to
       and (m.kind = any(v_kinds) or (m.kind = 'reversal' and o.kind = any(v_kinds)))
       and (v_boat is null or a.boat_id = v_boat)
       and (v_boats is null or a.boat_id = any(v_boats))
  ), y as (
    select x.currency, x.akind, x.k,
           case when x.amount_minor = 0 then 0::bigint else round(x.amount_try_minor::numeric * x.k / x.amount_minor)::bigint end as t
      from x
  )
  select coalesce(sum(y.t), 0)::bigint, coalesce(sum(y.t) filter (where y.akind = 'cash'), 0)::bigint,
         coalesce(sum(y.t) filter (where y.akind = 'bank'), 0)::bigint, count(*)::int,
         coalesce((select jsonb_agg(jsonb_build_object('currency', z.currency, 'amount_minor', z.a, 'try_minor', z.t) order by z.currency)
                     from (select y2.currency, sum(y2.k)::bigint a, sum(y2.t)::bigint t from y y2 group by 1) z), '[]'::jsonb)
    into v_tot, v_cash, v_bank, v_cnt, v_cur
    from y;
  return jsonb_build_object('from', to_char(v_from, 'YYYY-MM-DD'), 'to', to_char(v_to, 'YYYY-MM-DD'),
                            'milat', to_char(fin._kasa_milat(), 'YYYY-MM-DD'), 'effective_from', to_char(v_eff, 'YYYY-MM-DD'),
                            'before_milat', v_to < fin._kasa_milat(),
                            'total_try_minor', v_tot, 'cash_try_minor', v_cash, 'bank_try_minor', v_bank,
                            'by_currency', v_cur, 'count', v_cnt);
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 6 Geçiş anlık görüntüsü (POST fin/cutover-snapshot; yalnız yönetici; kuru varsayılan)
-- ─────────────────────────────────────────────────────────────────────────────
-- Aday listesi: tur ≥ geçiş, ödeme durumu pending değil, hiç hareketi yok. kind: ok | cancelled (atlanır, hesaplaşmaya girmez)
-- | no_price (fiyatsız 'ödendi'; _migrate_legacy reddederdi → atlanır). Tutarlar fin._migrate_legacy kuralıyla (rez. para birimi).
create or replace function fin._cutover_candidates(p_cut date)
returns table(id uuid, kind text, currency text, dep bigint, paid bigint, agency boolean, date date)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select bk.id,
         case when bk.status::text = 'cancelled' then 'cancelled'
              when bk.payment_status::text = 'paid' and round(coalesce(bk.total_price, 0) * 100) = 0
                   and bk.payment_method is distinct from 'agency_collected' then 'no_price'
              else 'ok' end,
         bk.currency,
         case when bk.payment_status::text = 'deposit' or round(coalesce(bk.deposit_amount, 0) * 100) > 0
              then round(coalesce(bk.deposit_amount, 0) * 100)::bigint end,
         case when bk.payment_status::text = 'paid'
              then greatest(round(coalesce(bk.total_price, 0) * 100)::bigint - round(coalesce(bk.deposit_amount, 0) * 100)::bigint, 0) end,
         coalesce(bk.payment_method = 'agency_collected', false),
         bk.date
    from public.bookings bk
   where bk.date >= p_cut and bk.payment_status::text <> 'pending'
     and not exists (select 1 from fin.movement m where m.booking_id = bk.id)
$$;

create or replace function fin.cutover_snapshot(p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp set lock_timeout = '5s' as $$
declare
  v_uid uuid; v_admin boolean; v_cut date; v_dry boolean := true; v_rec jsonb; v_drift int; v_untracked int; v_kdrift int;
  r record; b public.bookings; n int; v_written int := 0;
  v_cand int; v_cancelled int; v_noprice int; v_dep int; v_paid int; v_agency int; v_tot jsonb;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Geçiş anlık görüntüsünü yalnız yönetici alır.'); end if;
  v_cut := fin._cutover_date(p, 'cutover');
  if p ? 'dry_run' and jsonb_typeof(p -> 'dry_run') <> 'null' then
    if jsonb_typeof(p -> 'dry_run') <> 'boolean' then perform fin._fail('bad_request', '{"field":"dry_run"}'); end if;
    v_dry := (p ->> 'dry_run')::boolean;
  end if;
  -- temiz mutabakat şartı (her iki kipte): drift yok, izlenmemiş değişiklik yok, kasa eşitleme farkı yok (three_plus engel değil)
  v_rec := fin.reconcile();
  v_drift := coalesce(jsonb_array_length(v_rec -> 'drift'), 0);
  v_untracked := case when jsonb_typeof(v_rec -> 'untracked_changes') = 'array' then jsonb_array_length(v_rec -> 'untracked_changes') else 0 end;
  v_kdrift := fin.kasa_drift();
  if v_drift > 0 or v_untracked > 0 or v_kdrift > 0 then
    perform fin._fail('reconcile_required', jsonb_build_object('drift', v_drift, 'untracked', v_untracked, 'kasa_drift', v_kdrift));
  end if;

  select count(*) filter (where c.kind <> 'cancelled'), count(*) filter (where c.kind = 'cancelled'),
         count(*) filter (where c.kind = 'no_price'), count(*) filter (where c.kind = 'ok' and c.dep is not null),
         count(*) filter (where c.kind = 'ok' and c.paid is not null and not c.agency),
         count(*) filter (where c.kind = 'ok' and c.paid is not null and c.agency)
    into v_cand, v_cancelled, v_noprice, v_dep, v_paid, v_agency
    from fin._cutover_candidates(v_cut) c;
  -- toplamlar yalnız nakit etkili satırlar (legacy_deposit + legacy_paid); acente satırı nakit değil
  select coalesce(jsonb_agg(jsonb_build_object('currency', t.currency, 'amount_minor', t.a) order by t.currency), '[]'::jsonb) into v_tot
    from (select c.currency, sum(coalesce(c.dep, 0) + case when c.agency then 0 else coalesce(c.paid, 0) end)::bigint a
            from fin._cutover_candidates(v_cut) c where c.kind = 'ok' group by 1) t;

  if not v_dry then
    for r in select c.id from fin._cutover_candidates(v_cut) c where c.kind = 'ok' order by c.date, c.id loop
      b := fin._lock_booking(r.id, false);
      n := fin._migrate_legacy(b, v_uid);
      perform fin.apply_booking_summary(r.id);
      perform fin._check_drift(r.id);
      if n > 0 then v_written := v_written + 1; end if;
    end loop;
  end if;
  return jsonb_build_object('dry_run', v_dry, 'cutover', to_char(v_cut, 'YYYY-MM-DD'), 'candidates', v_cand,
                            'written_bookings', v_written,
                            'rows', jsonb_build_object('legacy_deposit', v_dep, 'legacy_paid', v_paid, 'agency', v_agency),
                            'totals', v_tot, 'skipped', jsonb_build_object('cancelled', v_cancelled, 'no_price', v_noprice));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 7 Hatırlatıcılar (yalnız uygulama içi bildirim: public.notify_unique). Kapsam: tur tarihi ≥ geçiş; alıcılar aktif profiller.
-- ─────────────────────────────────────────────────────────────────────────────
-- Rezervasyon para biriminde kalan (en küçük birim). Hareket varsa P − S; yoksa eski sütunlardan.
create or replace function fin._due_minor(b public.bookings) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_exp int := fin._cur_exp(b.currency); v_p bigint;
begin
  v_p := round(coalesce(b.total_price, 0) * power(10::numeric, v_exp))::bigint;
  if exists (select 1 from fin.movement m where m.booking_id = b.id) then
    return greatest(v_p - fin._s(b.id), 0);
  end if;
  if b.payment_status::text = 'paid' then return 0; end if;
  if b.payment_status::text = 'deposit' then
    return greatest(v_p - round(coalesce(b.deposit_amount, 0) * power(10::numeric, v_exp))::bigint, 0);
  end if;
  return v_p;
end $$;

-- 125000, 'EUR' → '1.250,00 EUR' (binlik nokta, ondalık virgül, üs kadar hane).
create or replace function fin._fmt_money(p_minor bigint, p_cur text) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_exp int := fin._cur_exp(p_cur); v_abs bigint := abs(coalesce(p_minor, 0)); v_pow bigint; v_int bigint; v_frac bigint;
begin
  v_pow := power(10::numeric, v_exp)::bigint;
  v_int := v_abs / v_pow;
  v_frac := v_abs % v_pow;
  return case when coalesce(p_minor, 0) < 0 then '-' else '' end
         || regexp_replace(v_int::text, '(\d)(?=(\d{3})+$)', '\1.', 'g')
         || case when v_exp > 0 then ',' || lpad(v_frac::text, v_exp, '0') else '' end || ' ' || p_cur;
end $$;

-- Alıcılar: teknedeki verilen rollerdeki AKTİF atamalar + aktif super_admin'ler (tekil).
create or replace function fin._remind_recipients(p_boat uuid, p_roles text[]) returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct u from (
    select ba.user_id as u from public.boat_assignments ba join public.profiles pr on pr.id = ba.user_id
     where ba.boat_id = p_boat and ba.role::text = any(p_roles) and pr.active is true
    union
    select pr.id from public.profiles pr where pr.role::text = 'super_admin' and pr.active is true) t
$$;

-- Tek bildirim (kuru değilse yazar). Yazıldıysa 1 (dedupe / geri alma sırasında 0).
create or replace function fin._remind_put(p_user uuid, p_boat uuid, p_type text, p_title text, p_body text, p_link text,
                                           p_key text, p_dry boolean) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_dry or p_user is null or exists (select 1 from public.notifications n where n.user_id = p_user and n.dedupe_key = p_key)
     or current_setting('cy.undoing', true) = '1' then
    return 0;
  end if;
  perform public.notify_unique(p_user, p_boat, p_type, p_title, p_body, p_link, p_key);
  return 1;
end $$;

-- Kapora bekleniyor: 7 gün içindeki onaylı taslak/onaylı tur, kapora alınmamış (hareketsizse pending).
create or replace function fin.remind_unpaid_kapora(p_cutover date, p_dry boolean default true, p_today date default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_today date := coalesce(p_today, fin._today()); b public.bookings; u uuid;
  v_cand int := 0; v_notes int := 0; v_ins int := 0; v_users uuid[] := '{}'; v_body text; v_key text;
begin
  for b in select bk.* from public.bookings bk
            where bk.status::text in ('draft', 'confirmed') and coalesce(bk.approval_status, 'approved') = 'approved'
              and bk.date between v_today and v_today + 7 and bk.date >= p_cutover
              and case when exists (select 1 from fin.movement m where m.booking_id = bk.id) then fin._s(bk.id) = 0
                       else bk.payment_status::text = 'pending' end
            order by bk.date, bk.id loop
    v_cand := v_cand + 1;
    -- 3 Ara prova: canlıdaki 3 adayın üçü de fiyatsızdı ("Tutar: 0,00"); fiyatsız turda fiyat girilmesi istenir.
    v_body := coalesce(b.guest_name, '(isimsiz)') || ' — ' || to_char(b.date, 'DD.MM.YYYY') || ' tarihinde kapora alınmamış'
              || case when coalesce(fin._due_minor(b), 0) <= 0 then '; fiyat girilmemiş.'
                      else '. Tutar: ' || fin._fmt_money(fin._due_minor(b), b.currency) end;
    v_key := 'kapora_' || b.id::text || '_' || to_char(v_today, 'YYYYMMDD');
    for u in select x from fin._remind_recipients(b.boat_id, array['partner', 'accountant']) x loop
      v_notes := v_notes + 1;
      if not (u = any(v_users)) then v_users := v_users || u; end if;
      v_ins := v_ins + fin._remind_put(u, b.boat_id, 'kapora_reminder', 'Kapora bekleniyor', v_body, '/bookings', v_key, p_dry);
    end loop;
  end loop;
  return jsonb_build_object('candidates', v_cand, 'recipients', cardinality(v_users), 'notifications', v_notes)
         || case when p_dry then '{}'::jsonb else jsonb_build_object('inserted', v_ins) end;
end $$;

-- Tahsil edilmemiş kalan: son 30 gün (ve geçişten sonra) yapılmış onaylı tur, kalan > 0.
create or replace function fin.remind_outstanding(p_cutover date, p_dry boolean default true, p_today date default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_today date := coalesce(p_today, fin._today()); b public.bookings; u uuid; v_due bigint;
  v_cand int := 0; v_notes int := 0; v_ins int := 0; v_users uuid[] := '{}'; v_body text; v_key text;
begin
  for b in select bk.* from public.bookings bk
            where bk.status::text in ('confirmed', 'completed') and coalesce(bk.approval_status, 'approved') = 'approved'
              and bk.date < v_today and bk.date >= greatest(v_today - 30, p_cutover)
            order by bk.date, bk.id loop
    v_due := fin._due_minor(b);
    if v_due <= 0 then continue; end if;
    v_cand := v_cand + 1;
    v_body := coalesce(b.guest_name, '(isimsiz)') || ' — ' || to_char(b.date, 'DD.MM.YYYY') || ' turunun bakiyesi alınmadı. Kalan: '
              || fin._fmt_money(v_due, b.currency);
    v_key := 'outstanding_' || b.id::text || '_' || to_char(v_today, 'YYYYMMDD');
    for u in select x from fin._remind_recipients(b.boat_id, array['partner', 'accountant']) x loop
      v_notes := v_notes + 1;
      if not (u = any(v_users)) then v_users := v_users || u; end if;
      v_ins := v_ins + fin._remind_put(u, b.boat_id, 'outstanding_balance', 'Tahsil edilmemiş kalan', v_body, '/collections', v_key, p_dry);
    end loop;
  end loop;
  return jsonb_build_object('candidates', v_cand, 'recipients', cardinality(v_users), 'notifications', v_notes)
         || case when p_dry then '{}'::jsonb else jsonb_build_object('inserted', v_ins) end;
end $$;

-- Tur başı (+15 dk) ve bitişe 30–15 dk kala: bugünkü kaporalı turun kalanı alınmadı.
create or replace function fin.remind_collection_alerts(p_cutover date, p_dry boolean default true, p_now timestamptz default null) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_now timestamptz := coalesce(p_now, now()); v_today date := (coalesce(p_now, now()) at time zone 'Europe/Istanbul')::date;
  b public.bookings; u uuid; v_due bigint; v_start timestamptz; v_end timestamptz; v_amt text;
  v_cand int := 0; v_notes int := 0; v_ins int := 0; v_users uuid[] := '{}';
  v_roles constant text[] := array['partner', 'accountant', 'captain', 'crew'];
begin
  for b in select bk.* from public.bookings bk
            where bk.status::text in ('confirmed', 'completed') and bk.approval_status = 'approved'
              and bk.payment_status::text = 'deposit' and bk.date = v_today and bk.date >= p_cutover and bk.start_time is not null
            order by bk.start_time, bk.id loop
    v_due := fin._due_minor(b);
    if v_due <= 0 then continue; end if;
    v_start := (b.date::text || ' ' || b.start_time::text)::timestamp at time zone 'Europe/Istanbul';
    v_end := v_start + (coalesce(b.duration_hours, 2) || ' hours')::interval;
    v_amt := fin._fmt_money(v_due, b.currency);
    if v_now between v_start and v_start + interval '15 minutes' then
      v_cand := v_cand + 1;
      for u in select x from fin._remind_recipients(b.boat_id, v_roles) x loop
        v_notes := v_notes + 1;
        if not (u = any(v_users)) then v_users := v_users || u; end if;
        v_ins := v_ins + fin._remind_put(u, b.boat_id, 'tour_start_collect', 'Bakiye tahsil edilmedi — tur basladi',
                   coalesce(b.guest_name, '(isimsiz)') || ' turu basladi. Tahsil edilecek: ' || v_amt, '/manifest',
                   'tour_start_' || b.id::text, p_dry);
      end loop;
    end if;
    if v_now between v_end - interval '30 minutes' and v_end - interval '15 minutes' then
      v_cand := v_cand + 1;
      for u in select x from fin._remind_recipients(b.boat_id, v_roles) x loop
        v_notes := v_notes + 1;
        if not (u = any(v_users)) then v_users := v_users || u; end if;
        v_ins := v_ins + fin._remind_put(u, b.boat_id, 'tour_end_warning', 'Tur bitmek uzere — bakiye hala alinmadi',
                   coalesce(b.guest_name, '(isimsiz)') || ' turu 30 dk icinde bitiyor. Tahsil edilecek: ' || v_amt, '/manifest',
                   'tour_end_' || b.id::text, p_dry);
      end loop;
    end if;
  end loop;
  return jsonb_build_object('candidates', v_cand, 'recipients', cardinality(v_users), 'notifications', v_notes)
         || case when p_dry then '{}'::jsonb else jsonb_build_object('inserted', v_ins) end;
end $$;

-- POST fin/reminders/run {cutover (API koyar), dry_run?=true} (yönetici) → üçü birden.
create or replace function fin.reminders_run(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_uid uuid; v_admin boolean; v_cut date; v_dry boolean := true;
begin
  select a.uid, a.is_admin into v_uid, v_admin from fin._actor() a;
  if not v_admin then perform fin._deny('crm_guard_fin_role', 'Hatırlatıcıları yalnız yönetici çalıştırır.'); end if;
  v_cut := fin._cutover_date(p, 'cutover');
  if p ? 'dry_run' and jsonb_typeof(p -> 'dry_run') <> 'null' then
    if jsonb_typeof(p -> 'dry_run') <> 'boolean' then perform fin._fail('bad_request', '{"field":"dry_run"}'); end if;
    v_dry := (p ->> 'dry_run')::boolean;
  end if;
  return jsonb_build_object('dry_run', v_dry, 'cutover', to_char(v_cut, 'YYYY-MM-DD'),
                            'kapora', fin.remind_unpaid_kapora(v_cut, v_dry),
                            'outstanding', fin.remind_outstanding(v_cut, v_dry),
                            'alerts', fin.remind_collection_alerts(v_cut, v_dry));
end $$;

revoke all on function fin._cutover_split(uuid, date), fin._cutover_unsplit(uuid), fin._cutover_rules(uuid),
  fin._cutover_boat(uuid, text, date), fin.settlement_cutover_set(jsonb), fin.settlement_cutover_state(jsonb),
  fin._settlement_lines(uuid, date, date), fin._cutover_date(jsonb, text), fin.collection_rows(jsonb), fin.expense_payers(jsonb),
  fin.cash_in(jsonb), fin._cutover_candidates(date), fin.cutover_snapshot(jsonb), fin._due_minor(public.bookings), fin._fmt_money(bigint, text),
  fin._remind_recipients(uuid, text[]), fin._remind_put(uuid, uuid, text, text, text, text, text, boolean),
  fin.remind_unpaid_kapora(date, boolean, date), fin.remind_outstanding(date, boolean, date),
  fin.remind_collection_alerts(date, boolean, timestamptz), fin.reminders_run(jsonb) from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- 8 Korunan nesneler (postgres olarak; adlarıyla)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
do $$
declare f text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and p.proname in ('_pship_violation', 'partnership_set', '_cutover_split', '_cutover_unsplit', '_cutover_rules',
                              '_cutover_boat', 'settlement_cutover_set', 'settlement_cutover_state', '_settlement_lines',
                              '_cutover_date', 'collection_rows', 'expense_payers', 'cash_in', '_cutover_candidates', 'cutover_snapshot', '_due_minor',
                              '_fmt_money', '_remind_recipients', '_remind_put', 'remind_unpaid_kapora', 'remind_outstanding',
                              'remind_collection_alerts', 'reminders_run')
            order by 1 loop
    perform audit._guard_put('function', 'fin', f, '0040');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0040: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
