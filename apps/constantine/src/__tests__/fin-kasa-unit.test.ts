/**
 * PARCA-F7 §8.1 (fin-kasa-unit) — kasa ayrıştırıcıları ve hata eşlemesi (saf; DB yok).
 */
import { describe, it, expect } from 'vitest';
import {
  amount0String, parseBalancesQuery, parseAccountsQuery, parseAccountMovementsQuery, parseAccountSet, parseHandoverOpen, parseKasaDecision,
  parseCountOpen, parseAdjustOpen, parseTransfer, parseExchangeQuote, parseExchange, parseKasaReverse, parseExpensePayment,
  parseExpenseApprove, parseExpenseAmend, parseMerkezAllocate, parseSourcesQuery, parseKasaListQuery, parseRangeQuery, HANDOVER_STATUSES,
} from '../fin/kasa.js';
import { mapFinDbError } from '../fin/errors.js';
import { KINDS_KASA, KINDS_FX, parseMovementsQuery } from '../fin/ledger.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const K = '33333333-3333-4333-8333-333333333333';
const field = (p: { ok: boolean; field?: string }) => (p.ok ? null : p.field);

describe('ayrıştırıcılar', () => {
  it('amount0String: "0" geçerli, eksi / 3 ondalık / metin değil', () => {
    expect(amount0String('0')).toBe('0');
    expect(amount0String(12.5)).toBe('12.5');
    expect(amount0String('-1')).toBeNull();
    expect(amount0String('1.234')).toBeNull();
    expect(amount0String('x')).toBeNull();
  });

  it('sorgu ayrıştırıcıları', () => {
    expect(parseBalancesQuery({ boat_id: A.toUpperCase() })).toEqual({ ok: true, value: { boat_id: A } });
    expect(field(parseBalancesQuery({ boat_id: 'x' }))).toBe('boat_id');
    expect(parseAccountsQuery({ all: '1' })).toEqual({ ok: true, value: { all: true } });
    expect(field(parseAccountsQuery({ all: 'evet' }))).toBe('all');
    expect(parseAccountMovementsQuery(A, { from: '2026-12-01', to: '2026-12-31', limit: '50' }))
      .toEqual({ ok: true, value: { account_id: A, from: '2026-12-01', to: '2026-12-31', limit: 50 } });
    expect(field(parseAccountMovementsQuery('x', {}))).toBe('account_id');
    expect(field(parseAccountMovementsQuery(A, { from: '2026-12-31', to: '2026-12-01' }))).toBe('to');
    expect(field(parseAccountMovementsQuery(A, { limit: '501' }))).toBe('limit');
    expect(field(parseAccountMovementsQuery(A, { cursor: 'x' }))).toBe('cursor');
    expect(parseSourcesQuery({ expense_id: A })).toEqual({ ok: true, value: { expense_id: A } });
    expect(parseSourcesQuery({ boat_id: A, currency: 'EUR' })).toEqual({ ok: true, value: { boat_id: A, currency: 'EUR' } });
    expect(field(parseSourcesQuery({ currency: 'eur' }))).toBe('currency');
    expect(parseKasaListQuery({ status: 'pending', mine: 'true' }, HANDOVER_STATUSES)).toEqual({ ok: true, value: { status: 'pending', mine: true } });
    expect(field(parseKasaListQuery({ status: 'superseded' }, HANDOVER_STATUSES))).toBe('status');
    expect(field(parseRangeQuery({ from: '2026-13-01' }))).toBe('from');
    expect(parseRangeQuery({ boat_id: A }, false)).toEqual({ ok: true, value: {} });
  });

  it('parseAccountSet: yeni Merkez hesabı ya da değişiklik', () => {
    expect(parseAccountSet({ kind: 'bank', currency: 'TRY', label: ' Ziraat ' })).toEqual({ ok: true, value: { label: 'Ziraat', owner_kind: 'merkez', kind: 'bank', currency: 'TRY' } });
    expect(field(parseAccountSet({ owner_kind: 'boat', kind: 'bank', currency: 'TRY', label: 'x' }))).toBe('owner_kind');
    expect(field(parseAccountSet({ kind: 'safe', currency: 'TRY', label: 'x' }))).toBe('kind');
    expect(field(parseAccountSet({ kind: 'bank', currency: 'TRY' }))).toBe('label');
    expect(field(parseAccountSet({ kind: 'bank', currency: 'TRY', label: 'x'.repeat(61) }))).toBe('label');
    expect(parseAccountSet({ id: A, active: false })).toEqual({ ok: true, value: { id: A, active: false } });
    expect(field(parseAccountSet({ id: A }))).toBe('body');
    expect(field(parseAccountSet({ id: A, active: 'no' }))).toBe('active');
  });

  it('parseHandoverOpen: tekrar eden para birimi → lines; 0 tutar → amount; varsayılan kaynak emanet', () => {
    const base = { boat_id: A, holder_id: B, client_key: K };
    expect(parseHandoverOpen({ ...base, lines: [{ currency: 'TRY', amount: '5000' }, { currency: 'EUR', amount: 10 }], note: ' hafta ' }))
      .toEqual({ ok: true, value: { boat_id: A, holder_id: B, source_kind: 'escrow', lines: [{ currency: 'TRY', amount: '5000' }, { currency: 'EUR', amount: '10' }], client_key: K, note: 'hafta' } });
    expect(field(parseHandoverOpen({ ...base, lines: [{ currency: 'TRY', amount: '1' }, { currency: 'TRY', amount: '2' }] }))).toBe('lines');
    expect(field(parseHandoverOpen({ ...base, lines: [{ currency: 'TRY', amount: '0' }] }))).toBe('amount');
    expect(field(parseHandoverOpen({ ...base, lines: [] }))).toBe('lines');
    expect(field(parseHandoverOpen({ ...base, lines: Array.from({ length: 9 }, (_, i) => ({ currency: `X${String.fromCharCode(65 + i)}A`, amount: '1' })) }))).toBe('lines');
    expect(field(parseHandoverOpen({ ...base, source_kind: 'bank', lines: [{ currency: 'TRY', amount: '1' }] }))).toBe('source_kind');
  });

  it('parseKasaDecision: reject notu zorunlu; allow_negative yalnız true|false', () => {
    expect(parseKasaDecision('confirm', A, undefined)).toEqual({ ok: true, value: { id: A, action: 'confirm' } });
    expect(field(parseKasaDecision('reject', A, {}))).toBe('note');
    expect(parseKasaDecision('reject', A, { note: ' eksik ' })).toEqual({ ok: true, value: { id: A, action: 'reject', note: 'eksik' } });
    expect(parseKasaDecision('approve', A, { allow_negative: true }, true)).toEqual({ ok: true, value: { id: A, action: 'approve', allow_negative: true } });
    expect(field(parseKasaDecision('approve', A, { allow_negative: 'yes' }, true))).toBe('allow_negative');
    expect(field(parseKasaDecision('approve', 'x', {}))).toBe('id');
  });

  it('parseCountOpen: "0" sayılan geçerli; Merkez hesap kimliği yalnız Merkez\'de; emanette kişi zorunlu', () => {
    expect(parseCountOpen({ owner_kind: 'boat', boat_id: A, lines: [{ currency: 'TRY', counted: '0' }], client_key: K }))
      .toEqual({ ok: true, value: { owner_kind: 'boat', kind: 'cash', boat_id: A, lines: [{ currency: 'TRY', counted: '0' }], client_key: K } });
    expect(parseCountOpen({ owner_kind: 'merkez', kind: 'bank', account_id: B, lines: [{ currency: 'TRY', counted: '10' }], client_key: K }).ok).toBe(true);
    expect(field(parseCountOpen({ owner_kind: 'boat', boat_id: A, account_id: B, lines: [{ currency: 'TRY', counted: '1' }], client_key: K }))).toBe('account_id');
    expect(field(parseCountOpen({ owner_kind: 'escrow', boat_id: A, lines: [{ currency: 'TRY', counted: '1' }], client_key: K }))).toBe('holder_id');
    expect(field(parseCountOpen({ owner_kind: 'boat', boat_id: A, lines: [{ currency: 'TRY', counted: '-1' }], client_key: K }))).toBe('counted');
    expect(field(parseCountOpen({ owner_kind: 'kasa', lines: [], client_key: K }))).toBe('owner_kind');
  });

  it('parseAdjustOpen: işaretli hedef; "-0" ve metin değil', () => {
    expect(parseAdjustOpen({ account_id: A, target: '-100', reason: ' fark ', client_key: K })).toEqual({ ok: true, value: { account_id: A, target: '-100', reason: 'fark', client_key: K } });
    expect(parseAdjustOpen({ account_id: A, target: 0, reason: 'x', client_key: K }).ok).toBe(true);
    expect(field(parseAdjustOpen({ account_id: A, target: '-0', reason: 'x', client_key: K }))).toBe('target');
    expect(field(parseAdjustOpen({ account_id: A, target: '1e3', reason: 'x', client_key: K }))).toBe('target');
    expect(field(parseAdjustOpen({ account_id: A, target: '1', reason: '  ', client_key: K }))).toBe('reason');
  });

  it('parseTransfer / parseExchange / parseExchangeQuote / parseKasaReverse', () => {
    expect(parseTransfer({ from_account_id: A, to_account_id: B, amount: 1000, client_key: K })).toEqual({ ok: true, value: { from_account_id: A, to_account_id: B, amount: '1000', client_key: K } });
    expect(field(parseTransfer({ from_account_id: A, to_account_id: A, amount: 1, client_key: K }))).toBe('to_account_id');
    expect(parseTransfer({ from_account_id: A, to_advance_holder_id: B, amount: '50', client_key: K }))
      .toEqual({ ok: true, value: { from_account_id: A, to_advance_holder_id: B, amount: '50', client_key: K } });
    expect(field(parseTransfer({ from_account_id: A, to_advance_holder_id: 'x', amount: '50', client_key: K }))).toBe('to_account_id');
    expect(field(parseTransfer({ from_account_id: A, to_account_id: B, amount: 0, client_key: K }))).toBe('amount');
    expect(field(parseTransfer({ from_account_id: A, to_account_id: B, amount: 1, allow_negative: 'yes', client_key: K }))).toBe('allow_negative');
    expect(field(parseTransfer({ from_account_id: A, to_account_id: B, amount: 1, business_date: '2026-02-30', client_key: K }))).toBe('business_date');
    expect(parseExchange({ from_account_id: A, to_account_id: B, from_amount: '100', to_amount: '', client_key: K })).toEqual({ ok: true, value: { from_account_id: A, to_account_id: B, from_amount: '100', client_key: K } });
    expect(field(parseExchange({ from_account_id: A, to_account_id: B, from_amount: '100', to_amount: '-1', client_key: K }))).toBe('to_amount');
    expect(parseExchangeQuote({ from_account_id: A, to_account_id: B, from_amount: '5' }).ok).toBe(true);
    expect(field(parseExchangeQuote({ from_account_id: A, to_account_id: B }))).toBe('from_amount');
    expect(field(parseKasaReverse({ movement_id: A, reason: 'ab', client_key: K }))).toBe('reason');
  });

  it('gider ayrıştırıcıları', () => {
    expect(parseExpensePayment(A, { account_id: null, client_key: K })).toEqual({ ok: true, value: { expense_id: A, account_id: null, client_key: K } });
    expect(field(parseExpensePayment(A, { client_key: K }))).toBe('account_id');
    expect(parseExpenseApprove(A, { client_key: K })).toEqual({ ok: true, value: { expense_id: A, client_key: K } });
    expect(parseExpenseApprove(A, { account_id: null, client_key: K })).toEqual({ ok: true, value: { expense_id: A, account_id: null, client_key: K } });
    expect(parseExpenseAmend(A, { amount: 800, reason: 'fiş', client_key: K })).toEqual({ ok: true, value: { expense_id: A, amount: '800', reason: 'fiş', client_key: K } });
    expect(parseExpenseAmend(A, { merkez: true, reason: 'merkez', client_key: K }).ok).toBe(true);
    expect(field(parseExpenseAmend(A, { reason: 'fiş', client_key: K }))).toBe('body');
    expect(field(parseExpenseAmend(A, { exchange_rate: '0', reason: 'fiş', client_key: K }))).toBe('exchange_rate');
    expect(field(parseExpenseAmend(A, { exchange_rate: '36.12345', reason: 'fiş', client_key: K }))).toBe('exchange_rate');
    expect(field(parseExpenseAmend(A, { merkez: false, reason: 'fiş', client_key: K }))).toBe('merkez');
    expect(parseMerkezAllocate({ expense_id: A, lines: [], client_key: K })).toEqual({ ok: true, value: { expense_id: A, lines: [], client_key: K } });
    expect(field(parseMerkezAllocate({ expense_id: A, lines: [{ boat_id: B, amount: '1' }, { boat_id: B, amount: '2' }], client_key: K }))).toBe('lines');
  });

  it('Hareketler süzgeci: KINDS_KASA = F5 türleri + kasa türleri', () => {
    expect(KINDS_KASA).toEqual([...KINDS_FX, 'transfer', 'exchange', 'handover', 'adjust', 'expense_payment']);
    expect(parseMovementsQuery({ kind: 'handover' }, { kinds: KINDS_KASA }).ok).toBe(true);
    expect(parseMovementsQuery({ kind: 'handover' }, { kinds: KINDS_FX }).ok).toBe(false);
  });
});

