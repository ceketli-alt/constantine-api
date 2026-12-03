/**
 * SPEC-P7 §6 / §6.1 / §11 — /functions/v1 kapısı (fn-authz.ts).
 *
 * Gerçek Hono app üzerinde: authn yerine test başlığından auth, ardından fnAuthz, ardından
 * server.ts'teki /functions/v1 rotalarının KAYNAKTAN çıkarılmış listesiyle (server.ts import
 * edilmez: serve() + cron yan etkileri) aynı yöntem/yol kayıtları. Kimlik (rls-identity) ve
 * global sql (db) sahte; sahte sql, push sorgusunu PG gibi yanıtlar (uuid ayrıştırma dahil).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { HonoRequest } from 'hono/request';

// ── Sahte durum ──
const H = vi.hoisted(() => {
  type Asg = { boat_id: string; role: string };
  type Id = {
    userId: string; profileRole: string | null; active: boolean; known: boolean; isSA: boolean;
    roleSetP: ReadonlySet<string>; roleSetB: ReadonlySet<string>; assignments: ReadonlyArray<Asg>; sva: boolean; at: number;
  };
  const state = {
    /** getIdentity(userId) → kimlik (yoksa "diğer"). */
    ids: new Map<string, Id>(),
    /** opts.fresh=true ile dönecek kimlik (yoksa ids). */
    freshIds: new Map<string, Id>(),
    /** Bu kullanıcılar için getIdentity fırlatır. */
    failIds: new Set<string>(),
    /** Sahte DB: bookings + agency_requests. */
    bookings: [] as Array<{ id: string; boat_id: string | null; status: string; approval_status: string | null; requested_by: string | null }>,
    agencyRequests: [] as Array<{ boat_id: string; status: string; converted_booking_id: string | null; reviewed_by: string | null }>,
    /** Global sql çağrıları. */
    sqlCalls: [] as Array<{ text: string; values: unknown[] }>,
    /** Push sorgusu bu hatayla düşer. */
    sqlError: null as null | { code: string },
  };
  const KNOWN = new Set(['super_admin', 'partner', 'accountant', 'captain', 'crew']);
  function ident(userId: string, role: string | null, o: { active?: boolean | null; asg?: Asg[]; sva?: boolean } = {}): Id {
    const active = o.active === undefined ? true : o.active === true;
    const known = active && role !== null && KNOWN.has(role);
    const asg = o.asg ?? [];
    return {
      userId, profileRole: role, active, known, isSA: known && role === 'super_admin',
      roleSetP: new Set(known && role ? [role] : []),
      roleSetB: new Set(known && role ? [role, ...asg.map((a) => a.role)] : []),
      assignments: asg, sva: o.sva === true, at: Date.now(),
    };
  }
  /** PG uuid_in benzeri (test içi bağımsız uygulama): büyük harf, {…}, tiresiz kabul. */
  function pgUuid(v: unknown): string {
    if (typeof v !== 'string') throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
    let s = v;
    if (s.startsWith('{') && s.endsWith('}')) s = s.slice(1, -1);
    if (!/^[0-9a-f]{4}(-?[0-9a-f]{4}){7}$/i.test(s)) throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
    const h = s.replace(/-/g, '').toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return { state, ident, pgUuid };
});

vi.mock('../rls-identity.js', () => {
  class IdentityUnavailableError extends Error { code = 'XX000'; }
  return {
    IdentityUnavailableError,
    getIdentity: vi.fn(async (userId: string, opts: { fresh?: boolean } = {}) => {
      if (H.state.failIds.has(userId)) throw new IdentityUnavailableError('kimlik okunamadı');
      if (opts.fresh && H.state.freshIds.has(userId)) return H.state.freshIds.get(userId);
      return H.state.ids.get(userId) ?? H.ident(userId, null);
    }),
    identityErrorOutcome: (mode: string, jwtRole: string | undefined) =>
      mode !== 'enforce' ? 'skip' : jwtRole === 'super_admin' ? 'allow_sa' : 'unavailable',
    reportIdentityError: vi.fn(() => true),
    ROLE_UNAVAILABLE_BODY: Object.freeze({ code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' }),
  };
});

vi.mock('../db.js', () => {
  const sql = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    H.state.sqlCalls.push({ text, values });
    if (/FROM bookings b WHERE b\.id = \$\?::uuid/.test(text)) {
      if (H.state.sqlError) throw Object.assign(new Error('boom'), H.state.sqlError);
      const [uid, bookingId] = values;
      const id = H.pgUuid(bookingId);              // ham değer PG'ye gider
      const b = H.state.bookings.find((x) => x.id === id);
      if (!b) return [];
      const via = H.state.agencyRequests.some((ar) => ar.converted_booking_id === b.id && ar.boat_id === b.boat_id
        && ar.status === 'converted' && ar.reviewed_by === H.pgUuid(uid));
      return [{ boat_id: b.boat_id, status: b.status, approval_status: b.approval_status, requested_by: b.requested_by, via_agency: via }];
    }
    throw new Error('beklenmeyen sorgu: ' + text);
  });
  return { sql };
});

import {
  fnAuthz, decideFn, resolveFnRule, fnKeyFromPath, FN_RULES, CONSTANTINE_BOAT_ID, parseFnCheckMode,
  reportFnGate, resetFnGateState, fnGateBypassesJwt, normalizeUuid, getFnGateStats, settlementGateInput, type FnRule,
} from '../fn-authz.js';
import { getIdentity, reportIdentityError } from '../rls-identity.js';

const { ident } = H;

// ── Sabitler ──
const BOAT_A = '11111111-1111-4111-8111-111111111111';
const BOAT_B = '22222222-2222-4222-8222-222222222222';
const BK_A_ACTIVE = 'aaaaaaaa-0000-4000-8000-00000000000a';
const BK_A_CANCEL = 'aaaaaaaa-0000-4000-8000-00000000000c';
const BK_B_ACTIVE = 'bbbbbbbb-0000-4000-8000-00000000000a';
const BK_B_PENDING_OWN = 'bbbbbbbb-0000-4000-8000-0000000000e1';
const BK_B_PENDING_OWN_REJ = 'bbbbbbbb-0000-4000-8000-0000000000e2';
const BK_B_AGENCY = 'bbbbbbbb-0000-4000-8000-0000000000a9';

const U = {
  sa: '00000000-0000-4000-8000-0000000000a1',
  partner: '00000000-0000-4000-8000-0000000000b1',    // BOAT_A partner
  accountant: '00000000-0000-4000-8000-0000000000b2', // BOAT_A accountant
  captain: '00000000-0000-4000-8000-0000000000c1',    // BOAT_A captain, BOAT_B'de bekleyen talebi var
  crew: '00000000-0000-4000-8000-0000000000c2',       // BOAT_A crew
  inactive: '00000000-0000-4000-8000-0000000000d1',   // pasif partner
  member: '00000000-0000-4000-8000-0000000000d2',
  settle: '00000000-0000-4000-8000-0000000000e1',     // sva + CONSTANTINE ataması
  settleNoBoat: '00000000-0000-4000-8000-0000000000e2',
  agencyPartner: '00000000-0000-4000-8000-0000000000f1', // BOAT_A partner; BOAT_B acente talebini onaylamış
};

