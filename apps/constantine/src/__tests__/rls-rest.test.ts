/**
 * handleRest + RLS_MODE: off modda bugünkü yol (savepoint/SET ROLE yok), shadow modda yanıt
 * birebir aynı (shadow patlasa bile), super_admin atlanır, enforce'ta crm_rest seçeneği geçer.
 * DB yerine sahte withRequestContext.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

type Call = { opts: unknown; log: string[] };
const calls: Call[] = [];
let behaviour: { failShadow?: boolean; guardVersion?: number | 'missing' } = {};
let guardProbes = 0;

function fakeTx(log: string[]) {
  const mk = (inShadow: boolean) => {
    const tag: any = (strings: TemplateStringsArray) => { log.push((inShadow ? 'sp: ' : '') + strings.join('?')); return Promise.resolve([{}]); };
    tag.unsafe = (text: string) => {
      log.push((inShadow ? 'sp: ' : '') + text);
      if (inShadow && behaviour.failShadow && !/^SET|set_config/i.test(text)) {
        return Promise.reject(Object.assign(new Error('permission denied for table bookings'), { code: '42501' }));
      }
      if (/count\(\*\)/i.test(text)) return Promise.resolve([{ count: inShadow ? 1 : 2 }]);
      if (/^(INSERT|UPDATE|DELETE)/.test(text)) return Promise.resolve([{ id: 'r1', guest_name: 'G' }]);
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
  // global sql: yalnız guard sürümü sorgusu (rls.ts önbellekler)
  sql: (strings: TemplateStringsArray) => {
    guardProbes++;
    if (!strings.join('').includes('app_guard_version')) return Promise.reject(new Error('beklenmeyen global sorgu'));
    if (behaviour.guardVersion === 'missing') return Promise.reject(Object.assign(new Error('function public.app_guard_version() does not exist'), { code: '42883' }));
    return Promise.resolve([{ v: behaviour.guardVersion ?? 2 }]);  // 0020: guard v2
  },
  withRequestContext: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => {
    const log: string[] = [];
    calls.push({ opts, log });
    return fn(fakeTx(log));
  },
}));

const { handleRest } = await import('../rest.js');
const { resetGuardCache } = await import('../rls.js');

function app(role?: string) {
  const a = new Hono();
  a.use('*', async (c, next) => {
    if (role) c.set('auth', { userId: '00000000-0000-0000-0000-0000000000c1', role, email: 'c@x', raw: 'jwt' });
    await next();
  });
  a.all('/rest/v1/:table', (c) => handleRest(c, c.req.method, c.req.param('table')));
  return a;
}

async function snapshot(res: Response) {
  return { status: res.status, body: await res.text(), range: res.headers.get('Content-Range') };
}

const ENV_KEYS = ['RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  calls.length = 0;
  behaviour = {};
  guardProbes = 0;
  resetGuardCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
});

const GET_URL = 'http://x/rest/v1/bookings?select=*&boat_id=eq.abc';

describe('RLS_MODE=off (tanımsız): bugünkü yol', () => {
  it('GET: savepoint yok, SET ROLE yok, withRequestContext seçeneksiz', async () => {
    const res = await app('captain').request(GET_URL, { headers: { Prefer: 'count=exact' } });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.opts).toBeUndefined();
    expect(calls[0]!.log.join('\n')).not.toMatch(/savepoint|ROLE|cy\.rls/);
    expect(guardProbes).toBe(0);   // off modda global sorgu da yok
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
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: false });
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

  it('listedeki tabloda crm_rest seçeneği geçer; super_admin için DB doğrulaması istenir', async () => {
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'bookings';
    await app('captain').request(GET_URL);
    expect(calls[0]!.opts).toEqual({ dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: false });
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
