#!/usr/bin/env bash
# SPEC-P7 §11 — RLS entegrasyon testleri için ATILABİLİR PG16 kümesi (canlı DB'ye yazmaz).
#
# Kullanım:
#   src/__tests__/rls-testdb-setup.sh            kur / başlat / şema + roller + fikstürler (tekrar çalıştırılabilir)
#   src/__tests__/rls-testdb-setup.sh reset      test DB'sini düşürüp yeniden kur (şema dosyası korunur)
#   src/__tests__/rls-testdb-setup.sh refresh    canlıdan şemayı yeniden al (pg_dump --schema-only) + reset
#   src/__tests__/rls-testdb-setup.sh start|stop|status|url
#
# Sonra:
#   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run rls-pg-integration
#   src/__tests__/rls-testdb-setup.sh stop
#
# Ne yapar:
#   - $RLS_TESTDB_DIR (varsayılan /root/p7-work/pg) altında initdb; yalnız 127.0.0.1:$RLS_TESTDB_PORT
#     (varsayılan 55440) + kümenin kendi unix soket dizini. Sistem postgres servisine dokunmaz.
#   - root olarak çalışıyorsa sunucu araçları bir kullanıcı ad alanında (unshare --map-user=nobody)
#     çalışır: PG root'u reddeder, ayrı bir OS kullanıcısı da açılmaz. Dosyalar diskte root'a ait kalır.
#   - Canlıdan YALNIZ şema alınır: `sudo -u postgres pg_dump --schema-only -d constantine`
#     (veri yok, PII yok; salt okuma). Dosya: $RLS_TESTDB_DIR/schema.sql. 0019 ve 0020 canlıda
#     uygulandığı için dökümde vardır; kurulum sonunda app_guard_version() = 2 (0023 testleri sonrası 3) ve 0020 nesneleri doğrulanır.
#   - Roller: constantine_user (LOGIN, BYPASSRLS, DB sahibi, rastgele parola), crm_rest (NOLOGIN,
#     constantine_user üyesi), authenticated / anon / service_role (NOLOGIN; dökümdeki GRANT'ler için),
#     crm_audit (NOLOGIN, NOINHERIT, BYPASSRLS, üyesiz; SPEC-OWNER 0024).
#   - Sahip katmanı (SPEC-OWNER 0024–0027) her kurulumda fikstürlerden sonra uygulanır (dökümde nesneler olsa da yapılandırma
#     satırları yoktur); 0028 KVKK yoksa uygulanır; crm_owner BOŞ kalır
#     (testler kendi sahip satırını ekler/siler).
#   - Sentetik fikstürler (rastgele uuid, sahte ad, @example.invalid): SA, partner (2 tekne: CONSTANTINE +
#     FX-ALPHA), accountant, captain, crew, profili captain + partner ataması (FX-BETA), pasif kişi, member.
#     CONSTANTINE teknesinin id'si settlement.ts'teki sabittir. Testler kişileri e-postayla bulur.
set -euo pipefail

PGBIN=${PGBIN:-/usr/lib/postgresql/16/bin}
BASE=${RLS_TESTDB_DIR:-/root/p7-work/pg}
PORT=${RLS_TESTDB_PORT:-55440}
DB=constantine_rlstest
DATA=$BASE/data
RUN=$BASE/run
LOGF=$BASE/pg.log
SCHEMA=$BASE/schema.sql
PWFILE=$BASE/constantine_user.pw
LIVE_SYSID=7642740904576617368          # canlı kümenin system_identifier'ı: buna asla yazılmaz
CONSTANTINE_BOAT_ID=222a10f8-6d66-41ec-9162-198d26d84cde   # src/settlement.ts:26

# root → kullanıcı ad alanında nobody olarak (PG root'la çalışmaz).
pgrun() {
  if [ "$(id -u)" = 0 ]; then
    unshare --user --map-user=65534 --map-group=65534 -- "$@"
  else
    "$@"
  fi
}

psql_su() { "$PGBIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$RUN" -p "$PORT" -U postgres "$@"; }

