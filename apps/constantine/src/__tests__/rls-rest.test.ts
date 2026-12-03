/**
 * handleRest + RLS_MODE: off modda bugünkü yol (savepoint/SET ROLE/kimlik yok), shadow modda yanıt
 * birebir aynı (shadow patlasa bile), super_admin atlanır, enforce'ta crm_rest seçeneği geçer.
 * SPEC-P7: DB kimliği (rls-identity, sahte yükleyici), kapı (§2), nested filtre (§5.1),
 * 42501 → 403 (§5.2), forbidden_row (§5.3), geçiş hücresi (§2.3), commit sonrası önbellek temizliği (§3).
 * DB yerine sahte withRequestContext.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

type Call = { opts: unknown; log: string[]; committed: boolean };
const calls: Call[] = [];
type Behaviour = {
  failShadow?: boolean;
  guardVersion?: number | 'missing' | 'transient';
  /** Asıl (savepoint dışı) sorgu bu hatayla düşer. */
  mainError?: Record<string, unknown> & { message: string };
  /** Asıl UPDATE/DELETE'in döndüreceği satırlar (varsayılan 1 satır). */
  writeRows?: unknown[];
  /** Shadow (sp) UPDATE/DELETE satırları (varsayılan asılla aynı). */
  shadowWriteRows?: unknown[];
  /** forbidden_row yoklamasında sp`SELECT current_user` (varsayılan crm_rest). */
  spUser?: string;
  /** EXISTS sonucu. */
  exists?: boolean;
  /** Asıl UPDATE sırasında çalışır (ör. commit öncesi önbellek durumu). */
  onMainWrite?: () => void;
};
let behaviour: Behaviour = {};
let guardProbes = 0;

function fakeTx(log: string[]) {
  const mk = (inShadow: boolean) => {
    const tag: any = (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      log.push((inShadow ? 'sp: ' : '') + text);
      if (inShadow && /current_user/.test(text)) return Promise.resolve([{ u: behaviour.spUser ?? 'crm_rest' }]);
      return Promise.resolve([{}]);
    };
    tag.unsafe = (text: string) => {
      log.push((inShadow ? 'sp: ' : '') + text);
      if (inShadow && /^SELECT EXISTS/.test(text)) return Promise.resolve([{ e: behaviour.exists === true }]);
      if (inShadow && behaviour.failShadow && !/^(SET|RESET)|set_config/i.test(text)) {
        return Promise.reject(Object.assign(new Error('permission denied for table bookings'), { code: '42501' }));
      }
      if (!inShadow && behaviour.mainError && !/^(SET|RESET)|set_config/i.test(text)) {
        return Promise.reject(Object.assign(new Error(behaviour.mainError.message), behaviour.mainError));
      }
      if (/count\(\*\)/i.test(text)) return Promise.resolve([{ count: inShadow ? 1 : 2 }]);
      if (/^(UPDATE|DELETE)/.test(text)) {
        if (!inShadow) behaviour.onMainWrite?.();
        const rows = inShadow ? (behaviour.shadowWriteRows ?? behaviour.writeRows) : behaviour.writeRows;
        return Promise.resolve(rows ?? [{ id: 'r1', guest_name: 'G' }]);
      }
      if (/^INSERT/.test(text)) return Promise.resolve([{ id: 'r1', guest_name: 'G' }]);
      return Promise.resolve(inShadow ? [{ id: 'r1', guest_name: 'G' }] : [{ id: 'r1', guest_name: 'G' }, { id: 'r2', guest_name: 'H' }]);
    };
    return tag;
  };
  const tx = mk(false);
  tx.savepoint = async (fn: (sp: any) => Promise<unknown>) => {
    log.push('savepoint');
    try { return await fn(mk(true)); } catch (e) { log.push('rollback to savepoint'); throw e; }
  };
  return tx;
}

vi.mock('../db.js', () => ({
  // global sql: yalnız guard sürümü sorgusu (rls.ts önbellekler). Kimlik sahte yükleyiciden gelir.
  sql: (strings: TemplateStringsArray) => {
    guardProbes++;
    if (!strings.join('').includes('app_guard_version')) return Promise.reject(new Error('beklenmeyen global sorgu'));
    if (behaviour.guardVersion === 'missing') return Promise.reject(Object.assign(new Error('function public.app_guard_version() does not exist'), { code: '42883' }));
    if (behaviour.guardVersion === 'transient') return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    return Promise.resolve([{ v: behaviour.guardVersion ?? 2 }]);  // 0020: guard v2
  },
  withRequestContext: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
    const log: string[] = [];
    const call: Call = { opts, log, committed: false };
    calls.push(call);
    const r = await fn(fakeTx(log));
    call.committed = true;
    return r;
  },
}));

const { handleRest, identityWriteTargets, effectiveRole } = await import('../rest.js');
const { resetGuardCache, resetGateState } = await import('../rls.js');
const { _setIdentityLoader, resetIdentityCache, getIdentityStats, invalidateIdentityCache } = await import('../rls-identity.js');

