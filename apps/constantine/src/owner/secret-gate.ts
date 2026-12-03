/**
 * SPEC-OWNER Sürüm 2 §4.4 "sır okuma kapısı" (OWN-SEC-12, ara çözüm). Yalnız OWNER_LAYER=on iken ve çağıranın
 * DB rolü super_admin değilken (aktif SA): boat_google_credentials ve system_email_credentials her yöntemde 403;
 * app_config GET/HEAD yalnız tek `key=eq.<açık anahtar>` süzgeciyle.
 *
 * app_config yazması (Sürüm 3 OWN-R5 → Sürüm 4 OWN-P1): `Prefer: return=representation` yanıtı sırrı
 * döndürebildiği için SA olmayanın yazması kapalı; TEK istisna yazılabilir açık anahtar listesi
 * (APP_CONFIG_WRITE_KEYS = satış uygulamasının "Cron etkin" düğmesi, sales.cron_enabled; ortak bu ekrana girer:
 * SalesLayout isAdmin = super_admin || partner, fn-authz 'sales' kuralı). İstisna dar: PATCH yalnız tek
 * `key=eq.<yazılabilir anahtar>` süzgeci ve gövdede yalnız `value` (anahtar değiştirilemez); POST yalnız gövdedeki
 * her satırın `key`'i yazılabilir listede ve satırda yalnız key/value; DELETE kapalı. Böylece yanıt yalnız o açık
 * satırı döndürür. crm_owner doluyken sahip dışı yazmayı DB (crm_guard_owner_settings) yine reddeder (§4.2).
 * Sürüm 5 (S2): sahip kararıyla DURDURMA (value tam 'false') sahip dışına açık; crm_owner doluyken SA olmayanın
 * başlatması kapıda 403 owner_only (secretGateDecision), sahip dışı SA'nınki DB'de crm_guard_owner_settings.
 *
 * Sunucuya ait tablolar (Sürüm 4, DB-3): google_oauth_states ve boat_onboarding_invites'ı yalnız sunucu
 * (/functions, doğrudan sql) yazar; FE'de REST yazması yok. Bayrak açıkken REST yazması herkese (SA dahil) 403:
 * geçmişteki "tetikleyen" (origin_actor) etiketi ve boats.google_connected_by bu satırlardan okunur, kullanıcı
 * yazabilirse başkasına (sahibe) atfedilebilir. Okuma P7'ye bırakılır. Kalıcı çözüm P7 enforce (RLS_ENFORCE_TABLES).
 */
import type { ParsedQuery } from '../pgrst-parser.js';
import { APP_CONFIG_OPEN_KEY_RE } from './flag.js';

export const SECRET_TABLES: ReadonlySet<string> = new Set(['boat_google_credentials', 'system_email_credentials', 'app_config']);
export const SECRET_TABLE_BODY = { error: 'forbidden', code: 'secret_table', message: 'Bu tablo yalnız yöneticiye açık.' } as const;

/** SA olmayanın REST'ten yazabileceği app_config anahtarları (sır değil; FE yazması var). */
export const APP_CONFIG_WRITE_KEYS: ReadonlySet<string> = new Set(['sales.cron_enabled']);

/** Yalnız sunucunun yazdığı tablolar (DB-3). */
export const SERVER_ONLY_TABLES: ReadonlySet<string> = new Set(['google_oauth_states', 'boat_onboarding_invites']);
export const SERVER_ONLY_BODY = { error: 'forbidden', code: 'server_only_table', message: 'Bu tablo yalnız sunucu tarafından yazılır.' } as const;

/** true = reddet (REST yazması). Bayrak kontrolü çağıranda. */
export function serverOnlyWriteDenies(table: string, method: string): boolean {
  return SERVER_ONLY_TABLES.has(table) && method !== 'GET' && method !== 'HEAD';
}