describe('hata eşlemesi (F7 kodları)', () => {
  const p0001 = (m: string) => mapFinDbError({ code: 'P0001', message: m });
  it('iş kuralı kodları', () => {
    for (const [m, s] of [['would_go_negative', 409], ['escrow_not_spendable', 422], ['currency_mismatch', 422], ['account_inactive', 422],
      ['account_not_empty', 409], ['bad_account', 422], ['same_account', 422], ['route_not_allowed', 422], ['handover_pending', 409],
      ['count_pending', 409], ['adjust_pending', 409], ['not_pending', 409], ['already_approved', 409], ['allocation_exceeds', 422],
      ['not_merkez', 422], ['before_milat', 422], ['bad_lines', 422]] as const) {
      expect(p0001(m).status, m).toBe(s);
      expect(p0001(m).body.code, m).toBe(m);
    }
  });
  it('bekçiler: negative / merkez / self_confirm 403; expense_locked / expense_paid / kasa_direct 409; 40P01 409 busy', () => {
    for (const c of ['crm_guard_fin_negative', 'crm_guard_fin_merkez', 'crm_guard_fin_self_confirm']) {
      expect(mapFinDbError({ code: '42501', constraint_name: c, message: 'x' }).status, c).toBe(403);
    }
    expect(mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_expense' }).body.code).toBe('expense_locked');
    expect(mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_expense_paid' }).body.code).toBe('expense_paid');
    expect(mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_kasa_direct' }).body.code).toBe('kasa_direct');
    expect(mapFinDbError({ code: '40P01' })).toEqual({ status: 409, body: { error: 'conflict', code: 'busy' } });
  });
});
