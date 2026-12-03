-- 0032 — Finans F3 tabanı: çakışma engeli tabloları ve fonksiyonları (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 4 §6 (F3), §12 S3; PARCA-F3-UYGULAMA.md §4.1–§4.5.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3; public.app_busy_source), sahip katmanı 0024–0027
-- (audit.undo_apply, public.notify_unique). F1'e (0029/0030) BAĞIMLI DEĞİL: fin şemasını kendisi kurar, 0029'un
-- yardımcılarını kullanmaz (kendi küçük yardımcıları fin._cf_* önekli).
--
-- NE YAPAR (davranış DEĞİŞMEZ: mevcut hiçbir tabloya tetikleyici bağlamaz; bayrak kapalıyken hiçbir kod bunu çağırmaz)
--   1  fin.conflict_setting: tur arası tampon (dk). Çözüm sırası (tekne, ürün) → (tekne) → (ürün) → genel → 15.
--      Bütün yöneticiler değiştirir (S3), değişiklik geçmişte görünür, sahip geri alabilir (undoable = true).
--   2  fin.conflict_override: "Yine de kaydet" izni (tek kullanımlık, 10 dk, kişi + tekne + aralık).
--   3  fin.booking_conflict: işaretlenen çakışmalar (eşitleme / içe aktarma / sahip geri alması / arşivden geri
--      yükleme) ve izinle kaydedilenler (source = 'override', çözülmüş doğar).
--   4  fin.find_conflicts / fin.nearest_free: public.app_busy_source(boat, D−1, D+1) üstünde (aynı aralık formülü;
--      süre boşsa teknenin varsayılanı). Çakışma ⇔ s < E + B ve S < e + B (boşluk tam B ise geçer; B = 0 → uç uca
--      geçer); B = iki turun tamponunun büyüğü, tam günlük satırda 0. Google'daki kendi kopyası (fin._cf_is_copy):
--      aynı başlangıç + kapsama (app_busy_source kuralı) ya da gece yarısı devam parçası; adayın kopyası yalnız
--      p_own_google ile (0033: içe aktarma / eşitleme), kullanıcı düzenlemesinde kopya kayıtlı satırdan atlanır.
--   5  Uç fonksiyonları: fin.conflict_check, fin.conflict_grant_override, fin.conflict_settings,
--      fin.conflict_set_setting, fin.conflicts_list, fin.conflict_resolve (yetki DB'de, istek claim'inden).
--   6  Denetim: audit.tracked_table (3 tablo; conflict_setting undoable) + zz_audit_change / zz_audit_truncate;
--      0032 fonksiyonları ve tetikleyicileri audit.guarded_object'e (ADLA; 0029'un fonksiyonlarına dokunmaz).
-- Hata: bekçi 42501 + constraint crm_guard_fin_*; iş kuralı P0001 + message = kod; bulunamadı P0002 (API mapFinDbError).
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0032_fin_conflict.sql
-- Geri alma: 0032_fin_conflict.down.sql (önce 0033 down; tablolar doluysa -v fin_drop_ok=1 + dışa aktarım).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0032: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0032: sahip katmanı (0027) yok';
  end if;
  if to_regprocedure('public.app_busy_source(uuid,date,date)') is null then
    raise exception '0032: public.app_busy_source yok (0020)';
  end if;
  if to_regprocedure('public.notify_unique(uuid,uuid,text,text,text,text,text)') is null then
    raise exception '0032: public.notify_unique yok';
  end if;
end $$;

set local role constantine_user;
create schema if not exists fin;
revoke all on schema fin from public;
-- Sahip katmanının DDL bekçisi (audit._guard_put / _guard_is_broken, sahibi crm_audit) fin nesnelerini adla çözebilsin.
grant usage on schema fin to crm_audit;

create table if not exists fin.conflict_setting (
  id uuid primary key default gen_random_uuid(),
  boat_id uuid references public.boats(id) on delete cascade,        -- null = bütün tekneler
  product_id uuid references public.products(id) on delete cascade,  -- null = bütün ürünler
  buffer_min int not null default 15 check (buffer_min between 0 and 240),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  constraint conflict_setting_scope unique nulls not distinct (boat_id, product_id)
);
revoke all on fin.conflict_setting from public;

create table if not exists fin.conflict_override (
  id uuid primary key default gen_random_uuid(),
  boat_id uuid not null references public.boats(id) on delete cascade,
  date date not null,
  starts_at timestamp not null,               -- İstanbul yerel (app_busy_source gibi saat dilimsiz)
  ends_at timestamp not null,
  reason text not null check (char_length(btrim(reason)) between 5 and 500),
  others jsonb not null default '[]',         -- izin verilirken görülen çakışmalar (kişisel veri yok: kaynak, id, saat)
  granted_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,            -- created_at + 10 dk
  consumed_at timestamptz,
  consumed_booking_id uuid,                   -- bilerek FK değil (rezervasyon silme kırılmasın)
  constraint conflict_override_range check (ends_at > starts_at),
  constraint conflict_override_consumed check ((consumed_at is null) = (consumed_booking_id is null))
);
create index if not exists conflict_override_live on fin.conflict_override (granted_by, boat_id) where consumed_at is null;
revoke all on fin.conflict_override from public;