function onlyKeyEq(pq: Pick<ParsedQuery, 'filters' | 'orGroups'>, re: (v: string) => boolean): boolean {
  if ((pq.orGroups ?? []).length !== 0 || pq.filters.length !== 1) return false;
  const f = pq.filters[0]!;
  return f.column === 'key' && f.op === 'eq' && !f.not && typeof f.value === 'string' && re(f.value);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** SA olmayanın app_config yazması izin listesine uyuyor mu (OWN-P1). Saf. */
export function appConfigWriteAllowed(method: string, pq: Pick<ParsedQuery, 'filters' | 'orGroups'>, body: unknown): boolean {
  if (method === 'PATCH') {
    if (!onlyKeyEq(pq, (v) => APP_CONFIG_WRITE_KEYS.has(v))) return false;
    if (!isPlainObject(body)) return false;
    const keys = Object.keys(body);
    return keys.length > 0 && keys.every((k) => k === 'value');
  }
  if (method === 'POST') {
    // on_conflict / columns parseQuery'de süzgeç gibi görünür; POST'ta satır seçmez.
    if ((pq.orGroups ?? []).length !== 0 || pq.filters.some((f) => f.column !== 'on_conflict' && f.column !== 'columns')) return false;
    const rows = Array.isArray(body) ? body : [body];
    if (rows.length === 0 || rows.length > 10) return false;
    return rows.every((r) => isPlainObject(r) && typeof r.key === 'string' && APP_CONFIG_WRITE_KEYS.has(r.key)
      && Object.keys(r).every((k) => k === 'key' || k === 'value'));
  }
  return false;
}

/**
 * SPEC-OWNER Sürüm 5 (S2, sahip kararı 2 Ara): `sales.cron_enabled`'ın KAPALI değeri. Tam bu metin: API okuyucusu
 * (cron-scheduler loadCronEnabled) 'true'/'1' dışını kapalı, FE okuyucusu (sales/lib/cronStatus) yalnız 'false'yi
 * kapalı sayar; ikisinin de kapalı saydığı tek biçim 'false'. 'False', '0', ' false', JSON false durdurma sayılmaz.
 */
export const CRON_STOP_VALUE = 'false';

/** Yazma gövdesi yalnız durdurma mı (her satırın value'su tam 'false'). Yapısal kontrol appConfigWriteAllowed'da. Saf. */
export function cronWriteIsStop(body: unknown): boolean {
  const rows = Array.isArray(body) ? body : [body];
  return rows.length > 0 && rows.every((r) => isPlainObject(r) && r.value === CRON_STOP_VALUE);
}

export type SecretGateDecision = 'allow' | 'secret_table' | 'owner_only';

/**
 * Kapı kararı. `isDbSA`: çağıran DB'de aktif super_admin. `body`: yazma gövdesi (yalnız app_config POST/PATCH'te gerekir).
 * `ownerConfigured` (Sürüm 5, S2): crm_owner dolu mu; yalnız SA olmayanın app_config durdurma-dışı yazmasında
 * (başlatma) sorulur. Doluysa başlatma 403 `owner_only` (DB de crm_guard_owner_settings ile reddeder; kapı aynı kuralı
 * önden uygular ve sırrı döndürebilecek yanıta hiç gidilmez). Boşken bugünkü davranış (K2: sahip satırı yokken kısıt yok).
 * SA'yı kapı geçirir: sahip dışı SA'nın başlatmasını DB reddeder.
 */
export function secretGateDecision(table: string, method: string, pq: Pick<ParsedQuery, 'filters' | 'orGroups'>, isDbSA: boolean,
  body?: unknown, ownerConfigured = false): SecretGateDecision {
  if (isDbSA || !SECRET_TABLES.has(table)) return 'allow';
  if (table !== 'app_config') return 'secret_table';
  if (method !== 'GET' && method !== 'HEAD') {
    if (!appConfigWriteAllowed(method, pq, body)) return 'secret_table';
    if (ownerConfigured && !cronWriteIsStop(body)) return 'owner_only';
    return 'allow';
  }
  return onlyKeyEq(pq, (v) => APP_CONFIG_OPEN_KEY_RE.test(v)) ? 'allow' : 'secret_table';
}

/** true = reddet (secretGateDecision !== 'allow'). */
export function secretGateDenies(table: string, method: string, pq: Pick<ParsedQuery, 'filters' | 'orGroups'>, isDbSA: boolean,
  body?: unknown, ownerConfigured = false): boolean {
  return secretGateDecision(table, method, pq, isDbSA, body, ownerConfigured) !== 'allow';
}

/** Başlatma retti (Sürüm 5, S2): sahip satırı varken SA olmayanın sales.cron_enabled'ı 'false' dışına yazması. */
export const CRON_START_OWNER_BODY = {
  error: 'forbidden', code: 'owner_only',
  message: 'Satış otomasyonunu yalnız sahip başlatabilir; durdurmak (kapatmak) yönetici ve ortağa açık.',
} as const;
