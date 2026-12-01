-- 0021 — Özel belge deposu metaverisi (ERP Adım 1 madde 5). SPEC-DOCS Sürüm 2 §4.
-- Yalnız yeni 'docs' şeması. Var olan tablo, tetikleyici, policy ve sütuna DOKUNMAZ.
-- REST/RPC 'docs' şemasını çözemez (search_path = "$user", public; tablo adı şemasız).
-- crm_rest'e BİLEREK hiçbir hak verilmez: erişim yalnız API /docs/v1 (constantine_user).
-- Önkoşul: 0019 + 0020 (crm_rest, app_* fonksiyonları). vayo DB'sine uygulanmaz.
-- Uygulama: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' -f bu_dosya

begin;
set local lock_timeout = '3s';

create schema docs;                              -- sahibi constantine_user (set role ile)
revoke all on schema docs from public;

create table docs.documents (
  id            uuid primary key,                -- API üretir (AAD'ye girer)
  parent_kind   text not null
                constraint documents_parent_kind_ck check (parent_kind in ('expense','breakdown')),
  parent_id     uuid not null,                   -- FK yok: üst kayıt silinip deleted_records'tan dönebilir
  kind          text not null
                constraint documents_kind_ck check (kind in ('receipt','photo','document')),
  sensitivity   text not null default 'normal'
                constraint documents_sensitivity_ck check (sensitivity in ('normal','special')),
  -- [v2, SEC-1/SEC-2] Üst kayıt parmak izi (yükleme anı, Tx-2'de KEY SHARE kilidi altında okunur).
  -- Yetkiyi GENİŞLETMEZ, yalnız DARALTIR: canlı üst kayıtla uyuşmazsa belge SA dışına kapanır (§6.2).
  boat_id        uuid,                           -- üst kaydın boat_id'si
  parent_creator uuid,                           -- expense: created_by, breakdown: reported_by
  mime          text not null
                constraint documents_mime_ck check (mime in ('image/jpeg','image/png','application/pdf')),
  byte_size     integer not null check (byte_size between 1 and 15728640),
  width         integer check (width  between 1 and 12000),
  height        integer check (height between 1 and 12000),
  display_name  text not null check (char_length(display_name) between 1 and 120
                                     and display_name !~ '[/\\:[:cntrl:]]'),
  storage_key   text not null unique
                check (storage_key ~ '^[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{32}\.cyd$'),
  key_id        smallint not null check (key_id between 1 and 32767),
  wrapped_dek   bytea check (wrapped_dek is null or octet_length(wrapped_dek) = 60),
  content_mac   bytea not null check (octet_length(content_mac) = 32),
  sanitizer     text not null check (sanitizer ~ '^[a-z0-9-]{1,32}$'),
  scan_status   text not null default 'not_scanned'
                check (scan_status in ('not_scanned','clean','error')),
  uploaded_by   uuid not null,
  created_at    timestamptz not null default now(),
  deleted_at    timestamptz,
  deleted_by    uuid,
  delete_reason text check (delete_reason in ('user','parent_gone','admin')),
  purged_at     timestamptz,
  -- Tür çifti. SGK/satın alma migration'ı bu kısıtı ve parent_kind_ck'yi düşürüp yeniden kurar.
  constraint documents_kind_pair_ck check (
       (parent_kind = 'expense'   and kind in ('receipt','document'))
    or (parent_kind = 'breakdown' and kind in ('photo','document'))),
  constraint documents_purge_ck   check ((purged_at is null) = (wrapped_dek is not null)),
  constraint documents_deleted_ck check (purged_at is null or deleted_at is not null),
  constraint documents_reason_ck  check ((deleted_at is null) = (delete_reason is null)),
  constraint documents_by_ck      check (deleted_by is null or deleted_at is not null)
);

create index documents_parent_live on docs.documents (parent_kind, parent_id)
  where deleted_at is null;
create index documents_uploader_recent on docs.documents (uploaded_by, created_at);
create index documents_trash on docs.documents (deleted_at)
  where deleted_at is not null and purged_at is null;
create index documents_user_trash on docs.documents (deleted_by)        -- [v2, SEC-5] kullanıcı çöp kotası
  where deleted_at is not null and purged_at is null;

create table docs.access_log (
  id          uuid primary key default gen_random_uuid(),
  at          timestamptz not null default now(),
  user_id     uuid,
  document_id uuid,
  parent_kind text,
  parent_id   uuid,
  action      text not null check (action in
                ('upload','download','list','delete','restore','deny','reject','purge')),
  reason      text check (reason ~ '^[a-z_]{1,40}$'),
  ip          inet                                 -- yalnız DOCS_AUDIT_IP=on
);
create index access_log_at  on docs.access_log (at);
create index access_log_doc on docs.access_log (document_id, at);

-- Savunma derinliği: şemada USAGE yokken tablo hakları zaten işe yaramaz; yine de açıkça kapat.
revoke all on all tables in schema docs from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_rest') then
    execute 'revoke all on all tables in schema docs from crm_rest';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema docs from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on all tables in schema docs from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on all tables in schema docs from service_role';
  end if;
end $$;

comment on schema docs is
  'Özel belge deposu (0021, SPEC-DOCS Sürüm 2). REST/RPC''ye kapalı; yalnız API /docs/v1. crm_rest''e hak verilmez. Dosyalar /var/lib/constantine-docs (şifreli).';
comment on column docs.documents.boat_id is 'Yükleme anındaki üst kayıt teknesi (parmak izi). Yetki üst kaydın canlı RLS yoklamasından gelir; uyuşmazlık belgeyi SA dışına kapatır, yetki genişletmez.';
comment on column docs.documents.parent_creator is 'Yükleme anındaki üst kayıt sahibi (expense.created_by / breakdown.reported_by; parmak izi). Uyuşmazlık belgeyi SA dışına kapatır.';

do $$ begin
  if has_schema_privilege('crm_rest', 'docs', 'USAGE') then
    raise exception '0021: crm_rest docs şemasında USAGE almamalı';
  end if;
end $$;

commit;
