/**
 * SPEC-2FA §2.2, §10 T-OFF-05 — /auth/v1 + admin-set-password/admin-unlock-login "off" golden.
 *
 * Bu dosya ve snapshot'ı 2FA kodundan ÖNCE, HEAD c02264d üzerinde üretildi. AUTH_2FA* tanımsızken
 * (api-vayo ve bugünkü Constantine) password/refresh grant, admin-set-password, admin-unlock-login
 * ve logout davranışı bit düzeyinde kilitlenir. 2FA commit'lerinden sonra bu dosya ve snapshot
 * DEĞİŞMEDEN geçmeli; `vitest -u` yapılmaz.
 *
 * Kilitlenen: status, gövde (JWT'ler payload anahtarları + sabit claim'lerle normalize, zaman
 * damgaları etiketli), Retry-After, global `sql` çağrı metinleri + parametreleri ve sırası
 * (argon2 hash'i etiketli), login-guard gözlenebilir durumu (senaryo sonu `unlockAccount`),
 * logger dışındaki console satırları. Gerçek DB yok; `sql` sahte, argon2 gerçek.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT, decodeJwt } from 'jose';

const H = vi.hoisted(() => {
  type Rec = Record<string, unknown>;
  const state = {
    fetch: null as null | ((req: Request) => Promise<Response>),
    calls: [] as Rec[],
    hash: '' as string,
  };
  const CREATED = new Date('2026-01-02T03:04:05.000Z');
  // id → kullanıcı (e-posta küçük harf)
  const USERS: Record<string, { id: string; email: string; role: string; active: boolean; hash: 'real' | null; full_name: string | null }> = {
    'sa@test.invalid': { id: '00000000-0000-0000-0000-0000000000a1', email: 'sa@test.invalid', role: 'super_admin', active: true, hash: 'real', full_name: 'Test SA' },
    'crew@test.invalid': { id: '00000000-0000-0000-0000-0000000000c1', email: 'crew@test.invalid', role: 'crew', active: true, hash: 'real', full_name: null },
    'pasif@test.invalid': { id: '00000000-0000-0000-0000-0000000000d1', email: 'pasif@test.invalid', role: 'captain', active: false, hash: 'real', full_name: 'Test Pasif' },
    'nohash@test.invalid': { id: '00000000-0000-0000-0000-0000000000e1', email: 'nohash@test.invalid', role: 'crew', active: true, hash: null, full_name: null },
  };
  const byId = (id: unknown) => Object.values(USERS).find((u) => u.id === id);
  const norm = (v: unknown): unknown => (typeof v === 'string' && v.startsWith('$argon2') ? '<argon2>' : v instanceof Date ? v.toISOString() : v);
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.calls.push({ text, values: values.map(norm) });
    if (/lower\(u\.email\)/.test(text)) {
      const u = USERS[String(values[0]).toLowerCase()];
      return Promise.resolve(u ? [{ id: u.id, email: u.email, password_hash: u.hash ? state.hash : null, role: u.role, active: u.active }] : []);
    }
    if (/FROM auth\.users u\s+LEFT JOIN public\.profiles/.test(text)) {
      const u = byId(values[0]);
      return Promise.resolve(u ? [{ id: u.id, email: u.email, created_at: CREATED, role: u.role, active: u.active, full_name: u.full_name }] : []);
    }
    if (/FROM profiles WHERE id/.test(text)) { const u = byId(values[0]); return Promise.resolve(u ? [{ role: u.role }] : []); }
    if (/SELECT id, email FROM auth\.users/.test(text)) { const u = byId(values[0]); return Promise.resolve(u ? [{ id: u.id, email: u.email }] : []); }
    return Promise.resolve([]);
  };
  sql.unsafe = (text: string, params?: unknown[]) => { state.calls.push({ unsafe: text, params }); return Promise.resolve([]); };
  sql.json = (v: unknown) => ({ __json: v });
  sql.begin = async () => { throw new Error('auth golden: begin beklenmiyor'); };
  sql.end = async () => {};
  return { state, sql, USERS };
});

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.state.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../db.js', async (o) => ({ ...(await o<object>()), sql: H.sql }));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

// api-vayo ve bugünkü Constantine: bu anahtarların hiçbiri tanımlı değil.
const OFF_KEYS = [
  'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RPC_ALLOWLIST',
  'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS', 'CORS_ORIGINS',
  'DOCS_STORE', 'AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'SUPABASE_JWT_SECRET',
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of OFF_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }

const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
await import('../server.js');
const appFetch = H.state.fetch!;
const auth = await import('../auth.js');
const guard = await import('../login-guard.js');
const PASSWORD = 'Dogru-Sifre-1';
H.state.hash = await auth.hashPassword(PASSWORD);

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of OFF_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const NOW_MS = Date.UTC(2026, 11, 1, 9, 0, 0);
const sa = H.USERS['sa@test.invalid']!;
const crew = H.USERS['crew@test.invalid']!;
const pasif = H.USERS['pasif@test.invalid']!;
const asUser = (u: typeof sa) => ({ id: u.id, email: u.email, role: u.role, active: u.active });
async function accessFor(u: typeof sa): Promise<string> {
  return new SignJWT({ sub: u.id, email: u.email, role: u.role, aud: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
}

let logs: string[] = [];
const ANSI = /\x1b\[[0-9;]*m/g;
beforeEach(() => {
  H.state.calls.length = 0;
  guard._resetLoginGuard();
  logs = [];
  const cap = (lvl: string) => (...a: unknown[]) => {
    const line = a.map((x) => (x instanceof Error ? `Error(${x.message})` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ').replace(ANSI, '');
    if (/^\s*(<--|-->)\s/.test(line)) return;
    logs.push(`${lvl}: ${line}`);
  };
  vi.spyOn(console, 'log').mockImplementation(cap('log'));
  vi.spyOn(console, 'warn').mockImplementation(cap('warn'));
  vi.spyOn(console, 'error').mockImplementation(cap('error'));
  vi.spyOn(console, 'info').mockImplementation(cap('info'));
  vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});
afterEach(() => { vi.restoreAllMocks(); });

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** JWT → {anahtarlar, sabit claim'ler}; şimdiki-zaman ISO'ları → <now>; sayısal expires_at → <num>. */
function normalize(v: unknown, key = ''): unknown {
  if (typeof v === 'string' && /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v)) {
    const p = decodeJwt(v) as Record<string, unknown>;
    const keys = Object.keys(p).sort();
    const fixed = Object.fromEntries(keys.filter((k) => k !== 'iat' && k !== 'exp').map((k) => [k, p[k]]));
    return { jwt: keys, claims: fixed, ttl: typeof p.exp === 'number' && typeof p.iat === 'number' ? p.exp - p.iat : null };
  }
  if (typeof v === 'string' && ISO.test(v) && v !== '2026-01-02T03:04:05.000Z') return '<now>';
  if (key === 'expires_at' && typeof v === 'number') return v - Math.floor(NOW_MS / 1000);
  if (Array.isArray(v)) return v.map((x) => normalize(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x, k)]));
  return v;
}

