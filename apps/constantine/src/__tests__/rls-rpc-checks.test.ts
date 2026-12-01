/**
 * 0020 §6.3 — RPC iç kontrolleri kapısı (RLS_RPC_CHECKS=off|shadow|enforce) ve RPC hata eşlemesi.
 * DB yok: sahte transaction (postgres.js savepoint semantiği). Gerçek PG: rls-pg-integration.test.ts.
 *
 * En önemli değişmez: RLS_RPC_CHECKS tanımsızken (api-vayo, bugünkü Constantine) RPC yolunda
 * TEK bir ek sorgu bile yok.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  parseRpcCheckMode, getRpcCheckMode, applyRpcChecks, shadowRpcCheck, resetRpcCheckState,
  getRlsConfig, sanitizeError, ShadowTxBroken, type ShadowMeta,
} from '../rls.js';
import { mapRpcError } from '../rpc-allowlist.js';
import { Hono } from 'hono';

// SPEC-P7 §4 RPC rol kapısı (rest.ts rpcRoleGate) için: global sql sahte, kimlik sahte yükleyiciden.
const DB = vi.hoisted(() => ({ globalSql: [] as string[] }));
vi.mock('../db.js', () => ({
  sql: (strings: TemplateStringsArray) => { DB.globalSql.push(strings.join('?')); return Promise.reject(new Error('beklenmeyen global sorgu')); },
  withRequestContext: async () => { throw new Error('beklenmeyen transaction'); },
}));
import { rpcRoleGate } from '../rest.js';
import { _setIdentityLoader, resetIdentityCache } from '../rls-identity.js';
import { resetGateState } from '../rls.js';

const as = (role: string) => ({ userId: '00000000-0000-0000-0000-0000000000c1', role, email: 'x@y.z', raw: 'jwt' });
const cfg = getRlsConfig({ RLS_MODE: 'off' });   // RPC kontrolü RLS_MODE'dan bağımsız

type B = {
  /** app_rpc_check'in döndüreceği değer (null = izinli). */
  reason?: string | null;
  /** app_rpc_check sorgusu bu hatayla düşer. */
  failWith?: { code: string; message?: string };
  rollbackFails?: boolean;
  outer?: 'aborted' | string;
};

function fakeTx(b: B = {}) {
  const log: string[] = [];
  const params: unknown[][] = [];
  const checkParams: unknown[][] = [];
  const mkSp = () => {
    const tag: any = (strings: TemplateStringsArray, ...v: unknown[]) => { log.push('sp: ' + strings.join('?')); params.push(v); return Promise.resolve([{}]); };
    tag.unsafe = (text: string, p: unknown[] = []) => {
      log.push('sp: ' + text);
      params.push(p);
      if (/app_rpc_check/.test(text)) {
        checkParams.push(p);
        if (b.failWith) return Promise.reject(Object.assign(new Error(b.failWith.message ?? 'x'), { code: b.failWith.code }));
        return Promise.resolve([{ r: b.reason ?? null }]);
      }
      return Promise.resolve([]);
    };
    return tag;
  };
  const tx: any = (strings: TemplateStringsArray, ...v: unknown[]) => {
    const text = strings.join('?');
    log.push(text);
    params.push(v);
    if (/current_user/.test(text)) {
      if (b.outer === 'aborted') return Promise.reject(Object.assign(new Error('aborted'), { code: '25P02' }));
      return Promise.resolve([{ u: b.outer ?? 'constantine_user' }]);
    }
    return Promise.resolve([{}]);
  };
  tx.unsafe = (text: string) => { log.push(text); return Promise.resolve([]); };
  tx.savepoint = async (fn: (sp: any) => Promise<unknown>) => {
    log.push('savepoint');
    try {
      const r = await fn(mkSp());
      log.push('(no rollback)');
      return r;
    } catch (e) {
      if (b.rollbackFails) { log.push('rollback FAILED'); throw Object.assign(new Error('rb'), { code: '08006' }); }
      log.push('rollback to savepoint');
      throw e;
    }
  };
  tx.log = log;
  tx.params = params;
  tx.checkParams = checkParams;
  return tx as any;
}

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  resetRpcCheckState();
  vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(String(s)); });
});
afterEach(() => { vi.restoreAllMocks(); resetRpcCheckState(); });

const shadowLines = () => lines.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));
const RC_PARAMS = { p_booking_id: 'c1000000-0000-0000-0000-000000000001', p_mode: 'full', p_amount: 150, p_method: 'Nakit Misafir Ahmet' };

