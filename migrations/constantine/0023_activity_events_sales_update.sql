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
--   3  Guard sürümü 3 (app_guard_version() = 3). API: REQUIRED_GUARD_VERSION = 2 DEĞİŞMEZ
--      (belge deposu hazırlığı ve 9 guard'lı tablo etkilenmez); activity_events tablo başına
--      en az 3 ister (rls.ts GUARD_MIN_VERSION) → 0023 yoksa activity_events enforce'ta shadow'a düşer.
--
-- NE ZAMAN DEVREYE GİRER (constantine_user = BYPASSRLS; canlı API RLS_MODE=off|shadow):
--   * Policy yalnız crm_rest'e (REST enforce ya da shadow savepoint'i). Tetik constantine_user
--     altında (API off, cron, worker, ham sql) ilk satırda döner; satıra dokunmaz.
--   * Veri değişmez: INSERT/UPDATE/DELETE yok. Yeni tablo/sütun yok.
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
create trigger crm_guard_rls before update on public.activity_events
  for each row execute function public.crm_guard_activity_events();

-- ─────────────────────────────────────────────────────────────────────────────
-- §4 Guard sürümü 3
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function public.app_guard_version() returns integer
language sql immutable set search_path = public, pg_temp as $$
  select 3
$$;
revoke all on function public.app_guard_version() from public;

commit;