// ── Sahte kimlikler (DB satırı biçiminde) ──
const BOAT_A = '11111111-1111-4111-8111-111111111111';
const UID: Record<string, string> = {
  super_admin: '00000000-0000-4000-8000-0000000000a1',
  partner: '00000000-0000-4000-8000-0000000000b1',
  accountant: '00000000-0000-4000-8000-0000000000b2',
  captain: '00000000-0000-4000-8000-0000000000c1',
  crew: '00000000-0000-4000-8000-0000000000c2',
  inactive: '00000000-0000-4000-8000-0000000000d1',
  member: '00000000-0000-4000-8000-0000000000d2',
  service_role: '00000000-0000-4000-8000-0000000000e1',
  stale_sa: '00000000-0000-4000-8000-0000000000f1',   // JWT partner, DB super_admin
  inactive_sa: '00000000-0000-4000-8000-0000000000f2', // profil super_admin, active=false
};
type Row = { role: string | null; active: boolean | null; sva: boolean; asg: Array<{ boat_id: string; role: string }> };
const ROWS: Record<string, Row> = {
  [UID.super_admin!]: { role: 'super_admin', active: true, sva: false, asg: [] },
  [UID.partner!]: { role: 'partner', active: true, sva: false, asg: [{ boat_id: BOAT_A, role: 'partner' }] },
  [UID.accountant!]: { role: 'accountant', active: true, sva: false, asg: [{ boat_id: BOAT_A, role: 'accountant' }] },
  [UID.captain!]: { role: 'captain', active: true, sva: false, asg: [{ boat_id: BOAT_A, role: 'captain' }] },
  [UID.crew!]: { role: 'crew', active: true, sva: false, asg: [{ boat_id: BOAT_A, role: 'crew' }] },
  [UID.inactive!]: { role: 'partner', active: false, sva: false, asg: [{ boat_id: BOAT_A, role: 'partner' }] },
  [UID.member!]: { role: 'member', active: true, sva: false, asg: [] },
  [UID.stale_sa!]: { role: 'super_admin', active: true, sva: false, asg: [] },
  [UID.inactive_sa!]: { role: 'super_admin', active: false, sva: false, asg: [] },
};
let loaderCalls: string[] = [];
/** Bu kullanıcının n. okumasından itibaren dönecek satır (taze okuma testi). */
let rowOverride: { uid: string; fromCall: number; row: Row } | null = null;
let identityFail = false;

function installLoader() {
  _setIdentityLoader(async (userId) => {
    loaderCalls.push(userId);
    if (identityFail) throw Object.assign(new Error('connection terminated'), { code: '57P01' });
    const n = loaderCalls.filter((u) => u === userId).length;
    if (rowOverride && rowOverride.uid === userId && n >= rowOverride.fromCall) return rowOverride.row;
    return ROWS[userId] ?? null;
  });
}

/** role: JWT rolü; who: kimlik anahtarı (varsayılan role). */
function app(role?: string, who: string = role ?? '') {
  const a = new Hono();
  a.use('*', async (c, next) => {
    if (role) c.set('auth', { userId: UID[who] ?? who, role, email: 'c@x', raw: 'jwt' });
    await next();
  });
  a.all('/rest/v1/:table', (c) => handleRest(c, c.req.method, c.req.param('table')));
  return a;
}

async function snapshot(res: Response) {
  return { status: res.status, body: await res.text(), range: res.headers.get('Content-Range') };
}

let lines: string[] = [];
const shadowLines = () => lines.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));

