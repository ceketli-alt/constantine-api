-- 0022 geri alma. Bütün 2FA kayıtlarını SİLER; geri dönüşü yok.
-- ÖNCE AUTH_2FA=off + restart: bayrak açıkken çalıştırılırsa sunucu 42P01 görür, 2FA kontrolü
-- 503'e düşer (kapalı-başarısız). Etkin faktör varken durur. Tekrar çalıştırılabilir (şema yoksa geçer).
-- Zorlamak için:
--   sudo -u postgres psql -d constantine -v ON_ERROR_STOP=1 -c 'set role constantine_user' \
--     -c "set mfa.force_down = 'yes'" -f 0022_auth_mfa.down.sql
begin;
set local lock_timeout = '3s';
do $$ begin
  -- İç içe IF (docs v2 OPS-15): şema yokken tek koşulda 'exists(select … from mfa.factors)' 42P01 verir.
  if to_regclass('mfa.factors') is not null then
    if exists (select 1 from mfa.factors)
       and coalesce(current_setting('mfa.force_down', true), '') <> 'yes' then
      raise exception '0022 down: etkin 2FA kaydı var. Önce AUTH_2FA=off + restart (açıkken herkesin girişi 503 olur), sonra mfa.force_down=yes';
    end if;
  end if;
end $$;
drop schema if exists mfa cascade;
commit;