create table if not exists fin.booking_conflict (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null,                   -- bilerek FK değil (liste left join ile "silinmiş" gösterir)
  boat_id uuid,
  date date,
  starts_at timestamp,
  ends_at timestamp,
  other_ids uuid[] not null default '{}',     -- spec alanı
  others jsonb not null default '[]',         -- [{source, id, starts_at, ends_at, tentative, all_day, buffer_min}]
  source text not null check (source in ('sync','import','undo','restore','override')),
  override_id uuid references fin.conflict_override(id),
  flagged_at timestamptz not null default now(),
  flagged_by uuid,                            -- claim'li yolda kişi; eşitlemede null
  resolved_at timestamptz,
  resolved_by uuid,
  note text check (note is null or char_length(note) <= 500),
  constraint booking_conflict_override check ((source = 'override') = (override_id is not null)),
  constraint booking_conflict_resolved check ((resolved_at is null) = (resolved_by is null))
);
create unique index if not exists booking_conflict_open on fin.booking_conflict (booking_id) where resolved_at is null;
create index if not exists booking_conflict_flagged on fin.booking_conflict (flagged_at desc);
revoke all on fin.booking_conflict from public;

-- ─────────────────────────────────────────────────────────────────────────────
-- Küçük yardımcılar (F1'den bağımsız)
-- ─────────────────────────────────────────────────────────────────────────────
-- Varsayılan tampon (spec §6.1, S3). Tek yer.
create or replace function fin._cf_default() returns int
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select 15
$$;

-- İstanbul günü ve saati (saat dilimsiz yerel; app_busy_source aralıklarıyla aynı tür).
create or replace function fin._cf_today() returns date
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (now() at time zone 'Europe/Istanbul')::date
$$;

create or replace function fin._cf_now() returns timestamp
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select now() at time zone 'Europe/Istanbul'
$$;

create or replace function fin._cf_fmt(p timestamp) returns text
language sql immutable security definer set search_path = pg_catalog, pg_temp as $$
  select to_char(p, 'YYYY-MM-DD"T"HH24:MI')
$$;

-- Tampon çözümü: (tekne, ürün) → (tekne, null) → (null, ürün) → (null, null) → varsayılan.
create or replace function fin.conflict_buffer(p_boat uuid, p_product uuid) returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    (select s.buffer_min from fin.conflict_setting s where p_boat is not null and p_product is not null
        and s.boat_id = p_boat and s.product_id = p_product),
    (select s.buffer_min from fin.conflict_setting s where p_boat is not null and s.boat_id = p_boat and s.product_id is null),
    (select s.buffer_min from fin.conflict_setting s where p_product is not null and s.boat_id is null and s.product_id = p_product),
    (select s.buffer_min from fin.conflict_setting s where s.boat_id is null and s.product_id is null),
    fin._cf_default())
$$;