const ENV_KEYS = ['RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RLS_GATE_TRANSITION', 'RLS_FN_CHECKS'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  calls.length = 0;
  behaviour = {};
  guardProbes = 0;
  loaderCalls = [];
  rowOverride = null;
  identityFail = false;
  lines = [];
  resetGuardCache();
  resetGateState();
  resetIdentityCache();
  installLoader();
  vi.spyOn(console, 'log').mockImplementation((s: unknown) => { lines.push(String(s)); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  _setIdentityLoader(null);
  vi.restoreAllMocks();
});

const JSON_H = { 'Content-Type': 'application/json' };
const GET_URL = 'http://x/rest/v1/bookings?select=*&boat_id=eq.abc';

describe('RLS_MODE=off (tanımsız): bugünkü yol', () => {
  it('GET: savepoint yok, SET ROLE yok, withRequestContext seçeneksiz', async () => {
    const res = await app('captain').request(GET_URL, { headers: { Prefer: 'count=exact' } });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint|ROLE|cy\.rls/);
    expect(guardProbes).toBe(0);   // off modda global sorgu da yok
    expect(loaderCalls).toEqual([]); // kimlik de okunmaz
  });

  it('hiçbir rol ve yöntemde kimlik okunmaz, kapı/nested logu yok (Vayo)', async () => {
    const reqs: Array<[string, RequestInit]> = [
      [GET_URL, {}],
      ['http://x/rest/v1/pg_stat_activity?select=*', {}],
      ['http://x/rest/v1/bookings', { method: 'POST', body: JSON.stringify({ guest_name: 'G' }), headers: JSON_H }],
      ['http://x/rest/v1/bookings?id=eq.r1&boats.name=eq.X', { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: JSON_H }],
      ['http://x/rest/v1/profiles?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ full_name: 'n' }), headers: JSON_H }],
      ['http://x/rest/v1/leads?id=eq.r1', { method: 'DELETE' }],
    ];
    for (const r of ['crew', 'partner', 'inactive', 'super_admin']) {
      for (const [url, init] of reqs) {
        calls.length = 0;
        const res = await app(r === 'inactive' ? 'partner' : r, r).request(url, init);
        expect(res.status, `${r} ${init.method ?? 'GET'} ${url}`).toBeLessThan(300);
        expect(calls[0]!.opts).toBeUndefined();
      }
    }
    expect(loaderCalls).toEqual([]);
    expect(guardProbes).toBe(0);
    expect(lines.filter((l) => l.startsWith('[rls'))).toEqual([]);
  });

  it('PATCH: tek yazma, savepoint yok', async () => {
    const res = await app('captain').request('http://x/rest/v1/bookings?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(204);
    expect(calls[0]!.log.filter((l) => l.startsWith('UPDATE'))).toHaveLength(1);
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint/);
  });

  it('HEAD artık okuma: anonim public_boats HEAD 200 (önceden 403)', async () => {
    const res = await app().request('http://x/rest/v1/public_boats?select=id', { method: 'HEAD', headers: { Prefer: 'count=exact' } });
    expect(res.status).toBe(200);
  });
});

describe('RLS_MODE=shadow', () => {
  it('F4: pasif super_admin "diğer" sayılır — kapı logu + savepoint karşılaştırması (SA gibi atlanmaz)', async () => {
    process.env.RLS_MODE = 'shadow';
    const res = await app('super_admin', 'inactive_sa').request(GET_URL);
    expect(res.status).toBe(200);
    const log = calls[0]!.log;
    expect(log).toContain('savepoint');                    // eskiden effAuth.role=super_admin → decideRls 'off'
    expect(log).toContain('sp: SET LOCAL ROLE crm_rest');
    expect(shadowLines().find((l) => l.error?.kind === 'gate')).toMatchObject({ role: 'super_admin', error: { constraint: 'crm_gate_inactive' }, would_status: 403 });
    // aktif SA için karşılaştırma yok (değişmedi)
    calls.length = 0;
    await app('super_admin').request(GET_URL);
    expect(calls[0]!.log).not.toContain('savepoint');
  });

  it('F4: effectiveRole — known değilse none', () => {
    const mk = (role: string | null, active: boolean | null) => {
      const ROLES = new Set(['super_admin', 'partner', 'accountant', 'captain', 'crew']);
      const known = active === true && role !== null && ROLES.has(role);
      return { userId: 'u', profileRole: role, active: active === true, known, isSA: known && role === 'super_admin',
        roleSetP: new Set<string>(), roleSetB: new Set<string>(), assignments: [], sva: false, at: 0 };
    };
    expect(effectiveRole(mk('super_admin', true))).toBe('super_admin');
    expect(effectiveRole(mk('super_admin', false))).toBe('none');
    expect(effectiveRole(mk('super_admin', null))).toBe('none');
    expect(effectiveRole(mk('crew', true))).toBe('crew');
    expect(effectiveRole(mk('partner', false))).toBe('none');
    expect(effectiveRole(mk('member', true))).toBe('none');
    expect(effectiveRole(mk(null, true))).toBe('none');
  });

  it('F2: bilinmeyen tablo adlarıyla nested filtre logu sınırsız satır üretmez', async () => {
    process.env.RLS_MODE = 'shadow';
    for (let i = 0; i < 50; i++) {
      await app('crew').request(`http://x/rest/v1/zz${i}?x.y=eq.1`, { method: 'PATCH', body: JSON.stringify({ a: 1 }), headers: JSON_H });
    }
    const sl = shadowLines();
    expect(sl.filter((l) => l.error.constraint === 'crm_gate_nested_filter')).toHaveLength(1);
    expect(sl.filter((l) => l.error.constraint === 'crm_gate_unknown_table')).toHaveLength(1);
    // Kapı tablosundaki ad anahtarda kalır (bookings ayrı satır)
    await app('crew').request('http://x/rest/v1/bookings?x.y=eq.1', { method: 'PATCH', body: JSON.stringify({ a: 1 }), headers: JSON_H });
    expect(shadowLines().filter((l) => l.error.constraint === 'crm_gate_nested_filter')).toHaveLength(2);
  });

  it('GET yanıtı off ile birebir aynı; shadow savepoint içinde ve geri alınıyor', async () => {
    const off = await snapshot(await app('captain').request(GET_URL, { headers: { Prefer: 'count=exact' } }));
    process.env.RLS_MODE = 'shadow';
    calls.length = 0;
    const sh = await snapshot(await app('captain').request(GET_URL, { headers: { Prefer: 'count=exact' } }));
    expect(sh).toEqual(off);
    const log = calls[0]!.log;
    expect(calls[0]!.opts).toBeUndefined();               // asıl sorgu constantine_user
    expect(log).toContain('savepoint');
    expect(log).toContain('sp: SET LOCAL ROLE crm_rest');
    expect(log).toContain('rollback to savepoint');
    // asıl sorgu shadow'dan önce
    expect(log.findIndex((l) => l.startsWith('SELECT * FROM "bookings"'))).toBeLessThan(log.indexOf('savepoint'));
  });

  it('shadow patlasa bile yanıt aynı (GET, HEAD, POST, PATCH, DELETE)', async () => {
    const reqs: Array<[string, RequestInit]> = [
      [GET_URL, {}],
      [GET_URL, { method: 'HEAD', headers: { Prefer: 'count=exact' } }],
      ['http://x/rest/v1/bookings', { method: 'POST', body: JSON.stringify({ guest_name: 'G' }), headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' } }],
      ['http://x/rest/v1/bookings?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' } }],
      ['http://x/rest/v1/bookings?id=eq.r1', { method: 'DELETE' }],
    ];
    for (const [url, init] of reqs) {
      delete process.env.RLS_MODE;
      const off = await snapshot(await app('crew').request(url, init));
      process.env.RLS_MODE = 'shadow';
      behaviour = { failShadow: true };
      const sh = await snapshot(await app('crew').request(url, init));
      behaviour = {};
      expect(sh, `${init.method ?? 'GET'} ${url}`).toEqual(off);
    }
  });

  it('yazma: shadow yoklaması asıl yazmadan ÖNCE, asıl yazma bir kez ve savepoint dışında', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('captain').request('http://x/rest/v1/expenses?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ amount: 1 }), headers: { 'Content-Type': 'application/json' } });
    const log = calls[0]!.log;
    const shadowUpd = log.findIndex((l) => l.startsWith('sp: UPDATE'));
    const realUpd = log.findIndex((l) => l.startsWith('UPDATE'));
    expect(shadowUpd).toBeGreaterThan(-1);
    expect(realUpd).toBeGreaterThan(log.indexOf('rollback to savepoint'));
    expect(log.filter((l) => l.startsWith('UPDATE'))).toHaveLength(1);
  });

  it('super_admin ve service_role shadow\'lanmaz', async () => {
    process.env.RLS_MODE = 'shadow';
    for (const r of ['super_admin', 'service_role']) {
      calls.length = 0;
      await app(r).request(GET_URL);
      expect(calls[0]!.log.join('\n'), r).not.toMatch(/savepoint|ROLE/);
    }
  });

  it('fark loglanır, satır içeriği loga girmez', async () => {
    process.env.RLS_MODE = 'shadow';
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((s: string) => { lines.push(s); });
    await app('captain').request('http://x/rest/v1/bookings?select=*&guest_name=ilike.*Gizli*');
    const l = lines.find((x) => x.startsWith('[rls-shadow] '));
    expect(l).toBeDefined();
    const j = JSON.parse(l!.slice(13));
    expect(j).toMatchObject({ role: 'captain', method: 'GET', table: 'bookings', real_rows: 2, rls_rows: 1, query: 'select=*&guest_name=ilike.?' });
    expect(l).not.toMatch(/Gizli|"G"|"H"/);
  });
});

describe('RLS_MODE=shadow örnekleme', () => {
  it('RLS_SHADOW_SAMPLE=0 → shadow yok (bugünkü yol)', async () => {
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '0';
    await app('captain').request(GET_URL);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint|ROLE/);
  });
});

