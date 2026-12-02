-- F3 açılışı (3 Ara 2026): genel tur arası tamponu 0 dk.
-- Gerekçe: canlıda son 90 günde aynı teknede bitiş = başlangıç olan 86 tur çifti var (art arda tur olağan iş);
-- kod varsayılanı (fin._cf_default() = 15) bunların hepsini engellerdi. 0 ile yalnız gerçek üst üste binme engellenir.
-- Ayarlar › Tur arası tampon'dan (yönetici) değiştirilir; satır değişiklik geçmişine düşer, sahip geri alabilir.
-- Tekrar çalıştırılabilir: genel satır zaten varsa dokunmaz.
-- Çalıştırma: sudo -u postgres psql -d constantine -X -v ON_ERROR_STOP=1 < .../ops/fin-conflict-buffer-0.sql
begin;
set local lock_timeout = '3s';
insert into fin.conflict_setting (boat_id, product_id, buffer_min, updated_by)
values (null, null, 0, null)
on conflict on constraint conflict_setting_scope do nothing;
select 'genel tampon = ' || buffer_min || ' dk' from fin.conflict_setting where boat_id is null and product_id is null;
commit;