function seed(): void {
  const s = H.state;
  s.ids.clear(); s.freshIds.clear(); s.failIds.clear(); s.sqlCalls.length = 0; s.sqlError = null;
  s.ids.set(U.sa, ident(U.sa, 'super_admin'));
  s.ids.set(U.partner, ident(U.partner, 'partner', { asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
  s.ids.set(U.accountant, ident(U.accountant, 'accountant', { asg: [{ boat_id: BOAT_A, role: 'accountant' }] }));
  s.ids.set(U.captain, ident(U.captain, 'captain', { asg: [{ boat_id: BOAT_A, role: 'captain' }] }));
  s.ids.set(U.crew, ident(U.crew, 'crew', { asg: [{ boat_id: BOAT_A, role: 'crew' }] }));
  s.ids.set(U.inactive, ident(U.inactive, 'partner', { active: false, asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
  s.ids.set(U.member, ident(U.member, 'member', { asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
  s.ids.set(U.settle, ident(U.settle, 'partner', { sva: true, asg: [{ boat_id: CONSTANTINE_BOAT_ID, role: 'partner' }] }));
  s.ids.set(U.settleNoBoat, ident(U.settleNoBoat, 'partner', { sva: true, asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
  s.ids.set(U.agencyPartner, ident(U.agencyPartner, 'partner', { asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
  s.bookings = [
    { id: BK_A_ACTIVE, boat_id: BOAT_A, status: 'confirmed', approval_status: 'approved', requested_by: null },
    { id: BK_A_CANCEL, boat_id: BOAT_A, status: 'cancelled', approval_status: 'approved', requested_by: null },
    { id: BK_B_ACTIVE, boat_id: BOAT_B, status: 'confirmed', approval_status: 'approved', requested_by: null },
    { id: BK_B_PENDING_OWN, boat_id: BOAT_B, status: 'confirmed', approval_status: 'pending', requested_by: U.captain },
    { id: BK_B_PENDING_OWN_REJ, boat_id: BOAT_B, status: 'confirmed', approval_status: 'rejected', requested_by: U.captain },
    { id: BK_B_AGENCY, boat_id: BOAT_B, status: 'confirmed', approval_status: 'approved', requested_by: null },
  ];
  s.agencyRequests = [
    { boat_id: BOAT_B, status: 'converted', converted_booking_id: BK_B_AGENCY, reviewed_by: U.agencyPartner },
  ];
}

// ── server.ts'teki /functions/v1 rotaları (kaynaktan; import edilmez) ──
const SERVER_SRC = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const ROUTES: Array<{ method: string; path: string }> = [...SERVER_SRC.matchAll(
  /app\.(get|post|put|patch|delete|all)\(\s*'(\/functions\/v1\/[^']*)'/g,
)].map((m) => ({ method: m[1]!, path: m[2]! }));
const CATCH_ALL = new Set(['/functions/v1/:fn', '/functions/v1/:fn/*']);
const NAMED_ROUTES = ROUTES.filter((r) => !CATCH_ALL.has(r.path));

const ENV_KEYS = ['RLS_FN_CHECKS', 'RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION'] as const;
let savedEnv: Record<string, string | undefined> = {};
let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

function setEnv(e: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, e);
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  setEnv({});
  seed();
  resetFnGateState();
  vi.mocked(getIdentity).mockClear();
  vi.mocked(reportIdentityError).mockClear();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  vi.restoreAllMocks();
});

/** [rls-shadow] satırları (JSON). */
function shadowLines(): any[] {
  return logSpy.mock.calls
    .map((a: unknown[]) => String(a[0]))
    .filter((s: string) => s.startsWith('[rls-shadow] '))
    .map((s: string) => JSON.parse(s.slice('[rls-shadow] '.length)));
}

// ── Test app'i ──
type Seen = { route: string; gateOk: boolean | undefined; json?: unknown; text?: string; form?: Record<string, unknown> };
function buildApp() {
  const seen: any[] = []; // Seen
  const app = new Hono();
  app.use('*', async (c, next) => {
    const a = c.req.header('x-test-auth');
    if (a) c.set('auth', JSON.parse(a));
    await next();
  });
  app.use('/functions/v1/*', fnAuthz);
  for (const r of ROUTES) {
    const route = `${r.method.toUpperCase()} ${r.path}`;
    (app as any)[r.method](r.path, async (c: any) => {
      const s: Seen = { route, gateOk: c.get('fnGateOk') };
      if (CATCH_ALL.has(r.path)) { seen.push(s); return c.json({ error: 'function_not_found' }, 404); }
      if (r.path.endsWith('google-calendar-push') || r.path.endsWith('google-calendar-import')) {
        // İşleyiciyle aynı: c.req.json() content-type'a bakmaz.
        s.json = await c.req.json().catch(() => ({}));
        s.text = await c.req.text();
      } else if (r.path.endsWith('boat-onboarding') && r.method === 'post') {
        s.form = await c.req.parseBody();
      }
      seen.push(s);
      return c.json({ ok: true });
    });
  }
  return { app, seen };
}

function authFor(userId: string | null, jwtRole?: string): Record<string, string> {
  if (userId === null) return {};
  const role = jwtRole ?? H.state.ids.get(userId)?.profileRole ?? 'authenticated';
  return { 'x-test-auth': JSON.stringify({ userId, email: '', role, raw: 'jwt' }) };
}

async function call(
  app: Hono, method: string, path: string, o: { user?: string | null; jwtRole?: string; body?: unknown; ct?: string | null; raw?: string | FormData } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...authFor(o.user === undefined ? null : o.user, o.jwtRole) };
  let body: string | FormData | undefined;
  const noBody = method === 'GET' || method === 'HEAD';
  if (noBody) body = undefined;
  else if (o.raw !== undefined) body = o.raw;
  else if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    if (o.ct !== null) headers['content-type'] = o.ct ?? 'application/json';
  }
  const req = new Request(`http://localhost${path}`, { method, headers, body });
  if (o.ct === null && body !== undefined) req.headers.delete('content-type');
  return app.fetch(req);
}

// ─────────────────────────────────────────────────────────────────────────────

describe('bayrak', () => {
  it('tanımsız / boş / bilinmeyen → off', () => {
    expect(parseFnCheckMode(undefined)).toBe('off');
    expect(parseFnCheckMode('')).toBe('off');
    expect(parseFnCheckMode('ENFORCE')).toBe('enforce');
    expect(parseFnCheckMode(' shadow ')).toBe('shadow');
    expect(parseFnCheckMode('yes')).toBe('off');
  });
});

describe('off: ek kod yolu yok (Vayo)', () => {
  it('kimlik okunmaz, sql çağrılmaz, gövde gate tarafından okunmaz, log yok; işleyici aynı gövdeyi alır', async () => {
    const textSpy = vi.spyOn(HonoRequest.prototype, 'text');
    const jsonSpy = vi.spyOn(HonoRequest.prototype, 'json');
    const { app, seen } = buildApp();
    const body = { booking_id: BK_B_ACTIVE, action: 'upsert' };
    for (const u of [U.crew, U.inactive, U.member, U.partner]) {
      const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: u, body });
      expect(r.status).toBe(200);
      const r2 = await call(app, 'POST', '/functions/v1/admin-set-password', { user: u, body: {} });
      expect(r2.status).toBe(200);
    }
    expect(getIdentity).not.toHaveBeenCalled();
    expect(H.state.sqlCalls).toHaveLength(0);
    // İşleyici push'ta json() + text() çağırıyor; middleware hiçbirini çağırmamalı.
    expect(jsonSpy).toHaveBeenCalledTimes(4);
    expect(textSpy).toHaveBeenCalledTimes(4);
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(seen.filter((s) => s.route.includes('push')).every((s) => s.gateOk === undefined)).toBe(true);
  });

  it('RLS_FN_CHECKS=off açıkça verilse de aynı; RLS_MODE=enforce tek başına fn kapısını açmaz', async () => {
    setEnv({ RLS_FN_CHECKS: 'off', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' });
    const { app } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/admin-set-password', { user: U.crew, body: {} });
    expect(r.status).toBe(200);
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe('rota ↔ kural eşleşmesi', () => {
  it('server.ts kaynağından rota listesi çıkarıldı (boş değil, catch-all var)', () => {
    expect(NAMED_ROUTES.length).toBeGreaterThan(40);
    expect(ROUTES.some((r) => r.path === '/functions/v1/:fn')).toBe(true);
  });

  it('kayıtlı her /functions/v1/<ad> rotasının kural tablosunda açık bir kuralı var', () => {
    const missing = NAMED_ROUTES.map((r) => fnKeyFromPath(r.path)).filter((k) => k === null || !FN_RULES.has(k));
    expect(missing).toEqual([]);
  });

  it('kural tablosundaki her ad için server.ts\'te gerçekten bir rota var', () => {
    const keys = new Set(NAMED_ROUTES.map((r) => fnKeyFromPath(r.path)));
    const orphan = [...FN_RULES.keys()].filter((k) => !keys.has(k));
    expect(orphan).toEqual([]);
  });

  it('kural dağılımı şartnamedeki tabloyla aynı', () => {
    const by = (rule: string) => [...FN_RULES].filter(([, r]) => r === rule).map(([k]) => k).sort();
    expect(by('open')).toEqual(['', 'agency-panel', 'boat-onboarding', 'email-inbound', 'email-webhook', 'unsubscribe', 'wp-webhook']);
    expect(by('sales')).toEqual(['agency-forward-notify', 'email-send', 'enroll-leads', 'generate-icebreaker', 'iys-check',
      'mail-events', 'mail-health', 'mail-metrics', 'reply-classify', 'reply-draft', 'wp-send']);
    expect(by('admin')).toEqual(['admin-set-password', 'admin-unlock-login', 'constantine-sync-provision', 'constantine-sync-run',
      'cron-daily-digest', 'cron-overdue', 'cron-recompute-scores', 'cron-recurring', 'cron-tick-warmup', 'cron-weekly-digest',
      'daily-digest', 'email-test', 'google-calendar-backfill', 'partner-calendar-sync']);
    expect(by('activeKnown')).toEqual(['google-calendar-pull']);
    expect(by('oauth')).toEqual(['gmail-oauth-callback', 'google-oauth-callback']);
    expect(by('push')).toEqual(['google-calendar-push']);
    expect(by('import')).toEqual(['google-calendar-import']);
    expect(by('settlement')).toEqual(['settlement-snapshot', 'settlement-transfer']);
  });

  it('settlement-transfer DELETE → settlementDel; POST → settlement', () => {
    const q = () => null;
    expect(resolveFnRule('/functions/v1/settlement-transfer/abc', 'DELETE', q).rule).toBe('settlementDel');
    expect(resolveFnRule('/functions/v1/settlement-transfer', 'POST', q).rule).toBe('settlement');
    expect(resolveFnRule('/functions/v1/settlement-snapshot', 'POST', q).rule).toBe('settlement');
  });

  it('prototip adları ve bilinmeyen adlar open (istisna yok)', async () => {
    for (const k of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'nope']) {
      expect(resolveFnRule(`/functions/v1/${k}`, 'POST', () => null).rule).toBe('open');
    }
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/__proto__', { user: U.crew, body: {} });
    expect(r.status).toBe(404);
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe('kodlanmış yollar (anahtar c.req.path\'ten)', () => {
  it('kapısız app\'te %2D yolu router\'da admin-set-password işleyicisine gidiyor (saldırı yüzeyi gerçek)', async () => {
    const app = new Hono();
    const hit: string[] = [];
    app.post('/functions/v1/admin-set-password', (c) => { hit.push('admin'); return c.json({}); });
    app.all('/functions/v1/:fn', (c) => { hit.push('catch'); return c.json({}, 404); });
    await app.fetch(new Request('http://localhost/functions/v1/admin%2Dset-password', { method: 'POST' }));
    expect(hit).toEqual(['admin']);
  });

  it.each([
    '/functions/v1/admin%2Dset-password',
    '/functions/v1/admin%2dset-password',
    '/functions/v1/admin%2dset%2Dpassword',
    '/functions/v1/%61dmin-set-password',
    '/functions/v1/admin-set-p%61ssword',
  ])('%s → admin kuralı; enforce\'ta crew 403, işleyici çalışmaz', async (path) => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', path, { user: U.crew, body: {} });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    expect(seen).toEqual([]);
    const r2 = await call(app, 'POST', path, { user: U.sa, body: {} });
    expect(r2.status).toBe(200);
    expect(seen.map((s) => s.route)).toEqual(['POST /functions/v1/admin-set-password']);
  });

  it('hiçbir yol varyantında, pasif kullanıcı için open olmayan bir işleyici çalışmaz (enforce)', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings,agency_requests' });
    const { app, seen } = buildApp();
    const enc = (s: string) => s.replace(/-/g, '%2D');
    const encLower = (s: string) => s.replace(/-/g, '%2d');
    const encFirst = (s: string) => s.replace(/^(.)/, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
    for (const r of NAMED_ROUTES) {
      const key = fnKeyFromPath(r.path)!;
      if (FN_RULES.get(key) === 'open' || FN_RULES.get(key) === 'oauth') continue;
      const tail = r.path.slice('/functions/v1/'.length).replace(':id', 'x1');
      const variants = [tail, enc(tail), encLower(tail), encFirst(tail), `${tail}/`, `${tail}?a=1`, `${tail}%3Fa=1`];
      const method = r.method === 'all' ? 'POST' : r.method.toUpperCase();
      for (const v of variants) {
        seen.length = 0;
        await call(app, method, `/functions/v1/${v}`, { user: U.inactive, body: { booking_id: BK_A_ACTIVE, action: 'upsert', imports: [] } });
        const ran = seen.filter((s) => !s.route.includes(':fn'));
        expect(ran, `${method} ${v}`).toEqual([]);
      }
    }
  });
});

describe('gövde: Hono önbelleği ve content-type bağımsızlığı', () => {
  it('middleware text() okuduktan sonra işleyicinin json() ve text() çağrıları aynı değeri alır', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app, seen } = buildApp();
    const body = { booking_id: BK_A_ACTIVE, action: 'upsert', extra: 'ş' };
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.partner, body });
    expect(r.status).toBe(200);
    expect(seen[0].json).toEqual(body);
    expect(seen[0].text).toBe(JSON.stringify(body));
    expect(seen[0].gateOk).toBe(true);
  });

  it.each([['text/plain'], [null]])('content-type=%s olan JSON gövdeli push ve import değerlendirilir', async (ct) => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
    const { app, seen } = buildApp();
    // crew, BOAT_B'de atamasız → push red (bookings enforce → W5 aktif)
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert' }, ct });
    expect(r.status).toBe(403);
    const r2 = await call(app, 'POST', '/functions/v1/google-calendar-import', { user: U.crew, body: { imports: [{ boat_id: BOAT_A }] }, ct });
    expect(r2.status).toBe(403); // crew rolü partner/accountant değil
    const r3 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_A_ACTIVE, action: 'upsert' }, ct });
    expect(r3.status).toBe(200);
    expect(seen[0].json).toEqual({ booking_id: BK_A_ACTIVE, action: 'upsert' });
    expect(H.state.sqlCalls.length).toBe(2);
  });

  it('ayrıştırılamayan gövde → karar yok, next() (işleyici bugünkü gibi davranır)', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, raw: '{bozuk' });
    expect(r.status).toBe(200);
    expect(seen[0].json).toEqual({});
    expect(H.state.sqlCalls).toHaveLength(0);
    // Not: dize olmayan booking_id artık burada değil (P7-SEC-1: karar verilir, aşağıda).
    for (const b of [null, 5, 'x', [], { action: 'upsert' }, { booking_id: BK_B_ACTIVE }, { booking_id: '', action: 'delete' }, { booking_id: 0, action: 'delete' }]) {
      const r2 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: b });
      expect(r2.status).toBe(200);
    }
    for (const b of [{}, { imports: 'x' }, { imports: { boat_id: BOAT_B } }]) {
      const r3 = await call(app, 'POST', '/functions/v1/google-calendar-import', { user: U.crew, body: b });
      expect(r3.status).toBe(200);
    }
    expect(H.state.sqlCalls).toHaveLength(0);
  });

  it('multipart (boat-onboarding, open) rotasında gövde okunmaz; işleyici parseBody yapabilir', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const textSpy = vi.spyOn(HonoRequest.prototype, 'text');
    const { app, seen } = buildApp();
    const fd = new FormData();
    fd.append('f', 'v');
    const r = await app.fetch(new Request('http://localhost/functions/v1/boat-onboarding', { method: 'POST', body: fd, headers: authFor(U.crew) }));
    expect(r.status).toBe(200);
    expect(seen[0].form).toEqual({ f: 'v' });
    expect(textSpy).not.toHaveBeenCalled();
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe('P7-SEC-1: dize olmayan booking_id kapıyı atlatamaz', () => {
  // postgres.js 3.4.9 tipsiz parametreyi '' + x ile yazar: ["<uuid>"] ve [["<uuid>"]] işleyicinin
  // WHERE b.id = ${body.booking_id}'inde düz uuid olur. Kapı bu biçimi satır okumadan reddeder.
  const BAD: unknown[] = [[BK_B_ACTIVE], [[BK_B_ACTIVE]], [BK_A_ACTIVE], 123, { id: BK_B_ACTIVE }, true];

  it('postgres.js serileştirmesi (modelin dayanağı): tek elemanlı dizi düz uuid metnine dönüşür', () => {
    expect('' + [BK_B_ACTIVE]).toBe(BK_B_ACTIVE);
    expect('' + [[BK_B_ACTIVE]]).toBe(BK_B_ACTIVE);
  });

  it.each(BAD.map((b) => [JSON.stringify(b), b]))('enforce (W3 bayrakları): booking_id=%s → 403, satır okunmaz, log yazılır', async (_n, bad) => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments' });
    const { app, seen } = buildApp();
    for (const action of ['delete', 'update', 'upsert']) {
      const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.captain, body: { booking_id: bad, action } });
      expect(r.status, action).toBe(403);
      expect(await r.json()).toEqual({ error: 'forbidden', code: 'forbidden_fn' });
    }
    expect(seen).toHaveLength(0);
    expect(H.state.sqlCalls).toHaveLength(0);
    const l = shadowLines();
    expect(l.length).toBeGreaterThan(0);
    expect(l[0]).toMatchObject({ method: 'FN', table: 'fn:google-calendar-push', error: { constraint: 'crm_gate_fn_push_bad_id' }, would_status: 403 });
    expect(JSON.stringify(l)).not.toContain(BK_B_ACTIVE);
  });

  it('shadow: log + işleyiciye geçer (yanıt off ile aynı); SA her kipte geçer', async () => {
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.captain, body: { booking_id: [BK_B_ACTIVE], action: 'delete' } });
    expect(r.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(shadowLines()[0]).toMatchObject({ error: { constraint: 'crm_gate_fn_push_bad_id' } });
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce' });
    const r2 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.sa, body: { booking_id: [BK_B_ACTIVE], action: 'delete' } });
    expect(r2.status).toBe(200);
  });

  it('decideFn: badBookingId dalga bağsız red', () => {
    expect(decideFn('push', H.state.ids.get(U.partner)!, { action: 'delete', badBookingId: true }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_bad_id' });
  });
});

describe('F1: yabancı teknenin AKTİF rezervasyonunda delete W3\'te de 403 (push_delete_active dalga bağsız)', () => {
  it('W3 bayrakları: yabancı aktif → 403; yabancı iptal → yalnız log (push_boat dalga bağlı); kendi aktif → 403', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments' });
    const { app, seen } = buildApp();
    const foreignActive = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'delete' } });
    expect(foreignActive.status).toBe(403);
    const own = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_A_ACTIVE, action: 'delete' } });
    expect(own.status).toBe(403);
    expect(seen).toHaveLength(0);
    // Yabancı teknenin İPTAL rezervasyonu: okunamıyor → push_boat, W5'e kadar yalnız log
    H.state.bookings.push({ id: 'bbbbbbbb-0000-4000-8000-00000000000c', boat_id: BOAT_B, status: 'cancelled', approval_status: 'approved', requested_by: null });
    const foreignCancelled = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: 'bbbbbbbb-0000-4000-8000-00000000000c', action: 'delete' } });
    expect(foreignCancelled.status).toBe(200);
    const cs = shadowLines().map((l) => l.error.constraint);
    expect(cs).toContain('crm_gate_fn_push_delete_active');
    expect(cs).toContain('crm_gate_fn_push_boat');
  });

  it('decideFn: yabancı aktif delete → push_delete_active (waveBound yok)', () => {
    const cap = H.state.ids.get(U.captain)!;
    const d = decideFn('push', cap, { action: 'delete', booking: { boat_id: BOAT_B, status: 'confirmed', approval_status: 'approved', requested_by: null, via_agency: false } });
    expect(d).toEqual({ allow: false, constraint: 'crm_gate_fn_push_delete_active' });
    // kendi bekleyen (aktif) talebi de aynı
    const d2 = decideFn('push', cap, { action: 'delete', booking: { boat_id: BOAT_B, status: 'confirmed', approval_status: 'pending', requested_by: U.captain, via_agency: false } });
    expect(d2).toEqual({ allow: false, constraint: 'crm_gate_fn_push_delete_active' });
  });
});

