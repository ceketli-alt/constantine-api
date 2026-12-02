/**
 * SPEC-OWNER Sürüm 2 §4.4 — reddedilen sahip işlemleri kaydı (yalnız OWNER_LAYER=on; çağıran bayrağı kontrol eder).
 *
 * Ana transaction zaten geri alındı; kayıt ayrı bir bağlantıda (global sql) `audit.log_denied` ile yazılır ve kalıcıdır.
 * Süreç içi tekilleştirme: aynı (aktör|hedef|kısıt) 60 sn'de bir; aradakiler sayılır ve bir sonraki yazmada `repeat`
 * olarak gider. Ret yanıtı değişmez. Kayıt hatası yutulur; log satırında kişisel veri yok (yalnız SQLSTATE).
 */
import { sql } from '../db.js';
import { UUID_RE } from './flag.js';

export type DeniedKind = 'rest' | 'rpc' | 'fn';

const WINDOW_MS = 60_000;
const MAX_KEYS = 5000;
const seen = new Map<string, { at: number; suppressed: number }>();

export type DeniedWriter = (actor: string | null, role: string | null, kind: DeniedKind, target: string, constraint: string, repeat: number) => Promise<void>;

const defaultWriter: DeniedWriter = async (actor, role, kind, target, constraint, repeat) => {
  await sql`SELECT audit.log_denied(${actor}::uuid, ${role}, ${kind}, ${target}, ${constraint}, ${repeat}::int)`;
};
let writer: DeniedWriter = defaultWriter;

/** Test için: null → varsayılan. */
export function _setDeniedWriter(w: DeniedWriter | null): void { writer = w ?? defaultWriter; }
export function _resetDenied(): void { seen.clear(); }

/** true = yazma denendi (tekilleştirmeye takılmadı). Asla throw etmez. */
export async function logDenied(
  actor: string | undefined | null, role: string | undefined | null, kind: DeniedKind, target: string, constraint: string,
  now: number = Date.now(),
): Promise<boolean> {
  const a = typeof actor === 'string' && UUID_RE.test(actor) ? actor : null;
  const key = `${a ?? '-'}|${kind}:${target}|${constraint}`;
  const prev = seen.get(key);
  if (prev && now - prev.at < WINDOW_MS) { prev.suppressed++; return false; }
  const repeat = 1 + (prev?.suppressed ?? 0);
  if (!prev && seen.size >= MAX_KEYS) seen.clear();
  seen.set(key, { at: now, suppressed: 0 });
  try {
    await writer(a, role ? String(role).slice(0, 64) : null, kind, target.slice(0, 128), constraint.slice(0, 128), repeat);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    console.warn(`[owner] denied_log_error code=${typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown'}`);
  }
  return true;
}

/** REST/RPC hatası sahip ya da finans kısıtı mı (42501 + crm_guard_owner_* / crm_guard_fin_*; SPEC-FIN §2.5)? Kısıt adını döner. */
export function ownerGuardConstraint(e: unknown): string | null {
  const err = (e ?? {}) as Record<string, unknown>;
  const c = err.constraint_name;
  return err.code === '42501' && typeof c === 'string' && /^crm_guard_(owner|fin)_[a-z0-9_]+$/.test(c) ? c : null;
}
