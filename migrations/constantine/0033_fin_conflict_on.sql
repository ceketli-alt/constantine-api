-- 0033 — Finans F3 açma migration'ı: çakışan rezervasyon kaydı DB'de durur (3 Ara 2026)
-- Dayanak: SPEC-FIN.md Sürüm 4 §6.3; PARCA-F3-UYGULAMA.md §4.6. Önkoşul: 0032.
-- DB tarafındaki "bayrak" budur: kapamak = 0033_fin_conflict_on.down.sql (veri değişmez).
--
-- NE YAPAR: public.bookings üstüne tek tetikleyici
--   fin_bookings_conflict_guard (BEFORE INSERT OR UPDATE OF boat_id, date, start_time, duration_hours, status,
--   approval_status; satır başına) → fin.bookings_conflict_guard() (security definer, search_path pg_catalog, pg_temp):
--     1  tekne ya da tarih yok → geç
--     2  geçmiş tarih (İstanbul günü) → geç (canlıda 208 geçmiş çakışan çift; dokunulmaz)
--     3  iptal / reddedilmiş → geç
--     4  UPDATE: tekne/tarih/saat/süre değişmediyse ve iptalden/retten çıkış ya da onay (pending → başka) değilse → geç
--     5  sistem yazarı: claim yok (eşitleme) / cy.undoing / cy.restoring / cy.sync_import → işaretle + yöneticilere bildir, geç
--     6  talep satırı (approval_status = 'pending', claim'li) → geç (kontrol onayda)
--     7  tekne başına işlem kilidi (aynı teknede eşzamanlı iki kayıt ikisi de "boş" görmesin)
--     8  cy.fin_conflict_request (API, acente onayında): onaylanan talep hariç tutulur
--     9  çakışma yoksa → geç
--    10  yönetici ya da teknenin ortağının 10 dk'lık, aralığı kapsayan, kullanılmamış izni → tüket, kaydet, geç
--    11  aksi halde 23P01 + constraint crm_guard_fin_conflict, Türkçe mesaj (tur ürün adı + saat + en yakın boş saat;
--        misafir adı YOK), detail = {"hits":[...], "buffer_min":B, "nearest":"YYYY-MM-DDTHH:MI"|null}
--   Satırı DEĞİŞTİRMEZ. Sıra (ada göre): crm_guard_rls → fin_bookings_conflict_guard → fin_ledger_guard.
--
-- UYGULAMA (postgres olarak; FIN_CONFLICT=on + restart'tan SONRA birkaç dakika içinde; önce ops/fin-conflict-precheck.sql):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0033_fin_conflict_on.sql
-- Geri alma: 0033_fin_conflict_on.down.sql (önce bu, sonra bayrak kapatılır).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
do $$ begin
  if to_regclass('fin.conflict_setting') is null
     or to_regprocedure('fin.find_conflicts(uuid,date,time without time zone,numeric,uuid,uuid,uuid,boolean)') is null then
    raise exception '0033: önce 0032';
  end if;
end $$;
set local role constantine_user;

create or replace function fin.bookings_conflict_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_sys text;
  v_req uuid;
  v_hits jsonb;
  v_uid uuid;
  v_s timestamp; v_e timestamp;
  v_ov fin.conflict_override;
  v_near timestamp;
  v_prev text;
  v_own boolean;
begin
  if new.boat_id is null or new.date is null then return new; end if;
  if new.date < fin._cf_today() then return new; end if;
  if new.status::text = 'cancelled' or new.approval_status = 'rejected' then return new; end if;
  if tg_op = 'UPDATE' then
    if (new.boat_id, new.date, new.start_time, new.duration_hours) is not distinct from (old.boat_id, old.date, old.start_time, old.duration_hours)
       and old.status::text <> 'cancelled'
       and old.approval_status is distinct from 'rejected'
       and not (old.approval_status = 'pending' and new.approval_status is distinct from 'pending') then
      return new;
    end if;
  end if;
  v_sys := case when public.app_claim_state() = 'none' then 'sync'
                when coalesce(current_setting('cy.undoing', true), '') = '1' then 'undo'
                when coalesce(current_setting('cy.restoring', true), '') = '1' then 'restore'
                when coalesce(current_setting('cy.sync_import', true), '') = '1' then 'import' end;
  if v_sys is null and new.approval_status = 'pending' then return new; end if;

  perform pg_advisory_xact_lock(hashtextextended('fin_conflict:' || new.boat_id::text, 0));

  if coalesce(current_setting('cy.fin_conflict_request', true), '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_req := current_setting('cy.fin_conflict_request', true)::uuid;
  end if;
  -- Adayın kendi Google kopyası yalnız Google'dan gelen yazarda aranır (içe aktarma / eşitleme). Kullanıcı düzenlemesinde
  -- kopya kayıtlı (eski) satırın push'udur; app_busy_source + fin._cf_busy onu eski satırla atlar. Yeni başlangıçta
  -- aranırsa ortağın aynı dakikada başlayan turu "kendi kopyası" sayılıp gizlenirdi.
  v_own := new.google_event_id is not null and v_sys in ('import', 'sync');
  v_hits := fin._cf_hits(new.boat_id, new.date, new.start_time, new.duration_hours, new.id, new.product_id, v_req, v_own);
  if jsonb_array_length(v_hits) = 0 then return new; end if;

  if v_sys is not null then
    perform fin._cf_flag(new, v_hits, v_sys);
    return new;
  end if;

  v_uid := public.app_active_uid();
  select i.starts_at, i.ends_at into v_s, v_e from fin._cf_interval(new.boat_id, new.date, new.start_time, new.duration_hours) i;
  if v_uid is not null and fin._cf_can_override(new.boat_id) then
    v_prev := current_setting('cy.fin_api', true);
    perform set_config('cy.fin_api', '1', true);
    update fin.conflict_override o set consumed_at = now(), consumed_booking_id = new.id
     where o.id = (select x.id from fin.conflict_override x
                    where x.granted_by = v_uid and x.boat_id = new.boat_id and x.consumed_at is null
                      and x.expires_at > now() and x.starts_at <= v_s and x.ends_at >= v_e
                    order by x.created_at desc limit 1 for update)
    returning o.* into v_ov;
    if v_ov.id is not null then
      insert into fin.booking_conflict(booking_id, boat_id, date, starts_at, ends_at, other_ids, others, source, override_id,
                                       flagged_by, resolved_at, resolved_by, note)
      values (new.id, new.boat_id, new.date, v_s, v_e,
              array(select (h ->> 'id')::uuid from jsonb_array_elements(v_hits) h), v_hits, 'override', v_ov.id,
              v_uid, now(), v_uid, v_ov.reason);
    end if;
    perform set_config('cy.fin_api', coalesce(v_prev, ''), true);
    if v_ov.id is not null then return new; end if;
  end if;

  v_near := fin.nearest_free(new.boat_id, new.date, new.start_time, new.duration_hours, new.id, new.product_id, v_req, v_own);
  raise exception '%', fin._cf_message(v_hits, v_near)
    using errcode = '23P01', constraint = 'crm_guard_fin_conflict',
          detail = jsonb_build_object('hits', v_hits, 'buffer_min', (v_hits -> 0 ->> 'buffer_min')::int,
                                      'nearest', case when v_near is null then null else fin._cf_fmt(v_near) end)::text;
end $$;

revoke all on function fin.bookings_conflict_guard() from public;

reset role;
drop trigger if exists fin_bookings_conflict_guard on public.bookings;
create trigger fin_bookings_conflict_guard
  before insert or update of boat_id, date, start_time, duration_hours, status, approval_status
  on public.bookings for each row execute function fin.bookings_conflict_guard();
do $$ begin
  perform audit._guard_put('function', 'fin', 'fin.bookings_conflict_guard()', '0033');
  perform audit._guard_put('trigger', 'public', 'bookings.fin_bookings_conflict_guard', '0033');
  if audit._guard_broken() is not null then
    raise exception '0033: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
