-- 0031 — F2: gider kategorisi kanonik adı (2 Ara 2026)
-- Dayanak: /root/crystall-erp-uyarlama/finans/SPEC-FIN.md Sürüm 2 §5.3.
-- Önkoşul: 0020 (public._rpc0020_* gövdeleri). 0029/0030'a bağımlılık yok (F2, F1'le paralel).
--
-- NE YAPAR (korunmayan bir fonksiyonun gövdesinde tek satırlık değişiklik; veri DEĞİŞMEZ, geçmiş satıra UPDATE yok):
--   1) public._rpc0020_generate_recurring_expenses(): şablon türünü Türkçe kanonik adla yazar
--      salary → Personel, accounting → Muhasebe, insurance → Sigorta, rent → Kira, utility → Faturalar,
--      tax → Vergi & Resmi, other → Diğer (başka değer olduğu gibi). Şablon tablosunun CHECK (salary, ...) kısıtı
--      aynen kalır (şablon türü anahtarı).
--   2) public._rpc0020_approve_agency_request(...): DEĞİŞMEZ; total_price_try 0 kalır (0031 öncesiyle aynı).
--      Spec §5.3 "total_price_try = round(p_total_price * 1, 2) (para birimi varsayılan TRY)" diyordu; ama onay
--      penceresi tutarı € olarak soruyor (AgencyRequests "Toplam Tutar (€)") ve RPC para birimi/kur almıyor, DB'de kur
--      tablosu yok. Ayna yazılsaydı €700 ₺700 sayılırdı (Kanallar/Rezervasyonlar TL toplamı, mutabakatta
--      our_share_try/total_price_try oranı 1 → 0). TL karşılığı, rezervasyonda para birimi ve kur girilince
--      (BookingModal) hesaplanır. Bu dosyanın önceki taslağı aynayı yazıyordu (canlıya hiç uygulanmadı); taslak bir
--      kümede uygulanmışsa aşağıdaki 2. adım aynayı kaldırır (gövde bayt bayt 0020 hali), değilse dokunmaz.
--
-- YÖNTEM: yeni gövde, DB'deki mevcut gövdeden tek satırlık metin değişimiyle üretilir (satır sonları — canlıda CRLF —
--   ve geri kalan her karakter korunur; down aynı değişimi ters yapar → gövde bayt bayt eski hali). Beklenen satır
--   bulunamazsa (gövde bu dosyanın bildiğinden farklı) migration durur. Fonksiyon başlığı (SECURITY DEFINER,
--   search_path=public, VOLATILE) önce doğrulanır ve aynen yeniden yazılır; sahip ve yetkiler CREATE OR REPLACE'te
--   değişmez. Korunan nesne değildir (audit.guarded_object'te yok); sonda audit._guard_broken() NULL olmalı.
--
-- UYGULAMA (postgres olarak; tek transaction; iki kez çalıştırılabilir):
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -f /var/www/api/migrations/constantine/0031_fin_categories.sql
-- Geri alma: 0031_fin_categories.down.sql
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

do $$ begin
  if to_regprocedure('public._rpc0020_generate_recurring_expenses()') is null
     or to_regprocedure('public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)') is null then
    raise exception '0031: önkoşul yok (0020 _rpc0020_* fonksiyonları)';
  end if;
end $$;

set local role constantine_user;

create function pg_temp.fin0031_swap(p_sig text, p_old text, p_new text, p_header text) returns text
language plpgsql as $f$
declare
  v_oid oid := to_regprocedure(p_sig);
  v_src text;
  v_n_old int;
  v_n_new int;
begin
  select p.prosrc into v_src from pg_catalog.pg_proc p
   where p.oid = v_oid and p.prosecdef and p.provolatile = 'v' and not p.proisstrict and p.prolang = (select oid from pg_catalog.pg_language where lanname = 'plpgsql')
     and p.proconfig = array['search_path=public'];
  if v_src is null then
    raise exception '0031: % başlığı beklenen değil (security definer, volatile, plpgsql, search_path=public)', p_sig;
  end if;
  -- Satır sayıları; biri ötekinin parçasıysa (ör. sütun listesine ek) parça, bütünün içinde de sayılır.
  v_n_old := (length(v_src) - length(replace(v_src, p_old, ''))) / length(p_old);
  v_n_new := (length(v_src) - length(replace(v_src, p_new, ''))) / length(p_new);
  if v_n_new = 1 and v_n_old = (case when strpos(p_new, p_old) > 0 then 1 else 0 end) then
    return 'zaten uygulanmış';
  end if;
  if v_n_old <> 1 or v_n_new <> (case when strpos(p_old, p_new) > 0 then 1 else 0 end) then
    raise exception '0031: % gövdesi beklenen değil (eski satır % kez, yeni satır % kez)', p_sig, v_n_old, v_n_new;
  end if;
  execute p_header || ' as ' || quote_literal(replace(v_src, p_old, p_new));
  return 'uygulandı';
end $f$;

-- 1) Şablon türü → kanonik ad (yalnız INSERT ... VALUES satırındaki tpl.category)
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_generate_recurring_expenses()',
  'tpl.default_boat_id, target_date, tpl.category, insert_amount, tpl.currency, rate, amount_try_val,',
  'tpl.default_boat_id, target_date, case tpl.category when ''salary'' then ''Personel'' when ''accounting'' then ''Muhasebe'' when ''insurance'' then ''Sigorta'' when ''rent'' then ''Kira'' when ''utility'' then ''Faturalar'' when ''tax'' then ''Vergi & Resmi'' when ''other'' then ''Diğer'' else tpl.category end, insert_amount, tpl.currency, rate, amount_try_val,',
  'create or replace function public._rpc0020_generate_recurring_expenses() returns integer language plpgsql security definer set search_path to ''public'''); end $$;

-- 2) Acente talebi onayı: TL aynası YAZILMAZ. Önceki 0031 taslağının aynası varsa kaldırılır (yoksa 'zaten uygulanmış').
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  'payment_status, status, approval_status, notes, channel_id, created_by, total_price_try',
  'payment_status, status, approval_status, notes, channel_id, created_by',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;
do $$ begin raise notice '0031: %', pg_temp.fin0031_swap(
  'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id, round(p_total_price * 1, 2)',
  '''pending'', ''confirmed'', ''approved'', v_notes, p_channel_id, p_user_id',
  'create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to ''public'''); end $$;

reset role;

do $$ begin
  if to_regprocedure('audit._guard_broken()') is not null and audit._guard_broken() is not null then
    raise exception '0031: korunan nesne bozuk: %', audit._guard_broken();
  end if;
end $$;

commit;