describe('push: booking_id ham olarak $1::uuid', () => {
  it.each([
    ['büyük harf', BK_B_ACTIVE.toUpperCase()],
    ['{…}', `{${BK_B_ACTIVE}}`],
    ['tiresiz', BK_B_ACTIVE.replace(/-/g, '')],
  ])('%s booking_id kapıda aynı satırı bulur', async (_n, id) => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
    const { app } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: id, action: 'upsert' } });
    expect(r.status).toBe(403); // satır bulundu (BOAT_B) → red; bulunmasaydı next() → 200
    const q = H.state.sqlCalls.at(-1)!;
    expect(q.values[1]).toBe(id); // regex/normalleştirme yok
    expect(q.text).toMatch(/WHERE b\.id = \$\?::uuid/);
  });

  it('22P02 (uuid değil) ve satır yok → next()', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: 'nope', action: 'upsert' } });
    expect(r.status).toBe(200);
    const r2 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: '99999999-9999-4999-8999-999999999999', action: 'upsert' } });
    expect(r2.status).toBe(200);
    expect(seen.every((s) => s.gateOk === undefined)).toBe(true);
    expect(shadowLines()).toEqual([]);
  });

  it('sorgu hatası: shadow log + next(); enforce 503 role_unavailable', async () => {
    H.state.sqlError = { code: '57014' };
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert' } });
    expect(r.status).toBe(200);
    expect(shadowLines()[0]).toMatchObject({ table: 'fn:google-calendar-push', error: { code: '57014', kind: 'gate', constraint: 'crm_gate_fn_eval_error' }, would_status: 503 });
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const r2 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert' } });
    expect(r2.status).toBe(503);
    expect(await r2.json()).toEqual({ code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' });
    expect(getFnGateStats().eval_errors).toBe(2);
  });

  it("action: 'DELETE' (büyük harf) upsert sayılır", async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    // BOAT_A partner'ı, aktif rezervasyon: 'delete' → push_delete_active (hemen enforce); 'DELETE' → upsert → geçer
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.partner, body: { booking_id: BK_A_ACTIVE, action: 'DELETE' } });
    expect(r.status).toBe(200);
    const r2 = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.partner, body: { booking_id: BK_A_ACTIVE, action: 'delete' } });
    expect(r2.status).toBe(403);
    expect(shadowLines()[0]).toMatchObject({ query: 'action=delete', error: { constraint: 'crm_gate_fn_push_delete_active' } });
  });

  it('push sorgusunun SQL\'i via_agency için converted + tekne eşitliği + reviewed_by şartlarını taşır', async () => {
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app } = buildApp();
    await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert' } });
    const q = H.state.sqlCalls[0]!;
    expect(q.text).toContain("ar.status = 'converted'");
    expect(q.text).toContain('ar.boat_id = b.boat_id');
    expect(q.text).toContain('ar.converted_booking_id = b.id');
    expect(q.text).toMatch(/ar\.reviewed_by = \$\?::uuid/);
    expect(q.values[0]).toBe(U.crew);
  });
});