is_running() { pgrun "$PGBIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; }

do_init() {
  mkdir -p "$BASE" "$RUN"
  chmod 700 "$BASE" "$RUN"
  if [ ! -f "$DATA/PG_VERSION" ]; then
    echo "[testdb] initdb → $DATA"
    pgrun "$PGBIN/initdb" -D "$DATA" -U postgres -E UTF8 --locale=C.UTF-8 \
      --auth-local=trust --auth-host=scram-sha-256 >/dev/null
    cat >>"$DATA/postgresql.conf" <<EOF

# rls-testdb-setup.sh — atılabilir test kümesi
listen_addresses = '127.0.0.1'
port = $PORT
unix_socket_directories = '$RUN'
unix_socket_permissions = 0700
fsync = off
synchronous_commit = off
full_page_writes = off
max_connections = 40
shared_buffers = 64MB
timezone = 'Europe/Istanbul'
log_timezone = 'Europe/Istanbul'
EOF
    cat >"$DATA/pg_hba.conf" <<'EOF'
# yalnız kümenin kendi soketi (0700, root dizininde) + 127.0.0.1 parola ile
local   all   all                 trust
host    all   all   127.0.0.1/32  scram-sha-256
EOF
  fi
}

do_start() {
  if is_running; then return 0; fi
  echo "[testdb] başlat 127.0.0.1:$PORT"
  pgrun "$PGBIN/pg_ctl" -D "$DATA" -l "$LOGF" -w -t 30 start >/dev/null
}

do_stop() {
  if [ -f "$DATA/PG_VERSION" ] && is_running; then
    echo "[testdb] durdur"
    pgrun "$PGBIN/pg_ctl" -D "$DATA" -m fast -w stop >/dev/null
  else
    echo "[testdb] zaten durmuş"
  fi
}

dump_schema() {
  echo "[testdb] canlıdan YALNIZ şema (pg_dump --schema-only, salt okuma)"
  (cd / && sudo -u postgres pg_dump --schema-only -d constantine) >"$SCHEMA.tmp"
  if grep -qE '^COPY |^INSERT INTO' "$SCHEMA.tmp"; then
    rm -f "$SCHEMA.tmp"; echo "[testdb] HATA: dökümde veri satırı var" >&2; exit 1
  fi
  mv "$SCHEMA.tmp" "$SCHEMA"
  chmod 600 "$SCHEMA"
}

ensure_roles() {
  if [ ! -s "$PWFILE" ]; then
    (umask 077; head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$PWFILE")
  fi
  local pw; pw=$(cat "$PWFILE")
  psql_su -d postgres -v pw="$pw" <<'EOF'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'constantine_user') THEN
    CREATE ROLE constantine_user LOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_rest') THEN
    CREATE ROLE crm_rest NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  -- SPEC-OWNER §10 (R11): 0024 canlıya alınınca döküm crm_audit sahipliği içerir; rol yoksa yükleme durur.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_audit') THEN CREATE ROLE crm_audit NOLOGIN NOINHERIT BYPASSRLS; END IF;
END $$;
ALTER ROLE constantine_user LOGIN BYPASSRLS PASSWORD :'pw';
GRANT crm_rest TO constantine_user;
EOF
}

create_db() {
  [ -s "$SCHEMA" ] || dump_schema
  echo "[testdb] $DB oluştur + şema yükle"
  psql_su -d postgres -c "CREATE DATABASE $DB OWNER constantine_user TEMPLATE template0 ENCODING 'UTF8'"
  psql_su -d "$DB" -c "ALTER SCHEMA public OWNER TO constantine_user"
  PGOPTIONS="-c client_min_messages=error" psql_su -d "$DB" -f "$SCHEMA" >/dev/null
  # F5: döküm 0036 taşıyorsa fin.currency BOŞ gelir (yalnız şema) ve bookings.currency FK'si fikstür INSERT'ini reddederdi →
  # fikstürlerden ÖNCE kaldırılır (apply_owner_migrations'taki blok yarım kalmış test koşusunu da temizler).
  drop_fx_layer
}

# 3 Ara 2026 (F5): 0036 canlıya alınınca döküm fin.currency / fin.setting / fin.fx_* tablolarını, para birimi FK'lerini,
# fin.movement'ın F5 sütunlarını ve acente onayı gövdesinin 0036 halini taşır. Testler F5'i KENDİSİ kurar/kaldırır
# (fin-pg-helpers installFx/uninstallFx) ve F5'siz tabana göre yazıldı: önce 0036 down (fin_drop_ok=1: dökümde satır yok;
# para birimi ve F5 hareketi koşulları dökümde tetiklenmez; S4-1 gövdesi döküm metninden geri takılır). 0029 down 0036
# kuruluyken durduğu için F1 dalından ÖNCE; F6/F3 dallarından bağımsız.
# 3 Ara 2026 (F7): 0038/0039 canlıya alınınca döküm fin.account / fin.count / ... , fin.movement'ın kasa sütunlarını ve
# public.expenses tetikleyicilerini (boat_id NULL olabilir) taşır. 0036 down 0038 kuruluyken durduğu için ÖNCE 0039 down,
# 0038 down (fin_drop_ok=1: döküm yalnız şema; tohum hesapları dökümde yok). create_db'de fikstürlerden önce de koşar.
# 3 Ara 2026 (F8): 0040 canlıya alınınca döküm fin._settlement_lines / geçiş fonksiyonlarını ve fin.settlement_rule.
# legacy_absorb_to sütununu taşır. 0034/0037/0038 down 0040 kuruluyken durduğu için drop_kasa_layer'ın İLK adımı (create_db →
# drop_fx_layer → drop_kasa_layer ve apply_owner_migrations → drop_kasa_layer yolları 0040'ı önce düşürür). Döküm yalnız şema:
# boş-absorb satırı yok → 0040 down durmaz.
drop_cutover_layer() {
  local mig; mig="$(cd "$(dirname "$0")/../../../../migrations/constantine" && pwd)"
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regprocedure('fin._settlement_lines(uuid,date,date)') IS NOT NULL OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('fin.settlement_rule') AND attname = 'legacy_absorb_to' AND NOT attisdropped)")" = t ]; then
    echo "[testdb] dökümde F8 geçiş katmanı var → kaldırılıyor (0040 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0040_fin_cutover.down.sql" >/dev/null
  fi
}

