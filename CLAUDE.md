# /var/www/api

Genel kurallar /root/.claude/CLAUDE.md dosyasında. Bu dosya yalnızca bu depoya özel olanları tutar.

## Depo
- Constantine CRM API'si: apps/constantine. Frontend ayrı yerde: /home/mert/projects/constantine.
- Süreçler PM2 altında çalışır. `pm2 update` ve `pm2 kill` kullanma.

## Çalışma kuralları
- Kod değişikliğinden sonra "bitti", "düzeldi" ya da "canlı" demeden önce `crm-verify` çalıştır.
- Commit ve push yalnızca Mert isterse. main üzerindeysen önce dal aç.
- .env ve kimlik dosyalarını commit etme.
- Çalışma ağacında başka oturumların yarım işleri olabilir. Kendi değiştirmediğin dosyayı geri alma, silme, commit'e katma.

## Bu depoda kod yazmayan oturumlar
- Google Ads ve SEO oturumları bu klasörden açılabilir ama apps/constantine altına dokunmaz.
