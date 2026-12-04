/**
 * SPEC-FIN §4, PARCA-1 §4.3 — fin.* DB hatası → HTTP. Saf (birim testli). Gövde her zaman {error, code, message?, detail?};
 * PG iç adları (tablo, fonksiyon, SQLSTATE) gövdeye sızmaz. Bekçi mesajları Türkçe ve gösterilebilir (fin._deny).
 */

export type FinHttpStatus = 400 | 403 | 404 | 409 | 422 | 503;
export interface FinErrorOut { status: FinHttpStatus; body: Record<string, unknown>; constraint?: string }

const FORBIDDEN = new Set([
  'crm_guard_fin_role', 'crm_guard_fin_holder', 'crm_guard_fin_price', 'crm_guard_fin_overpay_crew',
  'crm_guard_fin_date', 'crm_guard_fin_auth',
  // F4 (PARCA-F4 §5.3)
  'crm_guard_fin_self_approve',
  // F5 (PARCA-F5 §5.6)
  'crm_guard_fin_manual_rate', 'crm_guard_fin_card_fee',
  // F7 (PARCA-F7 §5.5)
  'crm_guard_fin_negative', 'crm_guard_fin_merkez', 'crm_guard_fin_self_confirm',
]);
const CONFLICT_CODE: Readonly<Record<string, string>> = {
  crm_guard_fin_inactive: 'booking_inactive',
  crm_guard_fin_reconcile: 'reconcile_required',
  crm_guard_fin_legacy_no_price: 'legacy_paid_without_price',
  crm_guard_fin_client_key: 'client_key_mismatch',
  // F5: grup bacağı tek başına ters kaydedilemez (bayrak kapalıyken F1 fin.reverse)
  crm_guard_fin_pair: 'pair_reverse_required',
  // F7: onaylı gider "Düzelt" ile değişir; ödemeli gider silinemez; kasa tablosuna doğrudan yazım
  crm_guard_fin_expense: 'expense_locked',
  crm_guard_fin_expense_paid: 'expense_paid',
  crm_guard_fin_kasa_direct: 'kasa_direct',
};
/** fin.* iş kuralı kodları (P0001, message = kod). */
const P0001_STATUS: Readonly<Record<string, 400 | 409 | 422>> = {
  bad_request: 400, bad_range: 400,
  possible_duplicate: 409, already_reversed: 409,
  overpay_class_required: 422, bad_currency: 422, bad_holder: 422, price_already_set: 422, no_drift: 422,
  reverse_instead: 422, bad_amount: 422, bad_price: 422, bad_method: 422, bad_rate: 422, bad_overpay_class: 422,
  already_paid: 422, nothing_to_close: 422, bad_reason: 422,
  // F3 (PARCA-F3 §5.3)
  bad_date: 422, bad_buffer: 422, already_resolved: 409,
  // F6 (PARCA-F6 §4.6): fin.partnership_set
  bad_boat: 422, bad_partner: 422, bad_pct: 422, partnership_sum: 422, absorb_not_partner: 422, period_order: 422,
  no_change: 422, partnership_invariant: 409,
  // F4 (PARCA-F4 §5.3): iptal / onay / değişiklik talebi
  request_pending: 409, request_stale: 409, request_closed: 409, already_cancelled: 409, not_cancelled: 409,
  revert_not_last: 409, bad_refund: 422, bad_target: 422, nothing_to_change: 422, not_needed: 422, currency_locked: 422,
  rate_locked: 422,
  // F5 (PARCA-F5 §5.6): döviz
  rate_unavailable: 422, rate_changed: 409, manual_rate_far: 422, bad_manual_rate: 422, bad_change: 422, change_not_cash: 422,
  card_fee_not_card: 422, bad_tip: 422, not_in_tcmb: 422, exponent_not_supported: 422, bad_setting: 422,
  escrow_insufficient: 422, escrow_would_go_negative: 409, bad_note: 422,
  // F7 (PARCA-F7 §5.5): kasa
  would_go_negative: 409, escrow_not_spendable: 422, currency_mismatch: 422, account_inactive: 422, account_not_empty: 409,
  bad_account: 422, same_account: 422, route_not_allowed: 422, handover_pending: 409, count_pending: 409, adjust_pending: 409,
  not_pending: 409, already_approved: 409, adjust_stale: 409, allocation_exceeds: 422, not_merkez: 422, before_milat: 422,
  nothing_to_reverse: 422, bad_lines: 422,
  // F8 (PARCA-F8 §5.7): geçiş günü. reconcile_required (P0001) = anlık görüntü mutabakat temiz değilken (gövdede sayılar).
  cutover_before_milat: 422, before_cutover: 422, nothing_to_revert: 422, cutover_not_ready: 409, reconcile_required: 409,
};
/** F6: ortaklık tablolarının ertelenmiş dışlama kısıtları (23P01). Genel 23P01 eşlemesi YOK (F3 kendi kısıt adını eşler). */
const PSHIP_EXCLUSION = new Set(['partnership_no_overlap', 'settlement_rule_no_overlap']);