drop_kasa_layer() {
  local mig; mig="$(cd "$(dirname "$0")/../../../../migrations/constantine" && pwd)"
  drop_cutover_layer
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.account') IS NOT NULL OR EXISTS (SELECT 1 FROM pg_trigger WHERE tgname IN ('fin_expenses_kasa_guard','fin_expenses_kasa_sync','fin_movement_kasa_stamp'))")" = t ]; then
    echo "[testdb] dökümde F7 kasa katmanı var → kaldırılıyor (0039 down, 0038 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0039_fin_kasa_on.down.sql" >/dev/null
    if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.account') IS NOT NULL")" = t ]; then
      PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -v fin_drop_ok=1 -f "$mig/0038_fin_kasa.down.sql" >/dev/null
    fi
  fi
}

drop_fx_layer() {
  local mig; mig="$(cd "$(dirname "$0")/../../../../migrations/constantine" && pwd)"
  drop_kasa_layer
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.currency') IS NOT NULL")" = t ]; then
    echo "[testdb] dökümde F5 döviz katmanı (0036) var → kaldırılıyor (0036 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -v fin_drop_ok=1 -f "$mig/0036_fin_fx.down.sql" >/dev/null
  fi
}

load_fixtures() {
  echo "[testdb] sentetik fikstürler"
  psql_su -d "$DB" -v constantine="$CONSTANTINE_BOAT_ID" <<'EOF'
BEGIN;
SET session_replication_role = DEFAULT;
-- tekneler (CONSTANTINE id'si sabit; diğerleri rastgele)
INSERT INTO public.boats(id, name) VALUES (:'constantine', 'FX-CONSTANTINE');
INSERT INTO public.boats(id, name) VALUES (gen_random_uuid(), 'FX-ALPHA'), (gen_random_uuid(), 'FX-BETA');
-- kişiler: auth.users → on_auth_user_created tetiği profiles satırını açar
INSERT INTO auth.users(id, email) SELECT gen_random_uuid(), 'fx-' || t || '@example.invalid'
  FROM unnest(array['sa','partner','accountant','captain','crew','mixed','inactive','member']) t;
UPDATE public.profiles p SET role = v.role::public.user_role, active = v.active, full_name = v.name,
       settlement_view_access = v.sva
  FROM (VALUES
    ('sa', 'super_admin', true, 'FX Yonetici', false),
    ('partner', 'partner', true, 'FX Ortak', true),
    ('accountant', 'accountant', true, 'FX Muhasebe', false),
    ('captain', 'captain', true, 'FX Kaptan', false),
    ('crew', 'crew', true, 'FX Tayfa', false),
    ('mixed', 'captain', true, 'FX Karma', false),
    ('inactive', 'crew', false, 'FX Pasif', false),
    ('member', 'member', true, 'FX Uye', false)
  ) AS v(tag, role, active, name, sva)
 WHERE p.email = 'fx-' || v.tag || '@example.invalid';
-- atamalar
INSERT INTO public.boat_assignments(user_id, boat_id, role)
SELECT u.id, b.id, a.role::public.boat_role
  FROM (VALUES
    ('partner', 'FX-CONSTANTINE', 'partner'), ('partner', 'FX-ALPHA', 'partner'),
    ('accountant', 'FX-ALPHA', 'accountant'),
    ('captain', 'FX-ALPHA', 'captain'),
    ('crew', 'FX-ALPHA', 'crew'),
    ('mixed', 'FX-BETA', 'partner'),
    ('inactive', 'FX-ALPHA', 'crew'),
    ('member', 'FX-ALPHA', 'crew')
  ) AS a(tag, boat, role)
  JOIN auth.users u ON u.email = 'fx-' || a.tag || '@example.invalid'
  JOIN public.boats b ON b.name = a.boat;
-- rezervasyonlar (her teknede bir tane + ALPHA'da iptal edilmiş bir tane)
INSERT INTO public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status)
SELECT gen_random_uuid(), b.id, current_date + 30, '10:00', 2, 'FX Misafir ' || b.name, 100, x.status::public.booking_status, 'approved'
  FROM public.boats b
  CROSS JOIN LATERAL (VALUES ('confirmed')) x(status)
 WHERE b.name LIKE 'FX-%';
INSERT INTO public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status)
SELECT gen_random_uuid(), b.id, current_date + 31, '12:00', 2, 'FX Iptal', 50, 'cancelled', 'approved'
  FROM public.boats b WHERE b.name = 'FX-ALPHA';
COMMIT;
EOF
}

