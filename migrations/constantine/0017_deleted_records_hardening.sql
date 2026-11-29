-- 0017 — Silinen kayıt arşivi sıkılaştırma (29 Kas 2026, 0016'nın bağımsız kod incelemesi)
--
-- 1) deleted_records'a dışarıdan (REST) sahte satır eklenemesin: INSERT yalnız arşiv
--    tetikleyicisinin açtığı cy.archiving bayrağıyla olur. (API tarafında da tablo
--    REST'e yazmaya kapalı, okumaya yalnız super_admin — middleware.ts.)
-- 2) Geri alma şema değişikliğine dayanıklı: yalnız arşivlenen JSON'da bulunan ve
--    hesaplanmayan kolonlar yazılır; sonradan eklenen kolonlar kendi varsayılanını alır.
-- 3) Rezervasyonla geri gelen ekstraların "ekstra eklendi" olayı/puanı da geri çekilir.
--
-- Uygulama: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' -f bu_dosya

begin;

-- 1) Arşiv tetikleyicisi bayrağı açar/kapatır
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
  perform set_config('cy.archiving', '1', true);
  insert into deleted_records (table_name, record_id, row_data, deleted_by, deleted_role)
  values (tg_table_name, nullif(v_row->>'id','')::uuid, v_row, v_uid,
          nullif(current_setting('request.jwt.claim.role', true), ''));
  perform set_config('cy.archiving', '', true);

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

create or replace function public.trg_deleted_records_insert_guard()
 returns trigger
 language plpgsql
 set search_path to 'public'
as $function$
begin
  if current_setting('cy.archiving', true) is distinct from '1' then
    raise exception 'Silinen kayıt arşivine elle satır eklenemez';
  end if;
  return new;
end;
$function$;

drop trigger if exists deleted_records_insert_guard on public.deleted_records;
create trigger deleted_records_insert_guard before insert on public.deleted_records
  for each row execute function public.trg_deleted_records_insert_guard();

-- 2) Şemaya dayanıklı satır geri yazma
create or replace function public._restore_archived_row(p_table text, p_data jsonb)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_cols text;
begin
  select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position)
    into v_cols
    from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = p_table
     and c.is_generated = 'NEVER' and p_data ? c.column_name;
  if v_cols is null then raise exception 'Geri yazılacak kolon yok: %', p_table; end if;
  execute format('insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1)',
                 p_table, v_cols, v_cols, p_table)
    using p_data;
end;
$function$;
revoke all on function public._restore_archived_row(text, jsonb) from public;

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
  v_ids  uuid[];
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
  perform _restore_archived_row(r.table_name, r.row_data);
  update deleted_records set restored_at = now(), restored_by = v_uid where id = r.id;
  v_ids := array[r.record_id];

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
      perform _restore_archived_row('booking_extras', x.row_data);
      update deleted_records set restored_at = now(), restored_by = v_uid where id = x.id;
      v_ids := v_ids || x.record_id;
      n_extra := n_extra + 1;
    end loop;
  end if;

  -- INSERT tetikleyicileri "oluşturuldu/eklendi" olayını ve puanını ikinci kez yazdı; geri çek.
  delete from activity_events
   where target_id = any(v_ids)
     and event_type in ('booking_created','expense_created','extra_added')
     and created_at = now();
  perform set_config('cy.restoring', '', true);

  return format('%s geri alındı (%s)%s', r.table_name, r.record_id,
                case when n_extra > 0 then format(' + %s ekstra', n_extra) else '' end);
end;
$function$;

commit;
