/**
 * SPEC-FIN F3, PARCA-F3 §5.2, §5.3, §7.2 — fin/conflict.ts ayrıştırıcıları ve mapFinDbError'ın F3 kodları. Saf (DB yok).
 */
import { describe, it, expect } from 'vitest';
import { parseCheck, parseOverride, parseSetting, parseConflictsQuery, parseResolve, timeOrNull, durationOrNull } from '../fin/conflict.js';
import { mapFinDbError } from '../fin/errors.js';

const B = '11111111-1111-4111-8111-111111111111';
const R = '22222222-2222-4222-8222-222222222222';
const base = { boat_id: B, date: '2026-12-14', start_time: '10:00', duration_hours: 2 };

describe('parseCheck', () => {
  it('geçerli gövde: küçük harf uuid, saat ve süre korunur, as_request varsayılan false', () => {
    expect(parseCheck({ ...base, boat_id: B.toUpperCase(), product_id: R, exclude_booking_id: R, exclude_request_id: R }))
      .toEqual({ ok: true, value: { ...base, product_id: R, exclude_booking_id: R, exclude_request_id: R, as_request: false } });
    expect(parseCheck({ ...base, start_time: null, duration_hours: null, as_request: true }))
      .toEqual({ ok: true, value: { ...base, start_time: null, duration_hours: null, as_request: true } });
    expect(parseCheck({ ...base, start_time: '23:59:30', duration_hours: '2.5' }).ok).toBe(true);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ ...base, boat_id: 'x' }, 'boat_id'], [{ ...base, boat_id: undefined }, 'boat_id'],
    [{ ...base, date: '2026-02-30' }, 'date'], [{ ...base, date: '14.12.2026' }, 'date'],
    [{ ...base, start_time: '24:00' }, 'start_time'], [{ ...base, start_time: '9:00' }, 'start_time'], [{ ...base, start_time: '10:60' }, 'start_time'],
    [{ ...base, duration_hours: 0 }, 'duration_hours'], [{ ...base, duration_hours: -1 }, 'duration_hours'],
    [{ ...base, duration_hours: 24.5 }, 'duration_hours'], [{ ...base, duration_hours: Number.NaN }, 'duration_hours'],
    [{ ...base, duration_hours: '1e3' }, 'duration_hours'], [{ ...base, duration_hours: 1.234 }, 'duration_hours'],
    [{ ...base, product_id: 'p' }, 'product_id'], [{ ...base, exclude_booking_id: 1 }, 'exclude_booking_id'],
    [{ ...base, exclude_request_id: 'r' }, 'exclude_request_id'], [{ ...base, as_request: 'yes' }, 'as_request'],
  ])('%j → %s', (b, field) => {
    expect(parseCheck(b)).toEqual({ ok: false, field });
  });

  it('gövde nesne değilse body', () => {
    expect(parseCheck(null)).toEqual({ ok: false, field: 'body' });
    expect(parseCheck([base])).toEqual({ ok: false, field: 'body' });
  });

  it('yardımcılar', () => {
    expect([timeOrNull(undefined), timeOrNull(''), timeOrNull('07:05'), timeOrNull('7:05')]).toEqual([null, null, '07:05', undefined]);
    expect([durationOrNull(null), durationOrNull(24), durationOrNull('0.25'), durationOrNull(25)]).toEqual([null, 24, 0.25, undefined]);
  });
});

describe('parseOverride', () => {
  it('gerekçe kırpılır, 5–500', () => {
    expect(parseOverride({ ...base, reason: '  müşteri istedi  ' })).toEqual({ ok: true, value: { ...base, reason: 'müşteri istedi' } });
    expect(parseOverride({ ...base, reason: 'abc' })).toEqual({ ok: false, field: 'reason' });
    expect(parseOverride({ ...base, reason: '   abcd   ' })).toEqual({ ok: false, field: 'reason' });
    expect(parseOverride({ ...base, reason: 'x'.repeat(501) })).toEqual({ ok: false, field: 'reason' });
    expect(parseOverride({ ...base })).toEqual({ ok: false, field: 'reason' });
    expect(parseOverride({ ...base, date: '2026-13-01', reason: 'geçerli gerekçe' })).toEqual({ ok: false, field: 'date' });
  });
});

