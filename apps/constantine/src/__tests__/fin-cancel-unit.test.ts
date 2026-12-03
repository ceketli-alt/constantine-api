/**
 * SPEC-FIN F4, PARCA-F4 §5.2–§5.3, §7.2 — fin/cancel.ts ayrıştırıcıları, mapFinDbError'ın F4 kodları, fin/status metni.
 * Saf (DB yok).
 */
import { describe, it, expect } from 'vitest';
import {
  parseCancel, parseCancelState, parseDecision, parseRevert, parseChangeRequest, parseRequestsQuery, parseCancelReport,
  REASON_CODES, REFUND_TYPES, CHANGE_FIELDS, buildStatusSql,
} from '../fin/cancel.js';
import { mapFinDbError } from '../fin/errors.js';
import { parseMovementsQuery } from '../fin/ledger.js';


const B = '11111111-1111-4111-8111-111111111111';
const K = '55555555-5555-4555-8555-555555555555';
const base = (o: Record<string, unknown> = {}) => ({ target_id: B, reason_code: 'guest', client_key: K, ...o });
const field = (p: { ok: boolean; field?: string }) => (p.ok ? null : p.field);

describe('parseCancel', () => {
  it('sabitler', () => {
    expect(REASON_CODES).toEqual(['guest', 'weather', 'duplicate', 'wrong_entry', 'other']);
    expect(REFUND_TYPES).toEqual(['full', 'partial', 'none', 'void']);
    expect(CHANGE_FIELDS).toEqual(['total_price', 'our_share', 'currency', 'exchange_rate', 'boat_id']);
  });
  it('geçerli: varsayılan rezervasyon, uuid küçük harf, not kırpılır, approve_now boolean', () => {
    const p = parseCancel(base({ target_id: B.toUpperCase(), refund_type: 'partial', refund_amount: 40.5, note: ' x ', approve_now: true }));
    expect(p).toEqual({ ok: true, value: { target_kind: 'booking', target_id: B, reason_code: 'guest', client_key: K, approve_now: true,
      note: 'x', refund_type: 'partial', refund_amount: '40.5' } });
    expect(parseCancel(base())).toEqual({ ok: true, value: { target_kind: 'booking', target_id: B, reason_code: 'guest', client_key: K, approve_now: false } });
  });
  it.each([
    [base({ refund_type: 'partial' }), 'refund_amount'],
    [base({ refund_type: 'partial', refund_amount: '0' }), 'refund_amount'],
    [base({ refund_type: 'partial', refund_amount: '1.234' }), 'refund_amount'],
    [base({ refund_type: 'full', refund_amount: '10' }), 'refund_amount'],
    [base({ reason_code: 'other' }), 'note'],
    [base({ reason_code: 'other', note: '   ' }), 'note'],
    [base({ note: 'x'.repeat(501) }), 'note'],
    [base({ reason_code: 'bilmem' }), 'reason_code'],
    [base({ refund_type: 'void' }), 'refund_type'],
    [base({ refund_type: 'gift' }), 'refund_type'],
    [base({ target_id: 'x' }), 'target_id'],
    [base({ client_key: undefined }), 'client_key'],
    [base({ approve_now: 'yes' }), 'approve_now'],
    [base({ target_kind: 'task' }), 'target_kind'],
    [base({ target_kind: 'expense', reason_code: 'guest' }), 'reason_code'],
    [null, 'body'],
  ] as const)('%j → %s', (b, f) => {
    expect(field(parseCancel(b))).toBe(f);
  });
  it('void yalnız çift kayıt / yanlış giriş; gider: iade türü yok sayılır', () => {
    expect(parseCancel(base({ refund_type: 'void', reason_code: 'duplicate' })).ok).toBe(true);
    const e = parseCancel(base({ target_kind: 'expense', reason_code: 'wrong_entry', refund_type: 'full' }));
    expect(e).toEqual({ ok: true, value: { target_kind: 'expense', target_id: B, reason_code: 'wrong_entry', client_key: K, approve_now: false } });
  });
});

