-- 0023 — activity_events: partner (satış) UPDATE'i kalıcı (1 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/yetki/v3/SPEC-P7.md Sürüm 4 §2.3, §9 #2, §13 soru 1
--          (Mert 1 Ara 2026: "ok" — ortak satış olaylarında takip görevini "tamamlandı" yapar ve lead
--          birleştirmede olayları birincil lead'e aktarır; KALICI). Önkoşul: 0019 + 0020
--          (app_guard_version() = 2; 3 = bu dosya zaten uygulanmış, tekrar çalıştırılabilir).
--
-- NE YAPAR
--   1  crm_activity_events_upd (crm_rest, UPDATE): SA her satır; app_is_sales() (= SA + partner)
--      yalnız SATIŞ OLAYI satırında. Satış koşulu crm_activity_events_sel'deki dalla BİREBİR aynı
--      (target_type lead/deal/campaign ya da teknesiz + satış tipi / 'email_' öneki), USING ve
--      WITH CHECK'te. (SELECT'teki "kendi satırı" dalı UPDATE'e GİRMEZ: kaptanın kendi operasyon
--      olayı güncellenemez.) Policy adı aynı kalır → geri alma tek policy.
--   2  Sütun guard'ı crm_guard_activity_events (BEFORE UPDATE; crm_rest altında ve SA değilse):
--        * yalnız metadata ve target_id değişebilir (id, user_id, boat_id, event_type, category,
--          points, target_type, created_at değişmez) → 42501 crm_guard_activity_events_columns
--        * target_id değişiyorsa: satırın target_type'ı 'lead', yeni target_id boş değil ve
--          (crm_rest'in GÖREBİLDİĞİ) var olan bir lead → 42501 crm_guard_activity_events_target
--        * metadata değişiyorsa: yalnız tamamlama alanı. completed_at DIŞINDAKİ anahtarlar aynı
--          kalır ve yeni completed_at ISO-8601 zaman damgası dizesidir → 42501
--          crm_guard_activity_events_metadata. Kaynak: frontend sales/lib/activityLog.ts
--          buildCompletionPayloads → patchMetadata = { ...metadata, completed_at: now.toISOString() }
--          (yinelenen görevin sıradaki tekrarı UPDATE değil INSERT'tir; policy'si 0019'da).
--          completed_at'in silinmesi ("tamamlanmadı"ya geri alma) ve başka anahtar yazmak reddedilir;
--          var olan completed_at'in yeniden yazılmasına izin verilir (iki sekmede aynı anda
--          "Tamamla" yarışında ikincisi 403 almasın; değer yine yalnız zaman damgası olabilir).
--   2b [2 Ara inceleme, SEC-2] Aynı guard BEFORE INSERT'te de (crm_rest altında ve SA değilse): satış INSERT'i
--      yalnız satış tipi (app_sales_event_types() ya da 'email_' öneki), teknesiz, points 0/boş, category
--      'standard'/boş ve created_at = now() (varsayılan) → 42501 crm_guard_activity_events_insert.
--      Kaynak: frontend'in bütün activity_events INSERT'leri (activityLog.ts, warmup.ts, abTest.ts) böyle.
--      Böylece partner kendine puan/rozet (first_booking, points_*, streak_*) uyduramaz (0019 INSERT
--      policy'si event_type/points/category/created_at'e bakmıyordu).
--   2c [SEC-1] Lead aktarımı birleştirmeye bağlı (AFTER UPDATE FOR EACH STATEMENT, crm_rest + SA değil):
--      bir ifadede olayı taşınan her kaynak lead'in (a) target_type='lead' olaylarının HEPSİ taşınmış ve
--      (b) hepsi TEK hedefe gitmiş olmalı → yoksa 42501 crm_guard_activity_events_transfer. leads.ts
--      mergeLeads tam olarak bunu yapar (eq target_type lead + in target_id ikinciller → birincil).
--      Tek tek olay (ör. lead_unsubscribed) seçip başka lead'e saklamak reddedilir. Her taşıma
--      activity_event_transfers'a yazılır (olay, eski/yeni hedef, kim, rol, zaman; crm_rest'e grant yok).
--   2d [REG-1] Yinelenen görevin sıradaki tekrarı başkası adına: crm_activity_events_ins_recur (INSERT,
--      permissive). Partner, başkasının (ör. SA) yinelenen takibini tamamlayınca frontend yeni tekrarı
--      user_id = asıl sahip ile INSERT eder (activityLog.ts buildCompletionPayloads); 0019 policy'si
--      user_id = ben istediği için reddediliyordu. Yalnız buildCompletionPayloads'ın ürettiği satır
--      geçer: manual_call/meeting/note, lead/deal hedefli, teknesiz, metadata tam olarak
--      {manual:true, due_at, recurrence:{interval_days 1..365}, [note]}; aynı sahip + tip + hedef +
--      aralık + not ile TAMAMLANMIŞ bir önceki tekrar var; due_at = önceki due_at + k × aralık (k ≥ 1,
--      milisaniye) ve şimdiye yakın; aynı due_at'li kopya yok.
--   3  Guard sürümü 3 (app_guard_version() = 3). API: REQUIRED_GUARD_VERSION = 2 DEĞİŞMEZ
--      (belge deposu hazırlığı ve 9 guard'lı tablo etkilenmez); activity_events tablo başına
--      en az 3 ister (rls.ts GUARD_MIN_VERSION) → 0023 yoksa activity_events enforce'ta shadow'a düşer.
--
-- NE ZAMAN DEVREYE GİRER (constantine_user = BYPASSRLS; canlı API RLS_MODE=off|shadow):
--   * Policy yalnız crm_rest'e (REST enforce ya da shadow savepoint'i). Tetik constantine_user
--     altında (API off, cron, worker, ham sql) ilk satırda döner; satıra dokunmaz.
--   * Veri değişmez: INSERT/UPDATE/DELETE yok. Yeni sütun yok. Yeni tablo: activity_event_transfers
--     (boş başlar; yalnız crm_rest altındaki partner aktarımında dolar; down onu düşürür).
--
-- UYGULAMA (tek transaction; iki kez çalıştırılabilir; lock_timeout 3 sn → kilit alınamazsa durur):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0023_activity_events_sales_update.sql
-- Geri alma: 0023_activity_events_sales_update.down.sql (0020 down'dan ÖNCE). api-vayo'nun DB'sine
-- (vayo) UYGULANMAZ.

begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
set local role constantine_user;

-- §0 Ön koşul: 0019 + 0020 uygulanmış olmalı (guard 2) ya da bu dosya zaten uygulanmış (guard 3).
do $$
begin
  if to_regprocedure('public.app_guard_version()') is null
     or to_regrole('crm_rest') is null
     or to_regprocedure('public.app_staff_user_ids()') is null          -- 0020 nesnesi
     or to_regprocedure('public.app_sales_event_types()') is null
     or to_regprocedure('public.app_changed_columns(jsonb, jsonb, text[])') is null
     or public.app_guard_version() not in (2, 3) then
    raise exception '0023: önkoşul yok (0019 + 0020, app_guard_version 2 bekleniyordu)';
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- §1 Yardımcılar: ISO-8601 zaman damgası dizesi mi? (saf; cast hatası fırlatmaz) + tamamlama dışı metadata
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.app_is_iso_timestamp(p text) returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select coalesce(p ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}(:?\d{2})?)$', false)
$$;
revoke all on function public.app_is_iso_timestamp(text) from public;
grant execute on function public.app_is_iso_timestamp(text) to crm_rest;

