-- KVKK silme talebi: bir kaydın DEĞİŞİKLİK GEÇMİŞİNDEKİ kişisel değerlerini "[silindi]" yapar (SPEC-OWNER §19 S5, §21 Sürüm 7).
-- Satırlar kalır, değerler gider; işlem audit.kvkk_redaction'a yazılır (kişi değil: "server", zaman, kayıt, satır sayısı).
-- Yalnız sunucuda, postgres olarak (API, crm_rest ve constantine_user çağıramaz).
--
-- SIRA (Sürüm 7, S7-3): ÖNCE canlı kaydı uygulamadan silin ya da kişisel alanlarını boşaltın, SONRA bu komutu çalıştırın.
--   Ters sırada (önce komut, sonra silme) silme, geçmişe kişisel verinin tamamıyla yeni bir D satırı yazar; o zaman komutu
--   yeniden çalıştırın. Kök ya da ona ait bağlı kayıt canlıda kişisel veriyle duruyorsa çıktıda "canli_kayit_var"
--   (tablo → satır sayısı) ve "uyari" görünür, psql ayrıca WARNING basar. Kuru çalıştırmada canli_kayit_var yoksa sıra doğrudur.
--   Not: e-posta gönderim olayları (email_sent / email_send_failed) lead silinince silinmez; canli_kayit_var'da
--   activity_events görünürse önce onları silin (postgres: delete from activity_events where metadata->>'lead_id' = '<id>';
--   silme geçmişe D satırı yazar) ve komutu yeniden çalıştırın.
--
--   1) Kuru çalıştırma (varsayılan; hiçbir şey yazmaz, yalnız sayar):
--      sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v tablo=leads -v id=<kayıt uuid> \
--           -f migrations/constantine/ops/kvkk-redact.sql
--   2) Uygula:
--      sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v tablo=leads -v id=<kayıt uuid> -v uygula=1 \
--           [-v arsiv=0] [-v ref=TALEP-2026-001] -f migrations/constantine/ops/kvkk-redact.sql
--   3) Yeniden kuru çalıştırma: change_values = 0 ve canli_kayit_var yok olmalı.
--
-- tablo : leads | bookings | agency_requests | boat_owners
--         leads    → + fırsatları (deals), yazışmaları (email_threads, email_messages), kampanya hedefleri, olayları
--                    (hedefi lead ya da fırsatı olan + Sürüm 7: metadata.lead_id'si lead olan e-posta gönderim olayları)
--         bookings → + ekstraları (booking_extras), dönüştüğü acente talebi (agency_requests), olayları
--         Adaylar geçmişten, silinen kayıt arşivinden ve canlı tablodan bulunur (Sürüm 6, S5-1).
-- Başkasının verisi silinmez (Sürüm 7, S7-1): bağlı kayıt başka bir köke taşındıysa (ör. fırsat Alice'ten Bob'a) yalnız
--         hedef köke bağlı olduğu DÖNEMDE yazılmış değerler silinir; Bob'un yazdıkları kalır. Hep aynı köke bağlı kalmış
--         kaydın tüm değerleri o köke aittir. Dönemi belirlenemeyen değer (ör. 0025 öncesi yazılmış ve kayıt sonra taşınmış)
--         SİLİNMEZ: çıktıda "belirsiz" sayılır (tablo başına + belirsiz.change_ids). Operatör bu satırlara bakar
--         (select id, table_name, op, old_values, new_values from audit.change where id in (...)) ve kişiye aitse elle
--         redakte eder (CANLIYA-ALMA-SAHIP §6).
-- arsiv : 1 (varsayılan) → silinen kayıt arşivindeki kopya da (deleted_records.row_data; bookings / booking_extras),
--         yalnız hedef köke ait değerler (aynı silmenin geçmiş satırına göre). 0 → yalnız geçmiş. Gerekçe: arşiv
--         restore_deleted_record'un kaynağıdır; kayıt "geri yüklenebilir" kalsın isteniyorsa 0 verilir. Arşiv redakte
--         edilmese de sahibin geri alması KVKK ile silinmiş değeri geri yazmaz.
-- ref   : talep numarası (isteğe bağlı). Kişisel veri YAZMAYIN: yalnız [A-Za-z0-9._:/-], en çok 64.
--
-- Kişisel alan listesi: select * from audit.kvkk_pii_cols();   Kayıtlar: select * from audit.kvkk_redaction order by id;
-- Kapsam dışı: canlı bağı kopmuş (ör. lead_id'si sonradan NULL yapılmış) ve geçmişinde bağ sütunu hiç yazılmamış bağlı
-- kayıt bulunamaz; kuru çalıştırmadaki tablo başına keys sayısı beklenenle karşılaştırılır.
\set ON_ERROR_STOP on
\if :{?tablo}
\else
do $$ begin raise exception 'kvkk-redact: -v tablo=<leads|bookings|agency_requests|boat_owners> gerekli'; end $$;
\endif
\if :{?id}
\else
do $$ begin raise exception 'kvkk-redact: -v id=<kayıt uuid> gerekli'; end $$;
\endif
\if :{?uygula}
\else
\set uygula 0
\endif
\if :{?arsiv}
\else
\set arsiv 1
\endif
\if :{?ref}
\else
\set ref ''
\endif
begin;
set local lock_timeout = '5s';
set local statement_timeout = '300s';
select jsonb_pretty(audit.kvkk_redact(:'tablo', (:'id')::uuid, :'uygula' = '1', :'arsiv' = '1', nullif(:'ref', ''))) as sonuc;
commit;
