-- 0016 — Silinen kayıtların arşivi (29 Kas 2026, Mert: "evet, çevir")
--
-- Sorun: rezervasyon, gider, kanal mutabakatı ve ortak transferi "Sil" ile kalıcı gidiyordu;
-- kimin/ne zaman sildiği hiçbir yerde yoktu. Ölçüm (29 Kas): activity_events'teki
-- booking_created hedeflerinden 267'si, expense_created hedeflerinden 83'ü (₺281.850) artık
-- tabloda yok; geri almanın tek yolu 14 günlük/8 haftalık gece yedeğiydi.
--
-- Çözüm (okuma sorgularına DOKUNMADAN): BEFORE DELETE tetikleyicisi satırın tamamını
-- deleted_records'a JSON olarak yazar (+ silen kullanıcı, rol, zaman). Ekranlar ve raporlar
-- eskisi gibi çalışır, silinen kayıt yine listelerden kalkar. Silme olayı activity_events'e
-- 0 puanla düşer → Denetim Kaydı ekranında "Rezervasyon silindi" vb. görünür (etiketler
-- activity_weights'ten).
-- Geri alma: select restore_deleted_record(<deleted_records.id>);  (yalnız super_admin ya da psql)
--
-- Kapsam: bookings (+ cascade ile giden booking_extras), expenses, channel_settlements,
-- partner_transactions.
-- Arşiv kendisi korunur: deleted_records'tan silme ve içerik değiştirme reddedilir
-- (yalnız restore fonksiyonu restored_* alanlarını doldurabilir).
--
-- Uygulama: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' -f bu_dosya
-- (nesneler constantine_user sahipliğinde kalsın diye).

begin;

create table if not exists public.deleted_records (
  id           bigserial primary key,
  table_name   text        not null,
  record_id    uuid,
  row_data     jsonb       not null,
  deleted_by   uuid,                       -- auth.uid(); NULL = sunucu içi iş / psql
  deleted_role text,
  deleted_at   timestamptz not null default now(),
  restored_at  timestamptz,
  restored_by  uuid
);
create index if not exists deleted_records_table_time_idx on public.deleted_records (table_name, deleted_at desc);
create index if not exists deleted_records_record_idx on public.deleted_records (record_id);

-- 1) Silmeden önce arşivle
create or replace function public.trg_archive_before_delete()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  v_row  jsonb := to_jsonb(old);
  v_meta jsonb;
  v_event text;
  v_target text;
begin
  insert into deleted_records (table_name, record_id, row_data, deleted_by, deleted_role)
  values (tg_table_name, nullif(v_row->>'id','')::uuid, v_row, v_uid,
          nullif(current_setting('request.jwt.claim.role', true), ''));

  -- Denetim kaydı (booking_extras cascade'i gürültü olmasın diye loglanmaz)
  v_event := case tg_table_name
    when 'bookings' then 'booking_deleted'
    when 'expenses' then 'expense_deleted'
    when 'channel_settlements' then 'settlement_deleted'
    when 'partner_transactions' then 'partner_transfer_deleted'
  end;
  v_target := case tg_table_name
    when 'bookings' then 'booking'
    when 'expenses' then 'expense'
    when 'channel_settlements' then 'settlement'
    when 'partner_transactions' then 'partner_transaction'
  end;
  if v_event is not null and v_uid is not null and exists (select 1 from profiles where id = v_uid) then
    v_meta := jsonb_strip_nulls(jsonb_build_object(
      'date', coalesce(v_row->>'date', v_row->>'occurred_at'),
      'guest_name', v_row->>'guest_name',
      'category', v_row->>'category',
      'amount_try', coalesce(v_row->'amount_try', v_row->'total_price_try', v_row->'amount'),
      'description', left(coalesce(v_row->>'description', v_row->>'note'), 120)
    ));
    perform fn_log_activity(v_uid, v_event, v_target, nullif(v_row->>'id','')::uuid,
                            nullif(v_row->>'boat_id','')::uuid, v_meta);
  end if;
  return old;
end;
$function$;

do $$
declare t text;
begin
  foreach t in array array['bookings','booking_extras','expenses','channel_settlements','partner_transactions'] loop
    execute format('drop trigger if exists archive_before_delete on public.%I', t);
    execute format('create trigger archive_before_delete before delete on public.%I
                    for each row execute function public.trg_archive_before_delete()', t);
  end loop;
end $$;

-- 2) Arşivin kendisini koru
create or replace function public.trg_deleted_records_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if tg_op = 'DELETE' then
    raise exception 'Silinen kayıt arşivi silinemez';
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

drop trigger if exists deleted_records_guard on public.deleted_records;
create trigger deleted_records_guard before update or delete on public.deleted_records
  for each row execute function public.trg_deleted_records_guard();

-- 3) Geri alma (rezervasyonla birlikte aynı anda giden ekstralar da döner)
create or replace function public.restore_deleted_record(p_id bigint)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid  uuid := auth.uid();
  r      deleted_records%rowtype;
  x      deleted_records%rowtype;
  n_extra int := 0;