describe('RLS_RPC_CHECKS ayrıştırma', () => {
  it('tanımsız / boş → off (api-vayo ve bugünkü Constantine)', () => {
    expect(parseRpcCheckMode(undefined)).toBe('off');
    expect(parseRpcCheckMode('')).toBe('off');
    expect(getRpcCheckMode({})).toBe('off');
    expect(getRpcCheckMode({ RLS_MODE: 'enforce' })).toBe('off');   // RLS_MODE'dan bağımsız
  });

  it('geçerli değerler; bilinmeyen değer off + bir kez uyarı', () => {
    expect(parseRpcCheckMode(' Shadow ')).toBe('shadow');
    expect(parseRpcCheckMode('ENFORCE')).toBe('enforce');
    expect(parseRpcCheckMode('off')).toBe('off');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseRpcCheckMode('on')).toBe('off');
    expect(parseRpcCheckMode('on')).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('applyRpcChecks: off = ek sorgu yok (Vayo snapshot)', () => {
  it('off: hiçbir rolde tx\'e tek sorgu gitmez', async () => {
    for (const r of ['super_admin', 'partner', 'accountant', 'captain', 'crew', 'member', 'service_role']) {
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, 'off', cfg, as(r), 'record_collection', RC_PARAMS)).toBe('off');
      expect(tx.log).toEqual([]);
    }
  });

  it('service_role ve anonim her modda atlanır', async () => {
    for (const m of ['shadow', 'enforce'] as const) {
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, m, cfg, as('service_role'), 'heartbeat', {})).toBe('off');
      expect(await applyRpcChecks(tx, m, cfg, undefined, 'heartbeat', {})).toBe('off');
      expect(tx.log).toEqual([]);
    }
  });
});

describe('applyRpcChecks: enforce', () => {
  it('yalnız transaction-local cy.rpc_checks GUC\'u; savepoint/rol değişimi yok', async () => {
    for (const r of ['crew', 'super_admin']) {          // SA'yı DB doğrular (JWT bayat olabilir)
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, 'enforce', cfg, as(r), 'record_collection', RC_PARAMS)).toBe('enforce');
      expect(tx.log).toEqual(["SELECT set_config('cy.rpc_checks', 'enforce', true)"]);
    }
  });
});

describe('applyRpcChecks: shadow', () => {
  it('red → tek [rls-shadow] satırı (rpc:<ad>, rpc_check, kısıt); değer yok; rol değişmez; geri alınır', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_collection_price' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'record_collection', RC_PARAMS)).toBe('shadow');
    expect(tx.log).toContain('savepoint');
    expect(tx.log).toContain('rollback to savepoint');
    expect(tx.log.join('\n')).not.toMatch(/SET LOCAL ROLE|cy\.rls|cy\.rpc_checks/);
    expect(tx.log.some((l: string) => l.includes('statement_timeout'))).toBe(true);
    // app_rpc_check'e fn adı + argüman nesnesi gider (log'a değil)
    const i = tx.log.indexOf('sp: SELECT public.app_rpc_check($1, $2::jsonb) AS r');
    expect(i).toBeGreaterThan(-1);
    expect(tx.checkParams).toEqual([['record_collection', RC_PARAMS]]);   // nesne: postgres.js jsonb olarak serileştirir
    const out = shadowLines();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      method: 'RPC', table: 'rpc:record_collection', role: 'crew', query: 'args=p_booking_id,p_mode,p_amount,p_method',
      real_rows: 0, rls_rows: null, error: { code: '42501', kind: 'rpc_check', constraint: 'crm_rpc_collection_price' },
    });
    expect(lines.join('\n')).not.toMatch(/150|Ahmet|c1000000/);
  });

  it('izinli (NULL) → log yok', async () => {
    const tx = fakeTx({ reason: null });
    await applyRpcChecks(tx, 'shadow', cfg, as('captain'), 'record_collection', RC_PARAMS);
    expect(tx.log).toContain('rollback to savepoint');
    expect(shadowLines()).toHaveLength(0);
  });

  it('super_admin ve örneklem dışı atlanır (sorgu yok)', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('super_admin'), 'heartbeat', {})).toBe('off');
    const sampled = getRlsConfig({ RLS_SHADOW_SAMPLE: '0' });
    expect(await applyRpcChecks(tx, 'shadow', sampled, as('crew'), 'heartbeat', {})).toBe('off');
    expect(tx.log).toEqual([]);
  });

  it('0020\'siz DB (42883) → bir kez uyarı, süreç boyunca kapanır; RPC etkilenmez', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tx = fakeTx({ failWith: { code: '42883', message: 'function public.app_rpc_check(unknown, jsonb) does not exist' } });
    await expect(applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'heartbeat', {})).resolves.toBe('shadow');
    expect(warn).toHaveBeenCalledTimes(1);
    const tx2 = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx2, 'shadow', cfg, as('crew'), 'heartbeat', {})).toBe('off');
    expect(tx2.log).toEqual([]);
    expect(shadowLines()).toHaveLength(0);
  });

  it('diğer hatalar (ör. 22P02 bozuk uuid) temiz loglanır, fırlatılmaz', async () => {
    const tx = fakeTx({ failWith: { code: '22P02', message: 'invalid input syntax for type uuid: "Ahmet"' } });
    await expect(applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'record_collection', { p_booking_id: 'Ahmet' })).resolves.toBe('shadow');
    const out = shadowLines();
    expect(out).toHaveLength(1);
    expect(out[0].error).toEqual({ code: '22P02', kind: 'other' });
    expect(lines.join('\n')).not.toMatch(/Ahmet/);
  });

  it('savepoint geri alınamadı + dış tx kırık → ShadowTxBroken (istek düşer)', async () => {
    const meta: ShadowMeta = { user: 'u', role: 'crew', method: 'RPC', table: 'rpc:heartbeat', query: 'args=' };
    await expect(shadowRpcCheck(fakeTx({ rollbackFails: true, outer: 'aborted' }), cfg, meta, 'heartbeat', {})).rejects.toBeInstanceOf(ShadowTxBroken);
    // dış tx sağlamsa yutulur
    await expect(shadowRpcCheck(fakeTx({ rollbackFails: true }), cfg, meta, 'heartbeat', {})).resolves.toBeUndefined();
  });

  it('argüman adı tanımlayıcı değilse log\'a girmez', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_inactive' });
    await applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'heartbeat', { p_seconds_delta: 60, 'x;drop': 1 } as Record<string, unknown>);
    expect(shadowLines()[0].query).toBe('args=p_seconds_delta');
  });
});