# SPEC-OWNER §11: sahip katmanı migration'ları (0024–0027) dökümde yoksa süper kullanıcıyla uygulanır
# (rol, şema sahipliği ve olay tetikleyicisi süper kullanıcı ister). Fikstürlerden SONRA: fikstür yazmaları geçmişe girmez.
# Sürüm 10: 0028 (KVKK) açılışa dahil değil ama testler onu da sınar: 0027'den sonra ayrıca uygulanır.
apply_owner_migrations() {
  local mig; mig="$(cd "$(dirname "$0")/../../../../migrations/constantine" && pwd)"
  # 2 Ara 2026: sahip katmanı canlıda → şema dökümü nesneleri taşır ama yapılandırma SATIRLARINI (audit.tracked_table,
  # audit.guarded_object, ...) taşımaz (--schema-only). Bu yüzden 0024–0027 her kurulumda yeniden uygulanır (tekrar
  # çalıştırılabilir; up×2 testli). Veri dökümü alınmaz: audit.change kişisel veri içerir.
  echo "[testdb] sahip katmanı migration'ları (0024–0027; yapılandırma satırları için her kurulumda)"
  for f in 0024_owner_identity 0025_audit_core 0026_owner_guards 0027_owner_undo; do
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/$f.sql" >/dev/null
  done
  # 3 Ara 2026: finans F1 (0029/0030) canlıda → dökümde fin nesneleri var ama yapılandırma satırları yok (tracked_table,
  # guarded_object). Testler fin katmanını KENDİSİ kurar/kaldırır (fin-pg-helpers) ve fin'siz tabana göre yazıldı:
  # döküm fin taşıyorsa önce 0030 down, sonra 0029 down ile fin'siz tabana dönülür (şema dökümünde satır yok → güvenli).
  # F6 (0037) canlıya alınınca döküm ortaklık tablolarını / partner_transactions.boat_id'yi taşır: 0029 down 0037'yi
  # görünce durduğu için ÖNCE 0037 down (fin_drop_ok=1: dökümde satır yok). F1'den bağımsız (F6 F1'siz de kurulabilir).
  # F7 (0038/0039): ortaklık ve döviz bloklarından ÖNCE (0036 down 0038 kuruluyken durur).
  drop_kasa_layer
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.partnership') IS NOT NULL OR to_regclass('fin.settlement_rule') IS NOT NULL OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.partner_transactions'::regclass AND attname = 'boat_id' AND NOT attisdropped)")" = t ]; then
    echo "[testdb] dökümde ortaklık katmanı (0037) var → ortaklıksız tabana dönülüyor (0037 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -v fin_drop_ok=1 -f "$mig/0037_fin_partnership.down.sql" >/dev/null
  fi
  # F5 (0036): 0037'den sonra, F4'ten önce (create_db'de fikstürlerden önce de koşar; burada yarım kalmış koşuyu temizler).
  # 0036 down F4 kuruluyken F4'ün türlerini ve açık biçimli movement_kind_rules'u korur (ortak sözleşme, PARCA-F5 §3.4).
  drop_fx_layer
  # F4 (0034/0035) canlıya alınınca döküm fin.cancel_request / fin.change_request taşır ve fin.movement CHECK'lerini
  # genişletir: F3/F1 dallarından önce (0029 down 0034 kuruluyken durur). Önce 0035 down, sonra 0034 down
  # (fin_drop_ok=1: döküm yalnız şema, satır yok → güvenli). 0029 down 0034 kuruluyken durur (PARCA-F4 §4.5).
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.cancel_request') IS NOT NULL OR to_regclass('fin.change_request') IS NOT NULL")" = t ]; then
    echo "[testdb] dökümde F4 iptal katmanı var → kaldırılıyor (0035 down, 0034 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0035_fin_cancel_on.down.sql" >/dev/null
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -v fin_drop_ok=1 -f "$mig/0034_fin_cancel.down.sql" >/dev/null
  fi
  # F3 (0032/0033) canlıya çıkınca döküm fin.conflict_* de taşır: önce 0033 down + 0032 down (döküm yalnız şema, satır yok →
  # fin_drop_ok güvenli), sonra F1 dalı. 0029 down F3 kuruluyken durur (PARCA-F3 §9 S-17).
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.conflict_setting') IS NOT NULL")" = t ]; then
    echo "[testdb] dökümde F3 çakışma katmanı var → kaldırılıyor (0033 down, 0032 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0033_fin_conflict_on.down.sql" >/dev/null
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -v fin_drop_ok=1 -f "$mig/0032_fin_conflict.down.sql" >/dev/null
  fi
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regclass('fin.movement') IS NOT NULL")" = t ]; then
    echo "[testdb] dökümde fin katmanı var → fin'siz tabana dönülüyor (0030 down, 0029 down)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0030_fin_ledger_on.down.sql" >/dev/null
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0029_fin_ledger.down.sql" >/dev/null
  fi
  if [ "$(psql_su -d "$DB" -At -c "SELECT to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)') IS NOT NULL")" != t ]; then
    echo "[testdb] KVKK migration'ı (0028; açılışa dahil değil)"
    PGOPTIONS="-c client_min_messages=warning" psql_su -d "$DB" -f "$mig/0028_kvkk.sql" >/dev/null
  fi
}

