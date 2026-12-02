/**
 * SPEC-OWNER Sürüm 2 §2, §12 G-2/G-3 — OWNER_LAYER tanımsız (api-vayo ve canlıya alma öncesi): gerçek server.ts,
 * RLS_MODE=shadow + RLS_FN_CHECKS=enforce. Owner uçları yok (404 function_not_found, kimlik sorgusu ve [rls-shadow]
 * satırı yok), FN_RULES'ta owner yok, sır kapısı / X-Client-Batch / ret kaydı / ek şifre sorgusu yok, CORS listesi aynı.
 * Tanınmayan OWNER_LAYER değeri süreci başlatmaz. (DB sahte; açık hal owner-server-on.test.ts.)
 * Aşağıdaki sahte DB, açık hal dosyasıyla aynı.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = vi.hoisted(() => {
  type Rec = Record<string, unknown>;
  const state = {
    fetch: null as null | ((req: Request) => Promise<Response>),
    globalSql: [] as Rec[],
    wrc: [] as Array<{ ctx: any; trace: Rec[] }>,
    denied: [] as unknown[][],
    users: {} as Record<string, { role: string; active: boolean; email?: string }>,
    owner: null as string | null,
    applyResult: { ok: true, batch_id: 7, applied: [{ change_id: 1, new_change_ids: [2] }], skipped_rows: [], side_effects: {} } as Rec,
    applyThrow: null as null | Rec,
    restThrow: null as null | Rec,
  };
  const isOwner = (sub: unknown) => !!state.owner && sub === state.owner && state.users[state.owner]?.active === true;
  function fakeTx(ctx: any, trace: Rec[]) {
    const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('$?');
      trace.push({ text, values });
      if (/app_is_owner\(\) AS is_owner, public\.app_owner_id\(\) IS NOT NULL AS configured/.test(text)) {
        return Promise.resolve([{ is_owner: isOwner(ctx.userId), configured: !!state.owner }]);
      }
      if (/AS caller_sa/.test(text)) {
        const u = state.users[String(values[0])];
        return Promise.resolve([{ is_owner: isOwner(ctx.userId), owner_id: state.owner, caller_sa: u ? u.role === 'super_admin' && u.active : null }]);
      }
      if (/AS caller_active/.test(text)) {
        const c = state.users[String(values[0])], t = state.users[String(values[1])];
        return Promise.resolve([{ caller_active: c?.active ?? null, target_role: t?.role ?? null, owner_id: state.owner, is_owner: isOwner(ctx.userId) }]);
      }
      if (/audit\.list_changes/.test(text)) return Promise.resolve([{ r: { items: [{ id: 1 }], next_cursor: null, filter: JSON.parse(String(values[0])) } }]);
      if (/audit\.undo_preview/.test(text)) return Promise.resolve([{ r: { ok: true, plan: [], preview_token: 'a'.repeat(64) } }]);
      if (/audit\.undo_apply/.test(text)) {
        if (state.applyThrow) return Promise.reject(state.applyThrow);
        return Promise.resolve([{ r: state.applyResult }]);
      }
      if (/audit\.get_batch/.test(text)) return Promise.resolve([{ r: null }]);
      return Promise.resolve([]);
    };
    tag.unsafe = (text: string, params?: unknown[]) => {
      trace.push({ unsafe: text, params });
      if (/^\s*(SET|RESET|SAVEPOINT|ROLLBACK)/i.test(text)) return Promise.resolve([]);
      if (state.restThrow && /^(UPDATE|INSERT|DELETE)/i.test(text.trim())) return Promise.reject(state.restThrow);
      return Promise.resolve([]);
    };
    return tag;
  }
  const globalSql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.globalSql.push({ text, values });
    const u = state.users[String(values[0])];
    if (/audit\.log_denied/.test(text)) { state.denied.push(values); return Promise.resolve([]); }
    if (/boat_assignments/.test(text)) return Promise.resolve(u ? [{ role: u.role, active: u.active, sva: false, asg: [] }] : []);
    if (/AS sa FROM profiles/.test(text)) return Promise.resolve(u ? [{ sa: u.role === 'super_admin' && u.active }] : []);
    if (/SELECT active FROM profiles/.test(text)) return Promise.resolve(u ? [{ active: u.active }] : []);
    if (/FROM profiles/.test(text)) return Promise.resolve(u ? [{ role: u.role }] : []);
    if (/SELECT id, email FROM auth\.users/.test(text)) return Promise.resolve(u ? [{ id: values[0], email: u.email ?? 'x@test.invalid' }] : []);
    return Promise.resolve([]);
  };
  globalSql.unsafe = () => Promise.resolve([]);
  globalSql.json = (v: unknown) => ({ __json: v });
  globalSql.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx({}, []));
  globalSql.end = async () => {};
  return { state, fakeTx, globalSql };
});

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.state.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>();
  return {
    ...real,
    sql: H.globalSql,
    withRequestContext: async (ctx: any, fn: (tx: unknown) => Promise<unknown>, opts?: any) => {
      const trace: Record<string, unknown>[] = [];
      H.state.wrc.push({ ctx, trace });
      const tx = H.fakeTx(ctx, trace);
      await real.applyRequestContext(tx, ctx, opts);
      return fn(tx);
    },
  };
});
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'RLS_SHADOW_SAMPLE'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.RLS_MODE = 'shadow';
process.env.RLS_FN_CHECKS = 'enforce';
process.env.RLS_SHADOW_SAMPLE = '1';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const server = await import('../server.js');
const appFetch = H.state.fetch!;
const { FN_RULES } = await import('../fn-authz.js');
const { resetIdentityCache } = await import('../rls-identity.js');
const { resetGateState } = await import('../rls.js');

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const tok = (sub: string, role: string) =>
  new SignJWT({ sub, email: 'x@test.invalid', role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);

const U = { sa: '00000000-0000-4000-8000-0000000000a1', crew: '00000000-0000-4000-8000-0000000000c2', partner: '00000000-0000-4000-8000-0000000000b1' };

let logs: string[] = [];
beforeEach(() => {
  delete process.env.OWNER_LAYER;
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.owner = U.sa; H.state.restThrow = null;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.crew]: { role: 'crew', active: true }, [U.partner]: { role: 'partner', active: true } };
  resetIdentityCache(); resetGateState();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, path: string, sub: string | null, jwtRole: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { ...headers };
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${path}`, { method, headers: h, body: b }));
}

describe('G-2 OWNER_LAYER tanımsız', () => {
  it('rota yok; FN_RULES\'ta owner yok; /owner/* 404 function_not_found (enforce\'ta da), kimlik sorgusu ve [rls-shadow] satırı yok', async () => {
    expect(server.app.routes.some((r) => r.path.startsWith('/functions/v1/owner'))).toBe(false);
    expect(FN_RULES.has('owner')).toBe(false);
    for (const [p, who, role] of [['/functions/v1/owner/me', U.sa, 'super_admin'], ['/functions/v1/owner/changes', U.crew, 'crew'], ['/functions/v1/%6Fwner/undo/1/calendar', U.crew, 'crew']] as const) {
      H.state.globalSql.length = 0; logs = [];
      const r = await req(p.includes('undo') ? 'POST' : 'GET', p, who, role);
      expect(r.status, p).toBe(404);
      expect((await r.json() as any).error).toBe('function_not_found');
      expect(H.state.globalSql.filter((q) => /boat_assignments/.test(String(q.text))), p).toHaveLength(0);
      expect(logs.filter((l) => l.includes('[rls-shadow]')), p).toEqual([]);
    }
  });

  it('admin-set-password: ek sorgu yok (aktiflik / hedef / sahip), yazma global sql ile; unlock aktiflik sorgusu yok', async () => {
    const r = await req('POST', '/functions/v1/admin-set-password', U.sa, 'super_admin', { user_id: U.partner, new_password: 'yeni-sifre-123' });
    expect(r.status).toBe(200);
    expect(H.state.wrc).toHaveLength(0);
    expect(H.state.globalSql.some((q) => /caller_active|app_owner_id|app_is_owner/.test(String(q.text)))).toBe(false);
    expect(H.state.globalSql.some((q) => /password_hash/.test(String(q.text)))).toBe(true);
    H.state.globalSql.length = 0;
    await req('POST', '/functions/v1/admin-unlock-login', U.sa, 'super_admin', { user_id: U.partner });
    expect(H.state.globalSql.some((q) => /SELECT active FROM profiles/.test(String(q.text)))).toBe(false);
  });

  it('REST: sır kapısı yok, X-Client-Batch okunmaz, 42501 crm_guard_owner_* ret kaydı yazılmaz', async () => {
    process.env.RLS_MODE = 'off';
    try {
      expect((await req('GET', '/rest/v1/boat_google_credentials', U.crew, 'crew')).status).toBe(200);
      expect(H.state.globalSql.some((q) => /AS sa FROM profiles/.test(String(q.text)))).toBe(false);
      await req('PATCH', '/rest/v1/tasks?id=eq.1', U.sa, 'super_admin', { title: 'x' }, { 'X-Client-Batch': '00000000-0000-4000-8000-00000000cb01' });
      const w = H.state.wrc.at(-1)!;
      expect(Object.keys(w.ctx).sort()).toEqual(['email', 'jwt', 'role', 'userId']);
      expect(w.trace.some((t) => /audit\.client_batch/.test(String(t.text)))).toBe(false);
      H.state.restThrow = { code: '42501', constraint_name: 'crm_guard_owner_role', message: 'm' };
      const r = await req('PATCH', '/rest/v1/profiles?id=eq.x', U.sa, 'super_admin', { role: 'super_admin' });
      expect(r.status).toBe(400);
      expect(H.state.denied).toEqual([]);
      expect(H.state.globalSql.some((q) => /log_denied/.test(String(q.text)))).toBe(false);
    } finally {
      process.env.RLS_MODE = 'shadow';
    }
  });

  it('CORS izinli başlıklarında X-Client-Batch yok (liste bugünküyle aynı)', async () => {
    const r = await appFetch(new Request('http://api.test/rest/v1/tasks', { method: 'OPTIONS', headers: {
      Origin: 'http://fe.test', 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-client-batch' } }));
    expect((r.headers.get('access-control-allow-headers') ?? '').toLowerCase()).not.toContain('x-client-batch');
  });
});

describe('G-3 tanınmayan OWNER_LAYER süreci başlatmaz', () => {
  it.each(['', 'ON', '1'])('%j', async (v) => {
    vi.resetModules();
    process.env.OWNER_LAYER = v;
    try {
      await expect(import('../server.js')).rejects.toThrow('[owner] OWNER_LAYER yalnız on|off olabilir');
    } finally {
      delete process.env.OWNER_LAYER;
    }
  });
});
