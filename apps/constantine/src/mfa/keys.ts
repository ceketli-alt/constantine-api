/**
 * Anahtar dosyası (SPEC-2FA §4.2). Biçim/denetim `docs/keyring.ts`'ten (dosyaya dokunulmaz):
 * satır başına `<id>:<base64 32 bayt>`, sahibi root, mod & 0o177 = 0. Aktif id AUTH_2FA_KEY_ID.
 */
import { readKeyring, KeyringError, type Keyring } from '../docs/keyring.js';
import { DEFAULT_KEY_FILE } from './flag.js';

export type KeyStep = 'key_file' | 'key_id';
export class MfaKeyError extends Error {
  readonly step: KeyStep;
  constructor(step: KeyStep) { super(`[mfa] ${step}`); this.step = step; this.name = 'MfaKeyError'; }
}

export async function loadMfaKeys(env: Record<string, string | undefined>, expectedUid: number): Promise<Keyring> {
  try {
    return await readKeyring({ file: env.AUTH_2FA_KEY_FILE || DEFAULT_KEY_FILE, kekIdRaw: env.AUTH_2FA_KEY_ID, expectedUid });
  } catch (e) {
    if (e instanceof KeyringError) throw new MfaKeyError(e.step === 'kek_id' ? 'key_id' : 'key_file');
    throw new MfaKeyError('key_file');
  }
}
