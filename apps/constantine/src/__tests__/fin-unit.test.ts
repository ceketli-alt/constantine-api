/**
 * SPEC-FIN F1 saf birimler: mapFinDbError (PARCA-1 §4.3 tablosunun her satırı), girdi doğrulama, CSV biçimi,
 * buildFnRules'ta fin anahtarı, ownerGuardConstraint'in crm_guard_fin_* tanıması.
 */
import { describe, it, expect } from 'vitest';
import { mapFinDbError } from '../fin/errors.js';
import { parseCollect, parseReverse, parseAgency, parseClose, parseAdopt, parseMovementsQuery, amountString, isIsoDate } from '../fin/ledger.js';
import { movementsCsv, minorToTr } from '../fin/csv.js';
import { buildFnRules } from '../fn-authz.js';
import { ownerGuardConstraint } from '../owner/denied.js';

const U = '11111111-1111-4111-8111-111111111111';
const raise = (constraint: string, message = 'Türkçe mesaj.') => ({ code: '42501', constraint_name: constraint, routine: 'exec_stmt_raise', message });

describe('mapFinDbError (PARCA-1 §4.3)', () => {
  it.each(['crm_guard_fin_role', 'crm_guard_fin_holder', 'crm_guard_fin_price', 'crm_guard_fin_overpay_crew', 'crm_guard_fin_date', 'crm_guard_fin_auth'])(
    '%s → 403 forbidden + mesaj', (c) => {
      expect(mapFinDbError(raise(c))).toEqual({ status: 403, body: { error: 'forbidden', code: 'forbidden', message: 'Türkçe mesaj.' }, constraint: c });
    });
  it.each([
    ['crm_guard_fin_inactive', 'booking_inactive'], ['crm_guard_fin_reconcile', 'reconcile_required'],
    ['crm_guard_fin_legacy_no_price', 'legacy_paid_without_price'], ['crm_guard_fin_client_key', 'client_key_mismatch'],
  ])('%s → 409 %s', (c, code) => {
    expect(mapFinDbError(raise(c))).toMatchObject({ status: 409, body: { error: 'conflict', code }, constraint: c });
  });
  it.each(['crm_guard_fin_reversal', 'crm_guard_fin_immutable', 'crm_guard_fin_direct', 'crm_guard_fin_ledger', 'crm_guard_fin_currency'])(
    '%s → 409 guard_rejected', (c) => {
      expect(mapFinDbError(raise(c))).toMatchObject({ status: 409, body: { code: 'guard_rejected', detail: { constraint: c } } });
    });
  it('P0001 possible_duplicate → 409 + detail (json)', () => {
    expect(mapFinDbError({ code: 'P0001', message: 'possible_duplicate', detail: '{"movement_id":"x"}' }))
      .toEqual({ status: 409, body: { error: 'conflict', code: 'possible_duplicate', detail: { movement_id: 'x' } } });
  });
  it.each(['overpay_class_required', 'bad_currency', 'bad_holder', 'price_already_set', 'no_drift', 'reverse_instead', 'already_paid', 'nothing_to_close'])(
    'P0001 %s → 422', (m) => {
      expect(mapFinDbError({ code: 'P0001', message: m })).toEqual({ status: 422, body: { error: 'unprocessable', code: m } });
    });
  it('P0001 bilinmeyen → 409 fin_rejected (iç mesaj sızmaz)', () => {
    expect(mapFinDbError({ code: 'P0001', message: 'adopt: fark kapanmadı' })).toMatchObject({ status: 409, body: { code: 'fin_rejected' } });
  });
  it('P0002 → 404; 55P03 → 409 busy; 23505 (movement_legacy_once) → 409 busy; 22P02 → 400; diğer → 503 (iç ad yok)', () => {
    expect(mapFinDbError({ code: 'P0002', message: 'not_found' })).toEqual({ status: 404, body: { error: 'not_found', code: 'not_found' } });
    expect(mapFinDbError({ code: '55P03' })).toEqual({ status: 409, body: { error: 'conflict', code: 'busy' } });
    expect(mapFinDbError({ code: '23505', constraint_name: 'movement_legacy_once' })).toEqual({ status: 409, body: { error: 'conflict', code: 'busy' } });
    expect(mapFinDbError({ code: '22P02' })).toMatchObject({ status: 400 });
    const o = mapFinDbError({ code: '42P01', message: 'relation "fin.movement" does not exist' });
    expect(o).toEqual({ status: 503, body: { error: 'unavailable', code: 'fin_unavailable' } });
  });
  it('bekçi mesajı iç ad içeriyorsa gövdeye konmaz', () => {
    expect(mapFinDbError({ ...raise('crm_guard_fin_role'), message: 'permission denied for schema fin' }).body).not.toHaveProperty('message');
    expect(mapFinDbError({ ...raise('crm_guard_fin_role'), routine: 'other' }).body).not.toHaveProperty('message');
  });
});

