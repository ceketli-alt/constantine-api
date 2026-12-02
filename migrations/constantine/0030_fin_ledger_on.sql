-- 0030 — Finans F1 açma migration'ı: rezervasyon ödeme sütunları yalnız hareket kaydından değişir (2 Ara 2026)
-- Dayanak: SPEC-FIN.md Sürüm 2 §4.5, §4.7; PARCA-1-UYGULAMA.md §3.3. Önkoşul: 0029.
-- DB tarafındaki "bayrak" budur: kapamak = 0030_fin_ledger_on.down.sql.
--
-- NE YAPAR (public.bookings üstüne iki tetikleyici; ikisi de security definer, search_path = pg_catalog, pg_temp)
--   fin_ledger_guard (BEFORE INSERT OR UPDATE, satır başına) → fin.bookings_ledger_guard():
--     - claim yok (eşitleme, sistem işleri) ya da cy.fin_mirror = '1' (özet yazımı) → geç
--     - INSERT: cy.restoring / cy.undoing → geç; aksi halde ödemeli yeni satır → crm_guard_fin_ledger_insert
--     - UPDATE: 10 ödeme sütunundan biri değişirse → crm_guard_fin_ledger (rol ne olursa olsun, sahip geri alması dahil);
--       canlı hareket varken para birimi → crm_guard_fin_currency; başka para birimli canlı hareket varken kur →
--       crm_guard_fin_rate; geri alma (cy.undoing) paralı rezervasyonu iptal edemez → crm_guard_fin_undo_cancel.
--     remaining_due_date ve collection_skip_* serbest. Satırı DEĞİŞTİRMEZ (yalnız geçirir ya da reddeder).
--   fin_ledger_resync (AFTER UPDATE OF total_price, exchange_rate) → fin.bookings_ledger_resync(): değer gerçekten
--     değiştiyse ve hareket varsa özet yeniden yazılır (form, Manifest hızlı fiyat, sahip geri alması hepsi).
-- Sıra: crm_guard_rls (crm_guard_bookings) ada göre önce çalışır; talep satırının ödeme alanlarını o sıfırladığı için
-- talep INSERT'i bu bekçiyi geçer.
--
-- UYGULAMA (postgres olarak; FIN_LEDGER=on + restart'tan SONRA birkaç dakika içinde):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0030_fin_ledger_on.sql
-- Geri alma: 0030_fin_ledger_on.down.sql (önce, sonra bayrak kapatılır).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
do $$ begin
  if to_regclass('fin.movement') is null or to_regprocedure('fin.apply_booking_summary(uuid)') is null then
    raise exception '0030: önce 0029';
  end if;
end $$;
set local role constantine_user;

create or replace function fin.bookings_ledger_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  bad text[];
  v_live boolean;
begin
  if public.app_claim_state() = 'none' then return new; end if;            -- eşitleme, sistem işleri
  if coalesce(current_setting('cy.fin_mirror', true), '') = '1' then return new; end if;
  if tg_op = 'INSERT' then
    if coalesce(current_setting('cy.restoring', true), '') = '1'
       or coalesce(current_setting('cy.undoing', true), '') = '1' then return new; end if;
    if new.payment_status::text <> 'pending' or coalesce(new.deposit_amount, 0) <> 0
       or new.payment_collector_id is not null or new.deposit_collector_id is not null
       or new.remaining_collector is not null or new.payment_date is not null or new.deposit_date is not null then
      raise exception 'Yeni rezervasyon ödemesiz kaydedilir; tahsilatı kayıttan sonra Tahsilatlar panelinden girin.'
        using errcode = '42501', constraint = 'crm_guard_fin_ledger_insert';
    end if;
    return new;
  end if;
  bad := array(select c from unnest(fin._ledger_cols()) c
               where (to_jsonb(new) -> c) is distinct from (to_jsonb(old) -> c));
  if cardinality(bad) > 0 then
    raise exception 'Tahsilatlar hareket kaydında; Tahsilatlar panelinden girin.'
      using errcode = '42501', constraint = 'crm_guard_fin_ledger', column = bad[1];
  end if;
  v_live := exists (select 1 from fin.movement m where m.booking_id = new.id and m.kind <> 'reversal'
                    and not exists (select 1 from fin.movement r where r.reverses_id = m.id));
  if v_live and new.currency is distinct from old.currency then
    raise exception 'Önce tahsilatları ters kaydedin; para birimi tahsilat varken değişmez.'
      using errcode = '42501', constraint = 'crm_guard_fin_currency', column = 'currency';
  end if;
  if new.exchange_rate is distinct from old.exchange_rate and exists (
       select 1 from fin.movement m where m.booking_id = new.id and m.kind <> 'reversal'
         and m.currency <> new.currency
         and not exists (select 1 from fin.movement r where r.reverses_id = m.id)) then
    raise exception 'Başka para birimiyle tahsilat varken kur değişmez; önce o tahsilatı ters kaydedin.'
      using errcode = '42501', constraint = 'crm_guard_fin_rate', column = 'exchange_rate';
  end if;
  if coalesce(current_setting('cy.undoing', true), '') = '1' and v_live
     and new.status::text = 'cancelled' and old.status::text <> 'cancelled' then
    raise exception 'Tahsilatı olan rezervasyonun oluşturulması geri alınamaz; önce tahsilatları ters kaydedin.'
      using errcode = '42501', constraint = 'crm_guard_fin_undo_cancel', column = 'status';
  end if;
  return new;
end $$;

create or replace function fin.bookings_ledger_resync() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if coalesce(current_setting('cy.fin_mirror', true), '') = '1' then return null; end if;
  if (new.total_price, new.exchange_rate) is not distinct from (old.total_price, old.exchange_rate) then return null; end if;
  if exists (select 1 from fin.movement m where m.booking_id = new.id) then
    perform fin.apply_booking_summary(new.id);
  end if;
  return null;
end $$;

revoke all on function fin.bookings_ledger_guard() from public;
revoke all on function fin.bookings_ledger_resync() from public;

reset role;
drop trigger if exists fin_ledger_guard on public.bookings;
create trigger fin_ledger_guard before insert or update on public.bookings
  for each row execute function fin.bookings_ledger_guard();
drop trigger if exists fin_ledger_resync on public.bookings;
create trigger fin_ledger_resync after update of total_price, exchange_rate on public.bookings
  for each row execute function fin.bookings_ledger_resync();
do $$ begin
  perform audit._guard_put('function', 'fin', 'fin.bookings_ledger_guard()', '0030');
  perform audit._guard_put('function', 'fin', 'fin.bookings_ledger_resync()', '0030');
  perform audit._guard_put('trigger', 'public', 'bookings.fin_ledger_guard', '0030');
  perform audit._guard_put('trigger', 'public', 'bookings.fin_ledger_resync', '0030');
  if audit._guard_broken() is not null then
    raise exception '0030: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
