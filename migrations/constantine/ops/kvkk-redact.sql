-- GEREKİR: 0028_kvkk.sql (Sürüm 10). 0028 kurulu değilse bu komut hiçbir şey yapmadan durur. 0028 açılışa dahil değil:
-- ilk talepte yeniden inceleme + sahibin ayrı onayı + uygulama (CANLIYA-ALMA-SAHIP-v8 §6).
-- KVKK silme talebi: bir kaydın DEĞİŞİKLİK GEÇMİŞİNDEKİ kişisel değerlerini "[silindi]" yapar (SPEC-OWNER §19 S5, §21, §22).
-- Satırlar kalır, değerler gider; işlem audit.kvkk_redaction'a yazılır (kişi değil: "server", zaman, kayıt, satır sayısı).
-- Yalnız sunucuda, postgres olarak (API, crm_rest ve constantine_user çağıramaz).
--
-- SIRA (Sürüm 7, S7-3): ÖNCE canlı kaydı uygulamadan silin ya da kişisel alanlarını boşaltın, SONRA bu komutu çalıştırın.
--   Ters sırada (önce komut, sonra silme) silme, geçmişe kişisel verinin tamamıyla yeni bir D satırı yazar; o zaman komutu
--   yeniden çalıştırın. Kök ya da ona ait bağlı kayıt canlıda kişisel veriyle duruyorsa çıktıda "canli_kayit_var"
--   (tablo → satır sayısı), "canli_ids" (tablo → canlı satır id'leri; Sürüm 8) ve "uyari" görünür, psql ayrıca WARNING
--   basar. Kuru çalıştırmada canli_kayit_var yoksa sıra doğrudur.
--   Olaylar (activity_events) lead ya da rezervasyon silinince SİLİNMEZ (FK yok): lead/fırsat notları, e-posta gönderim
--   olayları, rezervasyonun booking_created / payment_collected olayları ve silme tetikleyicisinin kendi yazdığı
--   booking_deleted (metadata.guest_name). Kök silindikten sonra kuru çalıştırma onları canli_ids.activity_events'te listeler.
--   Rezervasyon kökünde acente talebi (agency_requests) silinmez: yalnız guest_name ve notes boşaltılır; contact_name /
--   contact_info acentenin personeli ve iletişimidir, komut onlara dokunmaz (Sürüm 8).
--   Sürüm 9 (S9-7): bu temizlik POSTGRES İLE YAPILMAZ. Tablolar constantine_user'a ait; süper kullanıcı oturumunda o
--   kullanıcının eklediği bir tetikleyici süper kullanıcı yetkisiyle çalışırdı ("set role" yetmez). Uygulamanın kullanıcısıyla:
--     psql "<uygulamanın DATABASE_URL'i>" -v ON_ERROR_STOP=1 -v olaylar=<id>,<id> [-v talep=<agency_requests id>] \
--          -f migrations/constantine/ops/kvkk-canli-temizle.sql
--   (silme geçmişe D satırı yazar, komut onu da kapsar).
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
--         redakte eder (CANLIYA-ALMA-SAHIP §6). Arşivdeki belirsiz kopyalar: archive.belirsiz.ids (deleted_records id);
--         elle yol (Sürüm 9): select audit.kvkk_arsiv_elle(<deleted_records id>, '{<sütun>}', '<talep no>');
--         (çıplak "set local role crm_audit" + UPDATE KULLANILMAZ: tabloya eklenmiş tetikleyici crm_audit yetkisiyle çalışırdı).
-- arsiv_engel (Sürüm 9, S9-6): arşive yazılacakken deleted_records'ta beklenmeyen tetikleyici / kural / kısıt varsa kuru
--         çalıştırma listeler, uygulama reddeder (hiçbir şey yazılmaz). Nesne kaldırılır (kim ekledi bakılır) ya da arsiv=0.
-- Birleştirilmiş lead (Sürüm 8): lead_merged ile bu lead'e birleşmiş lead'ler "birlesen_kayitlar"da listelenir; onların
--         döneminde yazılmış değerler burada silinmez, belirsiz sayılır. Sürüm 9 (S9-1, S9-2): birleşmeden önce oluşmuş
--         yazışma, e-posta, kampanya hedefi (taşıması hiç iz bırakmaz) ve 0025 öncesinden kalan fırsat / olay değerleri de
--         belirsizdir. Aynı kişiyse her biri için komut ayrıca çalıştırılır (o kaydın kendi geçmişi de onunla gider).
--         Kök lead başka lead'e birleşmişse (Sürüm 9, S9-5) "birlestigi_kayitlar": yazışmaları ve olayları oraya taşındı,
--         bu çalıştırma bulamaz; o kayıt için kuru çalıştırma yapılır, belirsizlerine bakılır.
--         "diger_kokler": bağlı kayıtlarda görülen başka kökler (bilgi).
-- Acente (Sürüm 9): acente talebinden dönüşen rezervasyonda contact acentenin telefonudur: belirsiz sayılır (S9-3). Kökü
--         acente talebi olan çalıştırma dönüştüğü rezervasyonu "donustugu_rezervasyon"da gösterir (misafir adı ve not oraya
--         kopyalanır); rezervasyon için ayrıca çalıştırılır (S9-4).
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
select to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)') is not null as kvkk_0028 \gset
\if :kvkk_0028
\else
do $$ begin raise exception 'kvkk-redact: 0028_kvkk.sql kurulu değil (KVKK komutu açılışa dahil değil). Önce CANLIYA-ALMA-SAHIP-v8 §6: inceleme, sahibin onayı, 0028. Hiçbir şey yazılmadı.'; end $$;
\endif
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
