-- 0018 — Gider kaydına "satın alma türü" (30 Kas 2026, Crystall ERP Karar 11 soru 6 + Karar 12)
--
-- Amaç: yapay zekâlı satın alma için gerçek alım hacmini 30 gün ölçmek. Gider formunda
-- kategoriye göre önerilen, elle değiştirilebilen bir alan:
--   malzeme  — ürün, parça, market, ikram, sarf
--   iscilik  — usta / işçilik (Karar 12 soru 4: malzeme ve işçilik ayrı)
--   hizmet   — catering, organizasyon gibi hizmet alımı
--   yakit    — yakıt (Karar 12 (c): yalnız kayıt ve karşılaştırma)
--   NULL     — satın alma değil (maaş, vergi, fatura, komisyon...)
-- Geçmiş kayıtlara dokunulmaz; ölçüm bu tarihten sonraki girişlerle yapılır.
--
-- Uygulama: sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' -f bu_dosya

begin;

alter table public.expenses
  add column if not exists purchase_kind text;

alter table public.expenses
  drop constraint if exists expenses_purchase_kind_check;
alter table public.expenses
  add constraint expenses_purchase_kind_check
  check (purchase_kind is null or purchase_kind in ('malzeme', 'iscilik', 'hizmet', 'yakit'));

comment on column public.expenses.purchase_kind is
  'Satın alma türü (malzeme/iscilik/hizmet/yakit); NULL = satın alma değil. 30 Kas 2026, ERP Karar 11-12.';

commit;