-- Aday aralığı: public.app_busy_source ile AYNI formül. Saatsiz → [D, D+1) tam gün; aksi halde süre boş/0 ise teknenin
-- varsayılanı, o da yoksa 2 saat.
create or replace function fin._cf_interval(p_boat uuid, p_date date, p_start time, p_duration numeric)
returns table(starts_at timestamp, ends_at timestamp, all_day boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p_date + coalesce(p_start, time '00:00'),
         p_date + coalesce(p_start, time '00:00')
           + make_interval(mins => round(60 * case when p_start is null then 24
               else coalesce(nullif(p_duration, 0), (select bo.default_duration_hours from public.boats bo where bo.id = p_boat), 2) end)::int),
         p_start is null
$$;

-- Google satırı (slot) şu aralığın KENDİ kopyası mı? Push etkinliği [S, E] yazar (saatsiz kayıt 12:00); eşitleme freeBusy
-- dönemini İstanbul günlerine böler: D [s, 23:59] / [00:00, 23:59] / D+k [00:00, e] (partner-calendar-sync.ts
-- busyPeriodToDayRows). Kopya = (a) aynı başlangıçlı ve E'yi aşmayan satır (public.app_busy_source kuralı: KAPSAMA şart,
-- freeBusy'nin birleştirdiği "kendi tur + ortağın turu" bloğu kopya değildir) ya da (b) gece yarısı devamı: sonraki
-- günde 00:00'da başlayan, E'yi aşmayan ve ilk günde S'de başlayıp 23:59'da biten satırı (aynı dönemin ilk parçası)
-- bulunan satır. app_busy_source (b)'yi bilmez (yalnız eb.date = s.date).
create or replace function fin._cf_is_copy(p_boat uuid, p_slot_date date, p_slot_s timestamp, p_slot_e timestamp,
    p_own_s timestamp, p_own_e timestamp) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p_own_s is not null and p_own_e is not null and p_slot_e <= p_own_e
     and (p_slot_s = p_own_s
          or (p_slot_s = p_slot_date::timestamp and p_slot_date > p_own_s::date and p_slot_s < p_own_e
              and exists (select 1 from public.boat_busy_slots f
                           where f.boat_id = p_boat and f.source = 'google' and f.date = p_own_s::date
                             and f.start_time = p_own_s::time and f.end_time = time '23:59')))
$$;

-- Teknenin dolu satırları (D−1 … D+1). Hariç: aday rezervasyonun kendisi, onaylanan acente talebi, kayıtlı Google'a
-- bağlı rezervasyonların gece yarısı devam kopyaları (app_busy_source aynı gün parçasını zaten atlar; aday düzenlenirken
-- kopya ESKİ satırın push'udur) ve p_own_s/p_own_e verildiyse adayın kendi kopyası (yalnız Google'dan gelen yazar:
-- içe aktarma / eşitleme; satır henüz kayıtlı değil ya da Google'ı izliyor).
create or replace function fin._cf_busy(p_boat uuid, p_date date, p_exclude_booking uuid, p_exclude_request uuid,
    p_own_s timestamp, p_own_e timestamp)
returns table(source text, source_id uuid, starts_at timestamp, ends_at timestamp, tentative boolean, all_day boolean, product_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select x.source, x.source_id, x.starts_at,
         case when x.ends_at <= x.starts_at then x.date + 1 else x.ends_at end,
         x.tentative, x.all_day,
         case when x.source = 'booking' then (select b.product_id from public.bookings b where b.id = x.source_id) end
    from public.app_busy_source(p_boat, p_date - 1, p_date + 1) x
   where p_boat is not null and p_date is not null
     and not (x.source = 'booking' and x.source_id is not distinct from p_exclude_booking)
     and not (x.source = 'agency_request' and x.source_id is not distinct from p_exclude_request)
     and not (x.source = 'google' and fin._cf_is_copy(p_boat, x.date, x.starts_at, x.ends_at, p_own_s, p_own_e))
     and not (x.source = 'google' and x.starts_at = x.date::timestamp and exists (
           select 1 from public.bookings eb, fin._cf_interval(eb.boat_id, eb.date, eb.start_time, eb.duration_hours) i
            where eb.boat_id = p_boat and eb.date < x.date and eb.date >= x.date - 7
              and eb.google_event_id is not null
              and eb.status::text <> 'cancelled' and eb.approval_status is distinct from 'rejected'
              and fin._cf_is_copy(p_boat, x.date, x.starts_at, x.ends_at,
                                  eb.date + coalesce(eb.start_time, time '12:00'), i.ends_at)))
$$;

-- Çakışan dolu satırlar (spec §6.2 imzası + 3 isteğe bağlı parametre; PARCA-F3 §9 S-4).
create or replace function fin.find_conflicts(p_boat uuid, p_date date, p_start time, p_duration numeric, p_exclude uuid,
    p_product uuid default null, p_exclude_request uuid default null, p_own_google boolean default false)
returns table(source text, source_id uuid, starts_at timestamp, ends_at timestamp, tentative boolean, all_day boolean, buffer_min int)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with c as (select * from fin._cf_interval(p_boat, p_date, p_start, p_duration)),
  b as (
    select x.*, case when c.all_day or x.all_day then 0
                     when x.source = 'booking' then greatest(fin.conflict_buffer(p_boat, p_product), fin.conflict_buffer(p_boat, x.product_id))
                     else fin.conflict_buffer(p_boat, p_product) end as buf
      from c, fin._cf_busy(p_boat, p_date, p_exclude, p_exclude_request,
                           case when coalesce(p_own_google, false) then p_date + coalesce(p_start, time '12:00') end,
                           case when coalesce(p_own_google, false) then c.ends_at end) x
  )
  select b.source, b.source_id, b.starts_at, b.ends_at, b.tentative, b.all_day, b.buf
    from b, c
   where b.starts_at < c.ends_at + make_interval(mins => b.buf)
     and c.starts_at < b.ends_at + make_interval(mins => b.buf)
   order by b.starts_at, b.source, b.source_id
$$;

-- En yakın boş başlangıç (PARCA-F3 §4.3). Adaylar: kendisi, her dolu satırın e + B (sonrası) ve s − B − süre (öncesi).
-- Başlangıç D içinde; D bugünse şimdiden sonra; hiçbir satırla çakışmıyor. En yakın; eşitlikte SONRAKİ. Yoksa null.
create or replace function fin.nearest_free(p_boat uuid, p_date date, p_start time, p_duration numeric, p_exclude uuid,
    p_product uuid default null, p_exclude_request uuid default null, p_own_google boolean default false)
returns timestamp
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with c as (select i.*, i.ends_at - i.starts_at as dur from fin._cf_interval(p_boat, p_date, p_start, p_duration) i),
  b as (
    select x.*, case when c.all_day or x.all_day then 0
                     when x.source = 'booking' then greatest(fin.conflict_buffer(p_boat, p_product), fin.conflict_buffer(p_boat, x.product_id))
                     else fin.conflict_buffer(p_boat, p_product) end as buf
      from c, fin._cf_busy(p_boat, p_date, p_exclude, p_exclude_request,
                           case when coalesce(p_own_google, false) then p_date + coalesce(p_start, time '12:00') end,
                           case when coalesce(p_own_google, false) then c.ends_at end) x
  ),
  cand as (
    select c.starts_at as t from c
    union select b.ends_at + make_interval(mins => b.buf) from b, c where not c.all_day
    union select b.starts_at - make_interval(mins => b.buf) - c.dur from b, c where not c.all_day
  )
  select k.t
    from cand k, c
   where k.t >= p_date::timestamp and k.t < (p_date + 1)::timestamp
     and (p_date <> fin._cf_today() or k.t >= fin._cf_now())
     and not exists (select 1 from b
                      where b.starts_at < k.t + c.dur + make_interval(mins => b.buf)
                        and k.t < b.ends_at + make_interval(mins => b.buf))
   order by abs(extract(epoch from (k.t - c.starts_at))), k.t desc
   limit 1
$$;

-- Kişisel veri içermeyen etiket: rezervasyon → ürün adı (yoksa "tur").
create or replace function fin._cf_label(p_source text, p_source_id uuid, p_tentative boolean) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case p_source
           when 'booking' then coalesce((select nullif(btrim(pr.name), '') from public.bookings b
                                           join public.products pr on pr.id = b.product_id where b.id = p_source_id), 'tur')
           when 'google' then 'Google takviminde dolu'
           when 'manual' then 'elle kapatılmış saat'
           when 'agency_request' then 'acente talebi'
           else 'dolu saat' end
         || case when p_tentative then ' (kesin değil)' else '' end
$$;

-- Çakışma satırları → jsonb dizi (kişisel veri yok).
create or replace function fin._cf_hits(p_boat uuid, p_date date, p_start time, p_duration numeric, p_exclude uuid,
    p_product uuid, p_exclude_request uuid, p_own_google boolean) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'source', h.source, 'id', h.source_id, 'starts_at', fin._cf_fmt(h.starts_at), 'ends_at', fin._cf_fmt(h.ends_at),
           'tentative', h.tentative, 'all_day', h.all_day, 'buffer_min', h.buffer_min)
         order by h.starts_at, h.source, h.source_id), '[]'::jsonb)
    from fin.find_conflicts(p_boat, p_date, p_start, p_duration, p_exclude, p_product, p_exclude_request, p_own_google) h