verify_schema() {
  local out
  out=$(psql_su -d "$DB" -At <<'EOF'
SELECT 'sysid=' || system_identifier FROM pg_control_system();
SELECT 'guard_version=' || public.app_guard_version();
SELECT 'rpc_check_fn=' || count(*) FROM pg_proc WHERE proname = 'app_rpc_check';
SELECT 'crm_rest_policies=' || count(*) FROM pg_policies WHERE 'crm_rest' = ANY(roles);
SELECT 'fixture_users=' || count(*) FROM auth.users WHERE email LIKE 'fx-%@example.invalid';
SELECT 'constantine_boat=' || count(*) FROM public.boats WHERE id = '222a10f8-6d66-41ec-9162-198d26d84cde';
SELECT 'audit_triggers=' || count(*) FROM pg_trigger WHERE tgname = 'zz_audit_change';
SELECT 'owner_rows=' || count(*) FROM public.crm_owner;
SELECT 'kvkk_0028=' || (to_regprocedure('audit.kvkk_redact(text,uuid,boolean,boolean,text)') IS NOT NULL);
EOF
)
  echo "$out" | sed 's/^/[testdb]   /'
  if echo "$out" | grep -q "sysid=$LIVE_SYSID"; then echo "[testdb] HATA: canlı küme!" >&2; exit 1; fi
  # 2 = canlı döküm (0019+0020); 3 = testler 0023'ü uyguladıktan sonra (rls-0023-pg / rls-pg-integration)
  echo "$out" | grep -qE '^guard_version=(2|3)$' || { echo "[testdb] HATA: 0019/0020 guard sürümü 2 (ya da 0023 ile 3) değil" >&2; exit 1; }
  echo "$out" | grep -q '^rpc_check_fn=1$' || { echo "[testdb] HATA: 0020 app_rpc_check yok" >&2; exit 1; }
}

db_exists() { [ "$(psql_su -d postgres -At -c "SELECT 1 FROM pg_database WHERE datname = '$DB'")" = 1 ]; }

url() { echo "postgres://constantine_user:$(cat "$PWFILE")@127.0.0.1:$PORT/$DB"; }

setup() {
  do_init; do_start; ensure_roles
  if ! db_exists; then create_db; load_fixtures; fi
  apply_owner_migrations
  verify_schema
  echo "[testdb] hazır. URL: \$(src/__tests__/rls-testdb-setup.sh url)"
}

case "${1:-setup}" in
  setup) setup ;;
  reset) do_init; do_start; ensure_roles; psql_su -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)"; setup ;;
  refresh) dump_schema; "$0" reset ;;
  start) do_init; do_start ;;
  stop) do_stop ;;
  status) if is_running; then echo running; else echo stopped; fi ;;
  url) url ;;
  *) echo "kullanım: $0 [setup|reset|refresh|start|stop|status|url]" >&2; exit 2 ;;
esac
