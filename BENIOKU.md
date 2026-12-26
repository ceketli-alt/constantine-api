# Constantine veritabanı dış yedeği (şifreli)

Her dosya: o gecenin tüm PostgreSQL dökümleri + roller + .env/ops arşivleri, tek tar, GPG ile şifreli.
Özel anahtar olmadan açılamaz. Anahtar sahibin parola yöneticisinde.

Geri yükleme (anahtar içe aktarıldıktan sonra):
    gpg --decrypt yedek-YYYYMMDD.tar.gpg > yedek.tar && tar -xf yedek.tar
    # sonra: globals-*.sql.gz -> psql ; <db>-*.dump -> pg_restore -d <db>