describe('girdi doğrulama', () => {
  it('amountString: en çok 2 ondalık, pozitif, ≤ 8 tam hane; sayı ya da dize', () => {
    expect(amountString(150.5)).toBe('150.5');
    expect(amountString('0.01')).toBe('0.01');
    for (const bad of [0, -1, '1.234', '1e3', '', ' ', NaN, Infinity, '123456789', 0.1 + 0.2, null, {}, '1,5']) expect(amountString(bad), String(bad)).toBeNull();
  });
  it('isIsoDate gerçek takvim günü', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    for (const bad of ['2026-02-30', '2026-13-01', '26-01-01', '2026-01-01T00:00:00Z', 20260101]) expect(isIsoDate(bad)).toBe(false);
  });
  it('parseCollect: tam gövde → DB argümanı (küçük harf uuid, date → business_date, dup_ok boolean)', () => {
    const p = parseCollect({ booking_id: U.toUpperCase(), amount: '10', method: 'transfer', client_key: U, currency: 'EUR', holder_id: U,
      date: '2026-12-01', price: 250, overpay_class: 'tip', dup_ok: true });
    expect(p).toEqual({ ok: true, value: { booking_id: U, amount: '10', method: 'transfer', client_key: U, dup_ok: true, currency: 'EUR',
      holder_id: U, business_date: '2026-12-01', price: '250', overpay_class: 'tip' } });
    expect(parseCollect({ booking_id: U, amount: '10', method: 'cash', client_key: U, dup_ok: 'yes' })).toEqual({ ok: false, field: 'dup_ok' });
    expect(parseCollect(null)).toEqual({ ok: false, field: 'body' });
  });
  it('reverse/close gerekçe ≥ 5, adopt ≥ 10; agency notu ≤ 500', () => {
    expect(parseReverse({ movement_id: U, reason: '1234', client_key: U })).toEqual({ ok: false, field: 'reason' });
    expect(parseReverse({ movement_id: U, reason: ' yanlış ', client_key: U })).toMatchObject({ ok: true, value: { reason: 'yanlış' } });
    expect(parseClose({ booking_id: U, reason: 'indirim', client_key: U }).ok).toBe(true);
    expect(parseAdopt({ booking_id: U, reason: 'kısa' })).toEqual({ ok: false, field: 'reason' });
    expect(parseAdopt({ booking_id: U, reason: 'eski akış yazdı' }).ok).toBe(true);
    expect(parseAgency({ booking_id: U, client_key: U, note: 'x'.repeat(501) })).toEqual({ ok: false, field: 'note' });
    expect(parseAgency({ booking_id: U, client_key: U, note: '  ' })).toEqual({ ok: true, value: { booking_id: U, client_key: U } });
  });
  it('parseMovementsQuery: tarih aralığı ≤ 400 gün, limit ≤ 500, tür, imleç biçimi', () => {
    expect(parseMovementsQuery({ from: '2026-01-01', to: '2026-12-31', limit: '500', kind: 'discount' }))
      .toEqual({ ok: true, value: { from: '2026-01-01', to: '2026-12-31', limit: 500, kind: 'discount' } });
    expect(parseMovementsQuery({ from: '2026-12-31', to: '2026-01-01' })).toEqual({ ok: false, field: 'to' });
    expect(parseMovementsQuery({ limit: '501' })).toEqual({ ok: false, field: 'limit' });
    expect(parseMovementsQuery({ cursor: `2026-12-01|2026-12-01T10:00:00.123456Z|${U}` }).ok).toBe(true);
    expect(parseMovementsQuery({ cursor: `2026-12-01|x|${U}` })).toEqual({ ok: false, field: 'cursor' });
    expect(parseMovementsQuery({ format: 'xlsx' })).toEqual({ ok: false, field: 'format' });
  });
});

describe('CSV', () => {
  it('minorToTr: virgüllü, işaretli, kuruş iki hane', () => {
    expect([minorToTr(150050), minorToTr(-5), minorToTr(0), minorToTr(null)]).toEqual(['1500,50', '-0,05', '0,00', '']);
  });
  it('başlık + satır; BOM; CRLF; ; ve " kaçışı', () => {
    const t = movementsCsv([{ kind: 'discount', amount_minor: 2000, currency: 'EUR', reason: 'a;b "c"', overpay_class: null }]);
    expect(t.startsWith('﻿')).toBe(true);
    expect(t.endsWith('\r\n')).toBe(true);
    const [, row] = t.slice(1).split('\r\n');
    expect(row).toContain(';İndirim;20,00;EUR;');
    expect(row).toContain('"a;b ""c"""');
  });
});