describe('RLS_MODE=enforce', () => {
  it('RLS_ENFORCE_TABLES tanımsız → hiçbir tablo enforce edilmez (shadow)', async () => {
    process.env.RLS_MODE = 'enforce';
    await app('captain').request(GET_URL);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log).toContain('savepoint');
  });

  it('guard sürümü yoksa bookings enforce edilmez (shadow), guard\'sız tablo enforce edilir', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = '*';
    behaviour = { guardVersion: 'missing' };
    await app('captain').request(GET_URL);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log).toContain('savepoint');
    calls.length = 0;
    await app('captain').request('http://x/rest/v1/extras?select=*');
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
    calls.length = 0;
    await app('super_admin').request(GET_URL);          // SA: shadow'a değil off'a düşer
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint/);
    expect(guardProbes).toBe(1);                         // önbellek
  });

  it('DB yalnız 0019 (guard sürümü 1) iken guard v2 tabloları enforce edilmez (0020 önce DB\'ye)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = '*';
    behaviour = { guardVersion: 1 };
    await app('crew').request('http://x/rest/v1/time_off?select=*');
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log).toContain('savepoint');
    calls.length = 0;
    await app('partner').request('http://x/rest/v1/agency_requests?select=*');
    expect(calls[0]!.opts).toBeUndefined();
    warn.mockRestore();
  });

  it('listedeki tabloda crm_rest seçeneği geçer; enforce\'ta DB doğrulaması (skipRoleIfDbAdmin) HER ZAMAN istenir', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'bookings';
    await app('captain').request(GET_URL);
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
    calls.length = 0;
    await app('super_admin').request(GET_URL);
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
  });

  it('listede olmayan tablo shadow\'da kalır', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'bookings';
    await app('captain').request('http://x/rest/v1/expenses?select=*');
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log).toContain('savepoint');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7: kapı, nested filtre, 42501, forbidden_row, geçiş, önbellek temizliği
// ─────────────────────────────────────────────────────────────────────────────

const POST_BOOKING: RequestInit = { method: 'POST', body: JSON.stringify({ guest_name: 'Gizli Misafir' }), headers: { ...JSON_H, Prefer: 'return=representation' } };

describe('P7 shadow: kapı kararı loglanır, yanıt off ile aynı', () => {
  it('crew bookings INSERT (Q2b) → [rls-shadow] gate satırı; yanıt off ile birebir; değer yok', async () => {
    const off = await snapshot(await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING));
    process.env.RLS_MODE = 'shadow';
    const sh = await snapshot(await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING));
    expect(sh).toEqual(off);
    const g = shadowLines().filter((l) => l.error?.kind === 'gate');
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({
      user: UID.crew, role: 'crew', method: 'POST', table: 'bookings',
      real_rows: null, rls_rows: null, error: { code: '42501', kind: 'gate', constraint: 'crm_gate_insert' }, would_status: 403,
    });
    expect(g[0].jwt_role).toBeUndefined();
    expect(lines.join('\n')).not.toMatch(/Gizli|c@x/);
    expect(loaderCalls).toEqual([UID.crew]);        // shadow'da taze okuma yok
  });

  it('pg_catalog ilişkisi ve prototip adı → crm_gate_unknown_table (istisna yok, yanıt aynı)', async () => {
    for (const t of ['pg_stat_activity', '__proto__', 'constructor']) {
      delete process.env.RLS_MODE;
      const off = await snapshot(await app('crew').request(`http://x/rest/v1/${t}?select=*`));
      process.env.RLS_MODE = 'shadow';
      const sh = await snapshot(await app('crew').request(`http://x/rest/v1/${t}?select=*`));
      expect(sh, t).toEqual(off);
    }
    const g = shadowLines().filter((l) => l.error?.constraint === 'crm_gate_unknown_table');
    // anahtar table='?' → aynı kullanıcı/yöntem için 60 sn'de tek satır; table alanı yine yazılır
    expect(g).toHaveLength(1);
    expect(g[0].table).toBe('pg_stat_activity');
  });

  it('JWT rolü DB rolünden farklıysa satırda role=DB, jwt_role=JWT', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('partner', 'crew').request('http://x/rest/v1/leads?select=*');   // JWT partner, DB crew
    const g = shadowLines().find((l) => l.error?.kind === 'gate');
    expect(g).toMatchObject({ role: 'crew', jwt_role: 'partner', error: { constraint: 'crm_gate_select' } });
  });

  it('DB\'de SA olan (JWT bayat) kapıdan ve shadow\'dan muaf', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('partner', 'stale_sa').request('http://x/rest/v1/system_email_credentials?select=*');
    expect(shadowLines().filter((l) => l.error?.kind === 'gate')).toHaveLength(0);
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint/);   // effAuth = super_admin → off
  });

  it('service_role ve anonim: kimlik okunmaz, kapı yok', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('service_role').request('http://x/rest/v1/system_email_credentials?select=*');
    await app().request('http://x/rest/v1/public_boats?select=*');
    expect(loaderCalls).toEqual([]);
    expect(shadowLines().filter((l) => l.error?.kind === 'gate')).toHaveLength(0);
  });

  it('nested filtre (PATCH/DELETE) → nested_filter satırı (would_status 400), yanıt off ile aynı', async () => {
    const url = 'http://x/rest/v1/bookings?id=eq.r1&boats.name=eq.Gizli';
    const init: RequestInit = { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: JSON_H };
    const off = await snapshot(await app('captain').request(url, init));
    process.env.RLS_MODE = 'shadow';
    const sh = await snapshot(await app('captain').request(url, init));
    expect(sh).toEqual(off);
    const n = shadowLines().filter((l) => l.error?.kind === 'nested_filter');
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ method: 'PATCH', table: 'bookings', would_status: 400, error: { constraint: 'crm_gate_nested_filter' } });
    expect(lines.join('\n')).not.toMatch(/Gizli/);
  });

  it('GET\'te nested filtre kontrolü yok; on_conflict/columns muaf', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('captain').request('http://x/rest/v1/bookings?select=*&boats.name=eq.X');
    await app('captain').request('http://x/rest/v1/bookings?id=eq.r1&on_conflict=id&columns=a', { method: 'DELETE' });
    expect(shadowLines().filter((l) => l.error?.kind === 'nested_filter')).toHaveLength(0);
  });

  it('forbidden_row önizlemesi: id filtreli PATCH, crm_rest 0 satır / gerçek 1 → would_status 403', async () => {
    process.env.RLS_MODE = 'shadow';
    behaviour = { shadowWriteRows: [] };
    const res = await app('captain').request('http://x/rest/v1/expenses?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ amount: 1 }), headers: JSON_H });
    expect(res.status).toBe(204);
    const l = shadowLines().find((x) => x.would_status === 403);
    expect(l).toMatchObject({ method: 'PATCH', real_rows: 1, rls_rows: 0, error: { kind: 'forbidden_row', constraint: 'crm_gate_forbidden_row' } });
    // id dışı filtrede önizleme yok
    lines = [];
    await app('captain').request('http://x/rest/v1/expenses?boat_id=eq.b1', { method: 'PATCH', body: JSON.stringify({ amount: 1 }), headers: JSON_H });
    expect(shadowLines().some((x) => x.would_status === 403)).toBe(false);
  });

  it('kimlik okunamazsa shadow\'da istek sürer, kapı değerlendirilmez; [rls-gate-error]', async () => {
    process.env.RLS_MODE = 'shadow';
    identityFail = true;
    const res = await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING);
    expect(res.status).toBe(201);
    expect(shadowLines().filter((l) => l.error?.kind === 'gate')).toHaveLength(0);
    expect(lines.some((l) => l.startsWith('[rls-gate-error] ') && l.includes('"where":"rest"'))).toBe(true);
  });
});