-- metadata'nın completed_at dışındaki hali (nesne değilse kendisi; null → boş nesne). Saf.
create or replace function public.app_metadata_sans_completion(p jsonb) returns jsonb
language sql immutable set search_path = public, pg_temp as $$
  select case when p is null then '{}'::jsonb
              when jsonb_typeof(p) = 'object' then p - 'completed_at'
              else p end
$$;
revoke all on function public.app_metadata_sans_completion(jsonb) from public;
grant execute on function public.app_metadata_sans_completion(jsonb) to crm_rest;

-- [REG-1] Yinelenen görevin sıradaki tekrarı mı? (frontend activityLog.ts buildCompletionPayloads +
-- activityFormatting.ts computeNextOccurrenceDueAt ile birebir). crm_rest altında çalışır (INVOKER):
-- önceki tekrar SELECT policy'siyle görünür olmalı (partner satış olaylarını görür).
create or replace function public.app_activity_is_recurrence_next(
  p_user uuid, p_event_type text, p_target_type text, p_target_id uuid, p_metadata jsonb
) returns boolean
language plpgsql stable security invoker set search_path = public, pg_temp as $$
declare
  v_int numeric;
  v_step_ms numeric;
  v_due timestamptz;
  v_pdue timestamptz;
  v_ptxt text;
  v_diff numeric;