interface Req { method?: string; path: string; body?: unknown; token?: string | null; headers?: Record<string, string> }
async function call(r: Req) {
  const headers: Record<string, string> = { 'x-real-ip': '192.0.2.7', ...(r.headers ?? {}) };
  if (r.token) headers.Authorization = `Bearer ${r.token}`;
  let body: string | undefined;
  if (r.body !== undefined) { body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body); headers['Content-Type'] ??= 'application/json'; }
  const before = H.state.calls.length;
  const res = await appFetch(new Request(`http://api.test${r.path}`, { method: r.method ?? 'POST', headers, body }));
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = normalize(JSON.parse(text)); } catch { /* ham */ }
  return {
    request: `${r.method ?? 'POST'} ${r.path}`,
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    contentType: res.headers.get('content-type'),
    cacheControl: res.headers.get('cache-control'),
    body: parsed,
    sql: H.state.calls.slice(before),
  };
}

async function scenario(steps: Req[], guardEmail?: string) {
  const out: unknown[] = [];
  for (const s of steps) out.push(await call(s));
  const guardAfter = guardEmail ? guard.unlockAccount(guardEmail) : null;
  return { steps: out, guardLockedAtEnd: guardAfter, logs: [...logs] };
}

const pw = (email: unknown, password: unknown): Req => ({ path: '/auth/v1/token?grant_type=password', body: { email, password } });
const rt = (refresh_token: unknown): Req => ({ path: '/auth/v1/token?grant_type=refresh_token', body: { refresh_token } });

