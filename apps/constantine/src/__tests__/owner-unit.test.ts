/**
 * SPEC-OWNER Sürüm 2 — saf birimler (DB yok): bayrak (G-3), FN_RULES (R10), filtre / hedef doğrulaması, hata eşlemesi,
 * sır okuma kapısı, X-Client-Batch ayrıştırma, ret kaydı tekilleştirmesi, takvim adımının idempotentliği, köken etiketi.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ownerFlagOn, APP_CONFIG_OPEN_KEY_RE } from '../owner/flag.js';
import { buildFnRules, resolveFnRule, fnKeyFromPath } from '../fn-authz.js';
import { parseListFilter, parseUndoTarget, mapOwnerDbError, UNDO_CODE_STATUS, undoTouchesIdentity } from '../owner/routes.js';
import { secretGateDenies, secretGateDecision, serverOnlyWriteDenies, cronWriteIsStop, CRON_STOP_VALUE, CRON_START_OWNER_BODY } from '../owner/secret-gate.js';
import { clientBatchHeader } from '../rest.js';
import { logDenied, _setDeniedWriter, _resetDenied, ownerGuardConstraint } from '../owner/denied.js';
import { runUndoCalendar, _setCalendarOps, calendarUndoDecision } from '../owner/calendar.js';
import { safeOrigin, asUser, asOrigin, tagTx } from '../owner/origin.js';
import { parseQuery } from '../pgrst-parser.js';

afterEach(() => { _setDeniedWriter(null); _resetDenied(); _setCalendarOps(null); vi.restoreAllMocks(); });

describe('G-3 OWNER_LAYER ayrıştırma', () => {
  it('tanımsız / off → kapalı; on → açık', () => {
    expect(ownerFlagOn({})).toBe(false);
    expect(ownerFlagOn({ OWNER_LAYER: 'off' })).toBe(false);
    expect(ownerFlagOn({ OWNER_LAYER: 'on' })).toBe(true);
  });
  it.each(['', 'ON', '1', 'true', ' on', 'Off'])('%j → süreç başlamaz', (v) => {
    expect(() => ownerFlagOn({ OWNER_LAYER: v })).toThrow('[owner] OWNER_LAYER yalnız on|off olabilir');
  });
});

describe('R10 FN_RULES owner anahtarı yalnız açıkken', () => {
  it('kapalı: owner tabloda yok → open (kimlik sorgusu yok)', () => {
    const r = buildFnRules({});
    expect(r.has('owner')).toBe(false);
    expect(buildFnRules({ OWNER_LAYER: 'off' }).has('owner')).toBe(false);
  });
  it('açık: owner → admin; diğer kurallar aynı', () => {
    const off = buildFnRules({}), on = buildFnRules({ OWNER_LAYER: 'on' });
    expect(on.get('owner')).toBe('admin');
    for (const [k, v] of off) expect(on.get(k), k).toBe(v);
    expect(on.size).toBe(off.size + 1);
  });
  it('modül düzeyindeki FN_RULES test ortamında (bayrak yok) owner içermez; resolveFnRule open döner', () => {
    expect(resolveFnRule('/functions/v1/owner/me', 'GET', () => null)).toEqual({ key: 'owner', rule: 'open' });
    expect(fnKeyFromPath('/functions/v1/owner/undo/12/calendar')).toBe('owner');
  });
});

describe('liste filtresi ve geri alma hedefi', () => {
  const ALL = ['table', 'actor', 'from', 'to', 'op', 'row_key', 'txid', 'client_batch', 'kind', 'origin', 'status', 'cursor', 'limit'];
  it('geçerli değerler; tanınmayan parametre yok sayılır', () => {
    const r = parseListFilter({ table: 'bookings', actor: '00000000-0000-4000-8000-000000000001', from: '2026-12-01', to: '2026-12-02T10:00:00Z',
      op: 'U', txid: '123', kind: 'system', origin: 'fn:settlement-transfer', status: 'undone', cursor: '99', limit: '200', other: 'x' }, ALL);
    expect(r).toEqual({ ok: true, value: expect.objectContaining({ table: 'bookings', limit: 200, cursor: '99', status: 'undone' }) });
    expect((r as any).value.other).toBeUndefined();
  });
  it.each([
    { table: 'Bookings;drop' }, { actor: 'x' }, { from: '2026-13-45' }, { op: 'X' }, { txid: '-1' }, { kind: 'admin' },
    { origin: 'BAD ORIGIN' }, { status: 'gone' }, { cursor: '1e3' }, { limit: '0' }, { limit: '201' }, { client_batch: 'nope' },
    { row_key: 'x'.repeat(201) },
  ])('geçersiz %j → bad_filter', (q) => {
    expect(parseListFilter(q as any, ALL)).toEqual({ ok: false });
  });
  it('hedef: tam olarak biri', () => {
    expect(parseUndoTarget({ change_id: 5 })).toEqual({ change_id: 5 });
    expect(parseUndoTarget({ txid: '77' })).toEqual({ txid: 77 });
    expect(parseUndoTarget({ txids: [1, 2, 2, '3'] })).toEqual({ txids: [1, 2, 3] });
    expect(parseUndoTarget({ client_batch: '00000000-0000-4000-8000-0000000000AB' })).toEqual({ client_batch: '00000000-0000-4000-8000-0000000000ab' });
    for (const b of [{}, { change_id: 1, txid: 2 }, { change_id: 0 }, { change_id: -1 }, { change_id: 1.5 }, { txids: [] },
      { txids: Array.from({ length: 101 }, (_, i) => i + 1) }, { client_batch: 'x' }, null, [], 'x', { change_id: '1; drop' }]) {
      expect(parseUndoTarget(b), JSON.stringify(b)).toBeNull();
    }
  });
});

describe('hata eşlemesi (PG iç adları sızmaz)', () => {
  it.each([
    [{ code: '23505' }, 409, 'unique_conflict'], [{ code: '23503' }, 409, 'fk_conflict'], [{ code: '55P03' }, 409, 'busy'],
    [{ code: '57014' }, 503, 'owner_unavailable'], [{ code: 'ECONNREFUSED' }, 503, 'owner_unavailable'], [{ code: '22P02' }, 400, 'bad_target'],
    [{ code: '42501', constraint_name: 'crm_guard_owner_only' }, 403, 'owner_only'],
    [{ code: '42501', constraint_name: 'crm_guard_owner_self_lock', routine: 'exec_stmt_raise', message: 'Sahip kendi hesabını pasif, rolsüz ya da silinmiş yapamaz.' }, 409, 'guard_rejected'],
    // Sürüm 3 (F11): geri almada kısıt / tetikleyici hataları 503 değil 409 + güvenli mesaj
    [{ code: '42501', message: 'permission denied for table x' }, 409, 'guard_rejected'],
    [{ code: '23502', message: 'null value in column "x" of relation "bookings" violates not-null constraint' }, 409, 'not_null_violation'],
    [{ code: '23514', message: 'new row for relation "bookings" violates check constraint' }, 409, 'check_violation'],
    [{ code: '23P01' }, 409, 'exclusion_conflict'],
    [{ code: 'P0001', routine: 'exec_stmt_raise', message: 'Bu tekne o saatte dolu.' }, 409, 'trigger_rejected'],
    [{ code: 'P0001', routine: 'exec_stmt_raise', message: 'relation "public.x" yok' }, 409, 'trigger_rejected'],
  ])('%j → %i %s', (e, status, code) => {
    const m = mapOwnerDbError(e);
    expect(m.status).toBe(status);
    expect(m.body.code).toBe(code);
    expect(JSON.stringify(m.body)).not.toMatch(/relation|pg_|audit\.|SQLSTATE/);
  });
  it('plan kodları → HTTP', () => {
    expect(UNDO_CODE_STATUS).toMatchObject({ bad_target: 400, change_not_found: 404, already_undone: 409, state_changed: 409, conflict: 409,
      loss_not_accepted: 409, not_undoable: 422, too_large: 422, row_exists: 409, restored_elsewhere: 409, fk_missing: 409, has_dependents: 409,
      ambiguous_tx: 409 });
  });
  it('P0001 mesajı kullanıcı metniyse aynen, iç ad içeriyorsa genel', () => {
    expect(mapOwnerDbError({ code: 'P0001', routine: 'exec_stmt_raise', message: 'Bu tekne o saatte dolu.' }).body.message).toBe('Bu tekne o saatte dolu.');
    expect(mapOwnerDbError({ code: 'P0001', routine: 'exec_stmt_raise', message: 'relation "public.x" yok' }).body.message).toBe('Bir veri kuralı işlemi durdurdu.');
    expect(mapOwnerDbError({ code: 'P0001', message: 'x' }).body.message).toBe('Bir veri kuralı işlemi durdurdu.');
  });
  it('F8: undo sonucu profiles / boat_assignments içeriyorsa kimlik önbelleği temizlenir', () => {
    expect(undoTouchesIdentity(['bookings', 'profiles'])).toBe(true);
    expect(undoTouchesIdentity(['boat_assignments'])).toBe(true);
    expect(undoTouchesIdentity(['bookings', 'expenses'])).toBe(false);
    expect(undoTouchesIdentity(undefined)).toBe(false);
  });
  it('ownerGuardConstraint yalnız 42501 + crm_guard_owner_*', () => {
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_owner_role' })).toBe('crm_guard_owner_role');
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_profiles' })).toBeNull();
    // SPEC-FIN §2.5: finans bekçileri de ret listesine düşer; crm_guard_bookings_* düşmez
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_fin_ledger' })).toBe('crm_guard_fin_ledger');
    expect(ownerGuardConstraint({ code: '42501', constraint_name: 'crm_guard_bookings_q2_columns' })).toBeNull();
    expect(ownerGuardConstraint({ code: '23505', constraint_name: 'crm_guard_owner_role' })).toBeNull();
    expect(ownerGuardConstraint(null)).toBeNull();
  });
});

describe('sır okuma kapısı (§4.4)', () => {
  const pq = (qs: string) => parseQuery(new URL('http://x/rest/v1/t?' + qs));
  it('SA olmayan: kimlik tabloları her yöntemde kapalı', () => {
    for (const m of ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE']) {
      expect(secretGateDenies('boat_google_credentials', m, pq(''), false)).toBe(true);
      expect(secretGateDenies('system_email_credentials', m, pq('select=email'), false)).toBe(true);
    }
  });
  it('app_config: yalnız tek key=eq.<açık anahtar> okuması', () => {
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.sales.cron_enabled&select=value'), false)).toBe(false);
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.partner.cron.last_calendar_sync'), false)).toBe(false);
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.sales.campaign_defaults'), false)).toBe(false);
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.onesignal_api_key'), false)).toBe(true);
    expect(secretGateDenies('app_config', 'GET', pq(''), false)).toBe(true);
    expect(secretGateDenies('app_config', 'GET', pq('key=like.sales*'), false)).toBe(true);
    expect(secretGateDenies('app_config', 'GET', pq('key=not.eq.sales.cron_enabled'), false)).toBe(true);
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.sales.cron_enabled&or=(key.eq.onesignal_api_key)'), false)).toBe(true);
    expect(secretGateDenies('app_config', 'GET', pq('key=eq.sales.cron_enabled&value=neq.x'), false)).toBe(true);
  });
  it('OWN-R5: SA olmayana app_config yazması her yöntemde kapalı (return=representation sırrı döndürmesin; crm_owner boşken de)', () => {
    for (const m of ['POST', 'PATCH', 'DELETE', 'PUT']) {
      expect(secretGateDenies('app_config', m, pq('key=eq.onesignal_api_key'), false), m).toBe(true);
      expect(secretGateDenies('app_config', m, pq('key=eq.sales.cron_enabled'), false), m).toBe(true);
      expect(secretGateDenies('app_config', m, pq('key=eq.onesignal_api_key'), true), `${m} SA`).toBe(false);
    }
  });
  it('Sürüm 4 OWN-P1: SA olmayan yalnız yazılabilir açık anahtarı (sales.cron_enabled) yazar; dar biçim', () => {
    // FE: setCronEnabled → PATCH key=eq.sales.cron_enabled {value}; ilk kez → POST {key, value}
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled'), false, { value: 'false' })).toBe(false);
    expect(secretGateDenies('app_config', 'POST', pq('on_conflict=key'), false, { key: 'sales.cron_enabled', value: 'true' })).toBe(false);
    expect(secretGateDenies('app_config', 'POST', pq(''), false, [{ key: 'sales.cron_enabled', value: 'true' }])).toBe(false);
    // dar: başka anahtar, anahtar değiştirme, ek süzgeç, ek sütun, DELETE, boş gövde
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.onesignal_api_key'), false, { value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.campaign_defaults'), false, { value: 'x' })).toBe(true); // okunur ama yazılamaz
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled'), false, { key: 'onesignal_api_key', value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled&value=neq.x'), false, { value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled&or=(key.eq.onesignal_api_key)'), false, { value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=in.(sales.cron_enabled,onesignal_api_key)'), false, { value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled'), false, {})).toBe(true);
    expect(secretGateDenies('app_config', 'PATCH', pq('key=eq.sales.cron_enabled'), false, undefined)).toBe(true);
    expect(secretGateDenies('app_config', 'POST', pq(''), false, { key: 'onesignal_api_key', value: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'POST', pq(''), false, [{ key: 'sales.cron_enabled', value: 't' }, { key: 'onesignal_api_key', value: 'x' }])).toBe(true);
    expect(secretGateDenies('app_config', 'POST', pq(''), false, { key: 'sales.cron_enabled', value: 't', updated_by: 'x' })).toBe(true);
    expect(secretGateDenies('app_config', 'POST', pq(''), false, [])).toBe(true);
  });

  it('Sürüm 5 (S2): sahip satırı doluyken SA olmayanın yazması yalnız durdurma (tam \'false\'); boşken bugünkü gibi', () => {
    const W = (m: string, q: string, body: unknown, configured: boolean) => secretGateDecision('app_config', m, pq(q), false, body, configured);
    expect(W('PATCH', 'key=eq.sales.cron_enabled', { value: 'false' }, true)).toBe('allow');
    expect(W('POST', '', { key: 'sales.cron_enabled', value: 'false' }, true)).toBe('allow');
    expect(W('POST', '', [{ key: 'sales.cron_enabled', value: 'false' }], true)).toBe('allow');
    for (const v of ['true', 'False', 'FALSE', '0', ' false', 'false ', '"false"', '']) {
      expect(W('PATCH', 'key=eq.sales.cron_enabled', { value: v }, true), JSON.stringify(v)).toBe('owner_only');
      expect(W('PATCH', 'key=eq.sales.cron_enabled', { value: v }, false), JSON.stringify(v)).toBe('allow');
    }
    expect(W('PATCH', 'key=eq.sales.cron_enabled', { value: false }, true)).toBe('owner_only');   // JSON false durdurma sayılmaz
    expect(W('POST', '', [{ key: 'sales.cron_enabled', value: 'false' }, { key: 'sales.cron_enabled', value: 'true' }], true)).toBe('owner_only');
    expect(W('DELETE', 'key=eq.sales.cron_enabled', undefined, true)).toBe('secret_table');
    expect(W('DELETE', 'key=eq.sales.cron_enabled', undefined, false)).toBe('secret_table');
    expect(W('PATCH', 'key=eq.sales.campaign_defaults', { value: 'false' }, true)).toBe('secret_table');
    expect(W('PATCH', 'key=eq.sales.cron_enabled', { key: 'x', value: 'false' }, true)).toBe('secret_table');
    // SA'yı kapı geçirir (sahip dışı SA'nın başlatmasını DB reddeder)
    expect(secretGateDecision('app_config', 'PATCH', pq('key=eq.sales.cron_enabled'), true, { value: 'true' }, true)).toBe('allow');
    expect(cronWriteIsStop({ value: 'false' })).toBe(true);
    expect(cronWriteIsStop([])).toBe(false);
    expect(cronWriteIsStop(null)).toBe(false);
    expect(CRON_STOP_VALUE).toBe('false');
    expect(CRON_START_OWNER_BODY).toMatchObject({ code: 'owner_only' });
    expect(secretGateDenies('app_config', 'DELETE', pq('key=eq.sales.cron_enabled'), false, undefined)).toBe(true);
  });
  it('Sürüm 4 DB-3: sunucuya ait tablolar REST yazmasına kapalı (okuma P7\'de)', () => {
    for (const t of ['google_oauth_states', 'boat_onboarding_invites']) {
      for (const m of ['POST', 'PATCH', 'DELETE', 'PUT']) expect(serverOnlyWriteDenies(t, m), `${t} ${m}`).toBe(true);
      for (const m of ['GET', 'HEAD']) expect(serverOnlyWriteDenies(t, m), `${t} ${m}`).toBe(false);
    }
    expect(serverOnlyWriteDenies('boats', 'PATCH')).toBe(false);
  });
  it('SA ve diğer tablolar etkilenmez', () => {
    expect(secretGateDenies('boat_google_credentials', 'GET', pq(''), true)).toBe(false);
    expect(secretGateDenies('app_config', 'GET', pq(''), true)).toBe(false);
    expect(secretGateDenies('bookings', 'GET', pq(''), false)).toBe(false);
  });
  it('izin listesi 0025 config_value_allow_regex ile aynı anahtarları kabul eder', () => {
    for (const k of ['sales.cron_enabled', 'onesignal_app_id', 'reply_poller_heartbeat:x', 'sales.imap_poll.a@b', 'cron.x', 'ops.cron.y']) expect(APP_CONFIG_OPEN_KEY_RE.test(k), k).toBe(true);
    for (const k of ['onesignal_api_key', 'imap_pass', 'resend_key', 'sales.cron_enabled2']) expect(APP_CONFIG_OPEN_KEY_RE.test(k), k).toBe(false);
  });
});

describe('X-Client-Batch', () => {
  it('geçerli uuid → küçük harf; geçersiz → yok sayılır', () => {
    expect(clientBatchHeader('00000000-0000-4000-8000-0000000000AB')).toBe('00000000-0000-4000-8000-0000000000ab');
    expect(clientBatchHeader(' 00000000-0000-4000-8000-0000000000ab ')).toBe('00000000-0000-4000-8000-0000000000ab');
    for (const v of [undefined, '', 'x', "'; drop", '00000000-0000-4000-8000-0000000000abc']) expect(clientBatchHeader(v)).toBeUndefined();
  });
});

describe('ret kaydı (§4.4)', () => {
  it('60 sn tekilleştirme + repeat sayacı; aktör uuid değilse NULL', async () => {
    const calls: unknown[][] = [];
    _setDeniedWriter(async (...a) => { calls.push(a); });
    const u = '00000000-0000-4000-8000-000000000001';
    expect(await logDenied(u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 1000)).toBe(true);
    expect(await logDenied(u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 2000)).toBe(false);
    expect(await logDenied(u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 3000)).toBe(false);
    expect(await logDenied(u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_settings', 3000)).toBe(true);
    expect(await logDenied(u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 62_000)).toBe(true);
    expect(await logDenied('not-uuid', 'crew', 'fn', 'fn:owner/changes', 'owner_only', 1000)).toBe(true);
    expect(calls).toEqual([
      [u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 1],
      [u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_settings', 1],
      [u, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 3],
      [null, 'crew', 'fn', 'fn:owner/changes', 'owner_only', 1],
    ]);
  });
  it('yazma hatası yutulur; log satırında yalnız SQLSTATE (kişisel veri yok)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    _setDeniedWriter(async () => { throw Object.assign(new Error('fx-sa@example.invalid boom'), { code: '08006' }); });
    await expect(logDenied('00000000-0000-4000-8000-000000000002', 'super_admin', 'rpc', 'rpc:x', 'crm_guard_owner_role')).resolves.toBe(true);
    expect(warn.mock.calls.map((c) => c.join(' '))).toEqual(['[owner] denied_log_error code=08006']);
  });
});

describe('takvim adımı (§6.3, R4): kayıtlı etkinlik id\'leri, idempotent', () => {
  it('silme ve eşitleme; ikinci çağrıda başarılı olanlar tekrar edilmez', async () => {
    const del: unknown[] = [], up: string[] = [];
    _setCalendarOps({
      deleteEvent: async (b, cal, ev) => { del.push([b, cal, ev]); if (ev === 'ev-bad') throw new Error('events.delete failed: 500 x'); },
      upsertBooking: async (id) => { up.push(id); return id === 'bk-skip' ? { skipped: 'boat_not_connected' } : {}; },
    });
    const batch = { side_effects: { calendar: {
      delete: [{ booking_id: 'bk1', boat_id: 'boat1', google_calendar_id: 'cal1', google_event_id: 'ev1' },
               { booking_id: 'bk2', boat_id: 'boat1', google_calendar_id: null, google_event_id: 'ev-bad' }],
      upsert: ['bk3', 'bk-skip'] } }, calendar: [] as any[] };
    const r1 = await runUndoCalendar(batch);
    expect(r1).toEqual([
      { booking_id: 'bk1', action: 'delete', ok: true },
      { booking_id: 'bk2', action: 'delete', ok: false, error_code: 'google_500' },
      { booking_id: 'bk3', action: 'upsert', ok: true },
      { booking_id: 'bk-skip', action: 'upsert', ok: true, skipped: 'boat_not_connected' },
    ]);
    expect(del).toEqual([['boat1', 'cal1', 'ev1'], ['boat1', null, 'ev-bad']]);
    batch.calendar.push({ results: r1 });
    del.length = 0; up.length = 0;
    const r2 = await runUndoCalendar(batch);
    expect(del).toEqual([['boat1', null, 'ev-bad']]); // yalnız başarısız olan yeniden denenir
    expect(up).toEqual([]);
    expect(r2.filter((r) => r.skipped === 'already_done')).toHaveLength(3);
  });
});

describe('köken etiketi (§4.4): kapalıyken fn(sql) doğrudan', () => {
  it('safeOrigin', () => {
    expect(safeOrigin('fn:settlement-transfer')).toBe('fn:settlement-transfer');
    expect(safeOrigin('ext:agency:ABC')).toBe('ext:agency:abc');
    expect(safeOrigin("x'; drop")).toBe('invalid');
  });
  it('asUser/asOrigin/tagTx bayrak kapalıyken global sql ile, ek sorgu yok', async () => {
    const seen: unknown[] = [];
    const r1 = await asUser({ userId: 'u' }, 'fn:x', async (db) => { seen.push(db); return 1; }, {});
    const r2 = await asOrigin('ext:x', null, async (db) => { seen.push(db); return 2; }, {});
    const tx: any = vi.fn();
    await tagTx(tx, { origin: 'fn:x', userId: 'u' }, {});
    expect([r1, r2]).toEqual([1, 2]);
    const { sql } = await import('../db.js');
    expect(seen).toEqual([sql, sql]);
    expect(tx).not.toHaveBeenCalled();
  });
  it('tagTx açıkken: claim (Sınıf A) ya da yalnız köken + tetikleyen', async () => {
    const calls: string[] = [];
    const tx: any = (s: TemplateStringsArray, ...v: unknown[]) => { calls.push(s.join('?') + ' ' + JSON.stringify(v)); return Promise.resolve([]); };
    await tagTx(tx, { origin: 'fn:boat-onboarding-publish', userId: 'u1', role: 'super_admin' }, { OWNER_LAYER: 'on' });
    await tagTx(tx, { origin: 'ext:boat-onboarding:abc', originActor: '00000000-0000-4000-8000-000000000003' }, { OWNER_LAYER: 'on' });
    await tagTx(tx, { origin: 'ext:x', originActor: 'bozuk' }, { OWNER_LAYER: 'on' });
    expect(calls).toEqual([
      `SELECT set_config('request.jwt.claim.sub', ?, true) ["u1"]`,
      `SELECT set_config('request.jwt.claim.role', ?, true) ["super_admin"]`,
      `SELECT set_config('audit.origin', ?, true) ["fn:boat-onboarding-publish"]`,
      `SELECT set_config('audit.origin', ?, true) ["ext:boat-onboarding:abc"]`,
      `SELECT set_config('audit.origin_actor', ?, true) ["00000000-0000-4000-8000-000000000003"]`,
      `SELECT set_config('audit.origin', ?, true) ["ext:x"]`,
    ]);
  });
});

describe('Sürüm 3 F2: geri alma sonrası takvim kararı', () => {
  it('iptal / red rezervasyonun etkinliği silinir; etkinlik yoksa atlanır', () => {
    expect(calendarUndoDecision({ status: 'cancelled', approval_status: 'approved', google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'remove' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'rejected', google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'remove' });
    expect(calendarUndoDecision({ status: 'cancelled', approval_status: 'approved', google_event_id: null, boat_connected: true })).toEqual({ kind: 'skip', reason: 'booking_cancelled' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'pending', google_event_id: null, boat_connected: true })).toEqual({ kind: 'skip', reason: 'booking_not_approved' });
    expect(calendarUndoDecision({ status: 'cancelled', approval_status: 'approved', google_event_id: 'e1', boat_connected: false })).toEqual({ kind: 'skip', reason: 'boat_not_connected' });
  });
  it('Sürüm 4 CAL-F2-1: onay bekleyen rezervasyonun etkinliği normal düzenleme akışındaki gibi korunur (güncellenir), yeni etkinlik açılmaz', () => {
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'pending', google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'push' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'pending', google_event_id: 'e1', boat_connected: false })).toEqual({ kind: 'skip', reason: 'boat_not_connected' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: null, google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'push' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'pending', google_event_id: null, boat_connected: true })).toEqual({ kind: 'skip', reason: 'booking_not_approved' });
    // normal push ile aynı silme anlamı: yalnız cancelled / rejected
    for (const st of [{ status: 'cancelled', approval_status: 'pending' }, { status: 'confirmed', approval_status: 'rejected' }]) {
      expect(calendarUndoDecision({ ...st, google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'remove' });
    }
  });
  it('onaylı ve iptal edilmemiş rezervasyon takvime basılır (bağlıysa)', () => {
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'approved', google_event_id: null, boat_connected: true })).toEqual({ kind: 'push' });
    expect(calendarUndoDecision({ status: 'completed', approval_status: 'approved', google_event_id: 'e1', boat_connected: true })).toEqual({ kind: 'push' });
    expect(calendarUndoDecision({ status: 'confirmed', approval_status: 'approved', google_event_id: 'e1', boat_connected: false })).toEqual({ kind: 'skip', reason: 'boat_not_connected' });
  });
  it('runUndoCalendar event_removed bilgisini taşır', async () => {
    _setCalendarOps({ deleteEvent: async () => {}, upsertBooking: async () => ({ event_removed: true }) });
    try {
      const r = await runUndoCalendar({ side_effects: { calendar: { delete: [], upsert: ['b1'] } } });
      expect(r).toEqual([{ booking_id: 'b1', action: 'upsert', ok: true, event_removed: true }]);
    } finally { _setCalendarOps(null); }
  });
});