describe('push: dalga bağı ve via_agency', () => {
  const pushAs = (app: Hono, user: string, booking_id: string, action = 'upsert') =>
    call(app, 'POST', '/functions/v1/google-calendar-push', { user, body: { booking_id, action } });

  it('bookings enforce listesinde değilse push_boat / pending_upsert / import_boat enforce\'ta da yalnız loglanır', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments' });
    const { app, seen } = buildApp();
    expect((await pushAs(app, U.crew, BK_B_ACTIVE)).status).toBe(200);
    expect((await pushAs(app, U.captain, BK_B_PENDING_OWN)).status).toBe(200);
    const imp = await call(app, 'POST', '/functions/v1/google-calendar-import', { user: U.partner, body: { imports: [{ boat_id: BOAT_B }] } });
    expect(imp.status).toBe(200);
    expect(seen).toHaveLength(3);
    const lines = shadowLines();
    expect(lines.map((l) => l.error.constraint)).toEqual(['crm_gate_fn_push_boat', 'crm_gate_fn_push_pending_upsert', 'crm_gate_fn_import_boat']);
    expect(lines.every((l) => l.would_status === 403)).toBe(true);
    // RLS_MODE=shadow iken de aynı (bookings listede olsa bile)
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'shadow', RLS_ENFORCE_TABLES: 'bookings' });
    expect((await pushAs(app, U.crew, BK_B_ACTIVE)).status).toBe(200);
  });

  it('bookings enforce iken (W5) aynı istekler 403', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings,boat_assignments' });
    const { app, seen } = buildApp();
    expect((await pushAs(app, U.crew, BK_B_ACTIVE)).status).toBe(403);
    expect((await pushAs(app, U.captain, BK_B_PENDING_OWN)).status).toBe(403);
    const imp = await call(app, 'POST', '/functions/v1/google-calendar-import', { user: U.partner, body: { imports: [{ boat_id: BOAT_B }] } });
    expect(imp.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('push_delete_active dalgaya bağlı değil: W3\'te hemen 403', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments' });
    const { app } = buildApp();
    expect((await pushAs(app, U.captain, BK_A_ACTIVE, 'delete')).status).toBe(403);
    expect((await pushAs(app, U.captain, BK_A_CANCEL, 'delete')).status).toBe(200);
  });

  it('via_agency: agency_requests enforce değilken enforce\'ta da yalnız log (via_agency_unverified)', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
    const { app, seen } = buildApp();
    const r = await pushAs(app, U.agencyPartner, BK_B_AGENCY);
    expect(r.status).toBe(200);
    expect(seen[0].gateOk).toBeUndefined();
    expect(shadowLines()[0]).toMatchObject({ error: { constraint: 'crm_gate_fn_push_boat' }, would_status: 403, via_agency_unverified: true });
  });

  it('via_agency: agency_requests enforce iken dal kabul edilir', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings,agency_requests' });
    const { app, seen } = buildApp();
    const r = await pushAs(app, U.agencyPartner, BK_B_AGENCY);
    expect(r.status).toBe(200);
    expect(seen[0].gateOk).toBe(true);
    expect(shadowLines()).toEqual([]);
  });

  it.each([
    ['status ≠ converted', { status: 'approved' }],
    ['tekne uyuşmazlığı', { boat_id: BOAT_A }],
    ['başkası onaylamış', { reviewed_by: U.partner }],
  ])('via_agency dalı kapalı: %s', async (_n, patch) => {
    Object.assign(H.state.agencyRequests[0]!, patch);
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings,agency_requests' });
    const { app } = buildApp();
    expect((await pushAs(app, U.agencyPartner, BK_B_AGENCY)).status).toBe(403);
    expect(shadowLines()[0].via_agency_unverified).toBeUndefined();
  });
});