describe('auth off golden: password grant', () => {
  it('başarı (SA)', async () => expect(await scenario([pw('SA@test.invalid', PASSWORD)], sa.email)).toMatchSnapshot());
  it('başarı (full_name yok)', async () => expect(await scenario([pw('crew@test.invalid', PASSWORD)], crew.email)).toMatchSnapshot());
  it('yanlış şifre', async () => expect(await scenario([pw('crew@test.invalid', 'yanlis')], crew.email)).toMatchSnapshot());
  it('olmayan hesap', async () => expect(await scenario([pw('yok@test.invalid', PASSWORD)], 'yok@test.invalid')).toMatchSnapshot());
  it('hash yok (sahte hash ile doğrulama)', async () => expect(await scenario([pw('nohash@test.invalid', PASSWORD)], 'nohash@test.invalid')).toMatchSnapshot());
  it('geçersiz girdi (ASCII dışı, boş, eksik, tip)', async () => expect(await scenario([
    pw('çrew@test.invalid', PASSWORD), pw('', PASSWORD), pw('crew@test.invalid', 5),
    { path: '/auth/v1/token?grant_type=password', body: { email: 'crew@test.invalid' } },
    { path: '/auth/v1/token?grant_type=password', body: '{bozuk' },
  ])).toMatchSnapshot());
  it('5 yanlış → kilit 429 (doğru şifre de), Retry-After', async () => expect(await scenario([
    pw('crew@test.invalid', 'y1'), pw('crew@test.invalid', 'y2'), pw('crew@test.invalid', 'y3'), pw('crew@test.invalid', 'y4'),
    pw('crew@test.invalid', 'y5'), pw('crew@test.invalid', PASSWORD),
  ], crew.email)).toMatchSnapshot());
  it('4 yanlış + doğru → sayaç sıfır, sonra 4 yanlış kilitlemez', async () => expect(await scenario([
    pw('crew@test.invalid', 'y1'), pw('crew@test.invalid', 'y2'), pw('crew@test.invalid', 'y3'), pw('crew@test.invalid', 'y4'),
    pw('crew@test.invalid', PASSWORD),
    pw('crew@test.invalid', 'y1'), pw('crew@test.invalid', 'y2'), pw('crew@test.invalid', 'y3'), pw('crew@test.invalid', 'y4'),
  ], crew.email)).toMatchSnapshot());
  it('pasif 403 (doğru şifre); pasif yanlış şifre 400', async () => expect(await scenario([
    pw('pasif@test.invalid', PASSWORD), pw('pasif@test.invalid', 'yanlis'),
  ], pasif.email)).toMatchSnapshot());
});

