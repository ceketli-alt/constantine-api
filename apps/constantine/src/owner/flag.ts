/**
 * SPEC-OWNER Sürüm 2 §2 — OWNER_LAYER bayrağı. Yan etkisiz.
 *   tanımsız ya da tam `off` → kapalı (rota, FN_RULES anahtarı, sorgu, log, başlık okuma yok; aynı server.ts'i
 *                              kendi .env'iyle çalıştıran diğer süreç dahil)
 *   tam `on`                → açık
 *   başka her değer (boş dize, `ON`, `1` dahil) → throw: süreç başlamaz (AUTH_2FA kalıbı, mfa/flag.ts).
 */
export function ownerFlagOn(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.OWNER_LAYER;
  if (v === undefined || v === 'off') return false;
  if (v === 'on') return true;
  throw new Error('[owner] OWNER_LAYER yalnız on|off olabilir');
}

/** Sahip katmanının ayırdığı yetkili roller (profil rolü). */
export const PRIVILEGED_ROLES: ReadonlySet<string> = new Set(['super_admin', 'partner', 'accountant']);

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * app_config'te açık (sır olmayan) anahtarlar: 0025 tracked_table.config_value_allow_regex ile AYNI liste
 * (OWN-SEC-8). Sır okuma kapısı (§4.4) da bunu kullanır; bugünkü FE okumaları (sales.cron_enabled,
 * sales.campaign_defaults, partner.cron.last_calendar_sync) listede.
 */
export const APP_CONFIG_OPEN_KEY_RE =
  /^(sales\.cron_enabled|sales\.campaign_defaults|sales\.daily_digest_enabled|sales\.agency_panel_url|sales\.rep_phone|onesignal_app_id|reply_poller_heartbeat:.*|sales\.imap_poll\..*|sicak_liste:son_calisma|((sales|ops|partner|constantine)\.)?cron\..*)$/;