$$;

-- Türkçe ret mesajı (PARCA-F3 §4.4). Misafir adı YOK (mesaj REST/RPC log satırına gider).
create or replace function fin._cf_message(p_hits jsonb, p_nearest timestamp) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with f as (select p_hits -> 0 as h, jsonb_array_length(p_hits) as n)
  select 'Çakışma: bu teknede '
      || to_char((f.h ->> 'starts_at')::timestamp, 'DD.MM') || ' '
      || case when (f.h ->> 'all_day')::boolean then 'tüm gün'
              else to_char((f.h ->> 'starts_at')::timestamp, 'HH24:MI') || '–' || to_char((f.h ->> 'ends_at')::timestamp, 'HH24:MI') end
      || ' dolu (' || fin._cf_label(f.h ->> 'source', (f.h ->> 'id')::uuid, (f.h ->> 'tentative')::boolean) || ')'
      || case when f.n > 1 then ', +' || (f.n - 1) || ' kayıt daha' else '' end
      || '. Tur arası tampon ' || coalesce(f.h ->> 'buffer_min', '0') || ' dk. '
      || case when p_nearest is null then 'Bu gün için boş saat yok.'
              else 'En yakın boş saat: ' || to_char(p_nearest, 'HH24:MI') || '.' end
      || ' Yönetici ya da teknenin ortağı gerekçe yazarak yine de kaydedebilir.'
    from f
$$;