const errName = (s: number) => (s === 400 ? 'bad_request' : s === 403 ? 'forbidden' : s === 404 ? 'not_found' : s === 422 ? 'unprocessable' : 'conflict');

function safeMessage(err: Record<string, unknown>): string | undefined {
  const m = typeof err.message === 'string' && err.routine === 'exec_stmt_raise' ? err.message.slice(0, 300) : '';
  return m && !/permission denied|relation|pg_|audit\.|\bfin\b|SQLSTATE|public\./.test(m) ? m : undefined;
}

function parseDetail(v: unknown): unknown {
  if (typeof v !== 'string' || v === '') return undefined;
  try { return JSON.parse(v); } catch { return undefined; }
}

export function mapFinDbError(e: unknown): FinErrorOut {
  const err = (e ?? {}) as Record<string, unknown>;
  const code = typeof err.code === 'string' ? err.code : '';
  const constraint = typeof err.constraint_name === 'string' ? err.constraint_name : '';
  // F3: rezervasyon çakışması (0033 tetikleyicisi). fin uçları rezervasyon yazmadığı için bugün ulaşılmaz; savunma.
  if (code === '23P01' && constraint === 'crm_guard_fin_conflict') {
    const message = safeMessage(err);
    const d = parseDetail(err.detail);
    return {
      status: 409,
      // constraint bilerek yok: çakışma iş kuralı, sahibin "reddedilen denemeler" listesine düşmez (PARCA-F3 §9 S-7).
      body: { error: 'conflict', code: 'booking_conflict', ...(message ? { message } : {}), ...(d !== undefined ? { detail: d } : {}) },
    };
  }
  // F6: ortaklık tablosunu yalnız sahip yazar (DB bekçisi). Genel crm_guard_ dalına düşüp 409 olmasın.
  if (code === '42501' && constraint === 'crm_guard_owner_fin_partnership') {
    const message = safeMessage(err);
    return { status: 403, body: { error: 'forbidden', code: 'owner_only', ...(message ? { message } : {}) }, constraint };
  }
  if (code === '23P01' && PSHIP_EXCLUSION.has(constraint)) {
    return { status: 409, body: { error: 'conflict', code: 'partnership_overlap' }, constraint };
  }
  if (code === '42501' && /^crm_guard_fin_[a-z0-9_]+$/.test(constraint)) {
    const message = safeMessage(err);
    if (FORBIDDEN.has(constraint)) return { status: 403, body: { error: 'forbidden', code: 'forbidden', ...(message ? { message } : {}) }, constraint };
    const c = CONFLICT_CODE[constraint];
    if (c) return { status: 409, body: { error: 'conflict', code: c, ...(message ? { message } : {}) }, constraint };
    return { status: 409, body: { error: 'conflict', code: 'guard_rejected', ...(message ? { message } : {}), detail: { constraint } }, constraint };
  }
  if (code === '42501') {
    const message = /^crm_(guard|rpc|gate)_[a-z0-9_]+$/.test(constraint) ? safeMessage(err) : undefined;
    return { status: 409, body: { error: 'conflict', code: 'guard_rejected', message: message ?? 'Yetki yok.' }, ...(constraint ? { constraint } : {}) };
  }
  if (code === 'P0001') {
    const m = typeof err.message === 'string' ? err.message : '';
    const s = P0001_STATUS[m];
    if (s) {
      const body: Record<string, unknown> = { error: errName(s), code: m };
      const d = parseDetail(err.detail);
      if (d !== undefined) body.detail = d;
      return { status: s, body };
    }
    return { status: 409, body: { error: 'conflict', code: 'fin_rejected', message: 'Bir veri kuralı işlemi durdurdu.' } };
  }
  if (code === 'P0002') return { status: 404, body: { error: 'not_found', code: 'not_found' } };
  if (code === '55P03') return { status: 409, body: { error: 'conflict', code: 'busy' } };
  // F7 (S-21): birden çok hesap kilitleyen yazmada nadir kilitlenme "servis yok" görünmesin.
  if (code === '40P01') return { status: 409, body: { error: 'conflict', code: 'busy' } };
  if (code === '23505') return { status: 409, body: { error: 'conflict', code: 'busy' } };
  if (code === '22P02' || code === '22007' || code === '22008' || code === '22003' || code === '22023') {
    return { status: 400, body: { error: 'bad_request', code: 'bad_request' } };
  }
  return { status: 503, body: { error: 'unavailable', code: 'fin_unavailable' } };
}