describe('RPC hata eşlemesi (server.ts)', () => {
  it('42501 + crm_rpc_* → 403 forbidden, Türkçe mesaj ve kısıt adı aynen', () => {
    const e = Object.assign(new Error('İptal edilmiş rezervasyona tahsilat girilemez.'), { code: '42501', constraint_name: 'crm_rpc_collection_cancelled' });
    expect(mapRpcError(e)).toEqual({ status: 403, body: { message: 'İptal edilmiş rezervasyona tahsilat girilemez.', code: 'forbidden', constraint: 'crm_rpc_collection_cancelled' } });
  });

  it('diğer her şey bugünkü gibi 400 rpc_error (eski RPC\'lerin kendi 42501\'i dahil)', () => {
    expect(mapRpcError(Object.assign(new Error('not authorized for this boat'), { code: '42501' }))).toEqual({ status: 400, body: { message: 'not authorized for this boat', code: 'rpc_error' } });
    expect(mapRpcError(Object.assign(new Error('Bu izin talebi geri çekilmiş'), { code: '22023', constraint_name: 'crm_rpc_time_off_cancelled' })).status).toBe(400);
    expect(mapRpcError(Object.assign(new Error('x'), { code: '42501', constraint_name: 'crm_guard_bookings_q2_columns' })).status).toBe(400);
    expect(mapRpcError(Object.assign(new Error('x'), { code: '42501', constraint_name: 'crm_rpc_X; drop' })).status).toBe(400);
    expect(mapRpcError(undefined)).toEqual({ status: 400, body: { message: 'RPC hatası', code: 'rpc_error' } });
  });

  it('sanitizeError: crm_rpc_* → kind rpc_check (enforce reddi shadow özetinde ayrışır)', () => {
    expect(sanitizeError({ code: '42501', constraint_name: 'crm_rpc_inactive', message: 'Hesabın aktif değil.' })).toEqual({ code: '42501', kind: 'rpc_check', constraint: 'crm_rpc_inactive' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7 §4: RPC rol kapısı (allowlist'ten sonra, gövdeden önce) + applyRpcChecks isSA
// ─────────────────────────────────────────────────────────────────────────────

describe('RPC rol kapısı (rpcRoleGate)', () => {
  const BOAT = '11111111-1111-4111-8111-111111111111';
  const UID: Record<string, string> = {
    super_admin: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1',
    accountant: '00000000-0000-4000-8000-0000000000b2', captain: '00000000-0000-4000-8000-0000000000c1',
    crew: '00000000-0000-4000-8000-0000000000c2', inactive: '00000000-0000-4000-8000-0000000000d1',
    crewPartnerAsg: '00000000-0000-4000-8000-0000000000d3', stale_sa: '00000000-0000-4000-8000-0000000000f1',
  };
  const ROWS: Record<string, { role: string; active: boolean; sva: boolean; asg: Array<{ boat_id: string; role: string }> }> = {
    [UID.super_admin!]: { role: 'super_admin', active: true, sva: false, asg: [] },
    [UID.partner!]: { role: 'partner', active: true, sva: false, asg: [{ boat_id: BOAT, role: 'partner' }] },
    [UID.accountant!]: { role: 'accountant', active: true, sva: false, asg: [{ boat_id: BOAT, role: 'accountant' }] },
    [UID.captain!]: { role: 'captain', active: true, sva: false, asg: [{ boat_id: BOAT, role: 'captain' }] },
    [UID.crew!]: { role: 'crew', active: true, sva: false, asg: [{ boat_id: BOAT, role: 'crew' }] },
    [UID.inactive!]: { role: 'partner', active: false, sva: false, asg: [{ boat_id: BOAT, role: 'partner' }] },
    [UID.crewPartnerAsg!]: { role: 'crew', active: true, sva: false, asg: [{ boat_id: BOAT, role: 'partner' }] },
    [UID.stale_sa!]: { role: 'super_admin', active: true, sva: false, asg: [] },
  };
  let reads: Array<{ uid: string }> = [];
  let fail = false;

  beforeEach(() => {
    reads = []; fail = false; DB.globalSql.length = 0;
    resetIdentityCache(); resetGateState();
    _setIdentityLoader(async (uid) => {
      reads.push({ uid });
      if (fail) throw Object.assign(new Error('timeout'), { code: '57014' });
      return ROWS[uid] ?? null;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { _setIdentityLoader(null); });

  /** Küçük app: server.ts'teki gibi allowlist'ten sonra rpcRoleGate; geçerse isSA'yı döner. */
  async function call(mode: string, jwtRole: string, who: string, fn: string) {
    const cfg = getRlsConfig({ RLS_MODE: mode });
    const a = new Hono();
    a.post('/rpc/:fn', async (c) => {
      const g = await rpcRoleGate(c, cfg, { userId: UID[who] ?? who, role: jwtRole, email: 'gizli@ornek.invalid', raw: 'jwt' }, c.req.param('fn'));
      if ('response' in g) return g.response;
      return c.json({ passed: true, isSA: g.isSA ?? null });
    });
    const res = await a.request(`http://x/rpc/${fn}`, { method: 'POST', body: '{"p_amount":150}' });
    return { status: res.status, body: await res.json() as any };
  }

  it('off: kimlik okunmaz, log yok, isSA undefined (bugünkü JWT davranışı)', async () => {
    for (const r of ['crew', 'partner', 'super_admin']) {
      expect(await call('off', r, r, 'approve_booking')).toEqual({ status: 200, body: { passed: true, isSA: null } });
    }
    expect(reads).toEqual([]);
    expect(DB.globalSql).toEqual([]);
    expect(shadowLines()).toEqual([]);
  });

  it('shadow: red loglanır (rpc:<ad>, rule=, constraint), istek sürer; değer/e-posta yok', async () => {
    expect(await call('shadow', 'crew', 'crew', 'approve_booking')).toEqual({ status: 200, body: { passed: true, isSA: false } });
    const l = shadowLines();
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({
      user: UID.crew, role: 'crew', method: 'RPC', table: 'rpc:approve_booking', query: 'rule=A',
      real_rows: null, rls_rows: null, error: { code: '42501', kind: 'gate', constraint: 'crm_gate_rpc_role' }, would_status: 403,
    });
    expect(lines.join('\n')).not.toMatch(/150|gizli|@/);
    expect(reads).toHaveLength(1);    // shadow'da taze okuma yok
  });

  it('enforce: 403 gövdesi "çağrılamaz" içermez; red öncesi taze okuma', async () => {
    const r = await call('enforce', 'crew', 'crew', 'approve_booking');
    expect(r).toEqual({ status: 403, body: { code: 'forbidden', message: 'Bu işlem için yetkin yok.', constraint: 'crm_gate_rpc_role' } });
    expect(JSON.stringify(r.body)).not.toMatch(/çağrılamaz/);
    expect(reads).toHaveLength(2);
  });

  it('kurallar: ALL5 / A(x) atama rolüne bakar / P profil rolüne / SA', async () => {
    expect((await call('enforce', 'crew', 'crew', 'record_collection')).status).toBe(200);          // ALL5
    expect((await call('enforce', 'captain', 'captain', 'heartbeat')).status).toBe(200);            // ALL5
    expect((await call('enforce', 'accountant', 'accountant', 'adjust_extra_stock')).status).toBe(200); // A{p,a}
    expect((await call('enforce', 'crew', 'crewPartnerAsg', 'approve_booking')).status).toBe(200); // A{p}: atama partner
    expect((await call('enforce', 'crew', 'crewPartnerAsg', 'gen_agency_token')).status).toBe(403); // P: profil crew
    expect((await call('enforce', 'partner', 'partner', 'approve_agency_request')).status).toBe(200); // P
    expect((await call('enforce', 'partner', 'partner', 'send_collection_alerts')).status).toBe(403); // SA
    expect((await call('enforce', 'super_admin', 'super_admin', 'send_collection_alerts')).body).toEqual({ passed: true, isSA: true });
  });

  it('pasif → Hesabın aktif değil. + crm_gate_rpc_inactive', async () => {
    expect(await call('enforce', 'partner', 'inactive', 'heartbeat')).toEqual({
      status: 403, body: { code: 'forbidden', message: 'Hesabın aktif değil.', constraint: 'crm_gate_rpc_inactive' },
    });
  });

  it('haritada olmayan ad: shadow log (anahtar ?), enforce SA dışına kapalı; SA geçer', async () => {
    await call('shadow', 'crew', 'crew', 'notify_unique');
    await call('shadow', 'crew', 'crew', 'other_unknown_fn');
    const l = shadowLines();
    expect(l).toHaveLength(1);                         // istemci adı dedupe anahtarına girmez
    expect(l[0]).toMatchObject({ table: 'rpc:notify_unique', query: 'rule=unmapped', error: { constraint: 'crm_gate_rpc_unmapped' } });
    expect((await call('enforce', 'partner', 'partner', 'notify_unique')).status).toBe(403);
    expect((await call('enforce', 'super_admin', 'super_admin', 'notify_unique')).status).toBe(200);
  });

  it('JWT bayat ama DB\'de SA → geçer ve isSA=true (applyRpcChecks shadow\'u atlar)', async () => {
    expect(await call('enforce', 'partner', 'stale_sa', 'send_pre_tour_reminders')).toEqual({ status: 200, body: { passed: true, isSA: true } });
  });

  it('service_role: kimlik okunmaz', async () => {
    expect((await call('enforce', 'service_role', 'crew', 'send_collection_alerts')).status).toBe(200);
    expect(reads).toEqual([]);
  });

  it('kimlik okunamazsa: shadow geçer; enforce non-SA 503, JWT SA geçer (isSA undefined)', async () => {
    fail = true;
    expect((await call('shadow', 'crew', 'crew', 'heartbeat')).body).toEqual({ passed: true, isSA: null });
    expect(await call('enforce', 'crew', 'crew', 'heartbeat')).toEqual({ status: 503, body: { code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' } });
    expect((await call('enforce', 'super_admin', 'super_admin', 'heartbeat')).body).toEqual({ passed: true, isSA: null });
  });
});

describe('applyRpcChecks: isSA (DB kimliği) shadow atlamasını belirler', () => {
  it('JWT crew ama DB SA (isSA=true) → atlanır; JWT super_admin ama DB SA değil (false) → kontrol çalışır', async () => {
    let tx = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'heartbeat', {}, true)).toBe('off');
    expect(tx.log).toEqual([]);
    tx = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('super_admin'), 'heartbeat', {}, false)).toBe('shadow');
    expect(tx.log).toContain('savepoint');
    expect(shadowLines()[0]).toMatchObject({ table: 'rpc:heartbeat', error: { constraint: 'crm_rpc_inactive' } });
  });

  it('isSA undefined → bugünkü JWT davranışı; enforce\'ta isSA etkisiz (DB doğrular)', async () => {
    const tx = fakeTx();
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('super_admin'), 'heartbeat', {}, undefined)).toBe('off');
    expect(await applyRpcChecks(tx, 'enforce', cfg, as('crew'), 'heartbeat', {}, true)).toBe('enforce');
    expect(tx.log).toEqual(["SELECT set_config('cy.rpc_checks', 'enforce', true)"]);
  });
});
