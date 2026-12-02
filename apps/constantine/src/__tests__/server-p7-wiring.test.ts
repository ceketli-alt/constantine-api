/**
 * SPEC-P7 §6 adım 5, §4, §11 (P7 v3 §15 F5): gerçek server.ts kablolaması, off DIŞINDA.
 *
 * rls-off-golden yalnız off'ta koşuyor; fn-authz/rls-rpc testleri server.ts'in yerine küçük
 * kopya app'ler kuruyor. Bu dosya gerçek server.ts'i RLS_FN_CHECKS=enforce, RLS_MODE=enforce,
 * RLS_RPC_CHECKS=enforce ile import eder ve şunları gerçek app üzerinde sınar:
 *   - onlyRoles + fnGateOk (DB SA + bayat JWT → geçer; DB crew + JWT SA → forbidden_fn)
 *   - email-test satır içi kontrolü
 *   - %2D kodlamalı yol kapıdan geçmez
 *   - sıra: allowlist → rpcRoleGate → applyRpcChecks ("çağrılamaz" yalnız allowlist reddinde)
 *   - açılış uyarıları (geçiş tablosu enforce listesinde; haritada olmayan allowlist adı)
 *   - kayıt sırası (authnMiddleware → fnAuthz → ilk /functions/v1 rotası) ve rota↔kural eşleşmesi
 *     app.routes'tan (kaynak metni regex'i değil)
 * Gerçek DB yok: global sql ve withRequestContext sahte, işleyiciler yansıtıcı.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = vi.hoisted(() => {
  type Rec = Record<string, unknown>;
  const state = {
    fetch: null as null | ((req: Request) => Promise<Response>),
    globalSql: [] as Rec[],
    wrc: [] as Array<{ ctx: unknown; opts: unknown; trace: Rec[] }>,
    handlerSeen: [] as Rec[],
    sendTestEmailCalls: [] as unknown[],
    /** DB'deki profil (JWT'den bağımsız). */
    users: {} as Record<string, { role: string; active: boolean; asg?: Array<{ boat_id: string; role: string }> }>,
  };
  function fakeTx(trace: Rec[]) {
    const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      trace.push({ tag: strings.join('$?'), values });
      return Promise.resolve([]);
    };
    tag.unsafe = (text: string, params?: unknown[]) => {
      trace.push({ unsafe: text, params });
      if (/^\s*(SET|RESET|SAVEPOINT|ROLLBACK)/i.test(text) || /set_config/.test(text)) return Promise.resolve([]);
      if (/^SELECT public\."/.test(text)) return Promise.resolve([{ result: { ok: true } }]);
      return Promise.resolve([]);
    };
    tag.savepoint = async (fn: (sp: unknown) => Promise<unknown>) => fn(fakeTx(trace));
    return tag;
  }
  const globalSql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.globalSql.push({ text, values });
    const u = state.users[String(values[0])];
    if (/boat_assignments/.test(text)) return Promise.resolve(u ? [{ role: u.role, active: u.active, sva: false, asg: u.asg ?? [] }] : []);
    if (/app_guard_version/.test(text)) return Promise.resolve([{ v: 2 }]);
    if (/FROM profiles/.test(text)) return Promise.resolve(u ? [{ role: u.role }] : []);
    return Promise.resolve([]);
  };
  globalSql.unsafe = () => Promise.resolve([]);
  globalSql.json = (v: unknown) => ({ __json: v });
  globalSql.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx([]));
  globalSql.end = async () => {};
  const echo = (name: string) => async (c: any) => {
    const seen = { h: name, role: c.get('auth')?.role ?? null, fnGateOk: c.get('fnGateOk') ?? null };
    state.handlerSeen.push(seen);
    return c.json(seen, 200);
  };
  return { state, fakeTx, globalSql, echo };
});

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => {
    H.state.fetch = opts.fetch;
    return { close: (cb?: () => void) => cb?.() };
  },
}));
vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>();
  return {
    ...real,
    sql: H.globalSql,
    withRequestContext: async (ctx: any, fn: (tx: unknown) => Promise<unknown>, opts?: any) => {
      const trace: Record<string, unknown>[] = [];
      H.state.wrc.push({ ctx, opts, trace });
      const tx = H.fakeTx(trace);
      await real.applyRequestContext(tx, ctx, opts);
      return fn(tx);
    },
  };
});
vi.mock('../reply-classify.js', async (o) => ({ ...(await o<object>()), handleReplyClassify: H.echo('reply-classify') }));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({
  ...(await o<object>()),
  startCronScheduler: () => {}, stopCronScheduler: () => {},
  runOverdueTick: async () => ({ ok: true, h: 'cron-overdue' }), runRecurringTick: async () => ({ ok: true }),
}));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));
vi.mock('../resend-send.js', async (o) => ({
  ...(await o<object>()),
  sendTestEmail: async (to: string) => { H.state.sendTestEmailCalls.push(to); return { id: 'test-1', status: 'queued' }; },
  sendEmail: async () => ({ id: 'x', status: 'queued' }),
}));

