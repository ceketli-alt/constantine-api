/**
 * SPEC-OWNER Sürüm 2 §4.4 "sır okuma kapısı" (OWN-SEC-12, ara çözüm). Yalnız OWNER_LAYER=on iken ve çağıranın
 * DB rolü super_admin değilken (aktif SA): boat_google_credentials ve system_email_credentials her yöntemde 403;
 * app_config GET/HEAD yalnız tek `key=eq.<açık anahtar>` süzgeciyle, diğer yöntemler 403 (Sürüm 3, OWN-R5: yazmanın
 * `Prefer: return=representation` yanıtı sırrı döndürüyordu; crm_owner boşken DB ayar tetikleyicisi bunu durdurmaz).
 * FE'de SA olmayanın app_config yazması yok. Kalıcı çözüm P7 enforce (RLS_ENFORCE_TABLES).
 */
import type { ParsedQuery } from '../pgrst-parser.js';
import { APP_CONFIG_OPEN_KEY_RE } from './flag.js';

export const SECRET_TABLES: ReadonlySet<string> = new Set(['boat_google_credentials', 'system_email_credentials', 'app_config']);
export const SECRET_TABLE_BODY = { error: 'forbidden', code: 'secret_table', message: 'Bu tablo yalnız yöneticiye açık.' } as const;

/** true = reddet. `isDbSA`: çağıran DB'de aktif super_admin. */
export function secretGateDenies(table: string, method: string, pq: Pick<ParsedQuery, 'filters' | 'orGroups'>, isDbSA: boolean): boolean {
  if (isDbSA || !SECRET_TABLES.has(table)) return false;
  if (table !== 'app_config') return true;
  if (method !== 'GET' && method !== 'HEAD') return true; // yazma: crm_owner durumundan bağımsız kapalı (OWN-R5)
  if ((pq.orGroups ?? []).length !== 0 || pq.filters.length !== 1) return true;
  const f = pq.filters[0]!;
  return !(f.column === 'key' && f.op === 'eq' && !f.not && typeof f.value === 'string' && APP_CONFIG_OPEN_KEY_RE.test(f.value));
}
