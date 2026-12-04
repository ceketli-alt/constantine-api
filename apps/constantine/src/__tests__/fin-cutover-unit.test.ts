/**
 * PARCA-F8 §9.1 (fin-cutover-unit) — fin/cutover.ts saf ayrıştırıcıları ve hata eşlemesi (DB yok).
 */
import { describe, it, expect } from 'vitest';
import { parseCutoverSet, parseSnapshot, parseRemindersRun, parseRangeQuery, parseCompare } from '../fin/cutover.js';
import { mapFinDbError } from '../fin/errors.js';

const B = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-10T09:00:00Z');

describe('parseCutoverSet', () => {
  it('action yalnız apply|revert; dry_run yalnız boolean; boat_id uuid (küçük harf)', () => {
    expect(parseCutoverSet({ action: 'apply' })).toEqual({ ok: true, value: { action: 'apply' } });
    expect(parseCutoverSet({ action: 'revert', boat_id: B.toUpperCase(), dry_run: true })).toEqual({ ok: true, value: { action: 'revert', boat_id: B, dry_run: true } });
    expect(parseCutoverSet({ action: 'apply', cutover: '2020-01-01' })).toEqual({ ok: true, value: { action: 'apply' } });
    expect(parseCutoverSet(null)).toEqual({ ok: false, field: 'body' });
    expect(parseCutoverSet([])).toEqual({ ok: false, field: 'body' });
    expect(parseCutoverSet({ action: 'APPLY' })).toEqual({ ok: false, field: 'action' });
    expect(parseCutoverSet({ action: 'apply', dry_run: 1 })).toEqual({ ok: false, field: 'dry_run' });
    expect(parseCutoverSet({ action: 'apply', boat_id: 'x' })).toEqual({ ok: false, field: 'boat_id' });
  });
});

describe('parseSnapshot / parseRemindersRun', () => {
  it('boş gövde = kuru; dry_run yalnız boolean; client_key uuid', () => {
    expect(parseSnapshot(undefined)).toEqual({ ok: true, value: { dry_run: true } });
    expect(parseSnapshot({})).toEqual({ ok: true, value: { dry_run: true } });
    expect(parseSnapshot({ dry_run: false, client_key: B })).toEqual({ ok: true, value: { dry_run: false, client_key: B } });
    expect(parseSnapshot({ dry_run: 'false' })).toEqual({ ok: false, field: 'dry_run' });
    expect(parseSnapshot({ client_key: 'k' })).toEqual({ ok: false, field: 'client_key' });
    expect(parseRemindersRun(undefined)).toEqual({ ok: true, value: { dry_run: true } });
    expect(parseRemindersRun({ dry_run: false })).toEqual({ ok: true, value: { dry_run: false } });
    expect(parseRemindersRun({ dry_run: 0 })).toEqual({ ok: false, field: 'dry_run' });
    expect(parseRemindersRun('x')).toEqual({ ok: false, field: 'body' });
  });
});

describe('parseRangeQuery', () => {
  const C = '2026-12-01';
  it('from ≥ geçiş (tahsilatlar); from yoksa geçiş günü; to yoksa İstanbul ayının sonu', () => {
    expect(parseRangeQuery({}, { cutover: C, requireFromCutover: true, now: NOW })).toEqual({ ok: true, value: { from: C, to: '2026-12-31' } });
    expect(parseRangeQuery({ from: '2026-11-30' }, { cutover: C, requireFromCutover: true, now: NOW })).toEqual({ ok: false, field: 'before_cutover' });
    expect(parseRangeQuery({ from: '2026-12-05', to: '2026-12-06', boat_id: B }, { cutover: C, requireFromCutover: true, now: NOW }))
      .toEqual({ ok: true, value: { from: '2026-12-05', to: '2026-12-06', boat_id: B } });
  });
  it('geçiş şartı yoksa from serbest; to yoksa ve from sonraki aydaysa from ayının sonu', () => {
    expect(parseRangeQuery({ from: '2026-11-01' }, { cutover: C, now: NOW })).toEqual({ ok: true, value: { from: '2026-11-01', to: '2026-12-31' } });
    expect(parseRangeQuery({ from: '2027-02-03' }, { cutover: C, now: NOW })).toEqual({ ok: true, value: { from: '2027-02-03', to: '2027-02-28' } });
    expect(parseRangeQuery({}, { cutover: C, now: NOW })).toEqual({ ok: true, value: { from: '2026-12-01', to: '2026-12-31' } });
  });
  it('biçim hataları alan adıyla', () => {
    expect(parseRangeQuery({ from: '2026-12-1' }, { cutover: C })).toEqual({ ok: false, field: 'from' });
    expect(parseRangeQuery({ from: '2026-12-01', to: '2026-02-30' }, { cutover: C })).toEqual({ ok: false, field: 'to' });
    expect(parseRangeQuery({ boat_id: 'nope' }, { cutover: C })).toEqual({ ok: false, field: 'boat_id' });
  });
});

describe('parseCompare', () => {
  it('yalnız tam compare=1', () => {
    expect(parseCompare(`http://x/settlement-snapshot?boat=${B}&compare=1`)).toBe(true);
    expect(parseCompare(`http://x/settlement-snapshot?boat=${B}&compare=true`)).toBe(false);
    expect(parseCompare('http://x/settlement-snapshot')).toBe(false);
  });
});

describe('mapFinDbError F8 kodları', () => {
  it.each([
    ['cutover_before_milat', 422], ['before_cutover', 422], ['nothing_to_revert', 422], ['cutover_not_ready', 409], ['reconcile_required', 409],
  ] as const)('%s → %i', (code, status) => {
    expect(mapFinDbError({ code: 'P0001', message: code }).status).toBe(status);
  });
  it('P0004 (iç kuru çalıştırma) sızarsa 503', () => {
    expect(mapFinDbError({ code: 'P0004', message: 'cutover_dry_run' })).toEqual({ status: 503, body: { error: 'unavailable', code: 'fin_unavailable' } });
  });
});