// ── Bayraklar import'tan ÖNCE (açılış uyarıları import anında basılır) ──
const KEYS = [
  'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RPC_ALLOWLIST',
  'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS', 'CORS_ORIGINS',
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
const ENFORCE = {
  RLS_MODE: 'enforce', RLS_FN_CHECKS: 'enforce', RLS_RPC_CHECKS: 'enforce',
  RLS_ENFORCE_TABLES: 'boat_assignments,leads',   // leads: geçiş tablosu → açılış uyarısı
};
Object.assign(process.env, ENFORCE, { RPC_ALLOWLIST: 'heartbeat,send_collection_alerts,not_mapped_fn' });

const startupWarns: string[] = [];
const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { startupWarns.push(a.map(String).join(' ')); });
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const server = await import('../server.js');
warnSpy.mockRestore();
const appFetch = H.state.fetch!;
const { fnAuthz, FN_RULES } = await import('../fn-authz.js');
const { authnMiddleware } = await import('../middleware.js');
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

const U = {
  dbSA: '00000000-0000-4000-8000-0000000000a1',       // DB super_admin
  dbPartner: '00000000-0000-4000-8000-0000000000b1',  // DB partner
  dbCrew: '00000000-0000-4000-8000-0000000000c1',     // DB crew
};

let logs: string[] = [];
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, ENFORCE);
  H.state.globalSql.length = 0;
  H.state.wrc.length = 0;
  H.state.handlerSeen.length = 0;
  H.state.sendTestEmailCalls.length = 0;
  H.state.users = {
    [U.dbSA]: { role: 'super_admin', active: true },
    [U.dbPartner]: { role: 'partner', active: true, asg: [{ boat_id: '11111111-1111-4111-8111-111111111111', role: 'partner' }] },
    [U.dbCrew]: { role: 'crew', active: true, asg: [{ boat_id: '11111111-1111-4111-8111-111111111111', role: 'crew' }] },
  };
  resetIdentityCache();
  resetGateState();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, path: string, sub: string | null, jwtRole: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (sub) headers.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${path}`, { method, headers, body: b }));
}
const identityReads = () => H.state.globalSql.filter((q) => /boat_assignments/.test(String(q.text))).length;

describe('açılış uyarıları (RLS_MODE ≠ off)', () => {
  it('geçiş tablosu enforce listesinde + haritada olmayan allowlist adı', () => {
    expect(startupWarns.some((w) => w.includes("[rls] geçiş tablosu enforce listesinde (geçiş hücreleri shadow'a zorlanıyor)"))).toBe(true);
    expect(startupWarns.some((w) => w.includes('[rls] RPC_ALLOWLIST') && w.includes('not_mapped_fn'))).toBe(true);
    expect(startupWarns.join('\n')).not.toMatch(/heartbeat|send_collection_alerts/);
  });
});

describe('kayıt sırası ve rota↔kural (app.routes)', () => {
  const routes = server.app.routes;

  it('authnMiddleware → fnAuthz → ilk /functions/v1 rotası', () => {
    const iAuthn = routes.findIndex((r) => r.handler === authnMiddleware);
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const iFirstFn = routes.findIndex((r) => r.path.startsWith('/functions/v1/') && r.handler !== fnAuthz);
    expect(iAuthn).toBeGreaterThanOrEqual(0);
    expect(iGate).toBeGreaterThan(iAuthn);
    expect(iFirstFn).toBeGreaterThan(iGate);
    expect(routes[iGate]!.path).toBe('/functions/v1/*');
  });

  it('kayıtlı her /functions/v1/<ad> rotasının tabloda açık kuralı var; tablodaki her adın rotası var', () => {
    const names = new Set<string>();
    for (const r of routes) {
      if (!r.path.startsWith('/functions/v1/') || r.handler === fnAuthz) continue;
      const seg = r.path.slice('/functions/v1/'.length).split('/')[0]!;
      if (seg === ':fn' || seg === '*') continue;          // catch-all 404
      names.add(seg);
    }
    expect(names.size).toBeGreaterThan(30);
    // SPEC-FIN §2.3: FIN_* kapalıyken fin anahtarı da rotası da yok (açık hal: fin-server-on.test.ts — kural activeKnown,
    // rotalar fnAuthz'den sonra ve yakalayıcıdan önce).
    expect(FN_RULES.has('fin')).toBe(false);
    expect(names.has('fin')).toBe(false);
    for (const n of names) expect(FN_RULES.has(n), `rota ${n} kuralsız`).toBe(true);
    for (const n of FN_RULES.keys()) {
      if (n === '') continue;                              // GET /functions/v1/ (liste)
      expect(names.has(n), `kural ${n} rotasız`).toBe(true);
    }
  });
});

describe('onlyRoles + fnGateOk (§6 adım 5) gerçek rotalarda', () => {
  it('DB SA + bayat partner JWT → ADMIN rotası 200 (enforce); shadow\'da bugünkü JWT 403', async () => {
    const r = await req('POST', '/functions/v1/cron-overdue', U.dbSA, 'partner');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ h: 'cron-overdue' });
    process.env.RLS_FN_CHECKS = 'shadow';
    const r2 = await req('POST', '/functions/v1/cron-overdue', U.dbSA, 'partner');
    expect(r2.status).toBe(403);
    expect(await r2.json()).toEqual({ error: 'forbidden' });
  });

  it('DB partner + bayat crew JWT → SALES rotası 200; işleyici fnGateOk görür', async () => {
    const r = await req('POST', '/functions/v1/reply-classify', U.dbPartner, 'crew', {});
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ h: 'reply-classify', fnGateOk: true, role: 'crew' });
  });

  it('DB crew + JWT super_admin → forbidden_fn (JWT SA DB\'yi ezmez)', async () => {
    for (const p of ['/functions/v1/cron-overdue', '/functions/v1/reply-classify']) {
      const r = await req('POST', p, U.dbCrew, 'super_admin', {});
      expect(r.status, p).toBe(403);
      expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    }
    expect(H.state.handlerSeen).toHaveLength(0);
  });

  it('email-test satır içi kontrolü: DB SA + bayat JWT → 200; DB crew + JWT SA → 403 forbidden_fn', async () => {
    const r = await req('POST', '/functions/v1/email-test', U.dbSA, 'partner', { to: 't@test.invalid' });
    expect(r.status).toBe(200);
    expect(H.state.sendTestEmailCalls).toHaveLength(1);
    const r2 = await req('POST', '/functions/v1/email-test', U.dbCrew, 'super_admin', { to: 't@test.invalid' });
    expect(r2.status).toBe(403);
    expect(await r2.json()).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    expect(H.state.sendTestEmailCalls).toHaveLength(1);
  });

  it.each([['%2D'], ['%2d']])('admin%sset-password: router admin-set-password\'a gider, kapı da admin kuralını uygular', async (enc) => {
    const r = await req('POST', `/functions/v1/admin${enc}set-password`, U.dbCrew, 'super_admin', { user_id: U.dbPartner, password: 'x' });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    // işleyici çalışmadı: kendi rol sorgusu (FROM profiles) yok
    expect(H.state.globalSql.filter((q) => /FROM profiles WHERE/.test(String(q.text)) && !/boat_assignments/.test(String(q.text)))).toHaveLength(0);
  });
});

describe('RPC sırası: allowlist → rol kapısı → applyRpcChecks', () => {
  it('allowlist dışı: "çağrılamaz", kimlik okunmaz', async () => {
    const r = await req('POST', '/rest/v1/rpc/_restore_archived_row', U.dbCrew, 'crew', {});
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ message: 'Bu fonksiyon çağrılamaz', code: 'forbidden' });
    expect(identityReads()).toBe(0);
    expect(H.state.wrc).toHaveLength(0);
  });

  it('rol kapısı reddi: 403 crm_gate_rpc_role, mesajda "çağrılamaz" yok, transaction açılmaz', async () => {
    const r = await req('POST', '/rest/v1/rpc/send_collection_alerts', U.dbCrew, 'crew', {});
    expect(r.status).toBe(403);
    const b = await r.json() as Record<string, unknown>;
    expect(b).toEqual({ code: 'forbidden', message: 'Bu işlem için yetkin yok.', constraint: 'crm_gate_rpc_role' });
    expect(JSON.stringify(b)).not.toMatch(/çağrılamaz/);
    expect(identityReads()).toBe(2);                   // normal okuma + red öncesi taze okuma
    expect(H.state.wrc).toHaveLength(0);
  });

  it('haritada olmayan ama allowlist\'teki ad: enforce\'ta non-SA 403 (unmapped), SA geçer', async () => {
    const r = await req('POST', '/rest/v1/rpc/not_mapped_fn', U.dbPartner, 'partner', {});
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).constraint).toBe('crm_gate_rpc_unmapped');
    const r2 = await req('POST', '/rest/v1/rpc/not_mapped_fn', U.dbSA, 'partner', {});
    expect(r2.status).toBe(200);
  });

  it('izinli: kimlik → transaction içinde önce cy.rpc_checks=enforce, sonra fonksiyon', async () => {
    const r = await req('POST', '/rest/v1/rpc/heartbeat', U.dbCrew, 'crew', {});
    expect(r.status).toBe(200);
    expect(identityReads()).toBe(1);
    const trace = H.state.wrc[0]!.trace.map((t) => String(t.tag ?? t.unsafe));
    const iChecks = trace.findIndex((t) => t.includes("set_config('cy.rpc_checks', 'enforce'"));
    const iCall = trace.findIndex((t) => t.startsWith('SELECT public."heartbeat"'));
    expect(iChecks).toBeGreaterThanOrEqual(0);
    expect(iCall).toBeGreaterThan(iChecks);
  });
});