describe('OAuth init', () => {
  const pathFor = (q: string) => `/functions/v1/google-oauth-callback?${q}`;
  it('init=1 ve onboarding_token yok/boş → activeKnown; dolu token ya da callback → open', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app, seen } = buildApp();
    expect((await call(app, 'GET', pathFor('init=1&boat_id=x'), { user: U.inactive })).status).toBe(403);
    expect((await call(app, 'GET', pathFor('init=1&boat_id=x&onboarding_token='), { user: U.inactive })).status).toBe(403);
    expect((await call(app, 'GET', pathFor('init=1&onboarding_token=abc'), { user: U.inactive })).status).toBe(200);
    expect((await call(app, 'GET', pathFor('code=c&state=s'), { user: U.inactive })).status).toBe(200);
    expect((await call(app, 'GET', '/functions/v1/gmail-oauth-callback?init=1', { user: U.inactive })).status).toBe(403);
    expect((await call(app, 'GET', pathFor('init=1'), { user: U.crew })).status).toBe(200);
    expect(seen.length).toBe(3);
    expect(resolveFnRule('/functions/v1/google-oauth-callback', 'GET', (n) => (n === 'init' ? '1' : '')).rule).toBe('activeKnown');
    expect(resolveFnRule('/functions/v1/google-oauth-callback', 'GET', (n) => (n === 'init' ? '1' : 't')).rule).toBe('open');
    expect(resolveFnRule('/functions/v1/google-oauth-callback', 'GET', (n) => (n === 'init' ? 'true' : null)).rule).toBe('open');
  });
});