describe('P7 enforce: kapı', () => {
  it('kapı reddi → 403 gövdesi; red öncesi taze okuma; transaction açılmaz', async () => {
    process.env.RLS_MODE = 'enforce';
    const res = await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: 'forbidden', message: 'Bu işlem için yetkin yok.', constraint: 'crm_gate_insert' });
    expect(calls).toHaveLength(0);
    expect(loaderCalls).toEqual([UID.crew, UID.crew]);  // önbellek + taze
    expect(shadowLines().find((l) => l.error?.kind === 'gate')).toMatchObject({ would_status: 403 });
  });

  it('taze okuma yetkiyi değiştirdiyse (crew → captain) istek geçer', async () => {
    process.env.RLS_MODE = 'enforce';
    rowOverride = { uid: UID.crew!, fromCall: 2, row: { role: 'captain', active: true, sva: false, asg: [] } };
    const res = await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING);
    expect(res.status).toBe(201);
    expect(shadowLines().filter((l) => l.error?.kind === 'gate')).toHaveLength(0);
  });

  it('taze okuma kullanıcı başına 5 sn\'de en çok 1 (art arda redler DB\'ye gitmez)', async () => {
    process.env.RLS_MODE = 'enforce';
    for (let i = 0; i < 5; i++) {
      expect((await app('crew').request('http://x/rest/v1/bookings', POST_BOOKING)).status).toBe(403);
    }
    expect(loaderCalls).toEqual([UID.crew, UID.crew]);
  });

  it('"diğer" (pasif / member) → Hesabın aktif değil. + crm_gate_inactive; public_boats R açık', async () => {
    process.env.RLS_MODE = 'enforce';
    for (const who of ['inactive', 'member']) {
      const res = await app('partner', who).request('http://x/rest/v1/leads?select=*');
      expect(res.status, who).toBe(403);
      expect(await res.json()).toEqual({ code: 'forbidden', message: 'Hesabın aktif değil.', constraint: 'crm_gate_inactive' });
    }
    expect((await app('partner', 'inactive').request('http://x/rest/v1/public_boats?select=*')).status).toBe(200);
  });

  it('bilinmeyen tablo / pg_catalog → 403 crm_gate_unknown_table (500 değil); SA geçer', async () => {
    process.env.RLS_MODE = 'enforce';
    for (const t of ['pg_settings', '__proto__', 'toString']) {
      const res = await app('crew').request(`http://x/rest/v1/${t}?select=*`);
      expect(res.status, t).toBe(403);
      expect(((await res.json()) as any).constraint).toBe('crm_gate_unknown_table');
    }
    expect((await app('super_admin').request('http://x/rest/v1/pg_settings?select=*')).status).toBe(200);
  });

  it('merge-upsert insert+update ister: crew channels RI → update reddi', async () => {
    process.env.RLS_MODE = 'enforce';
    const init = (prefer: string): RequestInit => ({ method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { ...JSON_H, Prefer: prefer } });
    const merge = await app('crew').request('http://x/rest/v1/channels', init('resolution=merge-duplicates'));
    expect(merge.status).toBe(403);
    expect(((await merge.json()) as any).constraint).toBe('crm_gate_update');
    expect((await app('crew').request('http://x/rest/v1/channels', init('resolution=ignore-duplicates'))).status).toBe(201);
  });

  it('PUT: kapı atlanır, bugünkü 405', async () => {
    process.env.RLS_MODE = 'enforce';
    const res = await app('crew').request('http://x/rest/v1/bookings', { method: 'PUT', body: '{}', headers: JSON_H });
    expect(res.status).toBe(405);
    expect(loaderCalls).toEqual([]);
  });

  it('kimlik okunamazsa: non-SA 503 role_unavailable; JWT SA geçer; son bilinen ≤5 dk kullanılır', async () => {
    process.env.RLS_MODE = 'enforce';
    identityFail = true;
    const res = await app('crew').request('http://x/rest/v1/bookings?select=*');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' });
    expect((await app('super_admin').request('http://x/rest/v1/bookings?select=*')).status).toBe(200);
    // son bilinen
    identityFail = false;
    await app('captain').request('http://x/rest/v1/bookings?select=*');
    // TTL (30 sn) doldu: önbellek bayat, son bilinen (≤5 dk) kalır. (invalidate son bileneni de siler — P7-SEC-3.)
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 31_000);
    identityFail = true;
    expect((await app('captain').request('http://x/rest/v1/bookings?select=*')).status).toBe(200);
    // Kullanıcının kaydı temizlendikten sonra son bilinen yok → 503 (bayat kimlikle karar verilmez)
    invalidateIdentityCache();
    expect((await app('captain').request('http://x/rest/v1/bookings?select=*')).status).toBe(503);
  });

  it('nested filtre → 400 unsupported_filter (SA dahil); transaction yok', async () => {
    process.env.RLS_MODE = 'enforce';
    for (const r of ['captain', 'super_admin']) {
      const res = await app(r).request('http://x/rest/v1/bookings?id=eq.r1&boats.name=eq.X', { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: JSON_H });
      expect(res.status, r).toBe(400);
      expect(await res.json()).toEqual({ code: 'unsupported_filter', message: 'Gömülü kaynak filtresi yazmada desteklenmiyor' });
    }
    expect(calls).toHaveLength(0);
  });
});