describe('diğer ayrıştırıcılar', () => {
  it('parseCancelState', () => {
    expect(parseCancelState({ target_id: B, refund_amount: '12.5' })).toEqual({ ok: true, value: { target_kind: 'booking', target_id: B, refund_amount: '12.5' } });
    expect(field(parseCancelState({ target_id: B, refund_amount: '-1' }))).toBe('refund_amount');
    expect(field(parseCancelState({ target_kind: 'x', target_id: B }))).toBe('target_kind');
  });
  it('parseDecision', () => {
    expect(parseDecision('approve', B, undefined)).toEqual({ ok: true, value: { id: B, action: 'approve' } });
    expect(parseDecision('approve', B, { note: ' tamam ' })).toEqual({ ok: true, value: { id: B, action: 'approve', note: 'tamam' } });
    expect(field(parseDecision('reject', B, { note: 'kısa' }))).toBe('note');
    expect(field(parseDecision('reject', B, {}))).toBe('note');
    expect(parseDecision('reject', B, { note: 'beş harf' }).ok).toBe(true);
    expect(field(parseDecision('approve', B, { note: 'x'.repeat(501) }))).toBe('note');
    expect(field(parseDecision('approve', 'x', {}))).toBe('id');
    expect(field(parseDecision('delete', B, {}))).toBe('action');
    expect(field(parseDecision('approve', B, [1]))).toBe('body');
  });
  it('parseRevert', () => {
    expect(parseRevert(B, { reason: ' yanlış iptal ', client_key: K })).toEqual({ ok: true, value: { id: B, reason: 'yanlış iptal', client_key: K } });
    expect(field(parseRevert(B, { reason: 'abcd', client_key: K }))).toBe('reason');
    expect(field(parseRevert(B, { reason: 'abcde' }))).toBe('client_key');
    expect(field(parseRevert('x', {}))).toBe('id');
  });
  it('parseChangeRequest: yalnız 5 anahtar; tutar 0 kabul; kur > 0; para birimi listede; tekne uuid', () => {
    expect(parseChangeRequest({ booking_id: B, changes: { total_price: 0, our_share: '12.5', exchange_rate: 35, currency: 'EUR', boat_id: K.toUpperCase() }, client_key: K, note: ' n ' }))
      .toEqual({ ok: true, value: { booking_id: B, changes: { total_price: '0', our_share: '12.5', exchange_rate: '35', currency: 'EUR', boat_id: K }, client_key: K, note: 'n' } });
    expect(field(parseChangeRequest({ booking_id: B, changes: {}, client_key: K }))).toBe('changes');
    expect(field(parseChangeRequest({ booking_id: B, changes: { foo: 1 }, client_key: K }))).toBe('changes');
    expect(field(parseChangeRequest({ booking_id: B, changes: { exchange_rate: '0' }, client_key: K }))).toBe('changes.exchange_rate');
    expect(field(parseChangeRequest({ booking_id: B, changes: { total_price: '-1' }, client_key: K }))).toBe('changes.total_price');
    expect(field(parseChangeRequest({ booking_id: B, changes: { currency: 'GBP' }, client_key: K }))).toBe('changes.currency');
    expect(field(parseChangeRequest({ booking_id: B, changes: { boat_id: 'x' }, client_key: K }))).toBe('changes.boat_id');
    expect(field(parseChangeRequest({ booking_id: B, changes: [], client_key: K }))).toBe('changes');
    expect(field(parseChangeRequest({ booking_id: B, changes: { total_price: '1' } }))).toBe('client_key');
  });
  it('parseRequestsQuery', () => {
    expect(parseRequestsQuery({ status: 'pending', kind: 'cancel', mine: '1', limit: '200', from: '2026-12-01', to: '2026-12-31' }))
      .toEqual({ ok: true, value: { status: 'pending', kind: 'cancel', mine: true, limit: 200, from: '2026-12-01', to: '2026-12-31' } });
    expect(field(parseRequestsQuery({ limit: '0' }))).toBe('limit');
    expect(field(parseRequestsQuery({ limit: '201' }))).toBe('limit');
    expect(field(parseRequestsQuery({ status: 'open' }))).toBe('status');
    expect(field(parseRequestsQuery({ from: '2026-12-31', to: '2026-12-01' }))).toBe('to');
    expect(field(parseRequestsQuery({ cursor: 'x' }))).toBe('cursor');
    expect(parseRequestsQuery({ cursor: `2026-12-03T10:00:00.123456Z|${B}` }).ok).toBe(true);
  });
  it('parseCancelReport: en çok 400 gün', () => {
    expect(parseCancelReport({ from: '2026-12-01', to: '2026-12-31', boat_id: B })).toEqual({ ok: true, value: { from: '2026-12-01', to: '2026-12-31', boat_id: B } });
    expect(field(parseCancelReport({ from: '2026-01-01', to: '2027-06-01' }))).toBe('to');
    expect(field(parseCancelReport({ boat_id: 'x' }))).toBe('boat_id');
  });
  it('parseMovementsQuery: refund / forfeit yalnız cancel açıkken', () => {
    expect(field(parseMovementsQuery({ kind: 'refund' }))).toBe('kind');
    expect(field(parseMovementsQuery({ kind: 'forfeit' }, { cancel: false }))).toBe('kind');
    expect(parseMovementsQuery({ kind: 'refund' }, { cancel: true })).toEqual({ ok: true, value: { kind: 'refund' } });
    expect(parseMovementsQuery({ kind: 'collection' }, { cancel: true }).ok).toBe(true);
  });
});