describe('parseSetting', () => {
  it('tekne/ürün null olabilir; buffer_min tamsayı 0–240 ya da null (sil)', () => {
    expect(parseSetting({ buffer_min: 15 })).toEqual({ ok: true, value: { boat_id: null, product_id: null, buffer_min: 15 } });
    expect(parseSetting({ boat_id: B, product_id: R, buffer_min: null })).toEqual({ ok: true, value: { boat_id: B, product_id: R, buffer_min: null } });
    expect(parseSetting({ buffer_min: 0 }).ok).toBe(true);
    expect(parseSetting({ buffer_min: 240 }).ok).toBe(true);
  });
  it.each<[unknown, string]>([
    [{ buffer_min: 241 }, 'buffer_min'], [{ buffer_min: -1 }, 'buffer_min'], [{ buffer_min: 1.5 }, 'buffer_min'],
    [{ buffer_min: '15' }, 'buffer_min'], [{}, 'buffer_min'], [{ boat_id: 'x', buffer_min: 1 }, 'boat_id'],
    [{ product_id: 'x', buffer_min: 1 }, 'product_id'], ['x', 'body'],
  ])('%j → %s', (b, field) => {
    expect(parseSetting(b)).toEqual({ ok: false, field });
  });
});

describe('parseConflictsQuery / parseResolve', () => {
  it('sorgu', () => {
    expect(parseConflictsQuery({})).toEqual({ ok: true, value: { status: 'open' } });
    expect(parseConflictsQuery({ status: 'all', boat_id: B, limit: '200', cursor: `2026-12-02T10:00:00.123456Z|${R}` }))
      .toEqual({ ok: true, value: { status: 'all', boat_id: B, limit: 200, cursor: `2026-12-02T10:00:00.123456Z|${R}` } });
    expect(parseConflictsQuery({ status: 'x' })).toEqual({ ok: false, field: 'status' });
    expect(parseConflictsQuery({ limit: '0' })).toEqual({ ok: false, field: 'limit' });
    expect(parseConflictsQuery({ limit: '201' })).toEqual({ ok: false, field: 'limit' });
    expect(parseConflictsQuery({ limit: '1.5' })).toEqual({ ok: false, field: 'limit' });
    expect(parseConflictsQuery({ boat_id: 'x' })).toEqual({ ok: false, field: 'boat_id' });
    expect(parseConflictsQuery({ cursor: 'x|y' })).toEqual({ ok: false, field: 'cursor' });
  });
  it('çözüm', () => {
    expect(parseResolve(R, undefined)).toEqual({ ok: true, value: { id: R } });
    expect(parseResolve(R, { note: '  tamam ' })).toEqual({ ok: true, value: { id: R, note: 'tamam' } });
    expect(parseResolve(R, { note: '' })).toEqual({ ok: true, value: { id: R } });
    expect(parseResolve('x', {})).toEqual({ ok: false, field: 'id' });
    expect(parseResolve(R, { note: 'x'.repeat(501) })).toEqual({ ok: false, field: 'note' });
    expect(parseResolve(R, { note: 5 })).toEqual({ ok: false, field: 'note' });
  });
});

describe('mapFinDbError — F3', () => {
  it('23P01 crm_guard_fin_conflict → 409 booking_conflict + mesaj + detail; ret kaydına düşmez (constraint yok)', () => {
    const m = mapFinDbError({ code: '23P01', constraint_name: 'crm_guard_fin_conflict', routine: 'exec_stmt_raise',
      message: 'Çakışma: bu teknede 14.12 10:00–12:00 dolu (tur).', detail: '{"buffer_min":15}' });
    expect(m).toEqual({ status: 409, body: { error: 'conflict', code: 'booking_conflict', message: 'Çakışma: bu teknede 14.12 10:00–12:00 dolu (tur).', detail: { buffer_min: 15 } } });
    expect(m.constraint).toBeUndefined();
  });
  it('başka 23P01 (gerçek dışlama kısıtı) eski yol: 503', () => {
    expect(mapFinDbError({ code: '23P01', constraint_name: 'x_excl', message: 'conflicting key value' }).status).toBe(503);
  });
  it('P0001 already_resolved 409; bad_date / bad_buffer 422; crm_guard_fin_role 403', () => {
    expect(mapFinDbError({ code: 'P0001', message: 'already_resolved' })).toEqual({ status: 409, body: { error: 'conflict', code: 'already_resolved' } });
    expect(mapFinDbError({ code: 'P0001', message: 'bad_date' })).toEqual({ status: 422, body: { error: 'unprocessable', code: 'bad_date' } });
    expect(mapFinDbError({ code: 'P0001', message: 'bad_buffer' })).toEqual({ status: 422, body: { error: 'unprocessable', code: 'bad_buffer' } });
    expect(mapFinDbError({ code: 'P0001', message: 'bad_reason' }).status).toBe(422);
    const r = mapFinDbError({ code: '42501', constraint_name: 'crm_guard_fin_role', routine: 'exec_stmt_raise', message: 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.' });
    expect(r).toEqual({ status: 403, body: { error: 'forbidden', code: 'forbidden', message: 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.' }, constraint: 'crm_guard_fin_role' });
  });
});
