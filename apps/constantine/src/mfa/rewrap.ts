/**
 * SPEC-2FA §4.2 — anahtar döndürme: tek seferlik bakım komutu (çevrim içi yeniden şifreleme YOK).
 *
 *   npx tsx src/mfa/rewrap.ts [--dry-run]
 *
 * İki anahtar da dosyadayken `key_id <> AUTH_2FA_KEY_ID` olan `mfa.factors` ve `mfa.pending_factors`
 * satırlarını eski anahtarla çözer, aktif anahtarla şifreler ve
 * `UPDATE … WHERE user_id=$1 AND key_id=$eski` yazar (eşzamanlı değişimde 0 satır = atla, say).
 * `--dry-run` yalnız sayar. Çıktı yalnız sayılar (uuid/sır yok).
 * Runbook: satır ekle → AUTH_2FA_KEY_ID değiştir → restart → rewrap → eski id sayısı 0 → eski satırı sil → restart.
 *
 * Import yan etkisiz: CLI yalnız doğrudan çalıştırılınca devreye girer.
 */
import { pathToFileURL } from 'node:url';
import type { Keyring } from '../docs/keyring.js';
import { decryptSecret, encryptSecret } from './crypto.js';

export interface RewrapCounts { table: string; candidates: number; rewrapped: number; skipped_race: number; missing_key: number; decrypt_failed: number }

export async function rewrap(sql: any, keyring: Keyring, dryRun: boolean): Promise<RewrapCounts[]> {
  const active = keyring.keys.get(keyring.activeId);
  if (!active) throw new Error('aktif anahtar yok');
  const out: RewrapCounts[] = [];
  for (const table of ['factors', 'pending_factors'] as const) {
    const t = `mfa.${table}`;
    const rows = await sql.unsafe(`SELECT user_id::text AS user_id, key_id, secret_ct FROM ${t} WHERE key_id <> $1`, [keyring.activeId]);
    const c: RewrapCounts = { table: t, candidates: rows.length, rewrapped: 0, skipped_race: 0, missing_key: 0, decrypt_failed: 0 };
    for (const r of rows) {
      const oldId = Number(r.key_id);
      const oldKey = keyring.keys.get(oldId);
      if (!oldKey) { c.missing_key++; continue; }
      let secret: Buffer;
      try { secret = decryptSecret(oldKey, oldId, r.user_id, r.secret_ct); } catch { c.decrypt_failed++; continue; }
      try {
        if (dryRun) { c.rewrapped++; continue; }
        const ct = encryptSecret(active, keyring.activeId, r.user_id, secret);
        const u = await sql.unsafe(`UPDATE ${t} SET key_id = $1, secret_ct = $2 WHERE user_id = $3 AND key_id = $4 RETURNING 1`,
          [keyring.activeId, ct, r.user_id, oldId]);
        if (u.length) c.rewrapped++; else c.skipped_race++;
      } finally {
        secret.fill(0);
      }
    }
    out.push(c);
  }
  return out;
}

async function main(): Promise<void> {
  await import('../load-env.js');
  const dryRun = process.argv.includes('--dry-run');
  const { loadMfaKeys } = await import('./keys.js');
  const keyring = await loadMfaKeys(process.env, 0);
  const { sql } = await import('../db.js');
  try {
    const res = await rewrap(sql, keyring, dryRun);
    for (const r of res) {
      console.log(`[mfa] rewrap${dryRun ? ' (dry-run)' : ''} ${r.table}: aday=${r.candidates} yeniden=${r.rewrapped} yarış=${r.skipped_race} anahtar_yok=${r.missing_key} çözülemedi=${r.decrypt_failed}`);
    }
  } finally {
    await sql.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`[mfa] rewrap hata: ${(e as Error)?.name ?? 'Error'} ${(e as { step?: string })?.step ?? ''}`); process.exit(1); });
}