describe('auth off golden: refresh grant', () => {
  it('başarı + payload anahtarları', async () => {
    const t = await auth.issueRefreshToken(asUser(sa));
    expect(await scenario([rt(t)])).toMatchSnapshot();
  });
  it('bozuk / eksik / erişim token\'ı refresh olarak', async () => {
    const acc = await accessFor(crew);
    const noTyp = await new SignJWT({ sub: crew.id }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
    const noSub = await new SignJWT({ typ: 'refresh' }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
    const otherKey = await new SignJWT({ sub: crew.id, typ: 'refresh' }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode('baska-bir-anahtar-0123456789abcdef0123'));
    expect(await scenario([rt('bozuk.token.x'), rt(undefined), rt(acc), rt(noTyp), rt(noSub), rt(otherKey)])).toMatchSnapshot();
  });
  it('pasif 403, hesap yok 400', async () => {
    const tp = await auth.issueRefreshToken(asUser(pasif));
    const tn = await auth.issueRefreshToken({ id: '00000000-0000-0000-0000-0000000000f9', email: 'gone@test.invalid', role: 'crew', active: true });
    expect(await scenario([rt(tp), rt(tn)])).toMatchSnapshot();
  });
  it('desteklenmeyen grant ve grant_type=mfa', async () => expect(await scenario([
    { path: '/auth/v1/token?grant_type=mfa', body: { mfa_token: 'x', code: '123456' } },
    { path: '/auth/v1/token?grant_type=nope', body: {} },
    { path: '/auth/v1/token', body: {} },
  ])).toMatchSnapshot());
});

describe('auth off golden: admin uçları + logout + yeni yollar yok', () => {
  it('admin-set-password başarı + 400\'ler + 404 + kilit açılır', async () => {
    const t = await accessFor(sa);
    const steps: Req[] = [
      pw('crew@test.invalid', 'y1'), pw('crew@test.invalid', 'y2'), pw('crew@test.invalid', 'y3'), pw('crew@test.invalid', 'y4'), pw('crew@test.invalid', 'y5'),
      { path: '/functions/v1/admin-set-password', token: t, body: { user_id: crew.id, new_password: 'Yeni-Sifre-2', caller_password: 'x', caller_code: '123456' } },
      pw('crew@test.invalid', 'y6'),
      { path: '/functions/v1/admin-set-password', token: t, body: { new_password: 'Yeni-Sifre-2' } },
      { path: '/functions/v1/admin-set-password', token: t, body: { user_id: crew.id, new_password: '12345' } },
      { path: '/functions/v1/admin-set-password', token: t, body: { user_id: crew.id } },
      { path: '/functions/v1/admin-set-password', token: t, body: '{bozuk' },
      { path: '/functions/v1/admin-set-password', token: t, body: { user_id: '00000000-0000-0000-0000-0000000000f9', new_password: 'Yeni-Sifre-2' } },
      { path: '/functions/v1/admin-set-password', token: t, body: { user_id: sa.id, new_password: 'Yeni-Sifre-2' } },
    ];
    expect(await scenario(steps, crew.email)).toMatchSnapshot();
  });
  it('admin-unlock-login başarı (kilitli ve kilitsiz)', async () => {
    const t = await accessFor(sa);
    expect(await scenario([
      pw('crew@test.invalid', 'y1'), pw('crew@test.invalid', 'y2'), pw('crew@test.invalid', 'y3'), pw('crew@test.invalid', 'y4'), pw('crew@test.invalid', 'y5'),
      { path: '/functions/v1/admin-unlock-login', token: t, body: { user_id: crew.id } },
      { path: '/functions/v1/admin-unlock-login', token: t, body: { user_id: crew.id } },
      pw('crew@test.invalid', PASSWORD),
      { path: '/functions/v1/admin-unlock-login', token: await accessFor(crew), body: { user_id: crew.id } },
    ], crew.email)).toMatchSnapshot();
  });
  it('logout 204; /auth/v1/mfa/* ve /auth/v1/admin/mfa-* 404; signup/recover/PUT user 404', async () => {
    const t = await accessFor(sa);
    expect(await scenario([
      { path: '/auth/v1/logout', token: t },
      { path: '/auth/v1/logout' },
      { method: 'GET', path: '/auth/v1/mfa/status' },
      { method: 'GET', path: '/auth/v1/mfa/status', token: t },
      { path: '/auth/v1/mfa/enroll/start', token: t, body: { password: PASSWORD } },
      { path: '/auth/v1/mfa/enroll/confirm', token: t, body: { code: '123456' } },
      { path: '/auth/v1/mfa/disable', token: t, body: { password: PASSWORD, code: '123456' } },
      { path: '/auth/v1/mfa/recovery-codes', token: t, body: { password: PASSWORD, code: '123456' } },
      { path: '/auth/v1/admin/mfa-reset', token: t, body: { user_id: crew.id } },
      { method: 'GET', path: '/auth/v1/admin/mfa-users', token: t },
      { path: '/auth/v1/signup', body: { email: 'x@test.invalid', password: 'abcdefgh' } },
      { path: '/auth/v1/recover', body: { email: 'x@test.invalid' } },
      { method: 'PUT', path: '/auth/v1/user', token: t, body: { password: 'abcdefgh' } },
      { method: 'GET', path: '/auth/v1/user', token: t },
    ])).toMatchSnapshot();
  });
});