describe('P7 enforce: 42501 → 403 (§5.2)', () => {
  const PATCH: RequestInit = { method: 'PATCH', body: JSON.stringify({ price: 1 }), headers: JSON_H };

  it('guard RAISE mesajı geçer, constraint + column eklenir', async () => {
    process.env.RLS_MODE = 'enforce';
    behaviour = { mainError: { message: 'Tayfa fiyat alanını değiştiremez.', code: '42501', routine: 'exec_stmt_raise', constraint_name: 'crm_guard_bookings_q2_columns', column_name: 'price' } };
    const res = await app('crew').request('http://x/rest/v1/bookings?id=eq.r1', PATCH);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: 'forbidden', message: 'Tayfa fiyat alanını değiştiremez.', constraint: 'crm_guard_bookings_q2_columns', column: 'price' });
  });

  it('PG çekirdek mesajı maskelenir (RLS / grant); iç adlar sızmaz', async () => {
    process.env.RLS_MODE = 'enforce';
    behaviour = { mainError: { message: 'new row violates row-level security policy for table "bookings"', code: '42501', routine: 'ExecWithCheckOptions' } };
    let res = await app('crew').request('http://x/rest/v1/bookings?id=eq.r1', PATCH);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: 'forbidden', message: 'Bu kayıt için yetkin yok.' });
    behaviour = { mainError: { message: 'permission denied for table bookings', code: '42501', routine: 'aclcheck_error', constraint_name: 'bookings_pkey' } };
    res = await app('crew').request('http://x/rest/v1/bookings?id=eq.r1', PATCH);
    expect(await res.json()).toEqual({ code: 'forbidden', message: 'Yetki yok.' });
  });

  it('shadow ve off\'ta bugünkü 400 rest_error; 23514 enforce\'ta da 400', async () => {
    behaviour = { mainError: { message: 'permission denied for table bookings', code: '42501' } };
    for (const m of [undefined, 'shadow']) {
      if (m) process.env.RLS_MODE = m; else delete process.env.RLS_MODE;
      const res = await app('crew').request('http://x/rest/v1/bookings?id=eq.r1', PATCH);
      expect(res.status, String(m)).toBe(400);
      expect(await res.json()).toEqual({ message: 'permission denied for table bookings', code: 'rest_error' });
    }
    process.env.RLS_MODE = 'enforce';
    behaviour = { mainError: { message: 'new row for relation "bookings" violates check constraint "x"', code: '23514' } };
    const res = await app('crew').request('http://x/rest/v1/bookings?id=eq.r1', PATCH);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).code).toBe('rest_error');
  });
});

describe('P7 enforce: forbidden_row (§5.3)', () => {
  const PATCH: RequestInit = { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: JSON_H };
  beforeEach(() => { process.env.RLS_MODE = 'enforce'; process.env.RLS_ENFORCE_TABLES = 'bookings'; });

  it('id filtresi + 0 satır + satır var → 403 forbidden_row; yoklama savepoint içinde RESET ROLE + EXISTS + geri alma', async () => {
    behaviour = { writeRows: [], exists: true };
    const res = await app('captain').request('http://x/rest/v1/bookings?id=eq.00000000-0000-4000-8000-00000000abcd', PATCH);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: 'forbidden_row', message: 'Bu kayıt için yetkin yok.' });
    const log = calls[0]!.log;
    const sp = log.indexOf('savepoint');
    expect(sp).toBeGreaterThan(log.findIndex((l) => l.startsWith('UPDATE')));
    expect(log).toContain('sp: RESET ROLE');
    expect(log).toContain('sp: SELECT EXISTS (SELECT 1 FROM "bookings" WHERE "id" = $1) AS e');
    expect(log).toContain('rollback to savepoint');
    expect(shadowLines().find((l) => l.error?.kind === 'forbidden_row')).toMatchObject({ would_status: 403, error: { constraint: 'crm_gate_forbidden_row' } });
    expect(lines.join('\n')).not.toContain('abcd');
  });

  it('satır yoksa bugünkü 204; DELETE ve in.() de kapsanır', async () => {
    behaviour = { writeRows: [], exists: false };
    expect((await app('captain').request('http://x/rest/v1/bookings?id=eq.x', PATCH)).status).toBe(204);
    behaviour = { writeRows: [], exists: true };
    expect((await app('captain').request('http://x/rest/v1/bookings?id=in.(a,b)', { method: 'DELETE' })).status).toBe(403);
  });

  it('id dışı filtrede, not.eq\'te, or grubunda yoklama yok (sızıntı kehaneti)', async () => {
    behaviour = { writeRows: [], exists: true };
    for (const q of ['id=eq.x&guest_name=eq.Y', 'guest_name=eq.Y', 'id=not.eq.x', 'id=eq.x&or=(a.eq.1,b.eq.2)']) {
      calls.length = 0;
      const res = await app('captain').request(`http://x/rest/v1/bookings?${q}`, PATCH);
      expect(res.status, q).toBe(204);
      expect(calls[0]!.log.join('\n'), q).not.toMatch(/EXISTS/);
    }
  });

  it('SA\'da (DB) yoklama yok; crm_rest değilse (current_user) RESET ROLE yapılmaz', async () => {
    behaviour = { writeRows: [], exists: true };
    expect((await app('super_admin').request('http://x/rest/v1/bookings?id=eq.x', PATCH)).status).toBe(204);
    expect(calls[0]!.log.join('\n')).not.toMatch(/EXISTS|savepoint/);
    calls.length = 0;
    behaviour = { writeRows: [], exists: true, spUser: 'constantine_user' };
    expect((await app('captain').request('http://x/rest/v1/bookings?id=eq.x', PATCH)).status).toBe(204);
    expect(calls[0]!.log.join('\n')).not.toMatch(/RESET ROLE|EXISTS/);
  });

  it('enforce listesinde olmayan tabloda yoklama yok', async () => {
    behaviour = { writeRows: [], exists: true };
    expect((await app('captain').request('http://x/rest/v1/expenses?id=eq.x', PATCH)).status).toBe(204);
    expect(calls[0]!.log.join('\n')).not.toMatch(/EXISTS/);
  });
});