begin
  if p_user is null or p_target_id is null
     or p_event_type is null or p_event_type not in ('manual_call', 'manual_meeting', 'manual_note')
     or p_target_type is null or p_target_type not in ('lead', 'deal')
     or jsonb_typeof(p_metadata) is distinct from 'object'
     or exists (select 1 from jsonb_object_keys(p_metadata) k where k not in ('manual', 'due_at', 'recurrence', 'note'))
     or (p_metadata -> 'manual') is distinct from 'true'::jsonb
     or jsonb_typeof(p_metadata -> 'due_at') is distinct from 'string'
     or not public.app_is_iso_timestamp(p_metadata ->> 'due_at')
     or jsonb_typeof(p_metadata -> 'recurrence') is distinct from 'object'
     or (select count(*) from jsonb_object_keys(p_metadata -> 'recurrence')) <> 1
     or jsonb_typeof(p_metadata -> 'recurrence' -> 'interval_days') is distinct from 'number'
     or (p_metadata ? 'note' and (jsonb_typeof(p_metadata -> 'note') is distinct from 'string' or p_metadata ->> 'note' = '')) then
    return false;
  end if;
  v_int := (p_metadata -> 'recurrence' ->> 'interval_days')::numeric;
  if v_int <> trunc(v_int) or v_int < 1 or v_int > 365 then return false; end if;
  v_step_ms := v_int * 86400000;
  begin
    v_due := (p_metadata ->> 'due_at')::timestamptz;
  exception when others then
    return false;
  end;
  -- frontend: ilk (önceki due_at + k × aralık) > istemci saati; 1 gün saat kayması payı
  if v_due <= now() - interval '1 day' or v_due > now() + make_interval(days => v_int::int + 1) then
    return false;
  end if;
  -- aynı tekrar zaten açılmış (iki sekme / yeniden deneme) → kopya yok
  if exists (select 1 from public.activity_events d
              where d.user_id = p_user and d.event_type = p_event_type
                and d.target_type = p_target_type and d.target_id = p_target_id
                and jsonb_typeof(d.metadata) = 'object' and d.metadata ->> 'due_at' = p_metadata ->> 'due_at') then
    return false;
  end if;
  for v_ptxt in
    select p.metadata ->> 'due_at'
      from public.activity_events p
     where p.user_id = p_user and p.event_type = p_event_type
       and p.target_type = p_target_type and p.target_id = p_target_id
       and p.boat_id is null
       and jsonb_typeof(p.metadata) = 'object'
       and (p.metadata -> 'recurrence' -> 'interval_days') = (p_metadata -> 'recurrence' -> 'interval_days')
       and jsonb_typeof(p.metadata -> 'completed_at') = 'string'
       and public.app_is_iso_timestamp(p.metadata ->> 'completed_at')
       and jsonb_typeof(p.metadata -> 'due_at') = 'string'
       and public.app_is_iso_timestamp(p.metadata ->> 'due_at')
       and case when p_metadata ? 'note' then (p.metadata -> 'note') = (p_metadata -> 'note')
                else not coalesce(jsonb_typeof(p.metadata -> 'note') = 'string' and p.metadata ->> 'note' <> '', false) end
  loop
    begin
      v_pdue := v_ptxt::timestamptz;
    exception when others then
      continue;
    end;
    v_diff := extract(epoch from (v_due - v_pdue)) * 1000;
    if v_diff > 0 and mod(v_diff, v_step_ms) = 0 then return true; end if;
  end loop;
  return false;
end $$;
revoke all on function public.app_activity_is_recurrence_next(uuid, text, text, uuid, jsonb) from public;
grant execute on function public.app_activity_is_recurrence_next(uuid, text, text, uuid, jsonb) to crm_rest;

