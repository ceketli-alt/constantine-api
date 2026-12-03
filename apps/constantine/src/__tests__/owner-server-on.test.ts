/**
 * SPEC-OWNER Sürüm 2 §4.4, §7 — gerçek server.ts kablolaması, OWNER_LAYER=on (DB sahte).
 *   - owner rotaları /functions/v1/:fn yakalayıcılarından ÖNCE (app.routes sırası); FN_RULES owner → admin
 *   - sahip değil → 403 owner_only + ret kaydı; crm_owner boş → 403 owner_not_configured; /me biçimi
 *   - admin-set-password: pasif çağıran, SA/partner/muhasebeci/sahip hedefi, kaptan hedefi (istek bağlamlı yazma + köken)
 *   - admin-unlock-login: pasif çağıran 403; Sürüm 3 (OWN-R7): sahip / yetkili kişi hedefi yalnız sahibe
 *   - sır okuma kapısı; X-Client-Batch; REST 42501 crm_guard_owner_* ret kaydı; undo hata eşlemesi; RLS_FN_CHECKS=enforce'ta
 *     %6Fwner yolu admin kuralına düşer.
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
    users: {} as Record<string, { role: string; active: boolean; email?: string; boatPriv?: boolean }>,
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
        // Sürüm 3: ownerTargetGate (audit.is_privileged_person + uuid eşitliği); values = [çağıran, hedef, hedef]
        const c = state.users[String(values[0])], t = state.users[String(values[1])];
        const priv = !!t && (['super_admin', 'partner', 'accountant'].includes(t.role) || t.boatPriv === true);
        return Promise.resolve([{ caller_active: c?.active ?? null, target_privileged: priv, configured: !!state.owner,
          target_is_owner: state.owner ? state.owner === String(values[2]).toLowerCase() : null, is_owner: isOwner(ctx.userId) }]);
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

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.OWNER_LAYER = 'on';
process.env.RLS_FN_CHECKS = 'enforce';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const server = await import('../server.js');
const appFetch = H.state.fetch!;
const { FN_RULES, fnAuthz } = await import('../fn-authz.js');
const { resetIdentityCache } = await import('../rls-identity.js');
const { resetGateState } = await import('../rls.js');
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
  owner: '00000000-0000-4000-8000-0000000000a1',
  sa2: '00000000-0000-4000-8000-0000000000a2',
  pasifSA: '00000000-0000-4000-8000-0000000000a3',
  partner: '00000000-0000-4000-8000-0000000000b1',
  accountant: '00000000-0000-4000-8000-0000000000b2',
  captain: '00000000-0000-4000-8000-0000000000c1',
  crew: '00000000-0000-4000-8000-0000000000c2',
};

let logs: string[] = [];
beforeEach(() => {
  process.env.OWNER_LAYER = 'on';
  process.env.RLS_FN_CHECKS = 'enforce';
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.owner = U.owner; H.state.applyThrow = null; H.state.restThrow = null;
  H.state.users = {
    [U.owner]: { role: 'super_admin', active: true }, [U.sa2]: { role: 'super_admin', active: true },
    [U.pasifSA]: { role: 'super_admin', active: false }, [U.partner]: { role: 'partner', active: true },
    [U.accountant]: { role: 'accountant', active: true }, [U.captain]: { role: 'captain', active: true }, [U.crew]: { role: 'crew', active: true },
  };
  resetIdentityCache(); resetGateState(); _resetDenied();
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

describe('kablolama', () => {
  it('owner rotaları yakalayıcılardan önce ve fnAuthz\'den sonra; FN_RULES owner → admin', () => {
    const routes = server.app.routes;
    const iGate = routes.findIndex((r) => r.handler === fnAuthz);
    const iOwner = routes.findIndex((r) => r.path.startsWith('/functions/v1/owner/'));
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    expect(iGate).toBeGreaterThanOrEqual(0);
    expect(iOwner).toBeGreaterThan(iGate);
    expect(iCatch).toBeGreaterThan(iOwner);
    const ownerPaths = routes.filter((r) => r.path.startsWith('/functions/v1/owner/')).map((r) => `${r.method} ${r.path}`).sort();
    expect(ownerPaths).toEqual([
      'GET /functions/v1/owner/alerts', 'GET /functions/v1/owner/changes', 'GET /functions/v1/owner/changes/:id',
      'GET /functions/v1/owner/denied', 'GET /functions/v1/owner/me', 'GET /functions/v1/owner/tables', 'GET /functions/v1/owner/tx/:txid',
      'POST /functions/v1/owner/undo', 'POST /functions/v1/owner/undo/:batch_id/calendar', 'POST /functions/v1/owner/undo/preview',
    ]);
    expect(FN_RULES.get('owner')).toBe('admin');
  });

  it('RLS_FN_CHECKS=enforce: tayfa kapıda 403 forbidden_fn; %6Fwner aynı kurala düşer; SA geçer ve işleyici sahip kontrolü yapar', async () => {
    for (const p of ['/functions/v1/owner/me', '/functions/v1/%6Fwner/me']) {
      const r = await req('GET', p, U.crew, 'crew');
      expect(r.status, p).toBe(403);
      expect(await r.json() as any).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    }
    const r = await req('GET', '/functions/v1/owner/changes', U.sa2, 'super_admin');
    expect(r.status).toBe(403);
    expect(await r.json() as any).toMatchObject({ code: 'owner_only' });
  });
});

describe('/owner/*', () => {
  it('401 girişsiz', async () => {
    process.env.RLS_FN_CHECKS = 'off';
    expect((await req('GET', '/functions/v1/owner/me', null, 'anon')).status).toBe(401);
    expect((await req('GET', '/functions/v1/owner/changes', null, 'anon')).status).toBe(401);
  });

  it('/me: sahip, sahip dışı SA (owner_user_id görür), sahip satırı yok', async () => {
    expect(await (await req('GET', '/functions/v1/owner/me', U.owner, 'super_admin')).json())
      .toEqual({ owner_layer: 'on', configured: true, is_owner: true, owner_user_id: U.owner });
    expect(await (await req('GET', '/functions/v1/owner/me', U.sa2, 'super_admin')).json())
      .toEqual({ owner_layer: 'on', configured: true, is_owner: false, owner_user_id: U.owner });
    H.state.owner = null;
    expect(await (await req('GET', '/functions/v1/owner/me', U.owner, 'super_admin')).json())
      .toEqual({ owner_layer: 'on', configured: false, is_owner: false });
  });

  it('sahip dışı → 403 owner_only + ret kaydı (60 sn tekil); satır yok → owner_not_configured', async () => {
    const r = await req('GET', '/functions/v1/owner/changes?table=bookings', U.sa2, 'super_admin');
    expect(r.status).toBe(403);
    expect(await r.json() as any).toEqual({ error: 'forbidden', code: 'owner_only', message: 'Bu sayfa yalnız sahibe açık.' });
    await req('GET', '/functions/v1/owner/changes', U.sa2, 'super_admin');
    expect(H.state.denied).toEqual([[U.sa2, 'super_admin', 'fn', 'fn:owner/changes', 'owner_only', 1]]);
    expect(logs.some((l) => l.includes('[owner] deny code=owner_only'))).toBe(true);
    expect(logs.join('\n')).not.toContain(U.sa2);
    H.state.owner = null;
    const n = await req('GET', '/functions/v1/owner/tables', U.owner, 'super_admin');
    expect(n.status).toBe(403);
    expect(await n.json() as any).toEqual({ error: 'forbidden', code: 'owner_not_configured' });
  });

  it('changes: filtre doğrulaması (400 bad_filter, DB\'ye gitmeden) ve geçerli filtre jsonb olarak', async () => {
    const bad = await req('GET', '/functions/v1/owner/changes?table=x;drop', U.owner, 'super_admin');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'bad_request', code: 'bad_filter' });
    expect(H.state.wrc).toHaveLength(0);
    const ok = await req('GET', '/functions/v1/owner/changes?table=bookings&op=U&limit=10&kind=system', U.owner, 'super_admin');
    expect(ok.status).toBe(200);
    expect((await ok.json() as any).filter).toEqual({ table: 'bookings', op: 'U', limit: 10, kind: 'system' });
    expect(H.state.wrc.at(-1)!.ctx).toMatchObject({ userId: U.owner, role: 'super_admin' });
  });

  it('undo: hedef/jeton doğrulaması; plan kodları ve DB hataları HTTP\'ye eşlenir; log satırı kişisel veri içermez', async () => {
    expect((await req('POST', '/functions/v1/owner/undo/preview', U.owner, 'super_admin', { change_id: 1, txid: 2 })).status).toBe(400);
    expect((await req('POST', '/functions/v1/owner/undo', U.owner, 'super_admin', { change_id: 1, preview_token: 'x' })).status).toBe(400);
    const tokn = 'a'.repeat(64);
    const pv = await req('POST', '/functions/v1/owner/undo/preview', U.owner, 'super_admin', { change_id: 1 });
    expect(await pv.json()).toEqual({ plan: [], preview_token: tokn });
    const ok = await req('POST', '/functions/v1/owner/undo', U.owner, 'super_admin', { change_id: 1, preview_token: tokn, force: true });
    expect(ok.status).toBe(200);
    expect(await ok.json() as any).toEqual({ batch_id: 7, applied: [{ change_id: 1, new_change_ids: [2] }], skipped_rows: [], side_effects: {} });
    expect(logs).toContain('[owner] undo batch=7 changes=1 forced=true loss=false');
    for (const [res, status, code] of [
      [{ ok: false, code: 'state_changed', preview: { x: 1 } }, 409, 'state_changed'], [{ ok: false, code: 'conflict' }, 409, 'conflict'],
      [{ ok: false, code: 'loss_not_accepted' }, 409, 'loss_not_accepted'], [{ ok: false, code: 'already_undone' }, 409, 'already_undone'],
      [{ ok: false, code: 'not_undoable', reason: 'consent' }, 422, 'not_undoable'], [{ ok: false, code: 'too_large' }, 422, 'too_large'],
      [{ ok: false, code: 'change_not_found' }, 404, 'change_not_found'],
    ] as const) {
      H.state.applyResult = res as any;
      const r = await req('POST', '/functions/v1/owner/undo', U.owner, 'super_admin', { change_id: 1, preview_token: tokn });
      expect(r.status, code).toBe(status);
      expect((await r.json() as any).code).toBe(code);
    }
    for (const [err, status, code] of [[{ code: '23505' }, 409, 'unique_conflict'], [{ code: '55P03' }, 409, 'busy'], [{ code: '57014' }, 503, 'owner_unavailable']] as const) {
      H.state.applyThrow = err as any;
      const r = await req('POST', '/functions/v1/owner/undo', U.owner, 'super_admin', { change_id: 1, preview_token: tokn });
      expect(r.status, code).toBe(status);
      expect((await r.json() as any).code).toBe(code);
    }
    const t = H.state.wrc.at(-1)!.trace;
    expect(t.some((x) => String(x.unsafe ?? '').includes("statement_timeout = '120s'"))).toBe(true);
  });

  it('takvim: batch yok → 404 batch_not_found', async () => {
    const r = await req('POST', '/functions/v1/owner/undo/5/calendar', U.owner, 'super_admin');
    expect(r.status).toBe(404);
    expect(await r.json() as any).toEqual({ error: 'not_found', code: 'batch_not_found' });
  });
});

describe('admin-set-password / admin-unlock-login (§4.2 madde 7–8)', () => {
  beforeEach(() => { process.env.RLS_FN_CHECKS = 'off'; });
  const body = (user_id: string) => ({ user_id, new_password: 'yeni-sifre-123' });

  it('sahip dışı SA: SA / partner / muhasebeci / sahip hedefi → 403 owner_only + ret kaydı; yazma yok', async () => {
    for (const t of [U.owner, U.sa2, U.partner, U.accountant]) {
      H.state.wrc.length = 0;
      const r = await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(t));
      expect(r.status, t).toBe(403);
      expect(await r.json() as any).toEqual({ error: 'forbidden', code: 'owner_only', detail: 'Bu hesabın şifresini yalnız sahip sıfırlayabilir.' });
      expect(H.state.wrc.flatMap((w) => w.trace).some((x) => /password_hash/.test(String(x.text)))).toBe(false);
    }
    expect(H.state.denied[0]).toEqual([U.sa2, 'super_admin', 'fn', 'fn:admin-set-password', 'owner_only', 1]);
  });

  it('kaptan hedefi: yazma istek bağlamında (claim = çağıran) ve audit.origin ile', async () => {
    const r = await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(U.captain));
    expect(r.status).toBe(200);
    const w = H.state.wrc.find((x) => x.trace.some((t) => /password_hash/.test(String(t.text))))!;
    expect(w.ctx).toMatchObject({ userId: U.sa2, role: 'super_admin' });
    expect(w.trace.find((t) => /set_config\('audit\.origin', 'fn:admin-set-password'/.test(String(t.text)))).toBeTruthy();
    expect(H.state.globalSql.some((q) => /password_hash/.test(String(q.text)))).toBe(false);
    expect(H.state.globalSql.some((q) => /admin_password_reset/.test(String(q.text)))).toBe(true); // olay claim'siz
  });

  it('sahip her hedefi sıfırlayabilir; pasif SA çağıran 403; sahip satırı yoksa bugünkü davranış', async () => {
    expect((await req('POST', '/functions/v1/admin-set-password', U.owner, 'super_admin', body(U.partner))).status).toBe(200);
    const p = await req('POST', '/functions/v1/admin-set-password', U.pasifSA, 'super_admin', body(U.crew));
    expect(p.status).toBe(403);
    expect(await p.json()).toEqual({ error: 'forbidden', detail: 'Hesap pasif' });
    H.state.owner = null;
    expect((await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(U.partner))).status).toBe(200);
  });

  it('Sürüm 3 OWN-R7 kilit açma: sahip / SA / ortak / muhasebeci / tekne ortağı hedefi sahip dışı SA\'ya 403 owner_only; kaptan ve tayfa açık; pasif SA açamaz', async () => {
    H.state.users[U.crew] = { role: 'crew', active: true, boatPriv: true };
    for (const t of [U.owner, U.sa2, U.partner, U.accountant, U.crew]) {
      const r = await req('POST', '/functions/v1/admin-unlock-login', U.sa2, 'super_admin', { user_id: t });
      expect(r.status, t).toBe(403);
      expect(await r.json() as any).toEqual({ error: 'forbidden', code: 'owner_only', detail: 'Bu hesabın giriş kilidini yalnız sahip açabilir.' });
    }
    expect(H.state.denied.at(-1)).toEqual([U.sa2, 'super_admin', 'fn', 'fn:admin-unlock-login', 'owner_only', 1]);
    expect((await req('POST', '/functions/v1/admin-unlock-login', U.sa2, 'super_admin', { user_id: U.captain })).status).toBe(200);
    for (const t of [U.owner, U.sa2, U.partner]) {
      expect((await req('POST', '/functions/v1/admin-unlock-login', U.owner, 'super_admin', { user_id: t })).status, `sahip → ${t}`).toBe(200);
    }
    const r = await req('POST', '/functions/v1/admin-unlock-login', U.pasifSA, 'super_admin', { user_id: U.captain });
    expect(r.status).toBe(403);
    H.state.owner = null; // sahip satırı yok: bugünkü davranış (yalnız aktiflik)
    expect((await req('POST', '/functions/v1/admin-unlock-login', U.sa2, 'super_admin', { user_id: U.sa2 })).status).toBe(200);
  });

  it('Sürüm 3 OWN-R1/R2: tekne ortağı (profil rolü tayfa) hedefi korunur; büyük harf / süslü / tiresiz id 400 ya da kanonik id ile kapıdan geçer', async () => {
    H.state.users[U.crew] = { role: 'crew', active: true, boatPriv: true };
    const r = await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(U.crew));
    expect(r.status).toBe(403);
    for (const bad of [`{${U.owner}}`, U.owner.replace(/-/g, ''), `${U.owner} `, 'x']) {
      const b = await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(bad));
      expect(b.status, bad).toBe(400);
      expect(((await b.json()) as any).error).toBe('invalid_request');
      const u = await req('POST', '/functions/v1/admin-unlock-login', U.sa2, 'super_admin', { user_id: bad });
      expect(u.status, `unlock ${bad}`).toBe(400);
    }
    const up = await req('POST', '/functions/v1/admin-set-password', U.sa2, 'super_admin', body(U.owner.toUpperCase()));
    expect(up.status).toBe(403);
    expect(((await up.json()) as any).code).toBe('owner_only');
    // kapıya giden hedef id küçük harf (DB'den okunan kanonik id)
    const gate = H.state.wrc.flatMap((w) => w.trace).filter((x) => /AS caller_active/.test(String(x.text))).at(-1)!;
    expect((gate.values as unknown[])[1]).toBe(U.owner);
  });
});

describe('REST (§4.4, §7.3)', () => {
  beforeEach(() => { process.env.RLS_FN_CHECKS = 'off'; });

  it('sır okuma kapısı: tayfa kimlik tablosu ve sır anahtarı 403 secret_table; izinli anahtar ve SA geçer', async () => {
    for (const p of ['/rest/v1/boat_google_credentials?select=*', '/rest/v1/system_email_credentials', '/rest/v1/app_config?key=eq.onesignal_api_key', '/rest/v1/app_config']) {
      const r = await req('GET', p, U.crew, 'crew');
      expect(r.status, p).toBe(403);
      expect(await r.json() as any).toEqual({ error: 'forbidden', code: 'secret_table', message: 'Bu tablo yalnız yöneticiye açık.' });
    }
    expect((await req('GET', '/rest/v1/app_config?key=eq.sales.cron_enabled&select=value', U.partner, 'partner')).status).toBe(200);
    expect((await req('GET', '/rest/v1/boat_google_credentials', U.sa2, 'super_admin')).status).toBe(200);
    expect((await req('GET', '/rest/v1/bookings', U.crew, 'crew')).status).toBe(200);
    expect(H.state.denied.map((d) => d[4])).toContain('secret_table');
  });

  it('X-Client-Batch geçerli uuid → audit.client_batch; geçersiz yok sayılır', async () => {
    const cb = '00000000-0000-4000-8000-00000000cb01';
    await req('PATCH', '/rest/v1/tasks?id=eq.1', U.sa2, 'super_admin', { title: 'x' }, { 'X-Client-Batch': cb });
    expect(H.state.wrc.at(-1)!.ctx.clientBatch).toBe(cb);
    expect(H.state.wrc.at(-1)!.trace.some((t) => /audit\.client_batch/.test(String(t.text)) && (t.values as unknown[])[0] === cb)).toBe(true);
    await req('PATCH', '/rest/v1/tasks?id=eq.1', U.sa2, 'super_admin', { title: 'x' }, { 'X-Client-Batch': "x'; drop" });
    expect(H.state.wrc.at(-1)!.ctx.clientBatch).toBeUndefined();
    expect(H.state.wrc.at(-1)!.trace.some((t) => /audit\.client_batch/.test(String(t.text)))).toBe(false);
  });

  it('REST 42501 crm_guard_owner_* → yanıt bugünkü 400 + ret kaydı; başka kısıt kaydedilmez', async () => {
    H.state.restThrow = { code: '42501', constraint_name: 'crm_guard_owner_role', message: 'Yönetici, ortak ve muhasebeci rolünü yalnız sahip verebilir ya da alabilir.' };
    const r = await req('PATCH', '/rest/v1/profiles?id=eq.x', U.sa2, 'super_admin', { role: 'super_admin' });
    expect(r.status).toBe(400);
    expect(await r.json() as any).toEqual({ message: 'Yönetici, ortak ve muhasebeci rolünü yalnız sahip verebilir ya da alabilir.', code: 'rest_error' });
    expect(H.state.denied).toEqual([[U.sa2, 'super_admin', 'rest', 'profiles', 'crm_guard_owner_role', 1]]);
    H.state.restThrow = { code: '42501', constraint_name: 'crm_guard_profiles', message: 'x' };
    await req('PATCH', '/rest/v1/profiles?id=eq.y', U.partner, 'partner', { role: 'crew' });
    expect(H.state.denied).toHaveLength(1);
  });
});
