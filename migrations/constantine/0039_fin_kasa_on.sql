-- 0039 — Finans F7 açma migration'ı: kasa damgası, gider bekçisi, gider ödemesi eşitlemesi (3 Ara 2026)
-- Dayanak: SPEC-FIN.md Sürüm 6 §10.3; PARCA-F7-UYGULAMA.md §3.3. Önkoşul: 0038 (fin.account, fin._kasa_pocket), 0029.
-- DB tarafındaki "bayrak" budur: kapamak = 0039_fin_kasa_on.down.sql (teknesiz gider yoksa; damgalar kalır, zararsız).
--
-- NE YAPAR
--   1  public.expenses.boat_id NOT NULL kalkar (Merkez gideri, S8). P7 politikaları ve crm_guard_expenses değişmez (§3.6):
--      teknesiz satır yalnız yöneticiye açık (sel: yönetici + gideri giren; ins/upd/del: yönetici).
--   2  fin_expenses_kasa_guard (public.expenses, BEFORE INSERT OR UPDATE OR DELETE) → fin.expenses_kasa_guard():
--      - DELETE: ödeme hareketi olan gider (ters kaydedilmiş dahil) silinemez → crm_guard_fin_expense_paid (herkes; S-11)
--      - geçer: claim yok (sistem / eşitleme / generate_recurring_expenses), cy.fin_expense (fin gider uçları),
--        cy.undoing (sahip geri alması; para eşitleme tetikleyicisinde düzelir), cy.restoring, cy.fin_cancel (F4)
--      - INSERT status='approved' → crm_guard_fin_expense (S-10; istisna S-24: otomatik onaylı tekrarlayan gider şablonu)
--      - UPDATE pending/rejected → approved, ya da onaylı giderde tutar / para birimi / tekne değişikliği → crm_guard_fin_expense
--      - teknesiz (Merkez) gider yalnız yönetici → crm_guard_fin_merkez
--   3  fin_expenses_kasa_sync (public.expenses, AFTER UPDATE) → fin.expenses_kasa_sync(): Merkez dağıtımı geçersizleşirse
--      (tekneye atama, para birimi, Σ > tutar) silinir (fin._kasa_alloc_prune, inceleme R2); onay kalkarsa (F4 iptali, sahip
--      geri alması, 0035'siz REST reddi) canlı ödeme ters kaydedilir; yeniden onaylanırsa (F4 "Geri al") son ödemenin hesabından
--      yeniden yazılır; onaylıyken tutar/para birimi değişirse (yalnız geri alma / sistem) ters + yeniden yazım.
--   4  fin_movement_kasa_stamp (fin.movement, BEFORE INSERT; ad sırası bütün bekçilerden SONRA) → fin.movement_kasa_stamp():
--      F1/F4/F5 satırını hesaba bağlar (fin._kasa_pocket, §4.2). F1/F4/F5 gövdeleri DEĞİŞMEZ.
--   5  Tek seferlik damga: 1 Ara ve sonrası iş günlü, hesapsız satırlar (postgres olarak; movement_guard UPDATE'i yalnız
--      postgres'e açar). İkinci çalıştırmada 0 satır.
-- UYGULAMA (postgres olarak; FIN_KASA=on + restart'tan SONRA):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0039_fin_kasa_on.sql
-- Geri alma: 0039_fin_kasa_on.down.sql (teknesiz gider varsa DURUR).
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';
do $$ begin
  if to_regclass('fin.account') is null or to_regprocedure('fin._kasa_pocket(fin.movement)') is null
     or to_regprocedure('fin._expense_unpay(public.expenses,uuid,text,text)') is null
     or to_regprocedure('fin._kasa_alloc_prune(text,public.expenses)') is null then
    raise exception '0039: önce 0038';
  end if;
  if to_regclass('fin.movement') is null then raise exception '0039: önce 0029'; end if;
end $$;
set local role constantine_user;

alter table public.expenses alter column boat_id drop not null;

create or replace function fin.expenses_kasa_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from fin.movement m where m.expense_id = old.id) then
      raise exception 'Ödemesi kasaya işlenmiş gider silinemez; ''İptal et''i kullanın.'
        using errcode = '42501', constraint = 'crm_guard_fin_expense_paid';
    end if;
    return old;
  end if;
  if public.app_claim_state() = 'none'
     or coalesce(current_setting('cy.fin_expense', true), '') = '1'
     or coalesce(current_setting('cy.undoing', true), '') = '1'
     or coalesce(current_setting('cy.restoring', true), '') = '1'
     or coalesce(current_setting('cy.fin_cancel', true), '') = '1' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    -- S-24: tekrarlayan gider şablonunun "otomatik onay"ı (generate_recurring_expenses; Layout açılışta kullanıcı JWT'siyle de
    -- çağırır) ödemesiz tahakkuk olarak geçer ("Ödenmedi"); başka onaylı INSERT reddedilir.
    if new.status::text = 'approved' and not (new.recurring_template_id is not null and new.recurring_period is not null
         and exists (select 1 from public.recurring_expense_templates t where t.id = new.recurring_template_id and t.auto_approve)) then
      raise exception 'Gider kaydedildikten sonra Onayla ile onaylanır; ödeme kaynağı orada seçilir.'
        using errcode = '42501', constraint = 'crm_guard_fin_expense', column = 'status';
    end if;
    if new.boat_id is null and not coalesce(public.app_is_admin(), false) then
      raise exception 'Merkez gideri yalnız yönetici girer.' using errcode = '42501', constraint = 'crm_guard_fin_merkez';
    end if;
    return new;
  end if;
  if old.status::text <> 'approved' and new.status::text = 'approved' then
    raise exception 'Gider Onayla ile onaylanır; ödeme kaynağı orada seçilir.'
      using errcode = '42501', constraint = 'crm_guard_fin_expense', column = 'status';
  end if;
  if old.status::text = 'approved'
     and (new.amount, new.currency, new.boat_id) is distinct from (old.amount, old.currency, old.boat_id) then
    raise exception 'Onaylı giderin tutarı, para birimi ya da teknesi ''Düzelt'' ile değişir.'
      using errcode = '42501', constraint = 'crm_guard_fin_expense';
  end if;
  if new.boat_id is null and old.boat_id is not null and not coalesce(public.app_is_admin(), false) then
    raise exception 'Merkez gideri yalnız yönetici girer.' using errcode = '42501', constraint = 'crm_guard_fin_merkez';
  end if;
  return new;
end $$;

-- Gider durumu / tutarı fin uçları DIŞINDAN değişince ödeme hareketini eşitler (§3.3 madde 3).
create or replace function fin.expenses_kasa_sync() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_uid uuid := public.app_active_uid(); v_pg boolean := session_user = 'postgres';
  live fin.movement; prev fin.movement; o fin.account; v_acct uuid;
begin
  if coalesce(current_setting('cy.fin_expense', true), '') = '1' then return null; end if;   -- fin uçları kendi eşitler
  perform fin._kasa_alloc_prune(old.currency, new);   -- Merkez dağıtımı giderle tutarlı (inceleme R2)
  live := fin._expense_live(new.id);
  if old.status::text = 'approved' and new.status::text <> 'approved' then
    if live.id is null then return null; end if;
    if v_uid is null and not v_pg then
      raise exception 'Ödemesi kasaya işlenmiş gider sistem yolundan değiştirilemez.'
        using errcode = '42501', constraint = 'crm_guard_fin_expense_paid';
    end if;
    perform fin._expense_unpay(new, coalesce(v_uid, live.created_by), 'Gider onayı kalktı', 'exp-unpay');
  elsif old.status::text <> 'approved' and new.status::text = 'approved' then
    if live.id is not null then return null; end if;
    select m.* into prev from fin.movement m
     where m.expense_id = new.id and m.kind = 'expense_payment' and exists (select 1 from fin.movement r where r.reverses_id = m.id)
     order by m.created_at desc, m.id desc limit 1;
    if prev.id is null then return null; end if;
    if v_uid is null and not v_pg then
      raise exception 'Ödemesi kasaya işlenmiş gider sistem yolundan değiştirilemez.'
        using errcode = '42501', constraint = 'crm_guard_fin_expense_paid';
    end if;
    select * into o from fin.account x where x.id = prev.account_id;
    v_acct := case when o.currency = new.currency then o.id
                   when o.owner_kind = 'merkez' then fin._kasa_account('merkez', null, null, new.currency, o.kind)
                   else fin._kasa_account(o.owner_kind, o.boat_id, o.holder_profile_id, new.currency, o.kind) end;
    perform fin._expense_pay(new, v_acct, coalesce(v_uid, prev.created_by),
                             public.uuid_generate_v5(fin._ns(), 'exp-repay:' || prev.id::text), null);
  elsif old.status::text = 'approved' and new.status::text = 'approved'
        and (new.amount, new.currency) is distinct from (old.amount, old.currency) then
    if live.id is null then return null; end if;
    if v_uid is null and not v_pg then
      raise exception 'Ödemesi kasaya işlenmiş gider sistem yolundan değiştirilemez.'
        using errcode = '42501', constraint = 'crm_guard_fin_expense_paid';
    end if;
    select * into o from fin.account x where x.id = live.account_id;
    v_acct := case when o.currency = new.currency then o.id
                   when o.owner_kind = 'merkez' then fin._kasa_account('merkez', null, null, new.currency, o.kind)
                   else fin._kasa_account(o.owner_kind, o.boat_id, o.holder_profile_id, new.currency, o.kind) end;
    perform fin._expense_unpay(new, coalesce(v_uid, live.created_by), 'Gider tutarı değişti', 'exp-unpay');
    perform fin._expense_pay(new, v_acct, coalesce(v_uid, live.created_by),
                             public.uuid_generate_v5(fin._ns(), 'exp-repay:' || live.id::text), null);
  end if;
  return null;
end $$;

-- F1/F4/F5 satırını hesaba bağlar (§4.2). Ters kayıt aslının hesabını alır (F1 movement_guard eşitliği).
create or replace function fin.movement_kasa_stamp() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.account_id is null then new.account_id := fin._kasa_pocket(new); end if;
  return new;
end $$;

revoke all on function fin.expenses_kasa_guard() from public;
revoke all on function fin.expenses_kasa_sync() from public;
revoke all on function fin.movement_kasa_stamp() from public;

reset role;
drop trigger if exists fin_expenses_kasa_guard on public.expenses;
create trigger fin_expenses_kasa_guard before insert or update or delete on public.expenses
  for each row execute function fin.expenses_kasa_guard();
drop trigger if exists fin_expenses_kasa_sync on public.expenses;
create trigger fin_expenses_kasa_sync after update on public.expenses
  for each row execute function fin.expenses_kasa_sync();
drop trigger if exists fin_movement_kasa_stamp on fin.movement;
create trigger fin_movement_kasa_stamp before insert on fin.movement
  for each row execute function fin.movement_kasa_stamp();

-- Tek seferlik damga (1 Ara – bugün): önce asıllar, sonra ters kayıtlar aslının hesabını alır. Kasım ve öncesi null kalır.
do $$
declare n1 int; n2 int;
begin
  update fin.movement m set account_id = fin._kasa_pocket(m)
   where m.account_id is null and m.kind <> 'reversal' and m.cash_effect and m.business_date >= fin._kasa_milat()
     and fin._kasa_pocket(m) is not null;
  get diagnostics n1 = row_count;
  update fin.movement m set account_id = o.account_id
    from fin.movement o where o.id = m.reverses_id and m.account_id is null and o.account_id is not null;
  get diagnostics n2 = row_count;
  raise notice '0039: damgalanan satır % (asıl %, ters kayıt %)', n1 + n2, n1, n2;
end $$;

do $$ begin
  perform set_config('search_path', 'pg_catalog, pg_temp', true);
  perform audit._guard_put('function', 'fin', 'fin.expenses_kasa_guard()', '0039');
  perform audit._guard_put('function', 'fin', 'fin.expenses_kasa_sync()', '0039');
  perform audit._guard_put('function', 'fin', 'fin.movement_kasa_stamp()', '0039');
  perform audit._guard_put('trigger', 'public', 'expenses.fin_expenses_kasa_guard', '0039');
  perform audit._guard_put('trigger', 'public', 'expenses.fin_expenses_kasa_sync', '0039');
  perform audit._guard_put('trigger', 'fin', 'movement.fin_movement_kasa_stamp', '0039');
  if audit._guard_broken() is not null then
    raise exception '0039: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;
commit;