-- [SEC-1] Partner lead aktarımlarının denetim kaydı. crm_rest'e grant YOK (fail-closed; deleted_records
-- gibi). Yalnız aşağıdaki SECURITY DEFINER yazıcı doldurur. Okuma: SA psql'den.
create table if not exists public.activity_event_transfers (
  id          bigserial primary key,
  event_id    uuid        not null,
  from_target uuid,
  to_target   uuid        not null,
  moved_by    uuid,
  moved_role  text,
  moved_at    timestamptz not null default now()
);
create index if not exists activity_event_transfers_from_idx on public.activity_event_transfers (from_target);
alter table public.activity_event_transfers enable row level security;
revoke all on table public.activity_event_transfers from public;
revoke all on sequence public.activity_event_transfers_id_seq from public;

-- Yazıcı: yalnız gerçekten taşınmış satırı yazar (olay şu an iddia edilen hedefte; kaynak ≠ hedef).
create or replace function public.app_log_activity_transfers(p_moves jsonb) returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.activity_event_transfers (event_id, from_target, to_target, moved_by, moved_role)
  select e.id, (m ->> 'from')::uuid, e.target_id,
         public.app_active_uid(), nullif(current_setting('request.jwt.claim.role', true), '')
    from jsonb_array_elements(case when jsonb_typeof(p_moves) = 'array' then p_moves else '[]'::jsonb end) m
    join public.activity_events e on e.id = (m ->> 'id')::uuid and e.target_id = (m ->> 'to')::uuid
   where (m ->> 'from') is distinct from (m ->> 'to')
$$;
revoke all on function public.app_log_activity_transfers(jsonb) from public;
grant execute on function public.app_log_activity_transfers(jsonb) to crm_rest;

-- ─────────────────────────────────────────────────────────────────────────────
-- §2 UPDATE policy'si
-- ─────────────────────────────────────────────────────────────────────────────
drop policy if exists crm_activity_events_upd on public.activity_events;
create policy crm_activity_events_upd on public.activity_events for update to crm_rest
  using (
    (select public.app_is_admin())
    or ((select public.app_is_sales())
        and (target_type in ('lead', 'deal', 'campaign')
             or (boat_id is null
                 and (event_type = any ((select public.app_sales_event_types())::text[])
                      or left(event_type, 6) = 'email_')))))
  with check (
    (select public.app_is_admin())
    or ((select public.app_is_sales())
        and (target_type in ('lead', 'deal', 'campaign')
             or (boat_id is null
                 and (event_type = any ((select public.app_sales_event_types())::text[])
                      or left(event_type, 6) = 'email_')))));

-- [REG-1] Yinelenen görevin sıradaki tekrarı (başkası adına da). 0019 crm_activity_events_ins'e dokunulmaz;
-- permissive policy'ler OR'lanır. Sütun kuralları (tip, puan, kategori, created_at, tekne) §3 INSERT guard'ında.
drop policy if exists crm_activity_events_ins_recur on public.activity_events;
create policy crm_activity_events_ins_recur on public.activity_events for insert to crm_rest
  with check (
    (select public.app_is_sales())
    and boat_id is null
    and public.app_activity_is_recurrence_next(user_id, event_type, target_type, target_id, metadata));