describe('P7 geçiş hücreleri (§2.3)', () => {
  it('partner leads DELETE: shadow\'da transition satırı (would_status 200), istek sürer', async () => {
    process.env.RLS_MODE = 'shadow';
    const res = await app('partner').request('http://x/rest/v1/leads?id=eq.r1', { method: 'DELETE' });
    expect(res.status).toBe(204);
    const t = shadowLines().find((l) => l.transition === true);
    expect(t).toMatchObject({ method: 'DELETE', table: 'leads', would_status: 200, error: { kind: 'gate', constraint: 'crm_gate_transition_delete' } });
  });

  it('geçiş tablosu enforce listesinde olsa da karar shadow\'a zorlanır (crm_rest yok)', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = '*';
    const res = await app('partner').request('http://x/rest/v1/leads?id=eq.r1', { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log).toContain('savepoint');
    // v4: partner activity_events U artık geçiş değil (kalıcı, 0023). DB guard 2 (0023 yok) → tablo başına
    // guard kapısı shadow'a düşürür (crm_rest yok, satır sessizce 0 olmaz); guard 3 → enforce.
    calls.length = 0;
    await app('partner').request('http://x/rest/v1/activity_events?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ metadata: {} }), headers: JSON_H });
    expect(calls[0]!.opts).toBeUndefined();
    expect(shadowLines().some((l) => l.transition === true && l.table === 'activity_events')).toBe(false);
    resetGuardCache();
    behaviour = { ...behaviour, guardVersion: 3 };
    calls.length = 0;
    await app('partner').request('http://x/rest/v1/activity_events?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ metadata: {} }), headers: JSON_H });
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
    // geçiş dışı tabloda enforce sürer
    calls.length = 0;
    await app('partner').request('http://x/rest/v1/leads?select=*');
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
  });

  it('REG-2: soğuk başlangıçta guard yoklaması geçici hata → partner activity_events yazması 503 (sessiz 0 satır yok); okuma enforce', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'activity_events,bookings';
    resetGuardCache();
    behaviour = { guardVersion: 'transient', writeRows: [] };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // leads.ts mergeLeads biçimi (pk-only değil → forbidden_row yoklaması çalışmazdı)
      const res = await app('partner').request(`http://x/rest/v1/activity_events?target_type=eq.lead&target_id=in.(${UID.partner})&select=id`,
        { method: 'PATCH', body: JSON.stringify({ target_id: UID.crew }), headers: { ...JSON_H, Prefer: 'return=representation' } });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ code: 'guard_unavailable', message: expect.any(String) });
      expect(calls).toHaveLength(0);
      const post = await app('partner').request('http://x/rest/v1/activity_events', { method: 'POST', body: JSON.stringify({ event_type: 'manual_note' }), headers: JSON_H });
      expect(post.status).toBe(503);
      expect(calls).toHaveLength(0);
      // okuma enforce'ta kalır
      const get = await app('partner').request('http://x/rest/v1/activity_events?select=id');
      expect(get.status).toBe(200);
      expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
      // temel sürümlü guard'lı tablo: kapalı başarısızlık aynen (enforce)
      calls.length = 0;
      await app('captain').request('http://x/rest/v1/bookings?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ notes: 'x' }), headers: JSON_H });
      expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
      expect(warn.mock.calls.some((c) => String(c[0]).includes('guard durumu bilinmiyor: activity_events yazması 503'))).toBe(true);
    } finally {
      warn.mockRestore();
      resetGuardCache();
    }
  });

  it('RLS_GATE_TRANSITION=off → normal red (403 crm_gate_delete)', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_GATE_TRANSITION = 'off';
    const res = await app('partner').request('http://x/rest/v1/leads?id=eq.r1', { method: 'DELETE' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).constraint).toBe('crm_gate_delete');
  });
});