describe('akış', () => {
  it('auth yok / service_role / OPTIONS / open → kimlik okunmaz', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    expect((await call(app, 'POST', '/functions/v1/admin-set-password', { user: null, body: {} })).status).toBe(200);
    expect((await call(app, 'POST', '/functions/v1/admin-set-password', { user: U.crew, jwtRole: 'service_role', body: {} })).status).toBe(200);
    expect((await call(app, 'OPTIONS', '/functions/v1/admin-set-password', { user: U.crew })).status).not.toBe(403);
    expect((await call(app, 'POST', '/functions/v1/email-webhook', { user: U.crew, body: {} })).status).toBe(200);
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it('DB\'de SA olan (JWT bayat) her kuralda geçer ve fnGateOk=true', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/admin-set-password', { user: U.sa, jwtRole: 'partner', body: {} });
    expect(r.status).toBe(200);
    expect(seen[0].gateOk).toBe(true);
    const r2 = await call(app, 'DELETE', '/functions/v1/settlement-transfer/x1', { user: U.sa, jwtRole: 'crew' });
    expect(r2.status).toBe(200);
    expect(H.state.sqlCalls).toHaveLength(0);
  });

  it('shadow: red loglanır, istek sürer, fnGateOk yok; yanıt off ile aynı', async () => {
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/cron-overdue', { user: U.crew, body: {} });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(seen[0].gateOk).toBeUndefined();
    const l = shadowLines()[0];
    expect(l).toMatchObject({
      user: U.crew, role: 'crew', method: 'FN', table: 'fn:cron-overdue', query: 'rule=admin',
      real_rows: null, rls_rows: null, error: { code: '42501', kind: 'gate', constraint: 'crm_gate_fn_role' }, would_status: 403,
    });
    expect(l.jwt_role).toBeUndefined();
    expect(Object.keys(l)).toEqual(['ts', 'user', 'role', 'method', 'table', 'query', 'real_rows', 'rls_rows', 'error', 'would_status']);
  });

  it('enforce: red öncesi kimlik taze okunur; taze kimlik izin veriyorsa geçer', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    H.state.freshIds.set(U.crew, ident(U.crew, 'partner', { asg: [{ boat_id: BOAT_A, role: 'partner' }] }));
    const { app, seen } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/email-send', { user: U.crew, body: {} });
    expect(r.status).toBe(200);
    expect(seen[0].gateOk).toBe(true);
    const calls = vi.mocked(getIdentity).mock.calls;
    expect(calls.map((c) => c[1]?.fresh === true)).toEqual([false, true]);
    expect(shadowLines()).toEqual([]);
  });

  it('enforce: taze kimlik de reddediyorsa 403; shadow\'da taze okuma yok', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    expect((await call(app, 'POST', '/functions/v1/email-send', { user: U.crew, body: {} })).status).toBe(403);
    expect(vi.mocked(getIdentity).mock.calls.some((c) => c[1]?.fresh === true)).toBe(true);
    vi.mocked(getIdentity).mockClear();
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    await call(app, 'POST', '/functions/v1/email-send', { user: U.captain, body: {} });
    expect(vi.mocked(getIdentity).mock.calls.some((c) => c[1]?.fresh === true)).toBe(false);
  });

  it('dalga nedeniyle yalnız loglanan redde taze okuma yapılmaz', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce', RLS_MODE: 'enforce' });
    const { app } = buildApp();
    await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert' } });
    expect(vi.mocked(getIdentity).mock.calls.some((c) => c[1]?.fresh === true)).toBe(false);
  });

  it('kimlik okunamadı: shadow geçer (+[rls-gate-error]); enforce JWT SA geçer, diğerleri 503', async () => {
    H.state.failIds.add(U.crew);
    H.state.failIds.add(U.sa);
    const { app, seen } = buildApp();
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    expect((await call(app, 'POST', '/functions/v1/cron-overdue', { user: U.crew, body: {} })).status).toBe(200);
    expect(reportIdentityError).toHaveBeenCalledWith('fn', expect.anything());
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const r = await call(app, 'POST', '/functions/v1/cron-overdue', { user: U.crew, body: {} });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' });
    expect((await call(app, 'POST', '/functions/v1/cron-overdue', { user: U.sa, body: {} })).status).toBe(200);
    expect(seen.map((s) => s.gateOk)).toEqual([undefined, undefined]);
  });

  it('pasif kullanıcıda push/import gövdesi okunmaz, sorgu atılmaz (crm_gate_fn_inactive)', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const textSpy = vi.spyOn(HonoRequest.prototype, 'text');
    const { app } = buildApp();
    const r = await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.inactive, body: { booking_id: BK_A_ACTIVE, action: 'upsert' } });
    expect(r.status).toBe(403);
    expect(textSpy).not.toHaveBeenCalled();
    expect(H.state.sqlCalls).toHaveLength(0);
    expect(shadowLines()[0].error.constraint).toBe('crm_gate_fn_inactive');
  });

  it('push/import POST dışı yöntemde gövde okunmaz, kimlik okunmaz', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    const r = await call(app, 'GET', '/functions/v1/google-calendar-push', { user: U.crew });
    expect(r.status).toBe(404);
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe('settlement', () => {
  it('bayrak, CONSTANTINE ataması ve DELETE (yalnız SA)', async () => {
    setEnv({ RLS_FN_CHECKS: 'enforce' });
    const { app } = buildApp();
    expect((await call(app, 'POST', '/functions/v1/settlement-snapshot', { user: U.settle, body: {} })).status).toBe(200);
    expect((await call(app, 'POST', '/functions/v1/settlement-transfer', { user: U.settle, body: {} })).status).toBe(200);
    expect((await call(app, 'DELETE', '/functions/v1/settlement-transfer/x1', { user: U.settle })).status).toBe(403);
    expect((await call(app, 'POST', '/functions/v1/settlement-snapshot', { user: U.settleNoBoat, body: {} })).status).toBe(403);
    expect((await call(app, 'POST', '/functions/v1/settlement-snapshot', { user: U.partner, body: {} })).status).toBe(403);
    expect(shadowLines().map((l) => l.error.constraint)).toEqual([
      'crm_gate_fn_settlement_delete', 'crm_gate_fn_settlement_boat', 'crm_gate_fn_settlement_flag',
    ]);
  });

  it('CONSTANTINE sabiti settlement.ts ile aynı', () => {
    const src = readFileSync(new URL('../settlement.ts', import.meta.url), 'utf8');
    const m = src.match(/const CONSTANTINE_BOAT_ID\s*=\s*'([0-9a-f-]{36})'/);
    expect(m?.[1]).toBe(CONSTANTINE_BOAT_ID);
  });
});

describe('decideFn (saf)', () => {
  const id = (u: string) => H.state.ids.get(u)!;
  const row = (o: Partial<{ boat_id: string; status: string; approval_status: string; requested_by: string | null; via_agency: boolean }>) => ({
    boat_id: BOAT_A, status: 'confirmed', approval_status: 'approved', requested_by: null, via_agency: false, ...o,
  });

  it('rol kuralları', () => {
    const rules: FnRule[] = ['sales', 'admin', 'activeKnown', 'settlement', 'settlementDel'];
    for (const r of rules) expect(decideFn(r, id(U.sa)).allow).toBe(true);
    expect(decideFn('sales', id(U.partner)).allow).toBe(true);
    expect(decideFn('sales', id(U.accountant))).toEqual({ allow: false, constraint: 'crm_gate_fn_role' });
    expect(decideFn('admin', id(U.partner))).toEqual({ allow: false, constraint: 'crm_gate_fn_role' });
    expect(decideFn('activeKnown', id(U.crew)).allow).toBe(true);
    for (const u of [U.inactive, U.member]) {
      for (const r of rules) expect(decideFn(r, id(u))).toEqual({ allow: false, constraint: 'crm_gate_fn_inactive' });
    }
    expect(decideFn('activeKnown', ident('x', 'crew', { active: null })).constraint).toBe('crm_gate_fn_inactive');
    expect(decideFn('open', id(U.member)).allow).toBe(true);
  });

  it('push: closed rezervasyonda delete serbest, aktifte non-SA red', () => {
    const cap = id(U.captain);
    expect(decideFn('push', cap, { action: 'delete', booking: row({ status: 'cancelled' }) }).allow).toBe(true);
    expect(decideFn('push', cap, { action: 'delete', booking: row({ approval_status: 'rejected' }) }).allow).toBe(true);
    expect(decideFn('push', cap, { action: 'delete', booking: row({}) })).toEqual({ allow: false, constraint: 'crm_gate_fn_push_delete_active' });
    // Kendi bekleyen talebi iptal edildi (yabancı tekne) → ownPending ∧ closed → delete serbest
    expect(decideFn('push', cap, { action: 'delete', booking: row({ boat_id: BOAT_B, status: 'cancelled', approval_status: 'pending', requested_by: U.captain }) }).allow).toBe(true);
    // Reddedilmiş talep artık 'pending' değil → ownPending yok; yabancı tekne → okunamıyor (ret akışında push'u tekne partner'ı yapar)
    expect(decideFn('push', cap, { action: 'delete', booking: row({ boat_id: BOAT_B, approval_status: 'rejected', requested_by: U.captain }) }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true });
    // Okunamıyor (tekne yabancı, kendi talebi değil)
    expect(decideFn('push', cap, { action: 'delete', booking: row({ boat_id: BOAT_B, status: 'cancelled' }) }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true });
    expect(decideFn('push', id(U.sa), { action: 'delete', booking: row({ boat_id: BOAT_B }) }).allow).toBe(true);
  });

  it('push upsert: tstar, via_agency, ownPending', () => {
    const cap = id(U.captain);
    expect(decideFn('push', cap, { action: 'upsert', booking: row({}) }).allow).toBe(true);
    expect(decideFn('push', cap, { action: 'upsert', booking: row({ boat_id: BOAT_A.toUpperCase() }) }).allow).toBe(true);
    expect(decideFn('push', cap, { action: 'upsert', booking: row({ boat_id: BOAT_B, approval_status: 'pending', requested_by: U.captain }) }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_pending_upsert', waveBound: true });
    expect(decideFn('push', cap, { action: 'upsert', booking: row({ boat_id: BOAT_B }) }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true });
    expect(decideFn('push', cap, { action: 'upsert', booking: row({ boat_id: BOAT_B, via_agency: true }), agencyVerified: true }).allow).toBe(true);
    expect(decideFn('push', cap, { action: 'upsert', booking: row({ boat_id: BOAT_B, via_agency: true }), agencyVerified: false }))
      .toEqual({ allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true, viaAgencyUnverified: true });
    // via_agency delete'e izin vermez
    expect(decideFn('push', cap, { action: 'delete', booking: row({ boat_id: BOAT_B, via_agency: true, status: 'cancelled' }), agencyVerified: true }).allow).toBe(false);
    expect(decideFn('push', cap, {}).allow).toBe(false);
  });

  it('import: tekne rolü partner/accountant; boş boat_id atlanır', () => {
    expect(decideFn('import', id(U.partner), { importBoatIds: [BOAT_A, '', null, undefined, BOAT_A] }).allow).toBe(true);
    expect(decideFn('import', id(U.accountant), { importBoatIds: [BOAT_A.toUpperCase(), `{${BOAT_A}}`, BOAT_A.replace(/-/g, '')] }).allow).toBe(true);
    expect(decideFn('import', id(U.captain), { importBoatIds: [BOAT_A] })).toEqual({ allow: false, constraint: 'crm_gate_fn_import_boat', waveBound: true });
    expect(decideFn('import', id(U.partner), { importBoatIds: [BOAT_A, BOAT_B] }).allow).toBe(false);
    expect(decideFn('import', id(U.partner), { importBoatIds: [123] }).allow).toBe(false);   // uuid değil → eşleşmedi (kapalı)
    expect(decideFn('import', id(U.partner), { importBoatIds: [] }).allow).toBe(true);
    // profili crew, BOAT_A'da partner ataması → tekne rolü esas
    expect(decideFn('import', ident('m', 'crew', { asg: [{ boat_id: BOAT_A, role: 'partner' }] }), { importBoatIds: [BOAT_A] }).allow).toBe(true);
  });

  it('settlement birimleri', () => {
    expect(decideFn('settlement', id(U.settle)).allow).toBe(true);
    expect(decideFn('settlement', ident('s', 'crew', { sva: true, asg: [{ boat_id: CONSTANTINE_BOAT_ID, role: 'crew' }] })).allow).toBe(true);
    expect(decideFn('settlement', id(U.settleNoBoat)).constraint).toBe('crm_gate_fn_settlement_boat');
    expect(decideFn('settlement', id(U.partner)).constraint).toBe('crm_gate_fn_settlement_flag');
    expect(decideFn('settlementDel', id(U.settle)).constraint).toBe('crm_gate_fn_settlement_delete');
  });

  it('normalizeUuid PG biçimleri', () => {
    const c = '222a10f8-6d66-41ec-9162-198d26d84cde';
    expect(normalizeUuid(c.toUpperCase())).toBe(c);
    expect(normalizeUuid(`{${c}}`)).toBe(c);
    expect(normalizeUuid(c.replace(/-/g, ''))).toBe(c);
    expect(normalizeUuid('222a-10f8-6d66-41ec-9162-198d-26d8-4cde')).toBe(c);
    expect(normalizeUuid(' ' + c)).toBeNull();
    expect(normalizeUuid('{' + c)).toBeNull();
    expect(normalizeUuid(42)).toBeNull();
  });
});

describe('fnGateBypassesJwt (onlyRoles adım 5)', () => {
  it('yalnız RLS_FN_CHECKS=enforce ve fnGateOk=true iken', async () => {
    const results: boolean[] = [];
    const app = new Hono();
    app.use('*', async (c, next) => { if (c.req.header('x-ok')) c.set('fnGateOk', true); await next(); });
    app.get('/x', (c) => { results.push(fnGateBypassesJwt(c)); return c.text('ok'); });
    for (const [mode, ok] of [['enforce', true], ['enforce', false], ['shadow', true], ['', true]] as const) {
      setEnv(mode ? { RLS_FN_CHECKS: mode } : {});
      await app.fetch(new Request('http://localhost/x', { headers: ok ? { 'x-ok': '1' } : {} }));
    }
    expect(results).toEqual([true, false, false, false]);
  });
});

describe('reportFnGate: biçim, PII, dedupe', () => {
  const base = { user: U.crew, role: 'crew', fn: 'google-calendar-push', query: 'action=upsert', constraint: 'crm_gate_fn_push_boat' as const, wouldStatus: 403 };

  it('aynı anahtar 60 sn içinde bir kez; sonraki pencerede repeat taşır', () => {
    const t0 = 1_000_000;
    expect(reportFnGate(base, t0)).toBe(true);
    expect(reportFnGate(base, t0 + 1000)).toBe(false);
    expect(reportFnGate(base, t0 + 59_000)).toBe(false);
    expect(reportFnGate({ ...base, constraint: 'crm_gate_fn_push_delete_active' }, t0 + 2000)).toBe(true); // farklı anahtar
    expect(reportFnGate(base, t0 + 60_000)).toBe(true);
    const lines = shadowLines();
    expect(lines).toHaveLength(3);
    expect(lines[0].repeat).toBeUndefined();
    expect(lines[2].repeat).toBe(2);
  });

  it('jwt_role yalnız farklıysa; tanımlayıcı olmayan fn adı ?', () => {
    reportFnGate({ ...base, jwtRole: 'partner' }, 1);
    reportFnGate({ ...base, user: U.partner, jwtRole: 'crew' }, 1);
    reportFnGate({ ...base, user: U.sa, fn: 'a b"c' }, 1);
    const l = shadowLines();
    expect(l[0].jwt_role).toBe('partner');
    expect(l[1].jwt_role).toBeUndefined();
    expect(l[2].table).toBe('fn:?');
  });

  it('dedupe haritası en çok 5000 anahtar tutar (en eski düşer)', () => {
    for (let i = 0; i < 5001; i++) reportFnGate({ ...base, user: `u${i}` }, 10);
    logSpy.mockClear();
    expect(reportFnGate({ ...base, user: 'u0' }, 20)).toBe(true);     // düşmüştü → yeniden yazılır
    expect(reportFnGate({ ...base, user: 'u5000' }, 20)).toBe(false); // hâlâ pencerede
  });

  it('uçtan uca satırda gövde değeri, booking id, e-posta yok', async () => {
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app } = buildApp();
    await call(app, 'POST', '/functions/v1/google-calendar-push', { user: U.crew, body: { booking_id: BK_B_ACTIVE, action: 'upsert', guest: 'Gizli Misafir' } });
    await call(app, 'POST', '/functions/v1/google-calendar-import', { user: U.crew, body: { imports: [{ boat_id: BOAT_B, guest_name: 'Gizli' }] } });
    const raw = logSpy.mock.calls.map((a: unknown[]) => String(a[0])).join('\n');
    expect(raw).toContain('[rls-shadow]');
    expect(raw).not.toContain(BK_B_ACTIVE);
    expect(raw).not.toContain(BOAT_B);
    expect(raw).not.toContain('Gizli');
    expect(raw).not.toContain('@');
    expect(raw).not.toMatch(/çağrılamaz/);
  });
});

describe('F6 hesaplaşma kapısı istenen tekneye bakar (PARCA-F6 §4.7, T-4)', () => {
  const id = (u: string) => H.state.ids.get(u)!;
  it('decideFn settlementBoat: teknede ataması yok → settlement_boat; var → allow; girdi yok → bugünkü karar', () => {
    expect(decideFn('settlement', id(U.settle), { settlementBoat: BOAT_A })).toEqual({ allow: false, constraint: 'crm_gate_fn_settlement_boat' });
    expect(decideFn('settlement', id(U.settleNoBoat), { settlementBoat: BOAT_A })).toEqual({ allow: true });
    expect(decideFn('settlement', id(U.settle), { settlementBoat: CONSTANTINE_BOAT_ID })).toEqual({ allow: true });
    expect(decideFn('settlement', id(U.settle), {})).toEqual(decideFn('settlement', id(U.settle)));
    expect(decideFn('settlement', id(U.settleNoBoat), {})).toEqual({ allow: false, constraint: 'crm_gate_fn_settlement_boat' });
    expect(decideFn('settlement', id(U.partner), { settlementBoat: BOAT_A })).toEqual({ allow: false, constraint: 'crm_gate_fn_settlement_flag' });
    expect(decideFn('settlement', id(U.sa), { settlementBoat: BOAT_B }).allow).toBe(true);
  });
  it('settlementGateInput: yok → {}; bozuk → skip; uuid → küçük harf', () => {
    expect(settlementGateInput(null)).toEqual({});
    expect(settlementGateInput('xyz')).toBe('skip');
    expect(settlementGateInput('')).toBe('skip');
    expect(settlementGateInput(BOAT_A.toUpperCase())).toEqual({ settlementBoat: BOAT_A });
  });
  it('bayrak kapalıyken (bu dosyanın süreci) ?boat= kapı kararını değiştirmez: CONSTANTINE ataması esas', async () => {
    setEnv({ RLS_FN_CHECKS: 'shadow' });
    const { app } = buildApp();
    expect((await call(app, 'POST', `/functions/v1/settlement-snapshot?boat=${BOAT_A}`, { user: U.settleNoBoat, body: {} })).status).toBe(200);
    expect(shadowLines().map((l) => l.error.constraint)).toEqual(['crm_gate_fn_settlement_boat']);
  });
});
