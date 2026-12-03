-- 0035 — Finans F4 açma migration'ı: iptal, iptalden çıkış, silme ve tutar değişikliği yalnız F4 akışından (3 Ara 2026)
-- Dayanak: SPEC-FIN.md Sürüm 4 §7.3; PARCA-F4-UYGULAMA.md §4.6. Önkoşul: 0034.
-- DB tarafındaki "bayrak" budur: kapamak = 0035_fin_cancel_on.down.sql (veri değişmez).
--
-- NE YAPAR: üç tetikleyici (hepsi BEFORE, satır başına; fonksiyonlar security definer, search_path pg_catalog, pg_temp)
--   fin_bookings_cancel_guard (public.bookings, BEFORE UPDATE OR DELETE) → fin.bookings_cancel_guard():
--     - claim yok (eşitleme, gece işleri, takvim damgaları) → geç
--     - DELETE: sahip geri alması / arşivden geri yükleme → geç; yönetici değilse crm_guard_fin_delete; hareketi ya da eski
--       ödeme sütunu olan rezervasyon yönetici için de crm_guard_fin_delete_money (FK 23503 yerine dostça); bekleyen iptal /
--       değişiklik talebi olan crm_guard_fin_delete_pending (koşul fin._cx_delete_block, cancel_state.deletable ile aynı)
--     - cy.fin_mirror (F1 özet / fiyat yazımı) → geç
--     - iptalden çıkış: cy.fin_cancel → geç; sahip geri alması canlı iade/iadesiz satırı varken crm_guard_fin_undo_revert;
--       aksi halde crm_guard_fin_cancel ("Geri al'ı kullanın")
--     - iptale giriş: cy.fin_cancel ya da sahip geri alması değilse crm_guard_fin_cancel (istisna: başka teknedeki
--       talebin sahibi kendi bekleyen, parasız talebini geri çeker; 0020 v3 yolu)
--     - canlı hareketli rezervasyonda yönetici dışı tutar / pay / para birimi / kur / tekne değişikliği → crm_guard_fin_change
--       (cy.fin_change = onaylı değişiklik talebi ve "ilk fiyat" muafiyeti hariç; PARCA-F4 §10 S-7)
--   fin_expenses_cancel_guard (public.expenses, BEFORE UPDATE OR DELETE): onaylı gider yalnız iptal talebiyle başka duruma
--     geçer (approved → pending dahil, S-11); F4 ile iptal edilmiş (onaylı talepli) reddedilmiş gider yalnız "Geri al"la
--     açılır; DELETE yalnız yönetici.
--   fin_movement_cancelled_guard (fin.movement, BEFORE INSERT): iptal edilmiş rezervasyonda hareket yalnız iptal akışıyla
--     (iptalden sonra kaynak tahsilatın "Düzelt"le ters kaydedilip iade/iadesiz satırlarının havada kalmasını önler).
--   Satırı DEĞİŞTİRMEZ. Sıra (ada göre): bookings BEFORE UPDATE crm_guard_rls → fin_bookings_cancel_guard →
--   fin_bookings_conflict_guard → fin_ledger_guard (REST'ten cancelled → confirmed çakışma değil "Geri al" mesajı alır);
--   BEFORE DELETE archive_before_delete → fin_bookings_cancel_guard (ret işlemi arşiv satırıyla birlikte geri alır).
--
-- UYGULAMA (postgres olarak; FIN_CANCEL=on + restart'tan SONRA birkaç dakika içinde; önce ops/fin-cancel-precheck.sql):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0035_fin_cancel_on.sql
-- Geri alma: 0035_fin_cancel_on.down.sql (önce bu, sonra bayrak kapatılır).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
do $$ begin
  if to_regclass('fin.cancel_request') is null or to_regprocedure('fin._cx_live(uuid)') is null
     or to_regprocedure('fin._cx_delete_block(public.bookings)') is null then
    raise exception '0035: önce 0034';
  end if;
end $$;
set local role constantine_user;

create or replace function fin.bookings_cancel_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_undo boolean;
  bad text[];
  v_role text;
  v_block text;
begin
  if public.app_claim_state() = 'none' then return coalesce(new, old); end if;      -- eşitleme, gece işleri, takvim damgaları
  if tg_op = 'DELETE' then
    if coalesce(current_setting('cy.undoing', true), '') = '1'
       or coalesce(current_setting('cy.restoring', true), '') = '1' then return old; end if;
    if not coalesce(public.app_is_admin(), false) then
      raise exception 'Rezervasyonu yalnız yönetici silebilir; ''İptal et''i kullanın.'
        using errcode = '42501', constraint = 'crm_guard_fin_delete';
    end if;
    -- Koşul tek yerde (fin._cx_delete_block; FE ön kontrolü cancel_state.deletable ile aynısını okur, inceleme R4).
    v_block := fin._cx_delete_block(old);
    if v_block = 'crm_guard_fin_delete_money' then
      raise exception 'Parası olan rezervasyon silinemez; önce iptal edin.'
        using errcode = '42501', constraint = 'crm_guard_fin_delete_money';
    elsif v_block = 'crm_guard_fin_delete_pending' then
      raise exception 'Bekleyen talebi olan rezervasyon silinemez; önce talebi sonuçlandırın (Finans › Onaylar).'
        using errcode = '42501', constraint = 'crm_guard_fin_delete_pending';
    end if;
    return old;
  end if;
  if coalesce(current_setting('cy.fin_mirror', true), '') = '1' then return new; end if;   -- F1 özet / fiyat yazımı
  v_undo := coalesce(current_setting('cy.undoing', true), '') = '1';

  -- iptalden çıkış
  if old.status::text = 'cancelled' and new.status is distinct from old.status
     and coalesce(current_setting('cy.fin_cancel', true), '') <> '1' then
    if v_undo then
      if exists (select 1 from fin.movement m where m.booking_id = old.id and m.kind in ('refund','forfeit')
                   and not exists (select 1 from fin.movement r where r.reverses_id = m.id)) then
        raise exception 'Onaylı iptal yalnız ''Geri al'' ile çevrilir (iade satırları ters kaydedilir).'
          using errcode = '42501', constraint = 'crm_guard_fin_undo_revert', column = 'status';
      end if;
    else
      raise exception 'İptal edilmiş rezervasyon formdan açılamaz; ''Geri al''ı kullanın.'
        using errcode = '42501', constraint = 'crm_guard_fin_cancel', column = 'status';
    end if;
  end if;

  -- iptale giriş. İstisna (inceleme R2): başka teknede talep açan kişi (o teknede rolü yok) kendi BEKLEYEN, parasız talebini
  -- geri çeker (0020 crm_guard_bookings v3'ün izin verdiği yol; FE'de talep sahibine "İptal" seçeneği kalır).
  if new.status::text = 'cancelled' and old.status::text is distinct from 'cancelled'
     and coalesce(current_setting('cy.fin_cancel', true), '') <> '1' and not v_undo
     and not (old.approval_status::text = 'pending' and old.requested_by is not null
              and old.requested_by = public.app_active_uid()
              and public.app_boat_role(old.boat_id) is null
              and not fin._cx_has_money(old)) then
    raise exception 'Rezervasyon yalnız ''İptal et'' düğmesiyle iptal edilir.'
      using errcode = '42501', constraint = 'crm_guard_fin_cancel', column = 'status';
  end if;

  -- tutar alanları (canlı hareketli rezervasyonda; yönetici, onaylı talep ve sahip geri alması hariç)
  if not v_undo and coalesce(current_setting('cy.fin_change', true), '') <> '1' and not coalesce(public.app_is_admin(), false) then
    bad := array(select c from unnest(array['total_price','our_share','currency','exchange_rate','boat_id']) with ordinality u(c, o)
                  where (to_jsonb(new) -> c) is distinct from (to_jsonb(old) -> c) order by o);
    if cardinality(bad) > 0 and fin._cx_live(old.id) then
      v_role := public.app_boat_role(old.boat_id)::text;
      -- İlk fiyat muafiyeti (F1 S1): fiyatsız tahsilattan sonra kaptan / ortak ilk fiyatı (ve boşsa kuru) girer.
      if bad <@ array['total_price','our_share','exchange_rate']
         and round(coalesce(old.total_price, 0) * 100) = 0
         and (not ('exchange_rate' = any(bad)) or coalesce(old.exchange_rate, 0) = 0)
         and coalesce(v_role in ('partner','captain'), false) then
        return new;
      end if;
      raise exception 'Tahsilatı olan rezervasyonda tutar, para birimi, kur ya da tekne değişikliği için değişiklik talebi açın.'
        using errcode = '42501', constraint = 'crm_guard_fin_change', column = bad[1];
    end if;
  end if;
  return new;
end $$;

create or replace function fin.expenses_cancel_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if public.app_claim_state() = 'none'
     or coalesce(current_setting('cy.undoing', true), '') = '1'
     or coalesce(current_setting('cy.restoring', true), '') = '1' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then
    if not coalesce(public.app_is_admin(), false) then
      raise exception 'Gideri yalnız yönetici silebilir; ''İptal et''i kullanın.'
        using errcode = '42501', constraint = 'crm_guard_fin_delete';
    end if;
    return old;
  end if;
  if old.status::text = 'approved' and new.status::text is distinct from 'approved'
     and coalesce(current_setting('cy.fin_cancel', true), '') <> '1' then
    raise exception 'Onaylı gider yalnız iptal talebiyle iptal edilir (Giderler › İptal et).'
      using errcode = '42501', constraint = 'crm_guard_fin_cancel', column = 'status';
  end if;
  -- F4 ile iptal edilmiş gider (reddedilmiş + onaylı-geri alınmamış iptal talebi) formdan açılmaz; "Geri al" (inceleme R5).
  -- Düz reddedilmiş giderin yeniden onayı bugünkü gibi serbest.
  if old.status::text = 'rejected' and new.status::text is distinct from 'rejected'
     and coalesce(current_setting('cy.fin_cancel', true), '') <> '1'
     and exists (select 1 from fin.cancel_request q where q.target_kind = 'expense' and q.target_id = old.id
                   and q.status = 'approved') then
    raise exception 'İptal edilmiş gider formdan açılamaz; Finans › Onaylar''da ''Geri al''ı kullanın.'
      using errcode = '42501', constraint = 'crm_guard_fin_cancel', column = 'status';
  end if;
  return new;
end $$;

create or replace function fin.movement_cancelled_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if session_user = 'postgres' or coalesce(current_setting('cy.fin_cancel', true), '') = '1' then return new; end if;
  if new.booking_id is not null
     and exists (select 1 from public.bookings bk where bk.id = new.booking_id and bk.status::text = 'cancelled') then
    raise exception 'İptal edilmiş rezervasyonda düzeltme ''Geri al'' ile yapılır.'
      using errcode = '42501', constraint = 'crm_guard_fin_cancelled';
  end if;
  return new;
end $$;

revoke all on function fin.bookings_cancel_guard() from public;
revoke all on function fin.expenses_cancel_guard() from public;
revoke all on function fin.movement_cancelled_guard() from public;

reset role;
drop trigger if exists fin_bookings_cancel_guard on public.bookings;
create trigger fin_bookings_cancel_guard before update or delete on public.bookings
  for each row execute function fin.bookings_cancel_guard();
drop trigger if exists fin_expenses_cancel_guard on public.expenses;
create trigger fin_expenses_cancel_guard before update or delete on public.expenses
  for each row execute function fin.expenses_cancel_guard();
drop trigger if exists fin_movement_cancelled_guard on fin.movement;
create trigger fin_movement_cancelled_guard before insert on fin.movement
  for each row execute function fin.movement_cancelled_guard();
do $$ begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  perform audit._guard_put('function', 'fin', 'fin.bookings_cancel_guard()', '0035');
  perform audit._guard_put('function', 'fin', 'fin.expenses_cancel_guard()', '0035');
  perform audit._guard_put('function', 'fin', 'fin.movement_cancelled_guard()', '0035');
  perform audit._guard_put('trigger', 'public', 'bookings.fin_bookings_cancel_guard', '0035');
  perform audit._guard_put('trigger', 'public', 'expenses.fin_expenses_cancel_guard', '0035');
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_cancelled_guard', '0035');
  if audit._guard_broken() is not null then
    raise exception '0035: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