describe('P7 kimlik önbelleği temizliği (§3): profiles / boat_assignments yazmasından sonra, commit SONRASI', () => {
  it('PATCH profiles: commit öncesi önbellek dolu, yanıt döndüğünde boş; sonraki istek yeniden okur', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('crew').request('http://x/rest/v1/bookings?select=*');
    expect(loaderCalls).toHaveLength(1);
    let cachedDuringTx = -1;
    behaviour = { onMainWrite: () => { cachedDuringTx = getIdentityStats().cached; }, writeRows: [{ id: UID.crew, full_name: 'x' }] };
    const res = await app('crew').request(`http://x/rest/v1/profiles?id=eq.${UID.crew}`, { method: 'PATCH', body: JSON.stringify({ full_name: 'x' }), headers: JSON_H });
    expect(res.status).toBe(204);
    expect(calls.at(-1)!.committed).toBe(true);
    expect(cachedDuringTx).toBeGreaterThan(0);          // transaction içinde henüz temizlenmedi
    expect(getIdentityStats().cached).toBe(0);           // commit'ten sonra temizlendi
    await app('crew').request('http://x/rest/v1/bookings?select=*');
    expect(loaderCalls).toHaveLength(2);
  });

  it('boat_assignments POST/DELETE de temizler; GET ve diğer tablolar temizlemez', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('partner').request('http://x/rest/v1/boat_assignments?select=*');
    expect(getIdentityStats().cached).toBe(1);
    await app('partner').request('http://x/rest/v1/bookings?id=eq.r1', { method: 'PATCH', body: JSON.stringify({ notes: 'n' }), headers: JSON_H });
    expect(getIdentityStats().cached).toBe(1);
    // POST dönen satırda user_id yok (sahte INSERT) → kim olduğu bilinemiyor → tüm önbellek
    await app('partner').request('http://x/rest/v1/boat_assignments', { method: 'POST', body: JSON.stringify({ user_id: 'u' }), headers: JSON_H });
    expect(getIdentityStats().cached).toBe(0);
    await app('partner').request('http://x/rest/v1/boat_assignments?select=*');
    behaviour = { writeRows: [{ id: 'a1', user_id: UID.partner, boat_id: BOAT_A }] };
    await app('partner').request('http://x/rest/v1/boat_assignments?id=eq.a1', { method: 'DELETE' });
    expect(getIdentityStats().cached).toBe(0);
  });

  it('P7-SEC-4: yalnız yazılan satırların kullanıcısı düşer; 0 satır ve forbidden_row 403 temizlemez', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('crew').request('http://x/rest/v1/bookings?select=*');
    await app('partner').request('http://x/rest/v1/bookings?select=*');
    expect(getIdentityStats().cached).toBe(2);
    // Rastgele id'ye PATCH: 0 satır → 204, temizlik yok (eski davranış tüm önbelleği siliyordu)
    behaviour = { writeRows: [] };
    for (let i = 0; i < 5; i++) {
      const r = await app('crew').request('http://x/rest/v1/profiles?id=eq.00000000-0000-4000-8000-00000000ffff', { method: 'PATCH', body: JSON.stringify({ full_name: 'x' }), headers: JSON_H });
      expect(r.status).toBe(204);
    }
    expect(getIdentityStats().cached).toBe(2);
    // Kendi satırı (1 satır): yalnız crew düşer, partner önbellekte kalır
    behaviour = { writeRows: [{ id: UID.crew, full_name: 'x' }] };
    await app('crew').request(`http://x/rest/v1/profiles?id=eq.${UID.crew}`, { method: 'PATCH', body: JSON.stringify({ full_name: 'x' }), headers: JSON_H });
    expect(getIdentityStats().cached).toBe(1);
    const before = loaderCalls.length;
    await app('partner').request('http://x/rest/v1/bookings?select=*');
    expect(loaderCalls.length).toBe(before);           // partner yeniden okunmadı
    // boat_assignments: user_id'yi değiştiren PATCH → eski kullanıcı bilinemez → tüm önbellek
    behaviour = { writeRows: [{ id: 'a1', user_id: UID.captain, boat_id: BOAT_A }] };
    await app('partner').request('http://x/rest/v1/boat_assignments?id=eq.a1', { method: 'PATCH', body: JSON.stringify({ user_id: UID.captain }), headers: JSON_H });
    expect(getIdentityStats().cached).toBe(0);
  });

  it('P7-SEC-4: enforce forbidden_row 403 önbelleği temizlemez', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'profiles';
    await app('partner').request('http://x/rest/v1/bookings?select=*');
    await app('crew').request('http://x/rest/v1/bookings?select=*');
    expect(getIdentityStats().cached).toBe(2);
    behaviour = { writeRows: [], exists: true };
    const r = await app('crew').request(`http://x/rest/v1/profiles?id=eq.${UID.partner}`, { method: 'PATCH', body: JSON.stringify({ full_name: 'x' }), headers: JSON_H });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe('forbidden_row');
    expect(getIdentityStats().cached).toBe(2);
  });

  it('identityWriteTargets (saf)', () => {
    expect(identityWriteTargets('profiles', [{ id: 'u1' }, { id: 'u2' }])).toEqual(['u1', 'u2']);
    expect(identityWriteTargets('profiles', [])).toEqual([]);
    expect(identityWriteTargets('boat_assignments', [{ id: 'a', user_id: 'u3' }])).toEqual(['u3']);
    expect(identityWriteTargets('boat_assignments', [{ id: 'a' }])).toBe('all');
    expect(identityWriteTargets('boat_assignments', [{ id: 'a', user_id: 'u3' }], { user_id: 'u3' })).toBe('all');
    expect(identityWriteTargets('profiles', [{ id: 'u1' }], { id: 'u9' })).toBe('all');
    expect(identityWriteTargets('profiles', [{ id: 'u1' }], { role: 'crew' })).toEqual(['u1']);
    expect(identityWriteTargets('profiles', null)).toBe('all');
  });

  it('yazma hatayla biterse temizlik yok', async () => {
    process.env.RLS_MODE = 'shadow';
    await app('crew').request('http://x/rest/v1/bookings?select=*');
    behaviour = { mainError: { message: 'x', code: '23514' } };
    await app('crew').request(`http://x/rest/v1/profiles?id=eq.${UID.crew}`, { method: 'PATCH', body: JSON.stringify({ full_name: 'x' }), headers: JSON_H });
    expect(getIdentityStats().cached).toBe(1);
  });
});
