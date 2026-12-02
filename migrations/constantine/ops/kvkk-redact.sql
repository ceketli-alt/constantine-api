-- KVKK silme talebi: bir kaydın DEĞİŞİKLİK GEÇMİŞİNDEKİ kişisel değerlerini "[silindi]" yapar (SPEC-OWNER Sürüm 5 §19 S5).
-- Satırlar kalır, değerler gider; işlem audit.kvkk_redaction'a yazılır (kişi değil: "server", zaman, kayıt, satır sayısı).
-- Yalnız sunucuda, postgres olarak (API, crm_rest ve constantine_user çağıramaz):
--
--   1) Kuru çalıştırma (varsayılan; hiçbir şey yazmaz, yalnız sayar):
--      sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v tablo=leads -v id=<kayıt uuid> \
--           -f migrations/constantine/ops/kvkk-redact.sql
--   2) Uygula:
--      sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -v tablo=leads -v id=<kayıt uuid> -v uygula=1 \
--           [-v arsiv=0] [-v ref=TALEP-2026-001] -f migrations/constantine/ops/kvkk-redact.sql
--
-- tablo : leads | bookings | agency_requests | boat_owners
--         leads    → + fırsatları (deals), yazışmaları (email_threads, email_messages), kampanya hedefleri, olayları
--         bookings → + ekstraları (booking_extras), dönüştüğü acente talebi (agency_requests), olayları
--         Bağlar geçmişten, silinen kayıt arşivinden ve canlı tablodan bulunur (Sürüm 6, S5-1: 0025'ten önce oluşmuş
--         bağlı kayıtlar ve kökü yerinde boşaltılmış kayıtlar dahil).
-- arsiv : 1 (varsayılan) → silinen kayıt arşivindeki kopya da (deleted_records.row_data; bookings / booking_extras).
--         0 → yalnız geçmiş. Gerekçe: arşiv restore_deleted_record'un kaynağıdır; kayıt "geri yüklenebilir" kalsın
--         isteniyorsa (ör. talep yalnız geçmişi kapsıyorsa) 0 verilir. Arşiv redakte edilmese de sahibin geri alması
--         KVKK ile silinmiş değeri geri yazmaz.
-- ref   : talep numarası (isteğe bağlı). Kişisel veri YAZMAYIN: yalnız [A-Za-z0-9._:/-], en çok 64.
--
-- Canlı tablodaki kaydı silmek bu komutun işi değildir (uygulamadan ya da ayrı bakım komutuyla); bu komut geçmişi temizler.
-- Kişisel alan listesi: select * from audit.kvkk_pii_cols();   Kayıtlar: select * from audit.kvkk_redaction order by id;
-- Kapsam dışı (Sürüm 6): canlı bağı kopmuş (ör. lead_id'si sonradan NULL yapılmış) ve geçmişinde bağ sütunu hiç
-- yazılmamış bağlı kayıt bulunamaz; kuru çalıştırmadaki tablo başına keys sayısı beklenenle karşılaştırılır.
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
