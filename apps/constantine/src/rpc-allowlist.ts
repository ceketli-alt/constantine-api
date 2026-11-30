/**
 * /rest/v1/rpc izin listesi (2026-11-30). RPC_ALLOWLIST (.env) virgüllü fonksiyon adları.
 * Liste tanımsızsa null döner → eski davranış (aynı kodu kullanan başka uygulama için).
 * Alt çizgiyle başlayan adlar (iç yardımcılar) listeye yazılsa bile kabul edilmez.
 */
export function parseRpcAllowlist(raw: string | undefined): Set<string> | null {
  if (!raw || !raw.trim()) return null;
  return new Set(raw.split(',').map((s) => s.trim()).filter((s) => s && !s.startsWith('_')));
}

export function isRpcAllowed(fn: string, allow: Set<string> | null): boolean {
  if (!allow) return true;
  return allow.has(fn);
}
