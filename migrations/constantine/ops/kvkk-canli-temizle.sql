-- GEREKİR: 0028_kvkk.sql (Sürüm 10). 0028 kurulu değilse bu betik hiçbir şey silmeden durur (canli_ids yalnız 0028'in
-- kvkk-redact.sql kuru çalıştırmasından gelir). 0028 açılışa dahil değil (CANLIYA-ALMA-SAHIP-v8 §6).
-- KVKK canlı temizlik (SPEC-OWNER §23, Sürüm 9 S9-7): kvkk-redact.sql'in kuru çalıştırmasının canli_ids'te gösterdiği
-- olayları (activity_events) siler ve rezervasyon kökünde acente talebinin (agency_requests) misafir alanlarını
-- (guest_name, notes) boşaltır. Acentenin iletişimi (contact_name, contact_info) kalır.
--
-- UYGULAMANIN veritabanı kullanıcısıyla (constantine_user) çalışır; postgres / süper kullanıcı oturumuyla ÇALIŞMAZ (durur).
--   Neden: bu tablolar constantine_user'a ait. Süper kullanıcı oturumunda o kullanıcının tabloya eklediği bir tetikleyici
--   süper kullanıcı yetkisiyle çalışırdı. "set role constantine_user" ya da "set session authorization" YETMEZ: tetikleyici
--   "reset role" ile süper kullanıcıya döner (test edildi). constantine_user'ın kendi oturumunda tetikleyici yalnız
--   constantine_user'ın zaten sahip olduğu yetkiyle çalışır.
--
--   psql "<uygulamanın DATABASE_URL'i (API .env)>" -v ON_ERROR_STOP=1 \
--        -v olaylar=<id>,<id> [-v talep=<agency_requests id>] -f migrations/constantine/ops/kvkk-canli-temizle.sql
--
-- Sonra kvkk-redact.sql kuru çalıştırması yeniden yapılır: canli_kayit_var kalmamalı (silme geçmişe D satırı yazar,
-- komut onu da kapsar). id'ler kişisel veri değildir; ad / e-posta yazılmaz.
\set ON_ERROR_STOP on
\if :{?olaylar}
\else
\set olaylar ''
\endif
\if :{?talep}
\else
\set talep ''
\endif
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
select set_config('kvkk.olaylar', :'olaylar', true) as kvkk_olaylar, set_config('kvkk.talep', :'talep', true) as kvkk_talep \gset
do $$
begin
  -- Sürüm 10: KVKK komutu (0028) kurulu değilse durur.
  if to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)') is null then
    raise exception 'kvkk-canli-temizle: 0028_kvkk.sql kurulu değil (KVKK komutu açılışa dahil değil). Önce CANLIYA-ALMA-SAHIP-v8 §6: inceleme, sahibin onayı, 0028. Hiçbir şey silinmedi.';
  end if;
  -- Giriş yapılan kullanıcı (pg_stat_activity: SET SESSION AUTHORIZATION ile değişmez) constantine_user olmalı.
  if session_user::text <> 'constantine_user' or current_user::text <> 'constantine_user'
     or coalesce((select a.usename::text from pg_stat_activity a where a.pid = pg_backend_pid()), '') <> 'constantine_user'
     or coalesce((select r.rolsuper from pg_roles r where r.rolname = session_user), true) then
    raise exception 'kvkk-canli-temizle: yalnız uygulamanın kullanıcısıyla (constantine_user) giriş yapılmış oturumda çalışır; şu an %. postgres ile çalıştırmayın.', session_user;
  end if;
  if coalesce(current_setting('kvkk.olaylar', true), '') = '' and coalesce(current_setting('kvkk.talep', true), '') = '' then
    raise exception 'kvkk-canli-temizle: -v olaylar=<id>,<id> ya da -v talep=<id> gerekli';
  end if;
end $$;
with d as (
  delete from public.activity_events
   where id = any(coalesce(regexp_split_to_array(nullif(trim(current_setting('kvkk.olaylar')), ''), '\s*,\s*')::uuid[], '{}'))
  returning 1)
select count(*) as silinen_olay from d;
with u as (
  update public.agency_requests set guest_name = null, notes = null
   where id = nullif(trim(current_setting('kvkk.talep')), '')::uuid
  returning 1)
select count(*) as bosaltilan_talep from u;
commit;
