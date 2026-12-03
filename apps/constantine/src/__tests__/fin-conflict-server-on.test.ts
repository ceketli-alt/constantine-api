/**
 * SPEC-FIN F3, PARCA-F3 §5, §7.2 — FIN_CONFLICT=on (FIN_LEDGER YOK, OWNER_LAYER=on): gerçek server.ts kablolaması (DB sahte).
 *   conflict uçları fnAuthz'den sonra, yakalayıcıdan önce; defter uçları yok (404); FN_RULES fin → activeKnown; ports aynı;
 *   açılışta drift sorgusu yok; fin/status conflict=true (0032 yoksa false); girdi doğrulama; check log'u sessiz; DB hata
 *   eşlemesi (403 + ret kaydı, 422, 409 booking_conflict); acente onayında talep GUC'u RPC'den ÖNCE ve yalnız o RPC'de.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = await vi.hoisted(async () => (await import('./fin-server-mock.js')).createFinServerMock());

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

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_CONFLICT = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const bootSql = H.state.globalSql.map((q) => String(q.text));
const appFetch = H.state.fetch!;
const { FN_RULES, fnAuthz } = await import('../fn-authz.js');
const { _resetDenied } = await import('../owner/denied.js');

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
  sa: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1',
  crew: '00000000-0000-4000-8000-0000000000c2', captain: '00000000-0000-4000-8000-0000000000c4',
};
const B = '11111111-1111-4111-8111-111111111111';
const R = '44444444-4444-4444-8444-444444444444';
const P = '/functions/v1/fin';

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = false; H.state.conflictInstalled = true;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true },
    [U.crew]: { role: 'crew', active: true }, [U.captain]: { role: 'captain', active: true } };
  _resetDenied();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, path: string, sub: string | null, jwtRole: string, body?: unknown): Promise<Response> {
  const h: Record<string, string> = {};
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${path}`, { method, headers: h, body: b }));
}
const checkBody = { boat_id: B, date: '2026-12-14', start_time: '10:00', duration_hours: 2 };
const lastFinCall = () => {
  const w = H.state.wrc.at(-1)!;
  const t = w.trace.find((x) => /fin\.conflict|fin\.conflicts_list/.test(String(x.unsafe ?? x.text ?? '')))!;
  return { ctx: w.ctx, text: String(t.unsafe ?? t.text), arg: t.params ? JSON.parse(String((t.params as unknown[])[0])) : undefined };
};

describe('kablolama', () => {
  it('yalnız conflict uçları + status; fnAuthz\'den sonra, yakalayıcıdan önce; FN_RULES fin; ports aynı', async () => {
    const routes = server.app.routes;
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const iFin = routes.findIndex((r) => r.path.startsWith('/functions/v1/fin/'));
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    expect(iFin).toBeGreaterThan(iGate);
    expect(iCatch).toBeGreaterThan(iFin);
    expect(routes.filter((r) => r.path.startsWith('/functions/v1/fin/')).map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /functions/v1/fin/conflict/settings', 'GET /functions/v1/fin/conflicts', 'GET /functions/v1/fin/status',
      'POST /functions/v1/fin/conflict/check', 'POST /functions/v1/fin/conflict/override', 'POST /functions/v1/fin/conflict/settings',
      'POST /functions/v1/fin/conflicts/:id/resolve',
    ]);
    expect(FN_RULES.get('fin')).toBe('activeKnown');
    const ports = (await (await req('GET', '/functions/v1/', null, 'anon')).json() as any).ports as string[];
    expect(ports).not.toContain('fin');
    const l = await req('GET', `${P}/ledger?booking_id=${B}`, U.sa, 'super_admin');
    expect([l.status, ((await l.json()) as any).error]).toEqual([404, 'function_not_found']);
  });

  it('açılışta drift sorgusu ve satırı yok (yalnız FIN_LEDGER)', () => {
    expect(bootSql.some((t) => /fin\.drift/.test(t))).toBe(false);
    expect(bootLogs.some((l) => l.startsWith('[fin] drift'))).toBe(false);
  });
});

describe('status', () => {
  it('conflict=true, ledger=false; sorgu 0032 sütununu içerir; 0032 yoksa conflict=false', async () => {
    const r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ledger: false, conflict: true, cancel: false, fx: false, partnership: false, kasa: false, cutover: null });
    expect(String(H.state.wrc.at(-1)!.trace.find((t) => /AS active/.test(String(t.text)))!.text)).toContain("to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed");
    H.state.conflictInstalled = false;
    expect(((await (await req('GET', `${P}/status`, U.sa, 'super_admin')).json()) as any).conflict).toBe(false);
  });
});

describe('uçlar', () => {
  it('girişsiz 401 (her uç)', async () => {
    for (const [m, p] of [['POST', '/conflict/check'], ['POST', '/conflict/override'], ['GET', '/conflict/settings'],
      ['POST', '/conflict/settings'], ['GET', '/conflicts'], ['POST', `/conflicts/${R}/resolve`]] as const) {
      expect((await req(m, `${P}${p}`, null, 'anon', m === 'POST' ? checkBody : undefined)).status, p).toBe(401);
    }
    expect(H.state.wrc).toHaveLength(0);
  });

  it('check: istek bağlamında fin.conflict_check, ayrıştırılmış gövde; başarı log satırı yok (quiet)', async () => {
    H.state.finResult = { hits: [], would_block: false };
    const r = await req('POST', `${P}/conflict/check`, U.crew, 'crew', { ...checkBody, boat_id: B.toUpperCase() });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ hits: [], would_block: false });
    const c = lastFinCall();
    expect(c.ctx).toMatchObject({ userId: U.crew, role: 'crew' });
    expect(c.text).toContain('fin.conflict_check($1::text::jsonb)');
    expect(c.arg).toEqual({ ...checkBody, as_request: false });
    expect(logs.some((l) => l.includes('[fin] conflict/check'))).toBe(false);
  });

  it('override / settings / conflicts / resolve doğru fonksiyona gider', async () => {
    expect((await req('POST', `${P}/conflict/override`, U.sa, 'super_admin', { ...checkBody, reason: 'müşteri istedi' })).status).toBe(200);
    expect(lastFinCall()).toMatchObject({ arg: { ...checkBody, reason: 'müşteri istedi' } });
    expect(lastFinCall().text).toContain('fin.conflict_grant_override');
    expect(logs.some((l) => /^\[fin\] conflict\/override ok booking=- ms=\d+$/.test(l))).toBe(true);
    expect((await req('GET', `${P}/conflict/settings`, U.sa, 'super_admin')).status).toBe(200);
    expect(String(H.state.wrc.at(-1)!.trace.at(-1)!.text)).toContain('fin.conflict_settings()');
    expect((await req('POST', `${P}/conflict/settings`, U.sa, 'super_admin', { boat_id: B, buffer_min: 0 })).status).toBe(200);
    expect(lastFinCall()).toMatchObject({ arg: { boat_id: B, product_id: null, buffer_min: 0 } });
    expect((await req('GET', `${P}/conflicts?status=all&limit=20`, U.partner, 'partner')).status).toBe(200);
    expect(lastFinCall()).toMatchObject({ arg: { status: 'all', limit: 20 } });
    expect((await req('POST', `${P}/conflicts/${R}/resolve`, U.partner, 'partner', { note: 'tamam' })).status).toBe(200);
    expect(lastFinCall()).toMatchObject({ arg: { id: R, note: 'tamam' } });
    expect(lastFinCall().text).toContain('fin.conflict_resolve');
  });

  it('girdi doğrulama 400 bad_request + field (DB\'ye gitmez)', async () => {
    const cases: Array<[string, string, unknown, string]> = [
      ['POST', '/conflict/check', { ...checkBody, date: '2026-02-30' }, 'date'],
      ['POST', '/conflict/check', { ...checkBody, start_time: '25:00' }, 'start_time'],
      ['POST', '/conflict/override', { ...checkBody, reason: 'abc' }, 'reason'],
      ['POST', '/conflict/settings', { buffer_min: 241 }, 'buffer_min'],
      ['GET', '/conflicts?limit=0', undefined, 'limit'],
      ['POST', '/conflicts/x/resolve', {}, 'id'],
    ];
    for (const [m, p, body, field] of cases) {
      const r = await req(m, `${P}${p}`, U.sa, 'super_admin', body);
      expect(r.status, p).toBe(400);
      expect(await r.json(), p).toEqual({ error: 'bad_request', code: 'bad_request', field });
    }
    expect(H.state.wrc).toHaveLength(0);
  });

  it('DB hata eşlemesi: 42501 rol → 403 + Türkçe mesaj + ret kaydı; P0001 bad_date 422; 23P01 → 409 booking_conflict (ret kaydı yok)', async () => {
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_role', routine: 'exec_stmt_raise', message: 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.' };
    const r = await req('POST', `${P}/conflict/override`, U.captain, 'captain', { ...checkBody, reason: 'müşteri istedi' });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden', message: 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.' });
    expect(H.state.denied.at(-1)?.slice(2, 5)).toEqual(['fn', 'fn:fin/conflict/override', 'crm_guard_fin_role']);
    expect(logs).toContain('[fin] conflict/override reject code=forbidden status=403');
    H.state.finThrow = { code: 'P0001', message: 'bad_date' };
    const d = await req('POST', `${P}/conflict/override`, U.sa, 'super_admin', { ...checkBody, reason: 'müşteri istedi' });
    expect([d.status, ((await d.json()) as any).code]).toEqual([422, 'bad_date']);
    const n = H.state.denied.length;
    H.state.finThrow = { code: '23P01', constraint_name: 'crm_guard_fin_conflict', routine: 'exec_stmt_raise', message: 'Çakışma: bu teknede…', detail: '{"buffer_min":15}' };
    const c = await req('POST', `${P}/conflict/check`, U.sa, 'super_admin', checkBody);
    expect(c.status).toBe(409);
    expect(await c.json()).toEqual({ error: 'conflict', code: 'booking_conflict', message: 'Çakışma: bu teknede…', detail: { buffer_min: 15 } });
    expect(H.state.denied.length).toBe(n);
    expect(logs.join('\n')).not.toMatch(/x@test\.invalid/);
  });
});

describe('acente onayı RPC (PARCA-F3 §5.4)', () => {
  const rpc = (fn: string, body: Record<string, unknown>) => req('POST', `/rest/v1/rpc/${fn}`, U.partner, 'partner', body);
  const traceOf = () => H.state.wrc.at(-1)!.trace;

  it('approve_agency_request + geçerli p_request_id → RPC\'den ÖNCE set_config(cy.fin_conflict_request, küçük harf id)', async () => {
    const r = await rpc('approve_agency_request', { p_request_id: R.toUpperCase(), p_total_price: 700, p_channel_id: null, p_user_id: U.partner });
    expect(r.status).toBe(200);
    const t = traceOf();
    const iSet = t.findIndex((x) => String(x.text ?? '').includes("set_config('cy.fin_conflict_request'"));
    const iRpc = t.findIndex((x) => String(x.unsafe ?? '').includes('public."approve_agency_request"'));
    expect(iSet).toBeGreaterThanOrEqual(0);
    expect(iRpc).toBeGreaterThan(iSet);
    expect(t[iSet]!.values).toEqual([R]);
  });

  it('geçersiz id ya da başka RPC → GUC yok', async () => {
    await rpc('approve_agency_request', { p_request_id: 'nope', p_total_price: 700, p_channel_id: null, p_user_id: U.partner });
    expect(JSON.stringify(traceOf())).not.toContain('cy.fin_conflict_request');
    await rpc('approve_booking', { p_id: R });
    expect(JSON.stringify(traceOf())).not.toContain('cy.fin_conflict_request');
  });
});

describe('Google içe aktarma (PARCA-F3 §5.5): FIN_CONFLICT + OWNER_LAYER açıkken INSERT ile aynı işlemde cy.sync_import', () => {
  const row = { boat_id: B, date: '2026-12-14', start_time: '10:00', duration_hours: 2, guest_name: 'FX', google_event_id: 'ev1',
    google_calendar_id: 'cal1', contact: null, product_id: null, channel_id: null, package_id: null, our_share: 0, total_price: 0,
    adult: 1, child: 0, infant: 0, notes: null };
  const importTrace = async () => {
    H.state.wrc.length = 0;
    const r = await req('POST', '/functions/v1/google-calendar-import', U.sa, 'super_admin', { imports: [row] });
    expect(r.status).toBe(200);
    const w = H.state.wrc.find((x) => x.trace.some((t) => /INSERT INTO bookings/.test(String(t.text ?? ''))));
    return w?.trace.map((t) => String(t.text ?? t.unsafe ?? '')) ?? [];
  };

  it('açık: set_config(cy.sync_import) INSERT\'ten önce, aynı işlemde', async () => {
    H.state.users[U.sa] = { role: 'super_admin', active: true };
    const t = await importTrace();
    const iSet = t.findIndex((x) => x.includes("set_config('cy.sync_import', '1', true)"));
    const iIns = t.findIndex((x) => /INSERT INTO bookings/.test(x));
    expect(iSet).toBeGreaterThanOrEqual(0);
    expect(iIns).toBeGreaterThan(iSet);
  });

  it('FIN_CONFLICT kapalıyken (ya da OWNER kapalıyken) ek sorgu yok', async () => {
    delete process.env.FIN_CONFLICT;
    try {
      const t = await importTrace();
      expect(t.some((x) => /INSERT INTO bookings/.test(x))).toBe(true);
      expect(t.some((x) => x.includes('cy.sync_import'))).toBe(false);
    } finally { process.env.FIN_CONFLICT = 'on'; }
    process.env.OWNER_LAYER = 'off';
    try {
      H.state.globalSql.length = 0;
      await req('POST', '/functions/v1/google-calendar-import', U.sa, 'super_admin', { imports: [row] });
      const g = H.state.globalSql.map((q) => String(q.text));
      expect(g.some((x) => /INSERT INTO bookings/.test(x))).toBe(true);
      expect(g.some((x) => x.includes('cy.sync_import'))).toBe(false);
    } finally { process.env.OWNER_LAYER = 'on'; }
  });
});
