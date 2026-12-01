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

/**
 * /rest/v1/rpc hata yanıtı (0020). DB'nin yetki reddi (42501 + CONSTRAINT `crm_rpc_*`: 0020 sarmalları
 * enforce'ta, yeni RPC'ler her modda) → 403 `forbidden` + Türkçe gösterilebilir mesaj + kısıt adı.
 * Diğer her hata bugünkü gibi 400 `rpc_error`. `crm_rpc_*` kısıtı yalnız 0020 nesnelerinden gelir:
 * 0020'siz DB'de (api-vayo) bu dal hiç tetiklenmez → davranış aynı.
 */
export function mapRpcError(e: unknown): { status: 400 | 403; body: { message: string; code: string; constraint?: string } } {
  const err = (e ?? {}) as Record<string, unknown>;
  const message = typeof err.message === 'string' ? err.message : 'RPC hatası';
  const constraint = typeof err.constraint_name === 'string' ? err.constraint_name : undefined;
  if (err.code === '42501' && constraint && /^crm_rpc_[a-z0-9_]+$/.test(constraint)) {
    return { status: 403, body: { message, code: 'forbidden', constraint } };
  }
  return { status: 400, body: { message, code: 'rpc_error' } };
}