describe('mapFinDbError (F4)', () => {
  const p1 = (m: string, detail?: string) => mapFinDbError({ code: 'P0001', message: m, ...(detail ? { detail } : {}) });
  it('iş kuralı kodları', () => {
    expect(p1('request_stale', '{"reason":"money_changed"}')).toEqual({ status: 409, body: { error: 'conflict', code: 'request_stale', detail: { reason: 'money_changed' } } });
    for (const c of ['request_pending', 'request_closed', 'already_cancelled', 'not_cancelled', 'revert_not_last']) expect(p1(c).status, c).toBe(409);
    for (const c of ['bad_refund', 'bad_target', 'nothing_to_change', 'not_needed', 'currency_locked', 'rate_locked']) expect(p1(c).status, c).toBe(422);
  });
  it('kendi talebi → 403 forbidden + mesaj; iade satırı bekçisi → 409 guard_rejected', () => {
    expect(mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_self_approve', routine: 'exec_stmt_raise', message: 'Kendi talebini onaylayamazsın.' }))
      .toEqual({ status: 403, body: { error: 'forbidden', code: 'forbidden', message: 'Kendi talebini onaylayamazsın.' }, constraint: 'crm_guard_fin_self_approve' });
    expect(mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_cancel_rows', routine: 'exec_stmt_raise', message: 'İade ve iadesiz kapora satırı yalnız iptal onayıyla yazılır.' }))
      .toEqual({ status: 409, body: { error: 'conflict', code: 'guard_rejected', message: 'İade ve iadesiz kapora satırı yalnız iptal onayıyla yazılır.', detail: { constraint: 'crm_guard_fin_cancel_rows' } }, constraint: 'crm_guard_fin_cancel_rows' });
  });
});

describe('fin/status metni (FIN_CANCEL açık)', () => {
  it('sabit parçalar; bayrak sırası', () => {
    const f = { ledger: true, conflict: true, cancel: true, partnership: true, fx: false, kasa: false, cutover: null, any: true };
    expect(buildStatusSql(f)).toBe("SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed, "
      + "to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed, to_regclass('fin.partnership') IS NOT NULL AS pinstalled, "
      + "to_regclass('fin.cancel_request') IS NOT NULL AS cinstalled");
    expect(buildStatusSql({ ...f, conflict: false, partnership: false })).toBe(
      "SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed, to_regclass('fin.cancel_request') IS NOT NULL AS cinstalled");
    // F5 birleşimi: FIN_FX kendi AYRI sorgusunu çalıştırır; F4 metni fx'ten bağımsız.
    expect(buildStatusSql({ ...f, fx: true })).toBe(buildStatusSql(f));
  });
});
