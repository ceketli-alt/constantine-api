-- 0028 — KVKK bakım komutu (Sürüm 10, 2 Ara 2026: 0025'ten ayrıldı; içerik Sürüm 9 ile aynı)
-- Dayanak: /root/crystall-erp-uyarlama/sahip/SPEC-OWNER.md Sürüm 10 §24 (KVKK kararları §19.3, §21, §22, §23).
--
-- AÇILIŞA DAHİL DEĞİL. Sahip katmanının açılışı 0024–0027'dir. Bu dosya yalnız ilk gerçek KVKK silme talebi gelince,
-- o günkü veriyle yeniden incelenip sahibin AYRI onayı alındıktan sonra uygulanır (CANLIYA-ALMA-SAHIP-v8 §6).
-- Önkoşul: 0025 (audit şeması, audit._guard_put, audit.change.pii_redacted_cols) ve 0016 (deleted_records arşivi).
-- 0026/0027 gerekmez (redakte değerin geri yazılmaması 0027'nin kendi kuralıdır; 0027 yoksa geri alma da yoktur).
--
-- NE YAPAR
--   1  (Sürüm 5, S5) KVKK bakım komutu: audit.kvkk_redact(tablo, id, uygula, arşiv, ref) — yalnız sunucuda postgres
--      (ops/kvkk-redact.sql). Kişisel alan listesi audit.kvkk_pii_cols(). Geçmişteki (audit.change) ve isteğe bağlı
--      silinen kayıt arşivindeki (deleted_records.row_data) değerler "[silindi]" olur, satırlar kalır;
--      audit.change.pii_redacted_cols işaretlenir (geri alma bu değerleri geri yazmaz, 0027). İşlem
--      audit.kvkk_redaction'a yazılır. Değişmezlik kuralı yalnız bu yol için delinir: forbid_mutation ve
--      trg_deleted_records_guard yalnız session_user = postgres + audit.kvkk_redacting = '1' + yalnız "[silindi]"
--      değiştirmesi (deleted_records'ta ayrıca current_user = crm_audit) iken geçirir.
--      Sürüm 6 (S5-1): bağlı kayıtlar geçmiş + arşiv + CANLI tablodan (yalnız id + bağ sütunu grant'leri) bulunur;
--      0025'ten önce oluşmuş bağlı kayıtların sonraki düzenlemeleri de kapsanır.
--      Sürüm 7 (S7-1): başkasının verisi silinmez. Bağlı kayıt başka köke taşındıysa yalnız hedef köke bağlı olduğu
--      dönemde YAZILMIŞ değerler silinir (her satırın bağ zaman çizelgesi geçmişten çıkarılır: audit._kvkk_tl /
--      _kvkk_attr / _kvkk_plan); dönemi belirlenemeyen değer silinmez, "belirsiz" sayılır. Arşiv kopyası aynı silmenin
--      D satırına göre. (S7-2) metadata.lead_id'li e-posta gönderim olayları kapsanır; canlı arama constantine_user'a ait,
--      yalnız id / sütun adı döndüren audit._kvkk_live_events / _kvkk_live ile (crm_audit'e metadata grant'i yok).
--      Sürüm 8: birleştirilmiş lead'in (lead_merged) döneminde yazılmış değer belirsiz sayılır + birlesen_kayitlar /
--      diger_kokler; canlı satır id'leri (canli_ids); rezervasyon kökünde acente talebinin yalnız guest_name / notes'u;
--      0025 öncesi yazılmış iç içe değer belirsiz; arşiv belirsizinin deleted_records id'leri.
--      (S7-3) kök ya da ona ait bağlı kayıt canlıda kişisel veriyle duruyorsa çıktı canli_kayit_var + uyari + WARNING.
--   2  Delikler (yalnız bu dosyayla gelir; 0028 down ikisini de kapatır):
--      audit.forbid_mutation: KVKK gövdesi (0025 gövdesi + audit.change için "[silindi]" deliği).
--      public.trg_deleted_records_guard: KVKK gövdesi (0016 gövdesi + crm_audit için "[silindi]" deliği).
--   3  Korunan nesneler (audit.guarded_object) aynı transaction'da audit._guard_put ile yazılır (added_by '0028').
--
-- UYGULAMA (postgres olarak, set role YOK):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0028_kvkk.sql
-- audit.change'e kısmi GIN indeksi (change_kvkk_links) kurulur: kurulurken izlenen tablolara yazmalar bekler (sessiz saatte).
-- Geri alma: 0028_kvkk.down.sql (audit.kvkk_redaction doluysa önce dışa aktarma ve -v kvkk_drop_ok=1).
-- İki kez çalıştırılabilir.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '120s';

do $$ begin
  if to_regprocedure('audit._guard_put(text,text,text,text)') is null or to_regprocedure('audit.forbid_mutation()') is null
     or not exists (select 1 from pg_attribute a where a.attrelid = to_regclass('audit.change')
                     and a.attname = 'pii_redacted_cols' and not a.attisdropped) then
    raise exception '0028: önkoşul yok (0025)';
  end if;
  if to_regclass('public.deleted_records') is null or to_regprocedure('public.trg_deleted_records_guard()') is null then
    raise exception '0028: önkoşul yok (0016 deleted_records)';
  end if;
end $$;

-- Sürüm 5 (S5): KVKK redaksiyonu kaydı (yalnız ekleme). Kişi yazılmaz: işlem her zaman sunucuda postgres'tir.
create table if not exists audit.kvkk_redaction (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null default 'server' check (actor = 'server'),
  table_name text not null,
  record_id uuid not null,
  ref text,                        -- talep numarası (yalnız [A-Za-z0-9._:/-], kişisel veri değil)
  archive_included boolean not null,
  change_rows int not null,        -- değeri değişen audit.change satırı
  change_values int not null,      -- "[silindi]" yapılan değer
  archive_rows int not null,       -- değeri değişen deleted_records satırı
  detail jsonb not null            -- {tables:{<tablo>:{keys, rows, values}}, archive:{rows, values}}
);
alter table audit.kvkk_redaction owner to crm_audit;
revoke all on audit.kvkk_redaction from public, constantine_user, crm_rest;

-- ─────────────────────────────────────────────────────────────────────────────
-- Değişmezlik deliği (yalnız KVKK)
-- ─────────────────────────────────────────────────────────────────────────────
-- Sürüm 5 (S5): b, a'dan yalnız bazı değerlerin "[silindi]" yapılmasıyla mı elde edilmiş (anahtar kümesi aynı).
create or replace function audit._only_redacted(a jsonb, b jsonb) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when a is null or b is null or jsonb_typeof(a) <> 'object' or jsonb_typeof(b) <> 'object' then a is not distinct from b
    else (select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(a) k)
           = (select coalesce(array_agg(k order by k), '{}') from jsonb_object_keys(b) k)
     and not exists (select 1 from jsonb_each(b) e where e.value is distinct from (a -> e.key) and e.value <> '"[silindi]"'::jsonb)
  end
$$;

-- 0025 gövdesi + KVKK deliği. 0028 down 0025 gövdesini aynen geri yazar.
create or replace function audit.forbid_mutation() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_table_name in ('tracked_table', 'guarded_object') and session_user = 'postgres' then
    if tg_level = 'ROW' then return coalesce(new, old); end if;
    return null;
  end if;
  -- Sürüm 5 (S5): KVKK redaksiyonu — tek delik. Yalnız postgres oturumu (audit.kvkk_redact; UPDATE yetkisi zaten yalnız
  -- crm_audit ve süper kullanıcıda), yalnız audit.change UPDATE'i, yalnız değerlerin "[silindi]" yapılması ve
  -- pii_redacted_cols'un büyümesi; diğer her sütun aynı kalmalı.
  if tg_table_name = 'change' and tg_op = 'UPDATE' and tg_level = 'ROW' then
    if session_user = 'postgres' and coalesce(current_setting('audit.kvkk_redacting', true), '') = '1' then
      if (to_jsonb(new) - array['old_values', 'new_values', 'pii_redacted_cols'])
           = (to_jsonb(old) - array['old_values', 'new_values', 'pii_redacted_cols'])
         and audit._only_redacted(old.old_values, new.old_values)
         and audit._only_redacted(old.new_values, new.new_values)
         and old.pii_redacted_cols <@ new.pii_redacted_cols then
        return new;
      end if;
    end if;
  end if;
  raise exception 'Değişiklik geçmişi değiştirilemez (%).', tg_table_name
    using errcode = '42501', constraint = 'crm_guard_owner_audit';
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- KVKK bakım komutu (yalnız sunucuda postgres; ops/kvkk-redact.sql)
-- ─────────────────────────────────────────────────────────────────────────────

-- Kişisel alan listesi (tablo bazında, açık). Değiştirmek migration ister (fonksiyon guarded_object'te sabit).
-- Bilerek DIŞARIDA: unsubscribes.identifier (abonelikten çıkma kaydı gönderimi engellemek için tutulur; İYS/KVKK
-- yasal yükümlülük), tasks (personel işi; gerekirse ayrıca ele alınır), profiles (personel; KVKK talebi kapsamı
-- müşteri/aday), app_config anahtar adları (§5.5).
create or replace function audit.kvkk_pii_cols()
returns table(table_schema text, table_name text, cols text[], note text)
language sql immutable set search_path = pg_catalog, pg_temp as $$
  values
    ('public', 'leads', array['company_name', 'legal_name', 'tax_no', 'website', 'instagram_handle', 'primary_contact_name',
       'primary_contact_role', 'primary_contact_phone', 'primary_contact_email', 'address', 'notes', 'custom_fields',
       'source_meta', 'opted_out_reason'], 'aday / müşteri: ad, unvan, vergi no, iletişim, adres, not, serbest alanlar'),
    ('public', 'deals', array['title', 'notes'], 'adayın fırsatı: başlık ve not'),
    ('public', 'email_threads', array['subject'], 'adayın yazışması: konu'),
    ('public', 'email_messages', array['from_email', 'from_name', 'to_email', 'cc_emails', 'subject', 'body_html', 'body_text',
       'raw_payload', 'in_reply_to', 'message_id_header', 'bounce_reason'], 'adayın e-postaları: adresler, ad, konu, gövde, ham yük'),
    ('public', 'campaign_targets', array['subject_override', 'body_text_override', 'error'], 'kampanya hedefi: kişiye özel metin'),
    ('public', 'bookings', array['guest_name', 'contact', 'notes', 'rejection_reason', 'collection_skip_note'], 'rezervasyon: misafir adı, iletişim, notlar'),
    ('public', 'booking_extras', array['note'], 'rezervasyon ekstrası: not'),
    ('public', 'agency_requests', array['guest_name', 'contact_name', 'contact_info', 'notes'],
       'acente talebi: misafir adı, not, acente personeli ve iletişimi (rezervasyon kökünde yalnız guest_name ve notes: Sürüm 8)'),
    ('public', 'boat_owners', array['name', 'phone', 'email', 'notes'], 'tekne sahibi: ad ve iletişim'),
    ('public', 'activity_events', array['metadata'], 'kaydın olayları: metadata (misafir adı, açıklama)')
$$;

-- v'deki p_cols anahtarlarından değeri boş olmayanlar (NULL, "", {}, [] ve zaten "[silindi]" sayılmaz).
create or replace function audit._kvkk_hits(v jsonb, p_cols text[]) returns text[]
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when v is null or jsonb_typeof(v) <> 'object' then '{}'::text[] else
    coalesce((select array_agg(k order by k) from unnest(p_cols) k
               where v ? k and not ((v -> k) = any(array['null', '""', '{}', '[]', '"[silindi]"']::jsonb[]))), '{}') end
$$;

create or replace function audit._kvkk_scrub(v jsonb, p_cols text[]) returns jsonb
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when v is null or jsonb_typeof(v) <> 'object' then v else
    v || coalesce((select jsonb_object_agg(k, '[silindi]'::text) from unnest(audit._kvkk_hits(v, p_cols)) k), '{}') end
$$;

-- Sürüm 9 (S9-8): bir geçmiş satırının bağ değerleri ("sütun=değer"), KVKK aramalarının indeksi için. Bağ sütunları
-- (lead_id, thread_id, booking_id, converted_booking_id, target_id), olayın metadata.lead_id'si ve lead_merged olayının
-- into / from'u. Yalnız kısa değerler (uuid; uzun metin indeks satırını taşırmasın: denetim yazması hiç düşmesin).
create or replace function audit._kvkk_links(p_table text, o jsonb, n jsonb) returns text[]
language sql immutable parallel safe set search_path = pg_catalog, pg_temp as $$
  select coalesce(array_agg(distinct x order by x), '{}') from (
    select c || '=' || (v ->> c) as x
      from unnest(array[o, n]) v cross join unnest(array['lead_id', 'thread_id', 'booking_id', 'converted_booking_id', 'target_id']) c
     where length(v ->> c) between 1 and 64
    union all
    select 'meta.lead_id=' || (v -> 'metadata' ->> 'lead_id') from unnest(array[o, n]) v
     where p_table = 'activity_events' and length(v -> 'metadata' ->> 'lead_id') between 1 and 64
    union all
    select 'merged.into=' || z.y from unnest(array[o, n]) v cross join lateral (values (v -> 'metadata' ->> 'into'), (v ->> 'target_id')) z(y)
     where p_table = 'activity_events' and v ->> 'event_type' = 'lead_merged' and length(z.y) between 1 and 64
    union all
    select 'merged.from=' || (v -> 'metadata' ->> 'from') from unnest(array[o, n]) v
     where p_table = 'activity_events' and v ->> 'event_type' = 'lead_merged' and length(v -> 'metadata' ->> 'from') between 1 and 64) s
$$;
-- Sürüm 9 (S9-8): KVKK bağ aramaları tablo boyu taranmasın (yalnız bağlı kayıt tabloları; kısmi GIN).
create index if not exists change_kvkk_links on audit.change using gin (audit._kvkk_links(table_name, old_values, new_values))
  where table_schema = 'public'
    and table_name in ('deals', 'email_threads', 'email_messages', 'campaign_targets', 'booking_extras', 'agency_requests', 'activity_events');

-- Sürüm 9 (S9-6): silinen kayıt arşivine (public.deleted_records, constantine_user'a ait) crm_audit olarak yazmadan önce
-- tabloda constantine_user'ın eklemiş olabileceği ve o yazmada çağıranın (crm_audit) yetkisiyle çalışacak kod aranır:
-- beklenenler dışında tetikleyici (iki bekçi: deleted_records_guard korunan gövdeyle; insert bekçisi yalnız INSERT'te),
-- kural, policy, kısıt / indeks / varsayılan / sütun tipinin kullanıcı fonksiyonu, operatörü, tipi. Boş dizi = temiz.
create or replace function audit._kvkk_arsiv_sorun() returns text[]
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(array_agg(x order by x), '{}') from (
    select 'trigger:' || tg.tgname::text as x from pg_trigger tg
     where tg.tgrelid = 'public.deleted_records'::regclass and not tg.tgisinternal
       and not (tg.tgname = 'deleted_records_guard' and tg.tgfoid = 'public.trg_deleted_records_guard()'::regprocedure and tg.tgqual is null)
       and not (tg.tgname = 'deleted_records_insert_guard' and (tg.tgtype::int & (8 | 16 | 32)) = 0)
    union all
    select 'guard:' || g.name from audit.guarded_object g
     where (g.kind = 'function' and g.name = 'public.trg_deleted_records_guard()'
            and audit._fp(to_regprocedure(g.name)) is distinct from g.fingerprint)
        or (g.kind = 'trigger' and g.name = 'deleted_records.deleted_records_guard'
            and not exists (select 1 from pg_trigger t where t.tgrelid = 'public.deleted_records'::regclass
                               and t.tgname = 'deleted_records_guard' and audit._tfp(t.oid) = g.fingerprint))
    union all
    select 'rule:' || r.rulename::text from pg_rewrite r where r.ev_class = 'public.deleted_records'::regclass
    union all
    select 'policy:' || p.polname::text from pg_policy p where p.polrelid = 'public.deleted_records'::regclass
    union all
    select 'dep:' || pg_describe_object(d.classid, d.objid, d.objsubid) from pg_depend d
     where d.refclassid in ('pg_proc'::regclass, 'pg_operator'::regclass, 'pg_type'::regclass, 'pg_opclass'::regclass,
                            'pg_opfamily'::regclass, 'pg_collation'::regclass)
       and ((d.classid = 'pg_class'::regclass and (d.objid = 'public.deleted_records'::regclass
               or d.objid in (select i.indexrelid from pg_index i where i.indrelid = 'public.deleted_records'::regclass)))
         or (d.classid = 'pg_constraint'::regclass and d.objid in (select c.oid from pg_constraint c where c.conrelid = 'public.deleted_records'::regclass))
         or (d.classid = 'pg_attrdef'::regclass and d.objid in (select a.oid from pg_attrdef a where a.adrelid = 'public.deleted_records'::regclass))
         or (d.classid = 'pg_policy'::regclass and d.objid in (select p.oid from pg_policy p where p.polrelid = 'public.deleted_records'::regclass)))
  ) s
$$;

-- Sürüm 7 (S7-2, S7-3): canlı tablo yardımcıları. constantine_user'a ait (tablo sahibi; crm_audit kişisel sütunları
-- okuyamaz), EXECUTE yalnız crm_audit. Değer DÖNDÜRMEZ: yalnız id ve dolu kişisel sütunların ADLARI. Gövde
-- guarded_object'te sabit (constantine_user değiştirirse DDL bekçisi geri alır).
-- Kaydın canlıdaki dolu kişisel sütunları: {id, cols}. Satır yoksa satır dönmez; dolu sütun yoksa cols = {}.
create or replace function audit._kvkk_live(p_table text, p_ids uuid[], p_cols text[])
returns table(id uuid, cols text[])
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_table is null or not (p_table = any(array['leads', 'deals', 'email_threads', 'email_messages', 'campaign_targets',
       'bookings', 'booking_extras', 'agency_requests', 'boat_owners', 'activity_events'])) then
    raise exception 'KVKK: desteklenmeyen tablo: %', p_table;
  end if;
  return query execute format(
    'select t.id, coalesce((select array_agg(c order by c) from unnest($2) c
                             where j.v ? c and not ((j.v -> c) = any(array[''null'', ''""'', ''{}'', ''[]'', ''"[silindi]"'']::jsonb[]))),
                           ''{}''::text[])
       from public.%I t cross join lateral (select to_jsonb(t) as v) j
      where t.id = any($1)', p_table) using p_ids, p_cols;
end $$;

-- E-posta gönderim olayları (email_sent / email_send_failed; target_id yok): metadata.lead_id = lead olan canlı olayların id'leri.
create or replace function audit._kvkk_live_events(p_lead uuid) returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select e.id from public.activity_events e where e.metadata ->> 'lead_id' = p_lead::text
$$;

-- Sürüm 8 (S8-1): lead'e birleştirilmiş lead'ler (FE mergeLeads'in lead_merged olayı: target_id = birincil,
-- metadata {from, into}). Yalnız "from" id'lerini döndürür (değer yok).
create or replace function audit._kvkk_live_merged(p_lead uuid) returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct (e.metadata ->> 'from')::uuid from public.activity_events e
   where e.event_type = 'lead_merged' and (e.target_id = p_lead or e.metadata ->> 'into' = p_lead::text)
     and e.metadata ->> 'from' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;

-- Sürüm 9 (S9-1, S9-2): lead'e son birleştirmenin anı (lead_merged olaylarının en geç created_at'i; zaman damgası).
create or replace function audit._kvkk_live_merged_at(p_lead uuid) returns timestamptz
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select max(e.created_at) from public.activity_events e
   where e.event_type = 'lead_merged' and (e.target_id = p_lead or e.metadata ->> 'into' = p_lead::text)
$$;

-- Sürüm 9 (S9-5): lead'in BİRLEŞTİĞİ lead'ler (lead_merged olayında metadata.from = lead → into / target_id). Yalnız id.
create or replace function audit._kvkk_live_merged_into(p_lead uuid) returns setof uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct s.x::uuid from (
    select coalesce(e.metadata ->> 'into', e.target_id::text) as x from public.activity_events e
     where e.event_type = 'lead_merged' and e.metadata ->> 'from' = p_lead::text) s
   where s.x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;

-- Kaydın ve bağlı kayıtlarının ADAY anahtarları: {<tablo>: [row_key, ...]}. Aday = geçmişte, silinen kayıt arşivinde ya
-- da CANLI tabloda (yalnız id + bağ sütunu; sütun grant'leri aşağıda) hedef köke HİÇ bağlanmış kayıt. Aday olmak redakte
-- edilmek demek değildir: hangi değerin kime ait olduğuna audit._kvkk_plan karar verir (Sürüm 7, S7-1).
-- Sürüm 7 (S7-2): e-posta gönderim olayları (target_id yok, metadata.lead_id) da aday.
-- Sürüm 9 (S9-8): geçmiş aramaları bağ indeksiyle (audit._kvkk_links; change_kvkk_links).
create or replace function audit._kvkk_targets(p_table text, p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  k text := p_id::text;
  v_deals text[]; v_threads text[]; v_msgs text[]; v_ct text[]; v_ex text[]; v_ar text[]; v_ev text[]; v_par text[];
  v_meta text[] := '{}';
  v_res jsonb;
begin
  v_res := jsonb_build_object(p_table, jsonb_build_array(k));
  if p_table = 'leads' then
    select coalesce(array_agg(distinct x), '{}') into v_deals from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'deals' and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['lead_id=' || k]
      union select d.id::text from public.deals d where d.lead_id = p_id) s;
    select coalesce(array_agg(distinct x), '{}') into v_threads from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'email_threads' and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['lead_id=' || k]
      union select t.id::text from public.email_threads t where t.lead_id = p_id) s;
    select coalesce(array_agg(distinct x), '{}') into v_msgs from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'email_messages'
         and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array(select 'thread_id=' || t from unnest(v_threads) t)
      union select m.id::text from public.email_messages m where m.thread_id::text = any(v_threads)) s;
    select coalesce(array_agg(distinct x), '{}') into v_ct from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'campaign_targets' and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['lead_id=' || k]
      union select t.id::text from public.campaign_targets t where t.lead_id = p_id) s;
    v_res := v_res || jsonb_build_object('deals', to_jsonb(v_deals), 'email_threads', to_jsonb(v_threads),
                                         'email_messages', to_jsonb(v_msgs), 'campaign_targets', to_jsonb(v_ct));
    v_par := array[k] || v_deals;
    v_meta := array(select x::text from audit._kvkk_live_events(p_id) x);
  elsif p_table = 'bookings' then
    select coalesce(array_agg(distinct x), '{}') into v_ex from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'booking_extras' and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['booking_id=' || k]
      union select d.record_id::text from public.deleted_records d
       where d.table_name = 'booking_extras' and d.row_data ->> 'booking_id' = k and d.record_id is not null
      union select e.id::text from public.booking_extras e where e.booking_id = p_id) s;
    select coalesce(array_agg(distinct x), '{}') into v_ar from (
      select c.row_key as x from audit.change c
       where c.table_schema = 'public' and c.table_name = 'agency_requests'
         and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['converted_booking_id=' || k]
      union select a.id::text from public.agency_requests a where a.converted_booking_id = p_id) s;
    v_res := v_res || jsonb_build_object('booking_extras', to_jsonb(v_ex), 'agency_requests', to_jsonb(v_ar));
    v_par := array[k] || v_ex;
  else
    v_par := array[k];
  end if;
  select coalesce(array_agg(distinct x), '{}') into v_ev from (
    select c.row_key as x from audit.change c
     where c.table_schema = 'public' and c.table_name = 'activity_events'
       and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && (array(select 'target_id=' || t from unnest(v_par) t)
                   || case when p_table = 'leads' then array['meta.lead_id=' || k] else '{}'::text[] end)
    union select e.id::text from public.activity_events e where e.target_id::text = any(v_par)
    union select unnest(v_meta)) s;
  return v_res || jsonb_build_object('activity_events', to_jsonb(v_ev));
end $$;

-- Sürüm 7 (S7-1): bağ zaman çizelgesi. Kaydın (p_table, p_key) geçmiş satırları sırayla yürünür; bağ sütununun (p_link)
-- değeri her DÖNEM için bulunur. Dönem j = j. değişiklikten sonraki durum (0 = ilk kayıtlı değişiklikten önce).
-- Gözlemler: I (sonrası), D (öncesi), bağ sütununu değiştiren U (öncesi + sonrası), canlı satır (son dönem; p_live->'l').
-- Gözlemsiz dönem en yakın gözlemden taşınır (bağı değiştiren her yazma U satırı bırakır); iki yandaki gözlemler
-- farklıysa (ör. izlenmeyen yazma) dönem "?" (belirsiz). "-" = satır yok. obs = gözlenen boş olmayan bağ değerleri.
-- cat = kaydın created_at'i (epoch; eklemesi izlenmeyen olaylarda yazılış zamanı). i0 = ilk kayıtlı değişiklik I mi
-- (Sürüm 8: değilse dönem 0 sağdaki gözlemden taşınmıştır; 0025 öncesine uzatılamaz, bkz. _kvkk_at).
create or replace function audit._kvkk_tl(p_table text, p_key text, p_link text, p_live jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  r record;
  v_ids bigint[] := '{}';
  v_ts numeric[] := '{}';
  v_bef jsonb[] := '{}';
  v_aft jsonb[] := '{}';
  v_left jsonb[];
  v_right jsonb[];
  v_seg jsonb := '[]';
  v_obs text[];
  v_ll jsonb := case when p_live is not null then coalesce(p_live -> 'l', 'null'::jsonb) end;
  v_cat text;
  v_i0 boolean;
  v jsonb;
  n int;
  j int;
begin
  for r in select c.id, c.op, c.old_values as o, c.new_values as nw, c.tx_time from audit.change c
            where c.table_schema = 'public' and c.table_name = p_table and c.row_key = p_key order by c.id loop
    v_ids := array_append(v_ids, r.id);
    v_ts := array_append(v_ts, extract(epoch from r.tx_time));
    v_i0 := coalesce(v_i0, r.op = 'I');
    if r.op = 'I' then
      v_bef := array_append(v_bef, '"-"'::jsonb);
      v_aft := array_append(v_aft, coalesce(r.nw -> p_link, 'null'::jsonb));
    elsif r.op = 'D' then
      v_bef := array_append(v_bef, coalesce(r.o -> p_link, 'null'::jsonb));
      v_aft := array_append(v_aft, '"-"'::jsonb);
    elsif coalesce(r.nw ? p_link, false) then
      v_bef := array_append(v_bef, coalesce(r.o -> p_link, 'null'::jsonb));
      v_aft := array_append(v_aft, r.nw -> p_link);
    else
      v_bef := array_append(v_bef, null::jsonb);
      v_aft := array_append(v_aft, null::jsonb);
    end if;
    v_cat := coalesce(v_cat, r.o ->> 'created_at', r.nw ->> 'created_at');
  end loop;
  n := cardinality(v_ids);
  -- dönem j'nin sol ve sağ gözlemi; dizin j + 1
  v_left := array_fill(null::jsonb, array[n + 1]);
  v_right := array_fill(null::jsonb, array[n + 1]);
  for j in 1 .. n loop
    v_left[j + 1] := coalesce(v_aft[j], v_left[j]);
  end loop;
  v_right[n + 1] := v_ll;
  for j in reverse n - 1 .. 0 loop
    v_right[j + 1] := coalesce(v_bef[j + 1], v_right[j + 2]);
  end loop;
  for j in 0 .. n loop
    v := case
      when v_left[j + 1] is null and v_right[j + 1] is null then '"?"'::jsonb
      when v_left[j + 1] is null then v_right[j + 1]
      when v_right[j + 1] is null then v_left[j + 1]
      when v_left[j + 1] = v_right[j + 1] then v_left[j + 1]
      else '"?"'::jsonb end;
    v_seg := v_seg || jsonb_build_array(v);
  end loop;
  select coalesce(array_agg(distinct x #>> '{}'), '{}') into v_obs
    from unnest(v_bef || v_aft || array[v_ll]) x
   where x is not null and jsonb_typeof(x) = 'string' and x <> '"-"'::jsonb;
  v_cat := coalesce(p_live ->> 'created_at', v_cat);
  return jsonb_build_object('ids', to_jsonb(v_ids), 'ts', to_jsonb(v_ts), 'seg', v_seg, 'obs', to_jsonb(v_obs),
                            'cat', case when v_cat is not null then extract(epoch from v_cat::timestamptz) end,
                            'live', p_live is not null, 'll', v_ll, 'i0', coalesce(v_i0, false));
end $$;

-- Sürüm 7 (S7-1): zaman çizelgesinde bir ANDAKİ bağ. p_clock = audit.change.id (o değişiklik anı) ya da p_ts = epoch
-- (o değişiklikten önceki / sonraki ayrımı belirsizse — aynı işlem zamanı ya da sırasız zamanlar — "?").
-- Sürüm 8 (S8-4): p_ts dönem 0'a düşüyor, satırın I satırı yok (dönem 0 sağdaki gözlemden taşınmış) ve p_ts o tablonun
-- izlenmeye başladığı andan (a0: tablonun ilk kayıtlı değişikliği; _kvkk_plan ekler) önce ya da aynıysa "?": izleme
-- öncesindeki taşıma iz bırakmadı.
create or replace function audit._kvkk_at(p_tl jsonb, p_clock bigint, p_ts numeric) returns jsonb
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_lo int := 0;
  i int := 0;
  x numeric;
begin
  if p_clock is not null then
    return p_tl -> 'seg' -> (select count(*)::int from jsonb_array_elements_text(p_tl -> 'ids') e where e::bigint < p_clock);
  end if;
  if p_ts is null then return '"?"'::jsonb; end if;
  for x in select e::numeric from jsonb_array_elements_text(p_tl -> 'ts') with ordinality as a(e, o) order by a.o loop
    if x = p_ts then return '"?"'::jsonb; end if;
    if x < p_ts then
      if v_lo <> i then return '"?"'::jsonb; end if;   -- önceki bir değişiklik daha sonra: sıra belirsiz
      v_lo := v_lo + 1;
    end if;
    i := i + 1;
  end loop;
  if v_lo = 0 and not coalesce((p_tl ->> 'i0')::boolean, false)
     and (jsonb_typeof(p_tl -> 'a0') is distinct from 'number' or p_ts <= (p_tl ->> 'a0')::numeric) then
    return '"?"'::jsonb;
  end if;
  return p_tl -> 'seg' -> v_lo;
end $$;

-- Sürüm 7 (S7-1): bir DEĞERİN sahibi. p_w = değeri yazan değişikliğin sırası (1 tabanlı; 0 = yazılışı geçmişte yok:
-- 0025 öncesi ya da eklemesi izlenmeyen tablo). 'R' = hedef köke ait (redakte), 'K' = başkasının / ilgisiz (dokunma),
-- 'A' = belirsiz (dokunma, say). p_parents: iç içe bağda üst kayıtların zaman çizelgeleri {üst_id: tl} (olay → fırsat /
-- ekstra; e-posta → yazışma); NULL = doğrudan bağ. Kural: hep tek bir yere bağlı kalmış satırın her değeri oraya ait;
-- taşınmış satırda değer, YAZILDIĞI dönemin bağına ait; o dönem bilinmiyorsa belirsiz.
create or replace function audit._kvkk_attr(p_k text, p_tl jsonb, p_w int, p_parents jsonb) returns text
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
declare
  v_obs text[] := array(select jsonb_array_elements_text(coalesce(p_tl -> 'obs', '[]')));
  v_l jsonb;
  v text;
  v_ptl jsonb;
  v_pobs text[];
begin
  if not (p_k = any(v_obs) or (p_parents is not null and exists (
            select 1 from unnest(v_obs) o where p_parents ? o and coalesce(p_parents -> o -> 'obs', '[]') ? p_k))) then
    return 'K';
  end if;
  if cardinality(v_obs) = 1 then
    v := v_obs[1];
  elsif p_w = 0 then
    return 'A';
  else
    v_l := p_tl -> 'seg' -> p_w;
    if v_l is null or jsonb_typeof(v_l) <> 'string' or v_l in ('"?"'::jsonb, '"-"'::jsonb) then return 'A'; end if;
    v := v_l #>> '{}';
  end if;
  if v = p_k then return 'R'; end if;
  if p_parents is null or not (p_parents ? v) then return 'K'; end if;
  v_ptl := p_parents -> v;
  v_pobs := array(select jsonb_array_elements_text(coalesce(v_ptl -> 'obs', '[]')));
  if not (p_k = any(v_pobs)) then return 'K'; end if;
  if cardinality(v_pobs) = 1 then return 'R'; end if;
  v_l := audit._kvkk_at(v_ptl, case when p_w > 0 then (p_tl -> 'ids' ->> (p_w - 1))::bigint end,
                        case when p_w = 0 then (p_tl ->> 'cat')::numeric end);
  if v_l = to_jsonb(p_k) then return 'R'; end if;
  if jsonb_typeof(v_l) = 'string' and v_l not in ('"?"'::jsonb, '"-"'::jsonb) then return 'K'; end if;
  return 'A';
end $$;

-- Sürüm 7: KVKK planı (yazmaz). {keys: {tablo: [anahtar]}, dec: {change_id: {t, o: {sütun: R|A}, n: {...}}},
-- arch: {deleted_records.id: {t, c: {sütun: R|A}}}, canli: {tablo: satır}}.
--   Kökün kendi geçmişi: her kişisel değer R.
--   Bağlı kayıt: değer başına _kvkk_attr. Olay (leads): tarafın metadata.lead_id'si varsa karar onunla (kendini anlatan veri).
--   Arşiv kopyası: aynı silmenin D satırının (deleted_at = tx_time) eski taraf kararları; D satırı yoksa row_data bağı.
--   Canlı (S7-3): kök ya da hedef köke ait bağlı kayıt canlıda dolu kişisel sütunla duruyorsa sayılır.
-- Sürüm 8: + canli_ids {tablo: [id, … en çok 100]} (S8-2); merged = hedef lead'e birleştirilmiş lead'ler (lead_merged,
-- zincirleme) — onların döneminde yazılmış değer 'K' değil 'A' (S8-1); other = bağlı kayıtların zaman çizelgelerinde
-- görülen başka kök id'leri (en çok 100); rezervasyon kökünde acente talebinin yalnız guest_name / notes'u (S8-3:
-- contact_name / contact_info acentenin personeli ve iletişimi); üst tablo çizelgelerine a0 (izleme başlangıcı, S8-4).
-- Sürüm 9: mt = son birleştirmenin anı (epoch); birleşen lead varken bağlı kaydın yazılışı geçmişte olmayan (0025 öncesi ya
-- da yalnız silmesi izlenen tablo) ve birleşmeden önce (ya da anı bilinmeden) oluşmuş değeri 'R' değil 'A' (S9-1, S9-2:
-- taşıma izsiz olabilir); into = kökün BİRLEŞTİĞİ lead'ler (S9-5); conv = acente talebi kökünün dönüştüğü rezervasyonlar
-- (S9-4); agency = rezervasyon acente talebinden dönüşmüş → contact acentenin telefonu olabilir, 'A' (S9-3).
create or replace function audit._kvkk_plan(p_table text, p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  k text := p_id::text;
  v_keys jsonb := audit._kvkk_targets(p_table, p_id);
  v_link jsonb;
  v_parent jsonb;
  v_tls jsonb := '{}';
  v_t text;
  v_key text;
  v_cols text[];
  v_live jsonb;
  v_tl jsonb;
  v_par jsonb;
  r record;
  i int;
  v_wr jsonb;
  c text;
  d text;
  v_o jsonb;
  v_n jsonb;
  v_dec jsonb := '{}';
  v_dold jsonb := '{}';
  v_arch jsonb := '{}';
  v_canli jsonb := '{}';
  v_cid bigint;
  v_lv text;
  v_ids uuid[];
  v_n_live int;
  v_order text[];
  v_a0 numeric;
  v_merged text[] := '{}';
  v_front text[];
  v_new text[];
  v_other text[];
  v_live_ids uuid[];
  v_canli_ids jsonb := '{}';
  v_mt numeric;
  v_mt0 numeric;
  v_mt_on boolean := false;
  v_into text[] := '{}';
  v_conv text[] := '{}';
  v_agency boolean := false;
  v_pw int;
begin
  v_link := case p_table
    when 'leads' then '{"deals":"lead_id","email_threads":"lead_id","campaign_targets":"lead_id","email_messages":"thread_id","activity_events":"target_id"}'
    when 'bookings' then '{"booking_extras":"booking_id","agency_requests":"converted_booking_id","activity_events":"target_id"}'
    else '{"activity_events":"target_id"}' end::jsonb;
  v_parent := case p_table
    when 'leads' then '{"email_messages":"email_threads","activity_events":"deals"}'
    when 'bookings' then '{"activity_events":"booking_extras"}'
    else '{}' end::jsonb;

  -- birleştirilmiş lead'ler (S8-1): canlı lead_merged olayları (yalnız id döndüren yardımcı) + geçmişteki D satırları
  if p_table = 'leads' then
    v_front := array[k];
    loop
      v_new := array(
        select distinct x from (
          select m::text as x from unnest(v_front) f cross join lateral audit._kvkk_live_merged(f::uuid) m
          union
          select c.old_values -> 'metadata' ->> 'from' from audit.change c
           where c.table_schema = 'public' and c.table_name = 'activity_events' and c.op = 'D'
             and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array(select 'merged.into=' || f from unnest(v_front) f)
             and c.old_values ->> 'event_type' = 'lead_merged') s
         where x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and lower(x) <> k
           and not (lower(x) = any(v_merged)));
      -- Sürüm 9: birleştirmenin anı (canlı olay ya da olayın D satırındaki created_at); en geç olanı
      select max(t) into v_mt0 from (
        select extract(epoch from audit._kvkk_live_merged_at(f::uuid)) as t from unnest(v_front) f
        union all
        select extract(epoch from (c.old_values ->> 'created_at')::timestamptz) from audit.change c
         where c.table_schema = 'public' and c.table_name = 'activity_events' and c.op = 'D'
           and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array(select 'merged.into=' || f from unnest(v_front) f)
           and c.old_values ->> 'event_type' = 'lead_merged') s;
      if cardinality(v_new) > 0 then v_mt := greatest(v_mt, v_mt0); end if;
      exit when cardinality(v_new) = 0 or cardinality(v_merged) >= 100;
      v_new := array(select lower(x) from unnest(v_new) x);
      v_merged := v_merged || v_new;
      v_front := v_new;
    end loop;
    v_mt_on := cardinality(v_merged) > 0;
    -- Sürüm 9 (S9-5): kökün birleştiği lead'ler (metadata.from = kök), zincirleme
    v_front := array[k];
    loop
      v_new := array(
        select distinct lower(x) from (
          select m::text as x from unnest(v_front) f cross join lateral audit._kvkk_live_merged_into(f::uuid) m
          union
          select coalesce(c.old_values -> 'metadata' ->> 'into', c.old_values ->> 'target_id') from audit.change c
           where c.table_schema = 'public' and c.table_name = 'activity_events' and c.op = 'D'
             and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array(select 'merged.from=' || f from unnest(v_front) f)
             and c.old_values ->> 'event_type' = 'lead_merged') s
         where x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and lower(x) <> k and not (lower(x) = any(v_into)));
      exit when cardinality(v_new) = 0 or cardinality(v_into) >= 100;
      v_into := v_into || v_new;
      v_front := v_new;
    end loop;
  end if;

  -- Sürüm 9 (S9-4): acente talebi kökünün dönüştüğü rezervasyon(lar): geçmişten ve canlıdan (yalnız id)
  if p_table = 'agency_requests' then
    v_conv := array(
      select distinct x from (
        select c.new_values ->> 'converted_booking_id' as x from audit.change c
         where c.table_schema = 'public' and c.table_name = 'agency_requests' and c.row_key = k
        union
        select c.old_values ->> 'converted_booking_id' from audit.change c
         where c.table_schema = 'public' and c.table_name = 'agency_requests' and c.row_key = k
        union
        select a.converted_booking_id::text from public.agency_requests a where a.id = p_id) s
       where x is not null order by 1);
  end if;

  -- Sürüm 9 (S9-3): acente talebinden dönüşmüş rezervasyon (onay contact'a acentenin telefonunu yazar)
  if p_table = 'bookings' then
    v_agency := jsonb_array_length(coalesce(v_keys -> 'agency_requests', '[]')) > 0;
  end if;

  -- kök + bağlı tablolar (üst tablolar önce)
  v_order := array[p_table] || array(select x from unnest(array['deals', 'email_threads', 'campaign_targets', 'booking_extras',
               'agency_requests', 'email_messages', 'activity_events']) with ordinality u(x, o) where v_link ? x order by o);
  foreach v_t in array v_order loop
    select p.cols into v_cols from audit.kvkk_pii_cols() p where p.table_schema = 'public' and p.table_name = v_t;
    if p_table = 'bookings' and v_t = 'agency_requests' then v_cols := array['guest_name', 'notes']; end if;   -- S8-3
    v_par := case when v_parent ? v_t then coalesce(v_tls -> (v_parent ->> v_t), '{}') end;
    -- üst tablo (olayın fırsatı / ekstrası, e-postanın yazışması): izleme başlangıcı = tablonun ilk kayıtlı değişikliği
    v_a0 := null;
    if v_t <> p_table and exists (select 1 from jsonb_each_text(v_parent) x where x.value = v_t) then
      select extract(epoch from ch.tx_time) into v_a0 from audit.change ch
       where ch.table_schema = 'public' and ch.table_name = v_t order by ch.id limit 1;
    end if;
    for v_key in select jsonb_array_elements_text(coalesce(v_keys -> v_t, '[]')) loop
      v_tl := null;
      if v_t <> p_table then
        execute format('select jsonb_build_object(''l'', x.%I%s) from public.%I x where x.id = $1', v_link ->> v_t,
                       case when v_t in ('activity_events', 'deals', 'email_threads', 'email_messages', 'campaign_targets')
                            then ', ''created_at'', x.created_at' else '' end, v_t)
          into v_live using v_key::uuid;
        v_tl := audit._kvkk_tl(v_t, v_key, v_link ->> v_t, v_live);
        if v_a0 is not null then v_tl := v_tl || jsonb_build_object('a0', v_a0); end if;
        v_tls := v_tls || jsonb_build_object(v_t, coalesce(v_tls -> v_t, '{}') || jsonb_build_object(v_key, v_tl));
      end if;
      i := 0;
      v_wr := '{}';
      for r in select ch.id, ch.op, ch.old_values, ch.new_values from audit.change ch
                where ch.table_schema = 'public' and ch.table_name = v_t and ch.row_key = v_key order by ch.id loop
        i := i + 1;
        v_o := '{}';
        v_n := '{}';
        foreach c in array audit._kvkk_hits(r.old_values, v_cols) loop
          v_pw := coalesce((v_wr ->> c)::int, 0);
          d := case
            when v_t = p_table then case when v_agency and c = 'contact' then 'A' else 'R' end   -- S9-3
            when v_t = 'activity_events' and p_table = 'leads' and (r.old_values -> 'metadata' ->> 'lead_id') is not null
              then case when r.old_values -> 'metadata' ->> 'lead_id' = k then 'R' else 'K' end
            else audit._kvkk_attr(k, v_tl, v_pw, v_par) end;
          if d = 'K' and v_t <> p_table and cardinality(v_merged) > 0 then   -- S8-1: birleşen lead'in değeri → belirsiz
            d := case
              when v_t = 'activity_events' and (r.old_values -> 'metadata' ->> 'lead_id') is not null
                then case when r.old_values -> 'metadata' ->> 'lead_id' = any(v_merged) then 'A' else 'K' end
              when exists (select 1 from unnest(v_merged) m
                            where audit._kvkk_attr(m, v_tl, v_pw, v_par) = 'R') then 'A'
              else 'K' end;
          end if;
          -- S9-1, S9-2: birleşen lead varken, yazılışı geçmişte olmayan değer (0025 öncesi ya da yalnız silmesi izlenen tablo)
          -- ve satır birleşmeden önce (ya da anı bilinmeden) oluşmuş → taşınma izsiz olabilir: belirsiz
          if d = 'R' and v_mt_on and v_t <> p_table and v_pw = 0 and not coalesce((v_tl ->> 'i0')::boolean, false)
             and not (v_t = 'activity_events' and (r.old_values -> 'metadata' ->> 'lead_id') is not null)
             and (v_mt is null or jsonb_typeof(v_tl -> 'cat') is distinct from 'number' or (v_tl ->> 'cat')::numeric <= v_mt) then
            d := 'A';
          end if;
          v_o := v_o || jsonb_build_object(c, d);
        end loop;
        foreach c in array audit._kvkk_hits(r.new_values, v_cols) loop
          d := case
            when v_t = p_table then case when v_agency and c = 'contact' then 'A' else 'R' end   -- S9-3
            when v_t = 'activity_events' and p_table = 'leads' and (r.new_values -> 'metadata' ->> 'lead_id') is not null
              then case when r.new_values -> 'metadata' ->> 'lead_id' = k then 'R' else 'K' end
            else audit._kvkk_attr(k, v_tl, i, v_par) end;
          if d = 'K' and v_t <> p_table and cardinality(v_merged) > 0 then
            d := case
              when v_t = 'activity_events' and (r.new_values -> 'metadata' ->> 'lead_id') is not null
                then case when r.new_values -> 'metadata' ->> 'lead_id' = any(v_merged) then 'A' else 'K' end
              when exists (select 1 from unnest(v_merged) m where audit._kvkk_attr(m, v_tl, i, v_par) = 'R') then 'A'
              else 'K' end;
          end if;
          v_n := v_n || jsonb_build_object(c, d);
        end loop;
        if r.op = 'D' then
          v_wr := '{}';
          if v_t in ('bookings', 'booking_extras') then v_dold := v_dold || jsonb_build_object(r.id::text, v_o); end if;
        elsif r.new_values is not null then
          v_wr := v_wr || coalesce((select jsonb_object_agg(x, i) from jsonb_object_keys(r.new_values) x where x = any(v_cols)), '{}');
        end if;
        v_o := coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(v_o) e where e.value <> '"K"'), '{}');
        v_n := coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(v_n) e where e.value <> '"K"'), '{}');
        if v_o <> '{}' or v_n <> '{}' then
          v_dec := v_dec || jsonb_build_object(r.id::text, jsonb_build_object('t', v_t, 'o', v_o, 'n', v_n));
        end if;
      end loop;
    end loop;
  end loop;

  -- başka kökler (S8-1): doğrudan bağlı kayıtların zaman çizelgelerinde görülen, hedef kök olmayan bağ değerleri
  v_other := array(
    select distinct o from jsonb_each(v_tls) t cross join lateral jsonb_each(t.value) e
                      cross join lateral jsonb_array_elements_text(coalesce(e.value -> 'obs', '[]')) o
     where t.key = any(case p_table when 'leads' then array['deals', 'email_threads', 'campaign_targets']
                                    when 'bookings' then array['booking_extras', 'agency_requests'] else '{}'::text[] end)
       and o <> k
     order by 1 limit 100);

  -- silinen kayıt arşivi (rezervasyon ve ekstraları)
  if p_table = 'bookings' then
    for r in select dr.id, dr.table_name, dr.record_id::text as rk, dr.row_data, dr.deleted_at from public.deleted_records dr
              where (dr.table_name = 'bookings' and dr.record_id = p_id)
                 or (dr.table_name = 'booking_extras' and dr.record_id::text in (select jsonb_array_elements_text(coalesce(v_keys -> 'booking_extras', '[]'))))
              order by dr.id loop
      select p.cols into v_cols from audit.kvkk_pii_cols() p where p.table_schema = 'public' and p.table_name = r.table_name;
      select ch.id into v_cid from audit.change ch
       where ch.table_schema = 'public' and ch.table_name = r.table_name and ch.row_key = r.rk and ch.op = 'D' and ch.tx_time = r.deleted_at
       order by ch.id desc limit 1;
      v_tl := v_tls -> 'booking_extras' -> r.rk;
      v_lv := r.row_data ->> 'booking_id';
      v_o := '{}';
      foreach c in array audit._kvkk_hits(r.row_data, v_cols) loop
        d := case
          when r.table_name = 'bookings' then case when v_agency and c = 'contact' then 'A' else 'R' end   -- S9-3
          when v_cid is not null and coalesce(v_dold -> v_cid::text ? c, false) then v_dold -> v_cid::text ->> c
          when v_lv = k and not exists (select 1 from jsonb_array_elements_text(coalesce(v_tl -> 'obs', '[]')) o where o <> k) then 'R'
          when v_lv = k or coalesce(v_tl -> 'obs' ? k, false) then 'A'
          else 'K' end;
        continue when d = 'K';
        v_o := v_o || jsonb_build_object(c, d);
      end loop;
      v_cid := null;
      if v_o <> '{}' then
        v_arch := v_arch || jsonb_build_object(r.id::text, jsonb_build_object('t', r.table_name, 'c', v_o));
      end if;
    end loop;
  end if;

  -- canlı kayıt (S7-3): kök + hedef köke ait (canlı bağı hedef kök ya da hep hedef köke bağlı kalmış) bağlı kayıtlar
  foreach v_t in array v_order loop
    if v_t = p_table then
      v_ids := array[p_id];
    else
      v_par := case when v_parent ? v_t then coalesce(v_tls -> (v_parent ->> v_t), '{}') end;
      v_ids := array(
        select e.key::uuid from jsonb_each(coalesce(v_tls -> v_t, '{}')) e
         where (e.value ->> 'live')::boolean
           and (e.value -> 'll' = to_jsonb(k)
                or e.value -> 'obs' = jsonb_build_array(k)
                or (v_par is not null and jsonb_typeof(e.value -> 'll') = 'string' and v_par ? (e.value ->> 'll')
                    and (v_par -> (e.value ->> 'll') -> 'll' = to_jsonb(k) or v_par -> (e.value ->> 'll') -> 'obs' = jsonb_build_array(k)))));
      if v_t = 'activity_events' and p_table = 'leads' then
        v_ids := array(select distinct x from unnest(v_ids || array(select audit._kvkk_live_events(p_id))) x);
      end if;
    end if;
    continue when cardinality(v_ids) = 0;
    select p.cols into v_cols from audit.kvkk_pii_cols() p where p.table_schema = 'public' and p.table_name = v_t;
    if p_table = 'bookings' and v_t = 'agency_requests' then v_cols := array['guest_name', 'notes']; end if;   -- S8-3
    if v_agency and v_t = 'bookings' then v_cols := array_remove(v_cols, 'contact'); end if;                    -- S9-3
    select coalesce(array_agg(l.id order by l.id), '{}') into v_live_ids
      from audit._kvkk_live(v_t, v_ids, v_cols) l where cardinality(l.cols) > 0;
    v_n_live := cardinality(v_live_ids);
    if v_n_live > 0 then
      v_canli := v_canli || jsonb_build_object(v_t, v_n_live);
      v_canli_ids := v_canli_ids || jsonb_build_object(v_t, to_jsonb(v_live_ids[1:100]));
    end if;
  end loop;

  return jsonb_build_object('keys', v_keys, 'dec', v_dec, 'arch', v_arch, 'canli', v_canli, 'canli_ids', v_canli_ids,
                            'merged', to_jsonb(v_merged), 'other', to_jsonb(v_other), 'into', to_jsonb(v_into),
                            'conv', to_jsonb(v_conv), 'agency', v_agency, 'mt', v_mt);
end $$;

-- KVKK silme talebi: kaydın geçmişteki kişisel değerlerini "[silindi]" yapar (satırlar kalır).
--   p_table   : leads | bookings | agency_requests | boat_owners
--   p_apply   : false → kuru çalıştırma (yalnız sayım, hiçbir şey yazılmaz); true → uygula + audit.kvkk_redaction
--   p_archive : true → deleted_records.row_data'daki kopya da (bookings / booking_extras arşivi)
--   p_ref     : talep numarası (isteğe bağlı; kişisel veri yazılmaz, yalnız [A-Za-z0-9._:/-]{1,64})
-- Yalnız session_user = postgres (sunucu). EXECUTE kimseye verilmez (constantine_user, crm_rest, API çağıramaz).
-- Sürüm 7: yalnız hedef köke ait değerler (audit._kvkk_plan 'R'); belirsizler dokunulmadan sayılır (belirsiz.change_ids);
-- kök ya da ona ait bağlı kayıt canlıda kişisel veriyle duruyorsa canli_kayit_var + uyari + WARNING.
-- Sürüm 8: + canli_ids (canlı satırların id'leri), birlesen_kayitlar (lead_merged ile bu lead'e birleşmiş lead'ler: aynı
-- kişi olabilir, her biri için ayrıca çalıştırılır; onların döneminde yazılmış değerler burada belirsiz sayılır),
-- diger_kokler {kök tablo: [id]} (bağlı kayıtlarda görülen başka kökler; değerleri dokunulmadan kaldı),
-- archive.belirsiz.ids (deleted_records id'leri, en çok 100).
-- Sürüm 9: + birlestigi_kayitlar (kök lead başka lead'e birleşmişse; S9-5), donustugu_rezervasyon (acente talebi kökü;
-- S9-4), arsiv_engel (S9-6: arşive yazılacakken deleted_records'ta beklenmeyen tetikleyici / kural / kısıt; uygulamada
-- REDDEDER, hiçbir şey yazılmaz; yazmadan sonra yeniden bakılır, yeni çıkan varsa her şey geri alınır). Canlı temizlik
-- uyarısı constantine_user oturumunu (ops/kvkk-canli-temizle.sql) söyler, postgres'i değil (S9-7).
create or replace function audit.kvkk_redact(p_table text, p_id uuid, p_apply boolean, p_archive boolean, p_ref text)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_plan jsonb;
  v_t text;
  v_cid bigint;
  v_e jsonb;
  v_or text[]; v_nr text[]; v_oa text[]; v_na text[];
  v_rows int; v_vals int; v_brows int; v_bvals int; v_bids bigint[];
  v_tot_rows int := 0; v_tot_vals int := 0;
  v_tb_rows int := 0; v_tb_vals int := 0;
  v_bel_ids jsonb := '{}';
  v_ar_rows int := 0; v_ar_vals int := 0;
  v_arb_rows int := 0; v_arb_vals int := 0;
  v_arb_ids bigint[] := '{}';
  v_did bigint;
  v_detail jsonb := '{}';
  v_canli jsonb;
  v_uyari text;
  v_log bigint;
  v_engel text[] := '{}';
begin
  if session_user <> 'postgres' then
    raise exception 'KVKK redaksiyonu yalnız sunucuda postgres olarak çalışır (ops/kvkk-redact.sql).'
      using errcode = '42501', constraint = 'crm_guard_owner_kvkk';
  end if;
  if p_table is null or p_table not in ('leads', 'bookings', 'agency_requests', 'boat_owners') then
    raise exception 'KVKK: desteklenmeyen tablo: % (leads, bookings, agency_requests, boat_owners)', p_table;
  end if;
  if p_id is null then raise exception 'KVKK: kayıt id gerekli'; end if;
  if p_ref is not null and p_ref !~ '^[A-Za-z0-9._:/-]{1,64}$' then
    raise exception 'KVKK: ref yalnız talep numarası olabilir ([A-Za-z0-9._:/-], en çok 64; kişisel veri yazmayın)';
  end if;
  -- Geri alma ile aynı kilit: önizleme/uygulama sırasında geçmiş değişmesin.
  perform pg_advisory_xact_lock(hashtextextended('cy-owner-undo', 0));

  v_plan := audit._kvkk_plan(p_table, p_id);
  -- Sürüm 9 (S9-6): arşive yazılacaksa (crm_audit olarak, constantine_user'ın tablosuna) önce tablo temiz mi
  if coalesce(p_archive, false) and exists (select 1 from jsonb_each(v_plan -> 'arch') e cross join lateral jsonb_each_text(e.value -> 'c') x
                                             where x.value = 'R') then
    v_engel := audit._kvkk_arsiv_sorun();
    if cardinality(v_engel) > 0 then
      if coalesce(p_apply, false) then
        raise exception 'KVKK: silinen kayıt arşivinde (public.deleted_records) beklenmeyen nesne var: % — hiçbir şey yazılmadı. Nesneyi kaldırın (kim ekledi, bakın) ya da -v arsiv=0 ile çalıştırın.', v_engel
          using errcode = '42501', constraint = 'crm_guard_owner_kvkk_arsiv';
      end if;
      raise warning 'KVKK: silinen kayıt arşivinde beklenmeyen nesne var: % — uygulama reddedilir (arsiv_engel)', v_engel;
    end if;
  end if;
  if coalesce(p_apply, false) then perform set_config('audit.kvkk_redacting', '1', true); end if;

  for v_t in select p.table_name from audit.kvkk_pii_cols() p where p.table_schema = 'public' order by p.table_name loop
    continue when not (v_plan -> 'keys' ? v_t);
    v_rows := 0; v_vals := 0; v_brows := 0; v_bvals := 0; v_bids := '{}';
    for v_cid, v_e in select e.key::bigint, e.value from jsonb_each(v_plan -> 'dec') e where e.value ->> 't' = v_t order by 1 loop
      v_or := array(select x.key from jsonb_each_text(v_e -> 'o') x where x.value = 'R' order by 1);
      v_nr := array(select x.key from jsonb_each_text(v_e -> 'n') x where x.value = 'R' order by 1);
      v_oa := array(select x.key from jsonb_each_text(v_e -> 'o') x where x.value = 'A' order by 1);
      v_na := array(select x.key from jsonb_each_text(v_e -> 'n') x where x.value = 'A' order by 1);
      if cardinality(v_or) + cardinality(v_nr) > 0 then
        v_rows := v_rows + 1; v_vals := v_vals + cardinality(v_or) + cardinality(v_nr);
        if coalesce(p_apply, false) then
          update audit.change c
             set old_values = audit._kvkk_scrub(c.old_values, v_or),
                 new_values = audit._kvkk_scrub(c.new_values, v_nr),
                 pii_redacted_cols = array(select distinct x from unnest(c.pii_redacted_cols || v_or || v_nr) x order by 1)
           where c.id = v_cid;
        end if;
      end if;
      if cardinality(v_oa) + cardinality(v_na) > 0 then
        v_brows := v_brows + 1; v_bvals := v_bvals + cardinality(v_oa) + cardinality(v_na);
        if cardinality(v_bids) < 100 then v_bids := v_bids || v_cid; end if;
      end if;
    end loop;
    v_detail := v_detail || jsonb_build_object(v_t, jsonb_build_object('keys', jsonb_array_length(v_plan -> 'keys' -> v_t),
                  'rows', v_rows, 'values', v_vals)
                  || case when v_brows > 0 then jsonb_build_object('belirsiz', jsonb_build_object('rows', v_brows, 'values', v_bvals)) else '{}' end);
    v_tot_rows := v_tot_rows + v_rows; v_tot_vals := v_tot_vals + v_vals;
    v_tb_rows := v_tb_rows + v_brows; v_tb_vals := v_tb_vals + v_bvals;
    if v_brows > 0 then v_bel_ids := v_bel_ids || jsonb_build_object(v_t, to_jsonb(v_bids)); end if;
  end loop;

  -- Silinen kayıt arşivi (isteğe bağlı): aynı kayıtların row_data kopyası, yalnız hedef köke ait değerler.
  if coalesce(p_archive, false) then
    for v_did, v_e in select e.key::bigint, e.value from jsonb_each(v_plan -> 'arch') e order by 1 loop
      v_or := array(select x.key from jsonb_each_text(v_e -> 'c') x where x.value = 'R' order by 1);
      v_oa := array(select x.key from jsonb_each_text(v_e -> 'c') x where x.value = 'A' order by 1);
      if cardinality(v_or) > 0 then
        v_ar_rows := v_ar_rows + 1; v_ar_vals := v_ar_vals + cardinality(v_or);
        if coalesce(p_apply, false) then
          update public.deleted_records d set row_data = audit._kvkk_scrub(d.row_data, v_or) where d.id = v_did;
        end if;
      end if;
      if cardinality(v_oa) > 0 then
        v_arb_rows := v_arb_rows + 1; v_arb_vals := v_arb_vals + cardinality(v_oa);
        if cardinality(v_arb_ids) < 100 then v_arb_ids := v_arb_ids || v_did; end if;
      end if;
    end loop;
    -- S9-6: yazmalar tabloyu kilitledi (ROW EXCLUSIVE; yeni tetikleyici / kural / kısıt eklenemez); arada eklenmiş olan
    -- varsa her şey (o nesnenin bu işlemde yaptığı dahil) geri alınır.
    if coalesce(p_apply, false) and v_ar_rows > 0 and cardinality(audit._kvkk_arsiv_sorun()) > 0 then
      raise exception 'KVKK: silinen kayıt arşivine yazarken beklenmeyen nesne eklendi: % — her şey geri alındı.', audit._kvkk_arsiv_sorun()
        using errcode = '42501', constraint = 'crm_guard_owner_kvkk_arsiv';
    end if;
  end if;

  v_canli := nullif(v_plan -> 'canli', '{}'::jsonb);
  if v_canli is not null then
    v_uyari := 'Kayıt canlıda kişisel veriyle duruyor (canli_kayit_var; satırlar canli_ids). ÖNCE silin ya da boşaltın: '
            || 'kök, fırsat, ekstra uygulamadan; olaylar (activity_events) ve rezervasyon kökünde acente talebinin (agency_requests) '
            || 'misafir alanları (guest_name, notes; acentenin iletişimi kalır) uygulamanın veritabanı kullanıcısıyla '
            || '(constantine_user oturumu; süper kullanıcı oturumu DEĞİL): psql "<uygulamanın DATABASE_URL''i>" '
            || '-v olaylar=<canli_ids.activity_events, virgülle> [-v talep=<agency_requests id>] -f ops/kvkk-canli-temizle.sql. '
            || 'SONRA bu komutu yeniden çalıştırın: sonraki silme geçmişe tam kişisel veriyle yeni D satırı yazar.';
    raise warning 'KVKK: kayıt canlıda kişisel veriyle duruyor: % — önce silin/boşaltın (id''ler canli_ids), sonra komutu yeniden çalıştırın', v_canli;
  end if;
  if jsonb_array_length(v_plan -> 'merged') > 0 then
    v_uyari := concat_ws(' ', v_uyari, 'Bu lead''e birleştirilmiş kayıt var (birlesen_kayitlar): aynı kişi olabilir. Onların '
            || 'döneminde yazılmış değerler ve birleşmeden önce oluşmuş yazışma, e-posta, kampanya hedefi, fırsat ve olay '
            || 'değerleri (taşıma iz bırakmamış olabilir) burada silinmedi, belirsiz sayıldı (belirsiz.change_ids). Her biri '
            || 'için komutu ayrıca çalıştırın (-v id=<birlesen id>); belirsizlere elle bakın.');
    raise warning 'KVKK: birleştirilmiş kayıt var: % — her biri için komutu ayrıca çalıştırın', v_plan -> 'merged';
  end if;
  if jsonb_array_length(coalesce(v_plan -> 'into', '[]')) > 0 then
    v_uyari := concat_ws(' ', v_uyari, 'Bu lead başka lead''e birleştirilmiş (birlestigi_kayitlar): yazışmaları, kampanya '
            || 'hedefleri, fırsatı ve olayları oraya taşındı; bu çalıştırma onları bulamaz. Her biri için kuru çalıştırma yapın '
            || '(-v id=<birlestigi id>): birleşmeden önce oluşmuş değerler orada belirsiz.change_ids''te listelenir, bu kişiye '
            || 'aitse elle redakte edin. O kayıt canlıysa taşınan yazışmalar orada duruyor.');
    raise warning 'KVKK: bu lead başka lead''e birleştirilmiş: % — her biri için kuru çalıştırma yapın', v_plan -> 'into';
  end if;
  if jsonb_array_length(coalesce(v_plan -> 'conv', '[]')) > 0 then
    v_uyari := concat_ws(' ', v_uyari, 'Acente talebi rezervasyona dönüşmüş (donustugu_rezervasyon): misafir adı ve not '
            || 'rezervasyona kopyalandı. Rezervasyon için komutu ayrıca çalıştırın: -v tablo=bookings -v id='
            || (select string_agg(x, ' / -v id=') from jsonb_array_elements_text(v_plan -> 'conv') x) || '.');
    raise warning 'KVKK: acente talebi rezervasyona dönüşmüş: % — rezervasyon için ayrıca çalıştırın', v_plan -> 'conv';
  end if;
  if cardinality(v_engel) > 0 then
    v_uyari := concat_ws(' ', v_uyari, 'Silinen kayıt arşivinde (deleted_records) beklenmeyen nesne var (arsiv_engel): '
            || 'uygulama reddedilir. Nesneyi kaldırın ya da -v arsiv=0 ile çalıştırın.');
  end if;

  if coalesce(p_apply, false) then
    perform set_config('audit.kvkk_redacting', '', true);
    insert into audit.kvkk_redaction(table_name, record_id, ref, archive_included, change_rows, change_values, archive_rows, detail)
    values (p_table, p_id, p_ref, coalesce(p_archive, false), v_tot_rows, v_tot_vals, v_ar_rows,
            jsonb_strip_nulls(jsonb_build_object('tables', v_detail,
              'archive', jsonb_build_object('rows', v_ar_rows, 'values', v_ar_vals),
              'belirsiz', jsonb_build_object('rows', v_tb_rows + v_arb_rows, 'values', v_tb_vals + v_arb_vals),
              'canli_kayit_var', v_canli,
              'birlesen_kayitlar', case when jsonb_array_length(v_plan -> 'merged') > 0 then v_plan -> 'merged' end,
              'birlestigi_kayitlar', case when jsonb_array_length(v_plan -> 'into') > 0 then v_plan -> 'into' end,
              'donustugu_rezervasyon', case when jsonb_array_length(v_plan -> 'conv') > 0 then v_plan -> 'conv' end)))
    returning id into v_log;
  end if;

  return jsonb_strip_nulls(jsonb_build_object(
    'mode', case when coalesce(p_apply, false) then 'applied' else 'dry_run' end,
    'table', p_table, 'record_id', p_id, 'tables', v_detail,
    'change_rows', v_tot_rows, 'change_values', v_tot_vals,
    'belirsiz', jsonb_build_object('rows', v_tb_rows, 'values', v_tb_vals, 'change_ids', v_bel_ids),
    'archive', jsonb_build_object('included', coalesce(p_archive, false), 'rows', v_ar_rows, 'values', v_ar_vals)
               || case when v_arb_rows > 0 then jsonb_build_object('belirsiz', jsonb_build_object('rows', v_arb_rows, 'values', v_arb_vals,
                                                                                                     'ids', to_jsonb(v_arb_ids))) else '{}' end,
    'canli_kayit_var', v_canli, 'canli_ids', nullif(v_plan -> 'canli_ids', '{}'::jsonb), 'uyari', v_uyari,
    'birlesen_kayitlar', case when jsonb_array_length(v_plan -> 'merged') > 0 then v_plan -> 'merged' end,
    'diger_kokler', case when jsonb_array_length(v_plan -> 'other') > 0 then jsonb_build_object(p_table, v_plan -> 'other') end,
    'birlestigi_kayitlar', case when jsonb_array_length(v_plan -> 'into') > 0 then v_plan -> 'into' end,
    'donustugu_rezervasyon', case when jsonb_array_length(v_plan -> 'conv') > 0 then v_plan -> 'conv' end,
    'arsiv_engel', case when cardinality(v_engel) > 0 then to_jsonb(v_engel) end,
    'log_id', v_log));
end $$;

-- Sürüm 9 (S9-6): arşivdeki belirsiz kopyanın ELLE redaksiyonu (runbook §6 madde 6; eskiden "set local role crm_audit"
-- ile çıplak UPDATE). Aynı kurallar: yalnız postgres, yalnız o tablonun kişisel alanları, yalnız "[silindi]", arşiv
-- tablosu temiz değilse reddeder (yazmadan önce ve sonra), işlem kaydı yazar. Dönen: {deleted_records_id, cols, log_id}.
create or replace function audit.kvkk_arsiv_elle(p_id bigint, p_cols text[], p_ref text) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_t text;
  v_rec uuid;
  v_row jsonb;
  v_cols text[];
  v_hit text[];
  v_log bigint;
begin
  if session_user <> 'postgres' then
    raise exception 'KVKK redaksiyonu yalnız sunucuda postgres olarak çalışır.' using errcode = '42501', constraint = 'crm_guard_owner_kvkk';
  end if;
  if p_ref is not null and p_ref !~ '^[A-Za-z0-9._:/-]{1,64}$' then
    raise exception 'KVKK: ref yalnız talep numarası olabilir ([A-Za-z0-9._:/-], en çok 64; kişisel veri yazmayın)';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cy-owner-undo', 0));
  select d.table_name, d.record_id, d.row_data into v_t, v_rec, v_row from public.deleted_records d where d.id = p_id;
  if v_t is null then raise exception 'KVKK: arşiv satırı yok: %', p_id; end if;
  select p.cols into v_cols from audit.kvkk_pii_cols() p where p.table_schema = 'public' and p.table_name = v_t;
  if v_cols is null or p_cols is null or cardinality(p_cols) = 0 or not (p_cols <@ v_cols) then
    raise exception 'KVKK: % arşivinde yalnız kişisel alanlar: %', v_t, coalesce(v_cols, '{}');
  end if;
  if cardinality(audit._kvkk_arsiv_sorun()) > 0 then
    raise exception 'KVKK: silinen kayıt arşivinde (public.deleted_records) beklenmeyen nesne var: % — hiçbir şey yazılmadı.', audit._kvkk_arsiv_sorun()
      using errcode = '42501', constraint = 'crm_guard_owner_kvkk_arsiv';
  end if;
  v_hit := audit._kvkk_hits(v_row, p_cols);
  if cardinality(v_hit) > 0 then
    perform set_config('audit.kvkk_redacting', '1', true);
    update public.deleted_records d set row_data = audit._kvkk_scrub(d.row_data, v_hit) where d.id = p_id;
    perform set_config('audit.kvkk_redacting', '', true);
    if cardinality(audit._kvkk_arsiv_sorun()) > 0 then
      raise exception 'KVKK: arşive yazarken beklenmeyen nesne eklendi: % — geri alındı.', audit._kvkk_arsiv_sorun()
        using errcode = '42501', constraint = 'crm_guard_owner_kvkk_arsiv';
    end if;
    insert into audit.kvkk_redaction(table_name, record_id, ref, archive_included, change_rows, change_values, archive_rows, detail)
    values (v_t, coalesce(v_rec, '00000000-0000-0000-0000-000000000000'::uuid), p_ref, true, 0, 0, 1,
            jsonb_build_object('elle', true, 'archive_ids', jsonb_build_array(p_id), 'archive_values', cardinality(v_hit)))
    returning id into v_log;
  end if;
  return jsonb_strip_nulls(jsonb_build_object('deleted_records_id', p_id, 'cols', to_jsonb(v_hit), 'log_id', v_log));
end $$;

-- deleted_records erişimi (yalnız kvkk_redact için): row_data güncelleme + bağlı kayıtların bağ sütunları (canlı).
-- Sürüm 6 (S5-1): yalnız id + bağ sütunu; kişisel sütun yok. Sürüm 7 (S7-1): + activity_events.created_at (zaman damgası,
-- kişisel değil; eklemesi izlenmeyen olayın yazıldığı dönemi bulmak için). metadata grant'i YOK (S7-2: e-posta olayları
-- yalnız id döndüren audit._kvkk_live_events ile bulunur; jsonb sütun grant'i tüm olayların metadata'sını açardı).
grant update (row_data) on public.deleted_records to crm_audit;
grant select (id, lead_id) on public.email_threads to crm_audit;
grant select (id, lead_id) on public.deals to crm_audit;
grant select (id, lead_id) on public.campaign_targets to crm_audit;
grant select (id, thread_id) on public.email_messages to crm_audit;
grant select (id, booking_id) on public.booking_extras to crm_audit;
grant select (id, converted_booking_id) on public.agency_requests to crm_audit;
grant select (id, target_id) on public.activity_events to crm_audit;
grant select (created_at) on public.activity_events to crm_audit;
-- Sürüm 9 (S9-1, S9-2): bağlı kaydın oluşma anı (zaman damgası, kişisel değil): birleşmeden önce mi sonra mı.
grant select (created_at) on public.deals to crm_audit;
grant select (created_at) on public.email_threads to crm_audit;
grant select (created_at) on public.email_messages to crm_audit;
grant select (created_at) on public.campaign_targets to crm_audit;
alter function audit._kvkk_live(text, uuid[], text[]) owner to constantine_user;
alter function audit._kvkk_live_events(uuid) owner to constantine_user;
alter function audit._kvkk_live_merged(uuid) owner to constantine_user;
alter function audit._kvkk_live_merged_at(uuid) owner to constantine_user;
alter function audit._kvkk_live_merged_into(uuid) owner to constantine_user;
revoke all on function audit._kvkk_live(text, uuid[], text[]) from public;
revoke all on function audit._kvkk_live_events(uuid) from public;
revoke all on function audit._kvkk_live_merged(uuid) from public;
revoke all on function audit._kvkk_live_merged_at(uuid) from public;
revoke all on function audit._kvkk_live_merged_into(uuid) from public;
grant execute on function audit._kvkk_live(text, uuid[], text[]) to crm_audit;
grant execute on function audit._kvkk_live_events(uuid) to crm_audit;
grant execute on function audit._kvkk_live_merged(uuid) to crm_audit;
grant execute on function audit._kvkk_live_merged_at(uuid) to crm_audit;
grant execute on function audit._kvkk_live_merged_into(uuid) to crm_audit;

-- Silinen kayıt arşivi koruması (0016) + Sürüm 5 (S5) tek delik: yalnız audit.kvkk_redact (current_user = crm_audit,
-- session_user = postgres, audit.kvkk_redacting = '1') ve yalnız row_data değerlerinin "[silindi]" yapılması.
-- Fonksiyon constantine_user'da kalır; gövde guarded_object'te sabit (DDL bekçisi). 0028 down 0016 gövdesini aynen yazar.
create or replace function public.trg_deleted_records_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if tg_op = 'DELETE' then
    raise exception 'Silinen kayıt arşivi silinemez';
  end if;
  -- İç içe: audit._only_redacted yalnız crm_audit bağlamında çağrılır (başka rolün EXECUTE yetkisi yok).
  if current_user = 'crm_audit' and session_user = 'postgres' then
    if current_setting('audit.kvkk_redacting', true) = '1'
       and new.table_name is not distinct from old.table_name
       and new.record_id is not distinct from old.record_id
       and new.deleted_by is not distinct from old.deleted_by
       and new.deleted_role is not distinct from old.deleted_role
       and new.deleted_at is not distinct from old.deleted_at
       and new.restored_at is not distinct from old.restored_at
       and new.restored_by is not distinct from old.restored_by then
      if audit._only_redacted(old.row_data, new.row_data) then
        return new;
      end if;
    end if;
  end if;
  if current_setting('cy.restoring', true) is distinct from '1'
     or new.table_name is distinct from old.table_name
     or new.record_id is distinct from old.record_id
     or new.row_data is distinct from old.row_data
     or new.deleted_by is distinct from old.deleted_by
     or new.deleted_role is distinct from old.deleted_role
     or new.deleted_at is distinct from old.deleted_at then
    raise exception 'Silinen kayıt arşivi değiştirilemez (geri almak için restore_deleted_record)';
  end if;
  return new;
end;
$function$;

do $$
declare f text;
begin
  foreach f in array array[
    'audit._only_redacted(jsonb,jsonb)', 'audit.kvkk_pii_cols()', 'audit._kvkk_hits(jsonb,text[])',
    'audit._kvkk_scrub(jsonb,text[])', 'audit._kvkk_targets(text,uuid)',
    'audit.kvkk_redact(text,uuid,boolean,boolean,text)', 'audit._kvkk_tl(text,text,text,jsonb)',
    'audit._kvkk_at(jsonb,bigint,numeric)', 'audit._kvkk_attr(text,jsonb,integer,jsonb)',
    'audit._kvkk_plan(text,uuid)', 'audit._kvkk_links(text,jsonb,jsonb)', 'audit._kvkk_arsiv_sorun()',
    'audit.kvkk_arsiv_elle(bigint,text[],text)'] loop
    execute format('alter function %s owner to crm_audit', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Değişmezlik tetikleyicileri + korunan nesneler (aynı transaction)
-- ─────────────────────────────────────────────────────────────────────────────
do $$
declare v_ev text;
begin
  drop trigger if exists audit_immutable on audit.kvkk_redaction;
  drop trigger if exists audit_immutable_truncate on audit.kvkk_redaction;
  create trigger audit_immutable before update or delete on audit.kvkk_redaction for each row execute function audit.forbid_mutation();
  create trigger audit_immutable_truncate before truncate on audit.kvkk_redaction for each statement execute function audit.forbid_mutation();
  perform audit._guard_put('trigger', 'audit', 'kvkk_redaction.audit_immutable', '0028');
  perform audit._guard_put('trigger', 'audit', 'kvkk_redaction.audit_immutable_truncate', '0028');
  perform audit._guard_put('table', 'audit', 'kvkk_redaction', '0028');
  -- gövdesi değişti: parmak izi yenilenir (0028 down '0025' gövdesi ve etiketiyle geri yazar)
  perform audit._guard_put('function', 'audit', 'audit.forbid_mutation()', '0028');
  foreach v_ev in array array[
    'audit._only_redacted(jsonb,jsonb)', 'audit.kvkk_pii_cols()', 'audit._kvkk_hits(jsonb,text[])',
    'audit._kvkk_scrub(jsonb,text[])', 'audit._kvkk_targets(text,uuid)',
    'audit.kvkk_redact(text,uuid,boolean,boolean,text)', 'audit._kvkk_tl(text,text,text,jsonb)',
    'audit._kvkk_at(jsonb,bigint,numeric)', 'audit._kvkk_attr(text,jsonb,integer,jsonb)',
    'audit._kvkk_plan(text,uuid)', 'audit._kvkk_links(text,jsonb,jsonb)', 'audit._kvkk_arsiv_sorun()',
    'audit.kvkk_arsiv_elle(bigint,text[],text)', 'audit._kvkk_live(text,uuid[],text[])',
    'audit._kvkk_live_events(uuid)', 'audit._kvkk_live_merged(uuid)', 'audit._kvkk_live_merged_at(uuid)',
    'audit._kvkk_live_merged_into(uuid)'] loop
    perform audit._guard_put('function', 'audit', v_ev, '0028');
  end loop;
  -- silinen kayıt arşivi koruması (KVKK deliği olan gövde) sabitlenir; 0028 down bu iki satırı siler.
  perform audit._guard_put('function', 'public', 'public.trg_deleted_records_guard()', '0028');
  perform audit._guard_put('trigger', 'public', 'deleted_records.deleted_records_guard', '0028');
  if audit._guard_broken() is not null then
    raise exception '0028: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
