/**
 * Anahtarlık okuma (SPEC-DOCS §2.1 DOCS_KEYRING_FILE / DOCS_KEK_ID, §3.1, §3.4). Yan etkisiz.
 *
 * Biçim: satır başına `<id>:<base64 32 bayt>`, id 1–32767 (baştaki sıfır yok, tekrar yok).
 * Boş satırlar yok sayılır; başka her biçim reddedilir (kapalı başarısızlık).
 * Dosya: sahibi root (expectedUid), mod ≤ 0600 (grup/diğer hiçbir bit, çalıştırma biti yok).
 * Aktif anahtar yalnız DOCS_KEK_ID'dir; "en büyük id" kuralı YOK (OPS-3).
 */
import { readFile, lstat } from 'node:fs/promises';

export class KeyringError extends Error {
  readonly step: 'keyring' | 'kek_id';
  constructor(step: 'keyring' | 'kek_id', msg: string) { super(msg); this.name = 'KeyringError'; this.step = step; }
}

export interface Keyring {
  /** id → 32 bayt KEK. */
  keys: ReadonlyMap<number, Buffer>;
  /** Yeni dosyaların DEK'ini saran anahtar (DOCS_KEK_ID). */
  activeId: number;
}

const ID_RE = /^[1-9][0-9]{0,4}$/;
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/;

export function parseKeyId(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const t = raw.trim();
  if (!ID_RE.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 32767 ? n : null;
}

/** Metni çözer; hata mesajları anahtar içeriği taşımaz. */
export function parseKeyring(text: string): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    if (line.trim() === '') continue;
    const m = /^([^:]+):(.*)$/.exec(line);
    if (!m) throw new KeyringError('keyring', `satır ${i + 1}: biçim`);
    const id = parseKeyId(m[1]);
    if (id === null || m[1] !== m[1]!.trim()) throw new KeyringError('keyring', `satır ${i + 1}: id`);
    const b64 = m[2]!;
    if (!B64_32_RE.test(b64)) throw new KeyringError('keyring', `satır ${i + 1}: anahtar 32 bayt base64 değil`);
    const key = Buffer.from(b64, 'base64');
    if (key.length !== 32) throw new KeyringError('keyring', `satır ${i + 1}: anahtar 32 bayt değil`);
    if (keys.has(id)) throw new KeyringError('keyring', `satır ${i + 1}: tekrarlanan id`);
    keys.set(id, key);
  }
  if (keys.size === 0) throw new KeyringError('keyring', 'anahtar yok');
  return keys;
}

export interface ReadKeyringOpts {
  file: string;
  kekIdRaw: string | undefined;
  /** Dosya sahibi (üretimde root = 0). */
  expectedUid: number;
}

/** Dosyayı denetleyip okur; aktif anahtarı DOCS_KEK_ID'den seçer. */
export async function readKeyring(o: ReadKeyringOpts): Promise<Keyring> {
  let st;
  try { st = await lstat(o.file); } catch { throw new KeyringError('keyring', 'dosya yok'); }
  if (!st.isFile()) throw new KeyringError('keyring', 'düz dosya değil');
  if (st.uid !== o.expectedUid) throw new KeyringError('keyring', 'sahibi yanlış');
  if ((st.mode & 0o177) !== 0) throw new KeyringError('keyring', 'mod 0600\'den geniş');
  let text: string;
  try { text = await readFile(o.file, 'utf8'); } catch { throw new KeyringError('keyring', 'okunamadı'); }
  const keys = parseKeyring(text);
  const activeId = parseKeyId(o.kekIdRaw);
  if (activeId === null) throw new KeyringError('kek_id', 'DOCS_KEK_ID tanımsız ya da geçersiz');
  if (!keys.has(activeId)) throw new KeyringError('kek_id', 'DOCS_KEK_ID anahtarlıkta yok');
  return { keys, activeId };
}