begin
  if v_uid is not null and not exists (select 1 from profiles where id = v_uid and role = 'super_admin') then
    raise exception 'Geri alma yalnız yönetici (super_admin) içindir';
  end if;
  select * into r from deleted_records where id = p_id for update;
  if not found then raise exception 'Arşiv kaydı yok: %', p_id; end if;
  if r.restored_at is not null then raise exception 'Bu kayıt zaten geri alınmış (%).', r.restored_at; end if;
  if r.table_name not in ('bookings','booking_extras','expenses','channel_settlements','partner_transactions') then
    raise exception 'Desteklenmeyen tablo: %', r.table_name;
  end if;

  perform set_config('cy.restoring', '1', true);
  execute format('insert into public.%I select * from jsonb_populate_record(null::public.%I, $1)', r.table_name, r.table_name)
    using r.row_data;
  update deleted_records set restored_at = now(), restored_by = v_uid where id = r.id;

  if r.table_name = 'bookings' then
    -- Silinirken Google takvim etkinliği de silinmişti; eski id'yi taşımasın.
    -- Takvime yeniden basmak için Ayarlar'daki takvim backfill aracı (google_event_id IS NULL).
    update public.bookings set google_event_id = null, google_calendar_id = null, google_synced_at = null
     where id = r.record_id;
    for x in select * from deleted_records
              where table_name = 'booking_extras' and restored_at is null
                and row_data->>'booking_id' = r.record_id::text
                and deleted_at = r.deleted_at
    loop
      insert into public.booking_extras select * from jsonb_populate_record(null::public.booking_extras, x.row_data);
      update deleted_records set restored_at = now(), restored_by = v_uid where id = x.id;
      n_extra := n_extra + 1;
    end loop;
  end if;

  -- INSERT tetikleyicileri "oluşturuldu" olayını ve puanını ikinci kez yazdı; onu geri çek.
  delete from activity_events
   where target_id = r.record_id
     and event_type in ('booking_created','expense_created','extra_added')
     and created_at = now();
  perform set_config('cy.restoring', '', true);

  return format('%s geri alındı (%s)%s', r.table_name, r.record_id,
                case when n_extra > 0 then format(' + %s ekstra', n_extra) else '' end);
end;
$function$;

-- 4) Denetim Kaydı etiketleri (0 puan: silmek puan kazandırmaz/kaybettirmez)
insert into activity_weights (event_type, category, points, label_tr, description) values
  ('booking_deleted',          'light', 0, 'Rezervasyon silindi',      'Kayıt deleted_records arşivinde; geri alınabilir'),
  ('expense_deleted',          'light', 0, 'Gider silindi',            'Kayıt deleted_records arşivinde; geri alınabilir'),
  ('settlement_deleted',       'light', 0, 'Kanal mutabakatı silindi', 'Kayıt deleted_records arşivinde; geri alınabilir'),
  ('partner_transfer_deleted', 'light', 0, 'Ortak transferi silindi',  'Kayıt deleted_records arşivinde; geri alınabilir')
on conflict (event_type) do nothing;

commit;
