-- 0022 — İsteğe bağlı TOTP 2FA (SPEC-2FA Sürüm 2 §3). Yalnız yeni 'mfa' şeması.
-- Var olan tablo, tetikleyici, policy ve sütuna DOKUNMAZ (profiles/public'e ekleme yok).
-- REST/RPC 'mfa' şemasını çözemez; crm_rest'e BİLEREK hiçbir hak verilmez: erişim yalnız API /auth/v1
-- (constantine_user). Sırlar AES-256-GCM ile şifreli; anahtar /etc/constantine-auth/totp.key (DB'de değil).
-- Önkoşul: 0019 + 0020 (crm_rest). vayo DB'sine uygulanmaz.
-- Uygulama: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' -f bu_dosya

begin;
set local lock_timeout = '3s';

create schema mfa;                                   -- sahibi constantine_user (set role ile)
revoke all on schema mfa from public;

-- Yalnız ETKİN faktör. Bekleyen kurulum ayrı tabloda (etkin faktör bekleyen hale düşemez).
create table mfa.factors (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  key_id           smallint not null check (key_id between 1 and 32767),
  secret_ct        bytea not null check (octet_length(secret_ct) = 48),  -- iv12 | ct20 | tag16
  enabled_at       timestamptz not null default now(),
  last_used_step   bigint check (last_used_step >= 0),                  -- replay engeli
  last_used_at     timestamptz,
  -- ikinci faktör sayacı: restart'ta sıfırlanmaz, şifre adımı sıfırlamaz
  failed_count     smallint not null default 0 check (failed_count between 0 and 20),
  locked_until     timestamptz,                                         -- yumuşak kilit (her 5 hatada 15 dk)
  hard_locked_at   timestamptz,                                         -- 20 hata: SA açana kadar
  last_lockout_at  timestamptz                                          -- StaffPanel için
);

create table mfa.pending_factors (                    -- ilk kurulum + yeniden kurulum
  user_id          uuid primary key references auth.users(id) on delete cascade,
  key_id           smallint not null check (key_id between 1 and 32767),
  secret_ct        bytea not null check (octet_length(secret_ct) = 48),
  replaces         boolean not null,                  -- true: etkin faktörün yerine geçer
  created_at       timestamptz not null default now(),
  confirm_attempts smallint not null default 0 check (confirm_attempts between 0 and 5)
);

create table mfa.recovery_codes (
  user_id    uuid not null references auth.users(id) on delete cascade,
  code_hash  bytea not null check (octet_length(code_hash) = 32),
  created_at timestamptz not null default now(),
  used_at    timestamptz,
  primary key (user_id, code_hash)
);

create table mfa.session_floor (                      -- oturum nesli (zaman değil)
  user_id    uuid primary key references auth.users(id) on delete cascade,
  gen        integer not null check (gen >= 1),       -- her yükseltmede +1; refresh token.gen = gen şartı
  bumped_at  timestamptz not null default now()
);

create table mfa.admin_actions (                      -- iki kişi kuralı; REST'ten silinemez
  id         bigserial primary key,
  actor_id   uuid not null,
  target_id  uuid not null references auth.users(id) on delete cascade,
  action     text not null check (action in ('password_reset','mfa_reset','mfa_unlock')),
  at         timestamptz not null default now()
);
create index admin_actions_target_at on mfa.admin_actions (target_id, at);

-- Savunma derinliği: şemada USAGE yokken tablo hakları zaten işe yaramaz; yine de açıkça kapat.
revoke all on all tables in schema mfa from public;
revoke all on all sequences in schema mfa from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'crm_rest') then
    execute 'revoke all on all tables in schema mfa from crm_rest';
  end if;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on all tables in schema mfa from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on all tables in schema mfa from authenticated';
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'revoke all on all tables in schema mfa from service_role';
  end if;
end $$;

comment on schema mfa is
  '2FA (0022, SPEC-2FA v2). REST/RPC''ye kapalı; yalnız API /auth/v1 (constantine_user). Sır AES-256-GCM, anahtar /etc/constantine-auth/totp.key.';

do $$ begin
  if has_schema_privilege('crm_rest', 'mfa', 'USAGE') then
    raise exception '0022: crm_rest mfa USAGE almamalı';
  end if;
  if current_user <> 'constantine_user' then
    raise exception '0022: set role constantine_user ile uygula';
  end if;
end $$;

commit;