-- "Takvim verisi yok" (PARCA-F3 §6.4): bağlı değil ya da en yeni veri 14 günden eski.
create or replace function fin._cf_calendar(p_boat uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with b as (
    select coalesce(bo.google_calendar_connected, false) or coalesce(bo.sync_enabled, false) as connected,
           greatest(bo.google_last_sync_at, bo.sync_last_run_at,
                    (select max(s.synced_at) from public.boat_busy_slots s where s.boat_id = bo.id)) as last_at
      from public.boats bo where bo.id = p_boat
  )
  select coalesce((select jsonb_build_object('connected', b.connected, 'last_data_at', b.last_at,
                                      'stale', not b.connected or b.last_at is null or b.last_at < now() - interval '14 days')
                     from b),
                  jsonb_build_object('connected', false, 'last_data_at', null, 'stale', true))
$$;

create or replace function fin._cf_actor() returns uuid
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v uuid := public.app_active_uid();
begin
  if v is null then
    raise exception 'Hesabın aktif değil.' using errcode = '42501', constraint = 'crm_guard_fin_auth';
  end if;
  return v;
end $$;

-- Aşma yetkisi: yönetici ya da TEKNEDEKİ atama rolü ortak (profil rolü değil; PARCA-F3 §9 S-20).
create or replace function fin._cf_can_override(p_boat uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(public.app_is_admin(), false) or coalesce(public.app_boat_role(p_boat)::text = 'partner', false)
$$;

create or replace function fin._cf_fail(p_code text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  raise exception '%', p_code using errcode = 'P0001';
end $$;

-- Eşitleme / içe aktarma / geri alma / geri yükleme ile gelen çakışan kaydı işaretler (PARCA-F3 §4.5).
-- Açık satır rezervasyon başına tek; yeniden işaretlemede güncellenir, bildirim yalnız yeni satırda.
create or replace function fin._cf_flag(p_booking public.bookings, p_hits jsonb, p_source text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_prev text := current_setting('cy.fin_api', true);
  v_id uuid; v_new boolean; v_s timestamp; v_e timestamp; v_boat text;
  v_ids uuid[];
begin
  select i.starts_at, i.ends_at into v_s, v_e
    from fin._cf_interval(p_booking.boat_id, p_booking.date, p_booking.start_time, p_booking.duration_hours) i;
  v_ids := array(select (h ->> 'id')::uuid from jsonb_array_elements(p_hits) h);
  perform set_config('cy.fin_api', '1', true);
  insert into fin.booking_conflict as bc (booking_id, boat_id, date, starts_at, ends_at, other_ids, others, source, flagged_by)
  values (p_booking.id, p_booking.boat_id, p_booking.date, v_s, v_e, v_ids, p_hits, p_source, public.app_active_uid())
  on conflict (booking_id) where resolved_at is null do update
    set boat_id = excluded.boat_id, date = excluded.date, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        other_ids = excluded.other_ids, others = excluded.others
  returning bc.id, (bc.xmax = 0) into v_id, v_new;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  if v_new then
    select bo.name into v_boat from public.boats bo where bo.id = p_booking.boat_id;
    perform public.notify_unique(p.id, p_booking.boat_id, 'fin_conflict',
      'Çakışan kayıt: ' || coalesce(v_boat, 'tekne') || ' ' || to_char(p_booking.date, 'DD.MM.YYYY')
        || case when p_booking.start_time is null then '' else ' ' || to_char(p_booking.start_time, 'HH24:MI') end,
      case p_source
        when 'sync' then 'Takvim eşitlemesinden gelen kayıt başka turla çakışıyor; kaydedildi ve işaretlendi.'
        when 'import' then 'Google''dan içe aktarılan kayıt başka turla çakışıyor; kaydedildi ve işaretlendi.'
        when 'undo' then 'Sahip geri alması sonrası kayıt başka turla çakışıyor; kaydedildi ve işaretlendi.'
        when 'restore' then 'Arşivden geri yüklenen kayıt başka turla çakışıyor; kaydedildi ve işaretlendi.'
        else 'Kayıt başka turla çakışıyor; kaydedildi ve işaretlendi.' end,
      '/finans/cakismalar', 'fin_conflict:' || v_id::text)
      from public.profiles p
     where p.role::text = 'super_admin' and p.active;
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Uç fonksiyonları (/functions/v1/fin/conflict*; yetki burada, istek claim'inden)
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin._cf_uuid(p jsonb, k text) returns uuid
language plpgsql immutable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p ->> k is null or p ->> k = '' then return null; end if;
  return (p ->> k)::uuid;
end $$;

-- Kontrol: formun kaydetmeden önce sorduğu (PARCA-F3 §5.2). Misafir adı / rezervasyon id yalnız tekneye erişimi olana.
create or replace function fin.conflict_check(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := fin._cf_actor();
  v_boat uuid := fin._cf_uuid(p, 'boat_id');
  v_date date;
  v_start time := nullif(p ->> 'start_time', '')::time;
  v_dur numeric := nullif(p ->> 'duration_hours', '')::numeric;
  v_product uuid := fin._cf_uuid(p, 'product_id');
  v_excl uuid := fin._cf_uuid(p, 'exclude_booking_id');
  v_req uuid := fin._cf_uuid(p, 'exclude_request_id');
  v_as_req boolean := coalesce((p ->> 'as_request')::boolean, false);
  v_own constant boolean := false;   -- kullanıcı yolu: 0033'teki gibi adayın kendi kopyası aranmaz (kopya kayıtlı satırın)
  v_access boolean;
  v_hits jsonb;
  v_out jsonb := '[]'::jsonb;
  v_near timestamp;
  v_past boolean;
  h jsonb;
begin
  if v_boat is null or p ->> 'date' is null then perform fin._cf_fail('bad_request'); end if;
  v_date := (p ->> 'date')::date;
  if not exists (select 1 from public.boats bo where bo.id = v_boat) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_access := public.app_can_access_boat(v_boat);
  v_hits := fin._cf_hits(v_boat, v_date, v_start, v_dur, v_excl, v_product, v_req, v_own);
  for h in select * from jsonb_array_elements(v_hits) loop
    v_out := v_out || jsonb_build_array(
      jsonb_build_object('source', h -> 'source', 'starts_at', h -> 'starts_at', 'ends_at', h -> 'ends_at',
                         'tentative', h -> 'tentative', 'all_day', h -> 'all_day', 'buffer_min', h -> 'buffer_min',
                         'label', fin._cf_label(h ->> 'source', (h ->> 'id')::uuid, (h ->> 'tentative')::boolean))
      || case when v_access and h ->> 'source' = 'booking' then
           jsonb_build_object('booking_id', h -> 'id',
                              'guest_name', (select b.guest_name from public.bookings b where b.id = (h ->> 'id')::uuid))
         else '{}'::jsonb end);
  end loop;
  if jsonb_array_length(v_hits) > 0 then
    v_near := fin.nearest_free(v_boat, v_date, v_start, v_dur, v_excl, v_product, v_req, v_own);
  end if;
  v_past := v_date < fin._cf_today();
  return jsonb_build_object(
    'hits', v_out,
    'buffer_min', coalesce((v_hits -> 0 ->> 'buffer_min')::int, fin.conflict_buffer(v_boat, v_product)),
    'nearest', case when v_near is null then null else fin._cf_fmt(v_near) end,
    'past', v_past,
    'would_block', jsonb_array_length(v_hits) > 0 and not v_past and not v_as_req,
    'can_override', fin._cf_can_override(v_boat),
    'calendar', fin._cf_calendar(v_boat));
end $$;

-- "Yine de kaydet" izni: yalnız yönetici ya da teknenin ortağı; 10 dk, tek kullanımlık; aralık tetikleyicinin aynı
-- formülüyle (fin._cf_interval) hesaplanır.
create or replace function fin.conflict_grant_override(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := fin._cf_actor();
  v_boat uuid := fin._cf_uuid(p, 'boat_id');
  v_date date;
  v_start time := nullif(p ->> 'start_time', '')::time;
  v_dur numeric := nullif(p ->> 'duration_hours', '')::numeric;
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  v_prev text := current_setting('cy.fin_api', true);
  v_s timestamp; v_e timestamp;
  r fin.conflict_override;
begin
  if v_boat is null or p ->> 'date' is null then perform fin._cf_fail('bad_request'); end if;
  v_date := (p ->> 'date')::date;
  if not exists (select 1 from public.boats bo where bo.id = v_boat) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not fin._cf_can_override(v_boat) then
    raise exception 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.'
      using errcode = '42501', constraint = 'crm_guard_fin_role';
  end if;
  if v_date < fin._cf_today() then perform fin._cf_fail('bad_date'); end if;
  if char_length(v_reason) < 5 or char_length(v_reason) > 500 then perform fin._cf_fail('bad_reason'); end if;
  select i.starts_at, i.ends_at into v_s, v_e from fin._cf_interval(v_boat, v_date, v_start, v_dur) i;
  if v_e <= v_s then perform fin._cf_fail('bad_request'); end if;
  perform set_config('cy.fin_api', '1', true);
  insert into fin.conflict_override(boat_id, date, starts_at, ends_at, reason, others, granted_by, expires_at)
  values (v_boat, v_date, v_s, v_e, v_reason,
          fin._cf_hits(v_boat, v_date, v_start, v_dur, fin._cf_uuid(p, 'exclude_booking_id'), fin._cf_uuid(p, 'product_id'),
                       fin._cf_uuid(p, 'exclude_request_id'), false),
          v_uid, now() + interval '10 minutes')
  returning * into r;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return jsonb_build_object('id', r.id, 'starts_at', fin._cf_fmt(r.starts_at), 'ends_at', fin._cf_fmt(r.ends_at),
                            'expires_at', r.expires_at);
end $$;

create or replace function fin._cf_require_admin() returns void
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform fin._cf_actor();
  if not coalesce(public.app_is_admin(), false) then
    raise exception 'Tur arası tamponu yalnız yönetici görür ve değiştirir.' using errcode = '42501', constraint = 'crm_guard_fin_role';
  end if;
end $$;

create or replace function fin.conflict_settings() returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform fin._cf_require_admin();
  return jsonb_build_object('default', fin._cf_default(), 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'boat_id', s.boat_id, 'product_id', s.product_id, 'buffer_min', s.buffer_min,
                                        'updated_at', s.updated_at, 'updated_by', s.updated_by)
                     order by s.boat_id nulls first, s.product_id nulls first)
      from fin.conflict_setting s), '[]'::jsonb));
end $$;

-- Tampon yaz (buffer_min null = satırı sil, üst düzeye dön). S3: bütün yöneticiler; değişiklik geçmişte, sahip geri alır.
create or replace function fin.conflict_set_setting(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := fin._cf_actor();
  v_boat uuid := fin._cf_uuid(p, 'boat_id');
  v_product uuid := fin._cf_uuid(p, 'product_id');
  v_buf int;
  v_prev text := current_setting('cy.fin_api', true);
begin
  perform fin._cf_require_admin();
  if p ->> 'buffer_min' is not null then
    if jsonb_typeof(p -> 'buffer_min') <> 'number' or (p ->> 'buffer_min')::numeric <> trunc((p ->> 'buffer_min')::numeric)
       or (p ->> 'buffer_min')::numeric not between 0 and 240 then
      perform fin._cf_fail('bad_buffer');
    end if;
    v_buf := (p ->> 'buffer_min')::int;
  end if;
  if v_boat is not null and not exists (select 1 from public.boats bo where bo.id = v_boat) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_product is not null and not exists (select 1 from public.products pr where pr.id = v_product) then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform set_config('cy.fin_api', '1', true);
  if v_buf is null then
    delete from fin.conflict_setting s where s.boat_id is not distinct from v_boat and s.product_id is not distinct from v_product;
  else
    update fin.conflict_setting s set buffer_min = v_buf, updated_at = now(), updated_by = v_uid
     where s.boat_id is not distinct from v_boat and s.product_id is not distinct from v_product
       and s.buffer_min is distinct from v_buf;
    if not found and not exists (select 1 from fin.conflict_setting s
                                  where s.boat_id is not distinct from v_boat and s.product_id is not distinct from v_product) then
      insert into fin.conflict_setting(boat_id, product_id, buffer_min, updated_by) values (v_boat, v_product, v_buf, v_uid);
    end if;
  end if;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return fin.conflict_settings();
end $$;

-- Liste: yönetici hepsini; teknede ortak atamalı kişi kendi teknelerini; diğerleri 42501.
create or replace function fin.conflicts_list(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := fin._cf_actor();
  v_admin boolean := coalesce(public.app_is_admin(), false);
  v_boats uuid[];
  v_status text := coalesce(nullif(p ->> 'status', ''), 'open');
  v_boat uuid := fin._cf_uuid(p, 'boat_id');
  v_limit int := coalesce(nullif(p ->> 'limit', '')::int, 50);
  v_cur_at timestamptz; v_cur_id uuid;
  v_rows jsonb; v_ids uuid[]; v_next text;
begin
  if not v_admin then
    v_boats := array(select ba.boat_id from public.boat_assignments ba where ba.user_id = v_uid and ba.role::text = 'partner');
    if cardinality(v_boats) = 0 then
      raise exception 'Çakışma listesini yalnız yönetici ya da teknenin ortağı görür.' using errcode = '42501', constraint = 'crm_guard_fin_role';
    end if;
  end if;
  if v_status not in ('open', 'all') or v_limit < 1 or v_limit > 200 then perform fin._cf_fail('bad_request'); end if;
  if nullif(p ->> 'cursor', '') is not null then
    v_cur_at := split_part(p ->> 'cursor', '|', 1)::timestamptz;
    v_cur_id := split_part(p ->> 'cursor', '|', 2)::uuid;
  end if;
  v_ids := array(select c.id from fin.booking_conflict c
                   where (v_admin or c.boat_id = any(v_boats))
                     and (v_status = 'all' or c.resolved_at is null)
                     and (v_boat is null or c.boat_id = v_boat)
                     and (v_cur_at is null or (c.flagged_at, c.id) < (v_cur_at, v_cur_id))
                   order by c.flagged_at desc, c.id desc
                   limit v_limit + 1);
  if cardinality(v_ids) > v_limit then
    v_ids := v_ids[1:v_limit];
    select to_char(c.flagged_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || c.id::text into v_next
      from fin.booking_conflict c where c.id = v_ids[v_limit];
  end if;
  select coalesce(jsonb_agg(r.j order by r.flagged_at desc, r.id desc), '[]'::jsonb) into v_rows from (
    select c.id, c.flagged_at, jsonb_build_object(
      'id', c.id, 'booking_id', c.booking_id, 'booking_exists', b.id is not null, 'boat_id', c.boat_id, 'boat_name', bo.name,
      'date', c.date, 'starts_at', fin._cf_fmt(c.starts_at), 'ends_at', fin._cf_fmt(c.ends_at),
      'product_name', pr.name,
      'guest_name', case when public.app_can_access_boat(c.boat_id) then b.guest_name end,
      'booking_status', b.status::text,
      'others', coalesce((select jsonb_agg(jsonb_build_object(
          'source', o ->> 'source', 'starts_at', o ->> 'starts_at', 'ends_at', o ->> 'ends_at', 'tentative', (o ->> 'tentative')::boolean,
          'label', fin._cf_label(o ->> 'source', (o ->> 'id')::uuid, coalesce((o ->> 'tentative')::boolean, false)))
          || case when o ->> 'source' = 'booking' and public.app_can_access_boat(c.boat_id) then
               jsonb_build_object('booking_id', o -> 'id',
                                  'guest_name', (select ob.guest_name from public.bookings ob where ob.id = (o ->> 'id')::uuid))
             else '{}'::jsonb end)
          from jsonb_array_elements(c.others) o), '[]'::jsonb),
      'source', c.source, 'flagged_at', c.flagged_at, 'flagged_by', c.flagged_by,
      'resolved_at', c.resolved_at, 'resolved_by', c.resolved_by, 'note', c.note,
      'override_reason', ov.reason) as j
      from fin.booking_conflict c
      left join public.bookings b on b.id = c.booking_id
      left join public.boats bo on bo.id = c.boat_id
      left join public.products pr on pr.id = b.product_id
      left join fin.conflict_override ov on ov.id = c.override_id
     where c.id = any(v_ids)) r;
  return jsonb_build_object('rows', v_rows, 'next_cursor', v_next);
end $$;

create or replace function fin.conflict_resolve(p jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := fin._cf_actor();
  v_id uuid := fin._cf_uuid(p, 'id');
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_prev text := current_setting('cy.fin_api', true);
  c fin.booking_conflict;
begin
  if v_id is null then perform fin._cf_fail('bad_request'); end if;
  if v_note is not null and char_length(v_note) > 500 then perform fin._cf_fail('bad_reason'); end if;
  select * into c from fin.booking_conflict x where x.id = v_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if not (coalesce(public.app_is_admin(), false) or coalesce(public.app_boat_role(c.boat_id)::text = 'partner', false)) then
    raise exception 'Çakışmayı yalnız yönetici ya da teknenin ortağı çözüldü sayar.' using errcode = '42501', constraint = 'crm_guard_fin_role';
  end if;
  if c.resolved_at is not null then perform fin._cf_fail('already_resolved'); end if;
  perform set_config('cy.fin_api', '1', true);
  update fin.booking_conflict x set resolved_at = now(), resolved_by = v_uid, note = coalesce(v_note, x.note)
   where x.id = v_id returning * into c;
  perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
  return jsonb_build_object('ok', true, 'row', jsonb_build_object('id', c.id, 'booking_id', c.booking_id, 'resolved_at', c.resolved_at,
                                                                   'resolved_by', c.resolved_by, 'note', c.note));
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Bekçi (3 tablo): yalnız uç/tetikleyici fonksiyonları (cy.fin_api) yazar; tampon ayrıca sahip geri almasıyla (S3).
-- İzin ve işaret satırları silinmez. Tekne/ürün silinirken FK cascade (tetikleyici içinden) geçer.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function fin.conflict_table_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;   -- boats/products ON DELETE CASCADE
  if tg_table_name = 'conflict_setting' then
    if (coalesce(current_setting('cy.fin_api', true), '') = '1' or coalesce(current_setting('cy.undoing', true), '') = '1')
       and coalesce(public.app_is_admin(), false) then
      return coalesce(new, old);
    end if;
    raise exception 'Tampon yalnız Ayarlar''dan değişir.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'Çakışma kayıtları silinemez.' using errcode = '42501', constraint = 'crm_guard_fin_immutable';
  end if;
  if coalesce(current_setting('cy.fin_api', true), '') <> '1' then
    raise exception 'Çakışma kayıtları yalnız finans uçlarından yazılır.' using errcode = '42501', constraint = 'crm_guard_fin_direct';
  end if;
  return new;
end $$;

-- Yetkiler: 0032 fonksiyonları yalnız sahibine (constantine_user) açık. ADLA süzülür (0029'unkilere dokunulmaz).
do $$
declare f text;
begin
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cf\_%' or p.proname in ('conflict_buffer', 'find_conflicts', 'nearest_free', 'conflict_check',
                 'conflict_grant_override', 'conflict_settings', 'conflict_set_setting', 'conflicts_list', 'conflict_resolve',
                 'conflict_table_guard')) loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Denetim ve koruma (postgres olarak)
-- ─────────────────────────────────────────────────────────────────────────────
reset role;
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable) values
  ('fin', 'conflict_setting', '{id}', 'IUD', true),     -- S3: sahip geri alabilir
  ('fin', 'conflict_override', '{id}', 'IUD', false),
  ('fin', 'booking_conflict', '{id}', 'IUD', false)
on conflict (table_schema, table_name) do update set undoable = excluded.undoable, enabled = true
  where audit.tracked_table.undoable is distinct from excluded.undoable or audit.tracked_table.enabled is distinct from true;

do $$
declare t text;
begin
  foreach t in array array['conflict_setting', 'conflict_override', 'booking_conflict'] loop
    execute format('drop trigger if exists fin_conflict_guard on fin.%I', t);
    execute format('create trigger fin_conflict_guard before insert or update or delete on fin.%I
                      for each row execute function fin.conflict_table_guard()', t);
    execute format('drop trigger if exists zz_audit_change on fin.%I', t);
    execute format('create trigger zz_audit_change after insert or update or delete on fin.%I
                      for each row execute function audit.log_change()', t);
    execute format('drop trigger if exists zz_audit_truncate on fin.%I', t);
    execute format('create trigger zz_audit_truncate before truncate on fin.%I
                      for each statement execute function audit.forbid_truncate()', t);
  end loop;
end $$;

do $$
declare f text; t text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  foreach t in array array['conflict_setting', 'conflict_override', 'booking_conflict'] loop
    perform audit._guard_put('table', 'fin', t, '0032');
    perform audit._guard_put('trigger', 'fin', t || '.fin_conflict_guard', '0032');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_change', '0032');
    perform audit._guard_put('trigger', 'fin', t || '.zz_audit_truncate', '0032');
  end loop;
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'fin'::regnamespace
            and (p.proname like '\_cf\_%' or p.proname in ('conflict_buffer', 'find_conflicts', 'nearest_free', 'conflict_check',
                 'conflict_grant_override', 'conflict_settings', 'conflict_set_setting', 'conflicts_list', 'conflict_resolve',
                 'conflict_table_guard'))
            order by 1 loop
    perform audit._guard_put('function', 'fin', f, '0032');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0032: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