describe('kablolama birimleri', () => {
  it('buildFnRules: fin yalnız FIN_* açıkken (activeKnown); kapalı tabloda yok; geçersiz değer throw', () => {
    expect(buildFnRules({}).has('fin')).toBe(false);
    expect(buildFnRules({ FIN_LEDGER: 'off' }).has('fin')).toBe(false);
    expect(buildFnRules({ FIN_LEDGER: 'on' }).get('fin')).toBe('activeKnown');
    expect(buildFnRules({ FIN_LEDGER: 'on', OWNER_LAYER: 'on' }).get('owner')).toBe('admin');
    expect(() => buildFnRules({ FIN_LEDGER: 'ON' })).toThrow('[fin] FIN_LEDGER yalnız on|off olabilir');
  });
  it('ownerGuardConstraint crm_guard_fin_*\'yı tanır, crm_guard_bookings_*\'yı tanımaz', () => {
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_fin_ledger' })).toBe('crm_guard_fin_ledger');
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_owner_role' })).toBe('crm_guard_owner_role');
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_bookings_q2_columns' })).toBeNull();
    expect(ownerGuardConstraint({ code: 'P0001', constraint_name: 'crm_guard_fin_ledger' })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F6 (PARCA-F6 §4.5–4.6, §7.1 T-5)
// ─────────────────────────────────────────────────────────────────────────────
import { parsePartnershipSet, parseCombinedQuery, pctString } from '../fin/partnership.js';
import { parseBoatParam, istanbulMonth } from '../settlement.js';

describe('F6 mapFinDbError', () => {
  it('crm_guard_owner_fin_partnership → 403 owner_only (+ mesaj); genel crm_guard_ dalına düşmez', () => {
    expect(mapFinDbError(raise('crm_guard_owner_fin_partnership', 'Ortaklık tablosunu yalnız sahip değiştirebilir.'))).toEqual({
      status: 403, body: { error: 'forbidden', code: 'owner_only', message: 'Ortaklık tablosunu yalnız sahip değiştirebilir.' },
      constraint: 'crm_guard_owner_fin_partnership' });
  });
  it('crm_guard_fin_partnership_invariant → 409 guard_rejected + mesaj + detail.constraint', () => {
    expect(mapFinDbError(raise('crm_guard_fin_partnership_invariant', 'Ortaklık tablosu tutarsız kalır (sum:2026-07-15:95).'))).toEqual({
      status: 409, body: { error: 'conflict', code: 'guard_rejected', message: 'Ortaklık tablosu tutarsız kalır (sum:2026-07-15:95).',
        detail: { constraint: 'crm_guard_fin_partnership_invariant' } }, constraint: 'crm_guard_fin_partnership_invariant' });
  });
  it.each(['bad_boat', 'bad_partner', 'bad_pct', 'partnership_sum', 'absorb_not_partner', 'period_order', 'no_change'])('P0001 %s → 422', (c) => {
    expect(mapFinDbError({ code: 'P0001', message: c })).toEqual({ status: 422, body: { error: 'unprocessable', code: c } });
  });
  it('partnership_sum detail; partnership_invariant 409', () => {
    expect(mapFinDbError({ code: 'P0001', message: 'partnership_sum', detail: '{"sum": "99.99"}' }))
      .toEqual({ status: 422, body: { error: 'unprocessable', code: 'partnership_sum', detail: { sum: '99.99' } } });
    expect(mapFinDbError({ code: 'P0001', message: 'partnership_invariant', detail: '{"violation":"gap:2026-08-01"}' }))
      .toEqual({ status: 409, body: { error: 'conflict', code: 'partnership_invariant', detail: { violation: 'gap:2026-08-01' } } });
  });
  it('23P01: yalnız iki ortaklık kısıtı 409 partnership_overlap; F3 kısıtı kendi dalında, başka 23P01 genel dal', () => {
    for (const c of ['partnership_no_overlap', 'settlement_rule_no_overlap']) {
      expect(mapFinDbError({ code: '23P01', constraint_name: c })).toEqual({ status: 409, body: { error: 'conflict', code: 'partnership_overlap' }, constraint: c });
    }
    // F3 birleşince: kendi kısıtı kendi dalında (409 booking_conflict, constraint yok); başka 23P01 genel dalda.
    expect(mapFinDbError({ code: '23P01', constraint_name: 'crm_guard_fin_conflict' })).toEqual({ status: 409, body: { error: 'conflict', code: 'booking_conflict' } });
    expect(mapFinDbError({ code: '23P01', constraint_name: 'baska_dislama' })).toEqual({ status: 503, body: { error: 'unavailable', code: 'fin_unavailable' } });
  });
});

describe('F6 girdi doğrulama', () => {
  const B = '22222222-2222-4222-8222-222222222222';
  const body = (o: Record<string, unknown> = {}) => ({ boat_id: U, valid_from: '2026-07-01', absorb_to_profile_id: B,
    partners: [{ profile_id: B, pct: '40' }, { profile_id: U.toUpperCase(), pct: 60 }], ...o });
  it.each([['40', '40'], [40, '40'], ['40.5', '40.5'], [40.55, '40.55'], ['100', '100'], [' 7.25 ', '7.25'], ['0', '0']])('pct %j → %j', (v, s) => {
    expect(pctString(v)).toBe(s);
  });
  it.each(['40.555', '-1', 'abc', '1e2', '', '1000', NaN, Infinity, null, {}])('pct %j → null', (v) => {
    expect(pctString(v)).toBeNull();
  });
  it('parsePartnershipSet: kimlikler küçük harf, pct dize; not boşsa yok', () => {
    expect(parsePartnershipSet(body({ note: '  ' }))).toEqual({ ok: true, value: {
      boat_id: U, valid_from: '2026-07-01', absorb_to_profile_id: B,
      partners: [{ profile_id: B, pct: '40' }, { profile_id: U, pct: '60' }] } });
    expect((parsePartnershipSet(body({ note: 'Haziran revizyonu' })) as any).value.note).toBe('Haziran revizyonu');
  });
  it.each([
    [null, 'body'], [[], 'body'], [body({ boat_id: 'x' }), 'boat_id'], [body({ valid_from: '2026-02-30' }), 'valid_from'],
    [body({ partners: [] }), 'partners'], [body({ partners: 'x' }), 'partners'], [body({ partners: [{ profile_id: 'x', pct: '1' }] }), 'partners'],
    [body({ partners: [{ profile_id: B, pct: '40.555' }] }), 'pct'], [body({ partners: Array.from({ length: 21 }, () => ({ profile_id: B, pct: '1' })) }), 'partners'],
    [body({ absorb_to_profile_id: null }), 'absorb_to_profile_id'], [body({ note: 'x'.repeat(501) }), 'note'], [body({ note: 5 }), 'note'],
  ])('%j → 400 %s', (b, field) => {
    expect(parsePartnershipSet(b)).toEqual({ ok: false, field });
  });
  it('parseCombinedQuery: start ≤ end, en çok 400 gün', () => {
    expect(parseCombinedQuery({ partner_id: U, start: '2026-01-01', end: '2027-02-04' })).toEqual({ ok: true, value: { partner_id: U, start: '2026-01-01', end: '2027-02-04' } });
    expect(parseCombinedQuery({ partner_id: U, start: '2026-01-01', end: '2027-02-05' })).toEqual({ ok: false, field: 'range' });
    expect(parseCombinedQuery({ partner_id: U, start: '2026-02-01', end: '2026-01-31' })).toEqual({ ok: false, field: 'range' });
    expect(parseCombinedQuery({ partner_id: 'x', start: '2026-01-01', end: '2026-01-02' })).toEqual({ ok: false, field: 'partner_id' });
    expect(parseCombinedQuery({ partner_id: U, end: '2026-01-02' })).toEqual({ ok: false, field: 'start' });
  });
  it('parseBoatParam: yok → CONSTANTINE; uuid → küçük harf; bozuk → null', () => {
    expect(parseBoatParam(null)).toBe('222a10f8-6d66-41ec-9162-198d26d84cde');
    expect(parseBoatParam(U.toUpperCase())).toBe(U);
    expect(parseBoatParam('xyz')).toBeNull();
    expect(parseBoatParam('')).toBeNull();
  });
  it('istanbulMonth: İstanbul takvimi (UTC 21:30 = ertesi gün İstanbul)', () => {
    expect(istanbulMonth(new Date('2026-11-30T21:30:00Z'))).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(istanbulMonth(new Date('2026-11-30T20:59:00Z'))).toEqual({ start: '2026-11-01', end: '2026-11-30' });
    expect(istanbulMonth(new Date('2028-02-10T00:00:00Z'))).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });
});