-- ─────────────────────────────────────────────────────────────────────────────
-- §3 Sütun guard'ı
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.crm_guard_activity_events() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  bad text[];
begin
  if current_user <> 'crm_rest' then return new; end if;
  if public.app_is_admin() then return new; end if;

  if tg_op = 'INSERT' then
    -- [SEC-2] satış INSERT'i: tip satış listesinde, teknesiz, puansız, standart kategori, zaman = şimdi
    bad := array_remove(array[
      case when new.boat_id is not null then 'boat_id' end,
      case when not coalesce(new.event_type = any (public.app_sales_event_types()) or left(new.event_type, 6) = 'email_', false)
           then 'event_type' end,
      case when coalesce(new.points, 0) <> 0 then 'points' end,
      case when new.category is not null and new.category <> 'standard' then 'category' end,
      case when new.created_at is distinct from now() then 'created_at' end
    ], null);
    if cardinality(bad) > 0 then
      raise exception 'Yetki yok: aktivite yalnız satış olayı olarak, puansız ve şimdiki zamanla yazılabilir' using errcode = '42501',
        constraint = 'crm_guard_activity_events_insert', column = bad[1];
    end if;
    return new;
  end if;

  bad := public.app_changed_columns(to_jsonb(old), to_jsonb(new), array['metadata', 'target_id']);
  if cardinality(bad) > 0 then
    raise exception 'Yetki yok: aktivitede yalnız tamamlama ve lead aktarımı yapılabilir' using errcode = '42501',
      constraint = 'crm_guard_activity_events_columns', column = bad[1];
  end if;

  if new.target_id is distinct from old.target_id then
    if old.target_type is distinct from 'lead'
       or new.target_id is null
       or not exists (select 1 from public.leads l where l.id = new.target_id) then
      raise exception 'Yetki yok: aktivite yalnız var olan bir lead''e aktarılabilir' using errcode = '42501',
        constraint = 'crm_guard_activity_events_target', column = 'target_id';
    end if;
  end if;

  if new.metadata is distinct from old.metadata then
    -- nesne olmayan metadata (canlıda 2 eski email_sent satırı jsonb dize) '-' ile 22023 verirdi → olduğu gibi
    -- karşılaştırılır (nesneye çevirme de reddedilir, 42501).
    if public.app_metadata_sans_completion(new.metadata) is distinct from public.app_metadata_sans_completion(old.metadata)
       or jsonb_typeof(new.metadata -> 'completed_at') is distinct from 'string'
       or not public.app_is_iso_timestamp(new.metadata ->> 'completed_at') then
      raise exception 'Yetki yok: aktivitede yalnız tamamlanma zamanı yazılabilir' using errcode = '42501',
        constraint = 'crm_guard_activity_events_metadata', column = 'metadata';
    end if;
  end if;
  return new;
end $$;
revoke all on function public.crm_guard_activity_events() from public;

drop trigger if exists crm_guard_rls on public.activity_events;
create trigger crm_guard_rls before insert or update on public.activity_events
  for each row execute function public.crm_guard_activity_events();

-- [SEC-1] Aktarım birleştirmeye bağlı: ifade sonunda, taşınan her kaynak lead'in lead olaylarının hepsi
-- taşınmış ve tek hedefe gitmiş olmalı. Partner bütün target_type='lead' satırlarını görür (SELECT satış
-- dalı), yani sayım crm_rest altında da tamdır. Sonra denetim kaydı.
create or replace function public.crm_guard_activity_events_transfer() returns trigger
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_src uuid;
  v_moves jsonb;
begin
  if current_user <> 'crm_rest' then return null; end if;
  if public.app_is_admin() then return null; end if;

  select jsonb_agg(jsonb_build_object('id', n.id, 'from', o.target_id, 'to', n.target_id))
    into v_moves
    from crm_ae_old o join crm_ae_new n on n.id = o.id
   where n.target_id is distinct from o.target_id;
  if v_moves is null then return null; end if;

  select o.target_id into v_src
    from crm_ae_old o join crm_ae_new n on n.id = o.id
   where n.target_id is distinct from o.target_id
     and o.target_id is not null
     and (exists (select 1 from public.activity_events e where e.target_type = 'lead' and e.target_id = o.target_id)
          or exists (select 1 from crm_ae_old o2 join crm_ae_new n2 on n2.id = o2.id
                      where o2.target_id = o.target_id and n2.target_id is distinct from o2.target_id
                        and n2.target_id is distinct from n.target_id))
   limit 1;
  if v_src is not null then
    raise exception 'Yetki yok: lead olayları yalnız birleştirmede, hepsi birlikte tek lead''e aktarılabilir' using errcode = '42501',
      constraint = 'crm_guard_activity_events_transfer', column = 'target_id';
  end if;

  perform public.app_log_activity_transfers(v_moves);
  return null;
end $$;
revoke all on function public.crm_guard_activity_events_transfer() from public;

drop trigger if exists crm_guard_rls_transfer on public.activity_events;
create trigger crm_guard_rls_transfer after update on public.activity_events
  referencing old table as crm_ae_old new table as crm_ae_new
  for each statement execute function public.crm_guard_activity_events_transfer();

-- ─────────────────────────────────────────────────────────────────────────────
-- §4 Guard sürümü 3
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.app_guard_version() returns integer
language sql immutable set search_path = public, pg_temp as $$
  select 3
$$;
revoke all on function public.app_guard_version() from public;

commit;
