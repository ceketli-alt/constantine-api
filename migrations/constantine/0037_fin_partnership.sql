-- 0037 — Finans F6 tabanı: tekne bazlı ortaklık tablosu ve hesaplaşma kuralı (3 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 4 §2, §9; PARCA-F6-UYGULAMA.md §3.1.
-- Önkoşul: 0019/0020 + 0023 (app_guard_version() >= 3), sahip katmanı 0024–0027 (audit.undo_apply, app_is_owner),
--   btree_gist eklentisinin sunucuda kullanılabilir olması. 0029'a (F1) BAĞIMLI DEĞİL: fin şemasını yoksa kendisi kurar.
--
-- NE YAPAR (davranış DEĞİŞMEZ: public tablolarına tetikleyici bağlamaz; tablo yalnız FIN_PARTNERSHIP=on iken API'den okunur)
--   1  btree_gist (public; yoksa kurulur ve 'fin 0037' yorumuyla işaretlenir; down yalnız işaretliyse kaldırır).
--   2  fin.partnership: tekne × ortak × yüzde × tarih aralığı (valid_to dahil, null = açık uçlu). Aynı tekne+ortak için
--      çakışan dönem yok (ertelenmiş exclude using gist).
--      fin.settlement_rule: tekne × tarih aralığı × "ortak dışı tahsilat/gider kime yazılır" (absorb). Teknede çakışma yok.
--   3  public.partner_transactions.boat_id uuid null (null = CONSTANTINE, eski davranış). Eski kod sütunu okumaz/yazmaz.
--   4  Yazma yalnız sahip: BEFORE bekçisi (42501 crm_guard_owner_fin_partnership; migration/psql bakımı = postgres geçer).
--      %100 kuralı: ertelenmiş CONSTRAINT TRIGGER (42501 crm_guard_fin_partnership_invariant) — her ortaklık gününde
--      oranlar toplamı 100, dönemler arası boşluk yok, tek kural ve kuralın kişisi o gün ortak. Sahip geri alması
--      (audit.undo_apply) da bu bekçiden geçer: tek satırlık geri alma kuralı bozacaksa COMMIT'te temiz reddedilir.
--      Yazma yolu fin.partnership_set(jsonb) (doğrulama P0001 kodlarıyla); okuma fin.partnership_list(uuid)
--      (görünürlük DB'de: sahip ya da settlement_view_access + (SA ya da teknede atama)).
--   5  Tohum: CONSTANTINE için settlement.ts:27-30 sabitlerindeki üç ortak 40/30/30 ve absorb kuralı (bugün
--      absorbs_unassigned = settlement.ts CANER_ID), valid_from 2026-01-01 (PARCA-F6 §10 S-1: canlıda Haziran öncesi
--      77 rezervasyon ve 16 gider var). SQL'de isim yok. Tetikleyicilerden ÖNCE yazılır (ilk kurulumda geçmiş satırı
--      yok). Tekne ya da profillerden biri yoksa notice ile atlanır (test kümesi).
--   6  Denetim: audit.tracked_table ('fin','partnership' | 'settlement_rule', undoable = true) + zz_audit_change /
--      zz_audit_truncate; 2 tablo + 8 tetikleyici + 7 fonksiyon adlarıyla audit.guarded_object'e (added_by '0037').
-- Hata: bekçi 42501 + constraint crm_guard_*; iş kuralı P0001 + message = kod (API mapFinDbError):
--   bad_request{field}, bad_pct, bad_partner, bad_boat, partnership_sum{sum}, absorb_not_partner, bad_range,
--   period_order{last_from}, no_change, partnership_invariant{violation}.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0037_fin_partnership.sql
-- Geri alma: 0037_fin_partnership.down.sql (tohum dışı satır ya da tekneli transfer varsa -v fin_drop_ok=1 + dışa aktarım).
-- Not: 0029 bu dosyadan SONRA yeniden çalıştırılırsa 0029'un fin döngüsü buradaki fonksiyonları added_by '0029' diye
--   yeniden etiketler; 0037'yi bir kez daha çalıştırmak etiketi düzeltir (0037 down ada göre de siler).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public.app_guard_version()') is null or public.app_guard_version() < 3 then
    raise exception '0037: app_guard_version() >= 3 gerekli (0019/0020/0023)';
  end if;
  if to_regprocedure('audit.undo_apply(jsonb,text,boolean,boolean,text)') is null then
    raise exception '0037: sahip katmanı (0027) yok';
  end if;
  if to_regprocedure('public.app_is_owner()') is null then
    raise exception '0037: sahip katmanı (0024 app_is_owner) yok';
  end if;
  if not exists (select 1 from pg_available_extensions where name = 'btree_gist') then
    raise exception '0037: btree_gist eklentisi sunucuda yok';
  end if;
end $$;

-- 1 btree_gist (postgres olarak; public'e — fin'e değil: 0029'un pronamespace='fin' döngüsü eklenti fonksiyonlarını yakalardı)
do $$ begin
  if not exists (select 1 from pg_extension where extname = 'btree_gist') then
    create extension btree_gist with schema public;
    comment on extension btree_gist is 'fin 0037';
  end if;
end $$;

-- 2 Şema ve tablolar
set local role constantine_user;
create schema if not exists fin;
revoke all on schema fin from public;
grant usage on schema fin to crm_audit;

create table if not exists fin.partnership (
  id uuid primary key default gen_random_uuid(),
  boat_id uuid not null references public.boats(id) on delete restrict,
  partner_profile_id uuid not null references public.profiles(id) on delete restrict,
  pct numeric(5,2) not null check (pct > 0 and pct <= 100),
  valid_from date not null,
  valid_to date,
  sort_order smallint not null default 0,
  note text check (note is null or length(note) <= 500),
  created_at timestamptz not null default now(),
  created_by uuid,
  constraint partnership_range check (valid_to is null or valid_to >= valid_from),
  constraint partnership_no_overlap exclude using gist (
    boat_id with =, partner_profile_id with =, daterange(valid_from, valid_to, '[]') with &&
  ) deferrable initially deferred
);
create index if not exists partnership_boat_from on fin.partnership (boat_id, valid_from);

create table if not exists fin.settlement_rule (
  id uuid primary key default gen_random_uuid(),
  boat_id uuid not null references public.boats(id) on delete restrict,
  valid_from date not null,
  valid_to date,
  absorb_to_profile_id uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  created_by uuid,
  constraint settlement_rule_range check (valid_to is null or valid_to >= valid_from),
  constraint settlement_rule_no_overlap exclude using gist (
    boat_id with =, daterange(valid_from, valid_to, '[]') with &&
  ) deferrable initially deferred
);
revoke all on fin.partnership, fin.settlement_rule from public;

-- 3 partner_transactions.boat_id (tablo sahibi constantine_user; varsayılan yok, null = CONSTANTINE)
alter table public.partner_transactions add column if not exists boat_id uuid references public.boats(id);

-- 4 Fonksiyonlar (hepsi security definer, search_path sabit, adlar şemalı; 0029'un fin._deny/_fail'i KULLANILMAZ)
create or replace function fin._pship_fail(p_code text, p_detail jsonb default null) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_detail is null then
    raise exception '%', p_code using errcode = 'P0001';
  end if;
  raise exception '%', p_code using errcode = 'P0001', detail = p_detail::text;
end $$;

-- Değişmez denetimi: ihlal yoksa null. Kırılım noktaları iki tablodaki valid_from ve valid_to + 1 (her kırılımdan sonraki
-- parça sabittir; gün gün gezilmez). Dönen metin kod:tarih[:değer] (kişisel veri yok).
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
    select count(*)::int, (array_agg(r.absorb_to_profile_id))[1] into n, a from fin.settlement_rule r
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

-- BEFORE I/U/D bekçisi: yazan sahip mi (migration tohumu ve psql bakımı postgres oturumuyla geçer).
create or replace function fin.pship_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if not public.app_is_owner() then
    raise exception 'Ortaklık tablosunu yalnız sahip değiştirebilir.'
      using errcode = '42501', constraint = 'crm_guard_owner_fin_partnership';
  end if;
  if tg_op = 'UPDATE' and (new.id, new.boat_id) is distinct from (old.id, old.boat_id) then
    raise exception 'Ortaklık satırının teknesi değiştirilemez.'
      using errcode = '42501', constraint = 'crm_guard_owner_fin_partnership';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

-- Ertelenmiş değişmez bekçisi (COMMIT'te). Mesajda iç ad yok (API ve sahip uçları mesajı gösterebilsin).
create or replace function fin.pship_invariant() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v text;
begin
  if tg_op = 'DELETE' then
    v := fin._pship_violation(old.boat_id);
  else
    v := fin._pship_violation(new.boat_id);
    if v is null and tg_op = 'UPDATE' and old.boat_id is distinct from new.boat_id then
      v := fin._pship_violation(old.boat_id);
    end if;
  end if;
  if v is not null then
    raise exception 'Ortaklık tablosu tutarsız kalır (%): her gün oranların toplamı 100 olmalı, her ortaklık gününde tek kural ve kuralın kişisi o gün ortak olmalı. Değişikliği bütün olarak geri alın.', v
      using errcode = '42501', constraint = 'crm_guard_fin_partnership_invariant';
  end if;
  return null;
end $$;

-- Görünürlük: sahip; ya da settlement_view_access + (SA ya da teknede atama). Claim istek bağlamından.
create or replace function fin._pship_can_view(p_boat uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select public.app_is_owner() or exists (
    select 1 from public.profiles p
     where p.id = public.app_active_uid() and p.settlement_view_access is true
       and (public.app_is_admin() or public.app_boat_role(p_boat) is not null))
$$;

create or replace function fin.partnership_list(p_boat uuid default null) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_owner boolean := public.app_is_owner();
  v_boats jsonb;
  v_writable jsonb := '[]'::jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
           'boat_id', b.id, 'boat_name', b.name,
           'periods', (
             select coalesce(jsonb_agg(jsonb_build_object(
                      'valid_from', to_char(g.valid_from, 'YYYY-MM-DD'),
                      'valid_to', to_char(g.valid_to, 'YYYY-MM-DD'),
                      'absorb_to', (select r.absorb_to_profile_id from fin.settlement_rule r
                                     where r.boat_id = b.id and r.valid_from <= g.valid_from
                                       and (r.valid_to is null or r.valid_to >= g.valid_from)
                                     order by r.valid_from desc limit 1),
                      'partners', (select coalesce(jsonb_agg(jsonb_build_object(
                                            'profile_id', p.partner_profile_id, 'name', coalesce(pr.full_name, ''),
                                            'pct', p.pct, 'sort_order', p.sort_order)
                                          order by p.sort_order, p.partner_profile_id), '[]'::jsonb)
                                     from fin.partnership p left join public.profiles pr on pr.id = p.partner_profile_id
                                    where p.boat_id = b.id and p.valid_from = g.valid_from))
                    order by g.valid_from), '[]'::jsonb)
               from (select p.valid_from,
                            case when bool_or(p.valid_to is null) then null else max(p.valid_to) end as valid_to
                       from fin.partnership p where p.boat_id = b.id group by p.valid_from) g))
         order by b.name, b.id), '[]'::jsonb)
    into v_boats
    from public.boats b
   where exists (select 1 from fin.partnership p where p.boat_id = b.id)
     and (p_boat is null or b.id = p_boat)
     and fin._pship_can_view(b.id);
  if v_owner then
    select coalesce(jsonb_agg(jsonb_build_object('boat_id', b.id, 'boat_name', b.name) order by b.name, b.id), '[]'::jsonb)
      into v_writable from public.boats b;
  end if;
  return jsonb_build_object('today', to_char((now() at time zone 'Europe/Istanbul')::date, 'YYYY-MM-DD'), 'is_owner', v_owner,
                            'boats', v_boats, 'writable_boats', v_writable);
end $$;

-- Sahibin tek yazma yolu. Yeni dönem açar (önceki açık dönemi valid_from − 1'de kapatır) ya da son dönemi düzeltir
-- (valid_from = son dönem başı). Son dönemden önce dönem açılmaz (period_order).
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

  v_v := fin._pship_violation(v_boat);
  if v_v is not null then
    perform fin._pship_fail('partnership_invariant', jsonb_build_object('violation', v_v));
  end if;

  return jsonb_build_object('ok', true, 'replaced', v_replaced, 'list', fin.partnership_list(v_boat));
end $$;

revoke all on function fin._pship_fail(text, jsonb), fin._pship_violation(uuid), fin.pship_guard(), fin.pship_invariant(),
  fin._pship_can_view(uuid), fin.partnership_list(uuid), fin.partnership_set(jsonb) from public;

-- 5 Tohum (tetikleyiciler bağlanmadan önce; isim yok — kimlikler settlement.ts:28-30 sabitleri)
do $$
declare
  b constant uuid := '222a10f8-6d66-41ec-9162-198d26d84cde';
  m constant uuid := '07fb3763-e2ce-4fde-ae29-398b586cdd6f';
  h constant uuid := '910ef3f9-c2e2-458f-a9b6-640191e599c8';
  c constant uuid := 'da35626e-4fb6-4515-81be-777e2ea66b49';
  v text;
begin
  if exists (select 1 from fin.partnership where boat_id = b) or exists (select 1 from fin.settlement_rule where boat_id = b) then
    return;
  end if;
  if not exists (select 1 from public.boats where id = b) then
    raise notice '0037: CONSTANTINE yok, tohum atlandı';
    return;
  end if;
  if (select count(*) from public.profiles where id in (m, h, c)) <> 3 then
    raise notice '0037: ortak profilleri yok, tohum atlandı';
    return;
  end if;
  insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from, sort_order)
  values (b, m, 40, date '2026-01-01', 1), (b, h, 30, date '2026-01-01', 2), (b, c, 30, date '2026-01-01', 3);
  insert into fin.settlement_rule(boat_id, valid_from, absorb_to_profile_id) values (b, date '2026-01-01', c);
  v := fin._pship_violation(b);
  if v is not null then
    raise exception '0037: tohum tutarsız: %', v;
  end if;
end $$;

-- 6 Denetim ve koruma (postgres olarak)
reset role;
insert into audit.tracked_table(table_schema, table_name, pk_cols, ops, undoable)
values ('fin', 'partnership', '{id}', 'IUD', true), ('fin', 'settlement_rule', '{id}', 'IUD', true)
on conflict (table_schema, table_name) do update set undoable = true, enabled = true
  where audit.tracked_table.undoable is distinct from true or audit.tracked_table.enabled is distinct from true;

drop trigger if exists fin_pship_guard on fin.partnership;
create trigger fin_pship_guard before insert or update or delete on fin.partnership
  for each row execute function fin.pship_guard();
drop trigger if exists fin_pship_invariant on fin.partnership;
create constraint trigger fin_pship_invariant after insert or update or delete on fin.partnership
  deferrable initially deferred for each row execute function fin.pship_invariant();
drop trigger if exists zz_audit_change on fin.partnership;
create trigger zz_audit_change after insert or update or delete on fin.partnership
  for each row execute function audit.log_change();
drop trigger if exists zz_audit_truncate on fin.partnership;
create trigger zz_audit_truncate before truncate on fin.partnership
  for each statement execute function audit.forbid_truncate();

drop trigger if exists fin_pship_guard on fin.settlement_rule;
create trigger fin_pship_guard before insert or update or delete on fin.settlement_rule
  for each row execute function fin.pship_guard();
drop trigger if exists fin_pship_invariant on fin.settlement_rule;
create constraint trigger fin_pship_invariant after insert or update or delete on fin.settlement_rule
  deferrable initially deferred for each row execute function fin.pship_invariant();
drop trigger if exists zz_audit_change on fin.settlement_rule;
create trigger zz_audit_change after insert or update or delete on fin.settlement_rule
  for each row execute function audit.log_change();
drop trigger if exists zz_audit_truncate on fin.settlement_rule;
create trigger zz_audit_truncate before truncate on fin.settlement_rule
  for each statement execute function audit.forbid_truncate();

do $$
declare f text;
begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);   -- regprocedure::text şemalı tip adlarıyla
  perform audit._guard_put('table', 'fin', 'partnership', '0037');
  perform audit._guard_put('table', 'fin', 'settlement_rule', '0037');
  foreach f in array array['partnership.fin_pship_guard', 'partnership.fin_pship_invariant', 'partnership.zz_audit_change',
                           'partnership.zz_audit_truncate', 'settlement_rule.fin_pship_guard', 'settlement_rule.fin_pship_invariant',
                           'settlement_rule.zz_audit_change', 'settlement_rule.zz_audit_truncate'] loop
    perform audit._guard_put('trigger', 'fin', f, '0037');
  end loop;
  -- adlarıyla açık liste (0029'daki pronamespace döngüsü 0029'un fonksiyonlarını 0037 diye yeniden etiketlerdi)
  foreach f in array array['fin._pship_fail(text,jsonb)', 'fin._pship_violation(uuid)', 'fin.pship_guard()', 'fin.pship_invariant()',
                           'fin._pship_can_view(uuid)', 'fin.partnership_list(uuid)', 'fin.partnership_set(jsonb)'] loop
    perform audit._guard_put('function', 'fin', f, '0037');
  end loop;
  if audit._guard_broken() is not null then
    raise exception '0037: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
