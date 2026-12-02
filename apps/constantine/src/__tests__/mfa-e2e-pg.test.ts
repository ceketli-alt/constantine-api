/**
 * SPEC-2FA §6, §7, §9, §10 — UÇTAN UCA, gerçek server.ts (AUTH_2FA=on) + gerçek PG (ATILABİLİR küme)
 * + gerçek anahtar dosyası (geçici dizin, 0400). VARSAYILAN: ATLANIR.
 *
 *   RLS_TEST_DATABASE_URL="$(RLS_TESTDB_DIR=/root/2fa-work/pg RLS_TESTDB_PORT=55442 src/__tests__/rls-testdb-setup.sh url)" \
 *     npx vitest run --no-file-parallelism mfa-migration-pg mfa-e2e-pg
 *
 * Sahte parça: yalnız `serve` (port açılmaz) ve `load-env` (.env okunmaz). "Restart" = vi.resetModules
 * + server.ts'in yeniden import'u (yeni MFA, yeni login-guard belleği, aynı DB). Saat: TOTP adımı için
 * Date.now'a ofset eklenir (gerçek saat akmaya devam eder; ±1 pencere sınır geçişini karşılar).
 * Kişiler `@test.invalid`, rastgele uuid; afterAll'da silinir. 0022 başta force-down + up, sonda force-down.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SignJWT, decodeJwt } from 'jose';
import { PG_ENABLED, PG_URL, psql, MIG, openPg } from './docs-pg-helpers.js';
import { base32Decode } from '../mfa/base32.js';
import { hotp, stepAt } from '../mfa/totp.js';
import { MFA_FAILED_MESSAGE, MFA_REQUIRED_MESSAGE, MFA_TOKEN_EXPIRED_MESSAGE, MFA_LOCKED_MESSAGE, PW_OR_CODE_FAILED_MESSAGE } from '../mfa/messages.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({ serve: (o: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = o.fetch; return { close: () => {} }; } }));

const forceDown = () => psql(['-c', "set mfa.force_down = 'yes'", '-f', path.join(MIG, '0022_auth_mfa.down.sql')]);
const migrateUp = () => psql(['-f', path.join(MIG, '0022_auth_mfa.sql')]);

type Role = 'super_admin' | 'crew' | 'partner' | 'captain';
interface U { id: string; email: string; pw: string; role: Role; active: boolean; tag: string }

describe.skipIf(!PG_ENABLED)('2FA uçtan uca (gerçek server.ts + gerçek PG)', () => {
  let sql: postgres.Sql;
  let keyDir = '';
  let keyA = '';          // id 1, asıl anahtar
  let keyB = '';          // id 1, AYNI id farklı anahtar (T-RDY-07)
  const lines: string[] = [];
  const secretsSeen: string[] = [];   // T-LOG-01: logda geçmemesi gerekenler
  const users: Record<string, U> = {};
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'DATABASE_URL', 'SUPABASE_JWT_SECRET', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'DOCS_STORE', 'RPC_ALLOWLIST'];

  // ── sunucu (yeniden) başlatma ──
  let cur: { fetch: (r: Request) => Promise<Response>; end: () => Promise<void>; auth: typeof import('../auth.js'); guard: typeof import('../login-guard.js') } | null = null;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  async function boot(over: Record<string, string | undefined> = {}) {
    if (cur) await cur.end();
    process.env.AUTH_2FA = 'on';
    process.env.AUTH_2FA_KEY_FILE = keyA;
    process.env.AUTH_2FA_KEY_ID = '1';
    process.env.DATABASE_URL = PG_URL;
    for (const k of ['SUPABASE_JWT_SECRET', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'DOCS_STORE', 'RPC_ALLOWLIST']) delete process.env[k];
    for (const [k, v] of Object.entries(over)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.resetModules();
    await import('../server.js');
    const db = await import('../db.js');
    cur = { fetch: H.fetch!, end: () => db.sql.end(), auth: await import('../auth.js'), guard: await import('../login-guard.js') };
    for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
    for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  }

  // ── saat ──
  const realNow = Date.now.bind(Date);
  let offset = 0;
  const next = () => { offset += 30_000; };
  const code = (secret: string, d = 0) => hotp(base32Decode(secret), stepAt(Date.now()) + d);

  // ── HTTP ──
  let ip = '198.51.100.1';
  let ipN = 1;
  interface R { s: number; b: any; text: string; h: Headers }
  async function api(method: string, p: string, o: { body?: unknown; token?: string; ip?: string; raw?: string } = {}): Promise<R> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-real-ip': o.ip ?? ip };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    const res = await cur!.fetch(new Request(`http://api.test${p}`, { method, headers, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)) }));
    const text = await res.text();
    let b: any = text;
    try { b = JSON.parse(text); } catch { /* ham */ }
    return { s: res.status, b, text, h: res.headers };
  }
  const login = (u: U, pw = u.pw) => api('POST', '/auth/v1/token?grant_type=password', { body: { email: u.email, password: pw } });
  const grant = (mfa_token: string, x: { code?: string; recovery_code?: string }) => api('POST', '/auth/v1/token?grant_type=mfa', { body: { mfa_token, ...x } });
  const refresh = (t: string) => api('POST', '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: t } });
  const tok = (u: U) => cur!.auth.issueAccessToken({ id: u.id, email: u.email, role: u.role, active: true });
  const post = async (p: string, u: U, body: unknown) => api('POST', p, { token: await tok(u), body });

  async function enroll(u: U) {
    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw });
    expect(s.s, JSON.stringify(s.b)).toBe(200);
    secretsSeen.push(s.b.secret, s.b.otpauth_uri);
    const c = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(c.s, JSON.stringify(c.b)).toBe(200);
    secretsSeen.push(...c.b.recovery_codes);
    next();
    return { secret: s.b.secret as string, codes: c.b.recovery_codes as string[], session: c.b.session };
  }
  async function fullLogin(u: U, secret: string) {
    const p = await login(u);
    expect(p.s, JSON.stringify(p.b)).toBe(401);
    secretsSeen.push(p.b.mfa_token);
    const g = await grant(p.b.mfa_token, { code: code(secret) });
    expect(g.s, JSON.stringify(g.b)).toBe(200);
    next();
    return g.b;
  }
  const reauth = (secret: string, u: U) => ({ caller_password: u.pw, caller_code: code(secret) });
  const resetCounter = (uid: string) => sql`update mfa.factors set failed_count = 0, locked_until = null, hard_locked_at = null where user_id = ${uid}::uuid`;
  const gen = async (uid: string) => Number((await sql`select gen from mfa.session_floor where user_id = ${uid}::uuid`)[0]?.gen ?? 0);
  const factor = async (uid: string): Promise<any> => (await sql`select * from mfa.factors where user_id = ${uid}::uuid`)[0];
  const linesFor = (re: RegExp) => lines.filter((l) => re.test(l));

  async function mkUser(tag: string, role: Role, active = true): Promise<U> {
    const id = randomUUID();
    const u: U = { id, email: `mfa-${tag}-${id.slice(0, 6)}@test.invalid`, pw: `Sifre-${tag}-${randomBytes(4).toString('hex')}`, role, active, tag };
    const hash = await cur!.auth.hashPassword(u.pw);
    await sql`insert into auth.users (id, email, password_hash) values (${id}::uuid, ${u.email}, ${hash})`;
    await sql`update public.profiles set role = ${role}::public.user_role, active = ${active}, full_name = ${'Test ' + tag} where id = ${id}::uuid`;
    users[tag] = u;
    return u;
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const cap = (...a: unknown[]) => { lines.push(a.map((x) => (x instanceof Error ? `Error(${x.message})` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    vi.spyOn(console, 'error').mockImplementation(cap);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    keyDir = await mkdtemp(path.join(tmpdir(), 'mfa-e2e-key-'));
    keyA = path.join(keyDir, 'a.key');
    keyB = path.join(keyDir, 'b.key');
    await writeFile(keyA, `1:${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
    await writeFile(keyB, `1:${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
    forceDown();
    sql = await openPg(4);
  });

  afterAll(async () => {
    if (cur) await cur.end();
    const ids = Object.values(users).map((u) => u.id);
    if (sql) {
      if (ids.length) {
        await sql`delete from public.profiles where id = any(${ids}::uuid[])`.catch(() => {});
        await sql`delete from auth.users where id = any(${ids}::uuid[])`.catch(() => {});
      }
      await sql.end();
    }
    forceDown();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    ip = `198.51.100.${++ipN}`;
    cur?.guard._resetLoginGuard();
  });

  // ───────────────────────────────────────────────────────────
  it('T-RDY-01: şema yokken bugünkü giriş (2FA yok, refresh\'te gen yok)', async () => {
    await boot();
    for (const [t, r] of [['sa1', 'super_admin'], ['sa2', 'super_admin'], ['crew', 'crew'], ['crew2', 'crew'], ['crew3', 'crew'], ['crew4', 'crew'],
      ['partner', 'partner'], ['captain', 'captain'], ['keyless', 'crew'], ['rc', 'crew']] as Array<[string, Role]>) await mkUser(t, r);
    await mkUser('pasif', 'crew', false);
    const r = await login(users.crew!);
    expect(r.s).toBe(200);
    expect(Object.keys(decodeJwt(r.b.refresh_token)).sort()).toEqual(['exp', 'iat', 'sub', 'typ']);
    const st = await api('GET', '/auth/v1/mfa/status', { token: await tok(users.crew!) });
    expect(st.b).toMatchObject({ feature: 'on', available: false, enabled: false });
    migrateUp();
    await boot();   // absent memo 60 sn: restart ile yeniden ölçülür
  });

  it('REST\'ten mfa tabloları okunamaz (SA token\'ı ile bile)', async () => {
    const t = await tok(users.sa1!);
    const a = await api('GET', '/rest/v1/factors?select=*', { token: t });
    expect(a.s).toBeGreaterThanOrEqual(400);
    expect(a.text).not.toMatch(/secret_ct/);
    const b = await api('GET', '/rest/v1/mfa.factors?select=*', { token: t });
    expect(b.s).toBe(400);
    const c = await api('POST', '/rest/v1/rpc/to_regclass', { token: t, body: {} });
    expect(c.text).not.toMatch(/secret_ct/);
  });

  it('status + kurulum: yanlış şifre, kayma ipucu (T-TOTP-07), onay, 10 kod, oturum', async () => {
    const u = users.crew!;
    const anon = await api('GET', '/auth/v1/mfa/status');
    expect(anon).toMatchObject({ s: 200, b: { feature: 'on' } });
    expect(anon.h.get('cache-control')).toBe('no-store');
    const st = await api('GET', '/auth/v1/mfa/status', { token: await tok(u) });
    expect(st.b).toEqual({ feature: 'on', available: true, enabled: false, enabled_at: null, recovery_codes_remaining: null, recovery_codes_created_at: null, key_ok: true, locked: 'none' });

    const bad = await post('/auth/v1/mfa/enroll/start', u, { password: 'yanlis' });
    expect(bad).toMatchObject({ s: 400, b: { error: 'invalid_grant' } });
    expect((await api('POST', '/auth/v1/mfa/enroll/start', { body: { password: u.pw } })).s).toBe(401);

    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw });
    expect(s.s).toBe(200);
    expect(s.b.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(s.b.expires_in).toBe(600);
    expect(s.b.otpauth_uri).toBe(`otpauth://totp/Constantine%20CRM:crm-${u.id.slice(0, 8)}?secret=${s.b.secret}&issuer=Constantine%20CRM&algorithm=SHA1&digits=6&period=30`);
    expect(s.b.otpauth_uri).not.toContain('@');
    secretsSeen.push(s.b.secret, s.b.otpauth_uri);
    expect(await factor(u.id)).toBeUndefined();   // bekleyen ayrı tabloda

    const skew = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret, 5) });
    expect(skew.s).toBe(400);
    expect(skew.b).toEqual({ error: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE, hint: 'clock_skew' });
    const wrong = await post('/auth/v1/mfa/enroll/confirm', u, { code: '000000' === code(s.b.secret) ? '111111' : '000000' });
    expect(wrong.b).toEqual({ error: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });

    const ok = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(ok.s).toBe(200);
    expect(ok.b.recovery_codes).toHaveLength(10);
    secretsSeen.push(...ok.b.recovery_codes);
    const rp = decodeJwt(ok.b.session.refresh_token) as any;
    expect(rp).toMatchObject({ typ: 'refresh', gen: 1, mfa: true });
    expect(typeof rp.auth_time).toBe('number');
    expect((await refresh(ok.b.session.refresh_token)).s).toBe(200);
    expect(await factor(u.id)).toMatchObject({ key_id: 1, failed_count: 0 });
    expect((await sql`select count(*)::int as n from mfa.pending_factors where user_id = ${u.id}::uuid`)[0]!.n).toBe(0);
    const st2 = await api('GET', '/auth/v1/mfa/status', { token: await tok(u) });
    expect(st2.b).toMatchObject({ enabled: true, key_ok: true, recovery_codes_remaining: 10, locked: 'none' });
    expect(st2.b.recovery_codes_created_at).toMatch(/Z$/);
    expect(linesFor(new RegExp(`^\\[mfa\\] enabled user=${u.id} reenroll=false$`))).toHaveLength(1);
    expect(linesFor(new RegExp(`^\\[mfa\\] clock_skew user=${u.id} steps=5$`))).toHaveLength(1);
    (users.crew as any).secret = s.b.secret;
    (users.crew as any).codes = ok.b.recovery_codes;
    next();
  });

  it('T-BYP-01 + T-BF-07: password grant 401 mfa_required (token yok); doğru şifre 6 kez → hiçbiri 429 değil', async () => {
    const u = users.crew!;
    for (let i = 0; i < 6; i++) {
      const r = await login(u);
      expect(r.s).toBe(401);
      expect(r.h.get('cache-control')).toBe('no-store');
      expect(Object.keys(r.b).sort()).toEqual(['error', 'error_code', 'error_description', 'methods', 'mfa_expires_in', 'mfa_token']);
      expect(r.b).toMatchObject({ error: 'mfa_required', error_code: 'mfa_required', error_description: MFA_REQUIRED_MESSAGE, mfa_expires_in: 300, methods: ['totp', 'recovery_code'] });
      expect(r.b.mfa_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(r.b.mfa_token.startsWith('eyJ')).toBe(false);
      secretsSeen.push(r.b.mfa_token);
    }
  });

  it('T-BF-04: yanlış şifrede 2FA\'lı ve 2FA\'sız hesap yanıtı aynı', async () => {
    const a = await login(users.crew!, 'yanlis');
    const b = await login(users.crew2!, 'yanlis');
    expect([a.s, a.text]).toEqual([b.s, b.text]);
  });

  it('mfa grant: başarı (refresh mfa:true, gen, auth_time) + T-TOTP-05 replay + eşzamanlı iki doğru istekten biri', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const p1 = await login(u);
    const c = code(secret);
    const g = await grant(p1.b.mfa_token, { code: c });
    expect(g.s).toBe(200);
    expect(g.h.get('cache-control')).toBe('no-store');
    expect(Object.keys(g.b).sort()).toEqual(['access_token', 'expires_at', 'expires_in', 'refresh_token', 'token_type', 'user']);
    expect(decodeJwt(g.b.refresh_token)).toMatchObject({ typ: 'refresh', gen: 1, mfa: true });
    expect(g.b.user).toMatchObject({ id: u.id, email: u.email });
    // aynı token ikinci kez
    expect((await grant(p1.b.mfa_token, { code: c })).b.error_code).toBe('mfa_token_expired');
    // replay: yeni token, aynı kod
    const p2 = await login(u);
    const rep = await grant(p2.b.mfa_token, { code: c });
    expect(rep).toMatchObject({ s: 400, b: { error_code: 'invalid_mfa' } });
    // eşzamanlı: iki ayrı token, aynı taze kod → tam bir 200
    next();
    const [q1, q2] = await Promise.all([login(u), login(u)]);
    const c2 = code(secret);
    const rs = await Promise.all([grant(q1.b.mfa_token, { code: c2 }), grant(q2.b.mfa_token, { code: c2 })]);
    expect(rs.map((r) => r.s).sort()).toEqual([200, 400]);
    await resetCounter(u.id);
    next();
  });

  it('T-TOTP-06: mfa grant\'te kullanılan kod 30 sn içinde recovery-codes\'ta ve disable\'da 400', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const p = await login(u);
    const c = code(secret);
    expect((await grant(p.b.mfa_token, { code: c })).s).toBe(200);
    const rc = await post('/auth/v1/mfa/recovery-codes', u, { password: u.pw, code: c });
    expect(rc).toMatchObject({ s: 400, b: { error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE } });
    const d = await post('/auth/v1/mfa/disable', u, { password: u.pw, code: c });
    expect(d).toMatchObject({ s: 400, b: { error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE } });
    expect(await factor(u.id)).toBeDefined();
    await resetCounter(u.id);
    next();
  });

  it('T-BF-03 + T-TOTP-07: ikinci adım hataları aynı gövde (yanlış, replay, kullanılmış kurtarma, kayma, sıfırlanmış 2FA); token yok/dolmuş ayrı', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const codes = (u as any).codes as string[];
    const bodies: string[] = [];
    const statuses: number[] = [];
    const one = async (x: { code?: string; recovery_code?: string }) => {
      const p = await login(u);
      const r = await grant(p.b.mfa_token, x);
      return r;
    };
    // kullanılmış kurtarma kodu: önce bir kez kullan
    const p0 = await login(u);
    const used = await grant(p0.b.mfa_token, { recovery_code: codes[9]!.toLowerCase() });
    expect(used.s).toBe(200);
    expect(used.b.recovery_codes_remaining).toBe(9);
    const usedCode = code(secret);
    const p1 = await login(u);
    expect((await grant(p1.b.mfa_token, { code: usedCode })).s).toBe(200);
    for (const x of [{ code: usedCode === '123456' ? '654321' : '123456' }, { code: usedCode }, { recovery_code: codes[9]! }, { code: code(secret, 5) }, { code: '12a456' }]) {
      const r = await one(x);
      statuses.push(r.s);
      bodies.push(r.text);
    }
    expect(linesFor(new RegExp(`^\\[mfa\\] clock_skew user=${u.id} steps=5$`)).length).toBeGreaterThanOrEqual(2);
    await resetCounter(u.id);
    // sıfırlanmış 2FA: challenge alındıktan sonra satır silinir
    const pz = await login(u);
    const saved = await sql`select * from mfa.factors where user_id = ${u.id}::uuid`;
    await sql`delete from mfa.factors where user_id = ${u.id}::uuid`;
    const rz = await grant(pz.b.mfa_token, { code: code(secret) });
    statuses.push(rz.s);
    bodies.push(rz.text);
    await sql`insert into mfa.factors ${sql(saved[0]!)}`;
    expect(new Set(statuses)).toEqual(new Set([400]));
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    const unk = await grant(randomBytes(32).toString('base64url'), { code: '123456' });
    expect(unk.b).toEqual({ error: 'invalid_mfa', error_code: 'mfa_token_expired', error_description: MFA_TOKEN_EXPIRED_MESSAGE });
    const fmt = await grant('x', { code: '123456', recovery_code: 'AAAA' } as any);
    expect(fmt.b).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    await resetCounter(u.id);
    next();
  });

  it('T-BF-02: mfa_token başına 5 deneme, 5 dk ömür, başarıda tek kullanım', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const p = await login(u);
    const wrong = code(secret) === '000001' ? '000002' : '000001';
    for (let i = 0; i < 4; i++) expect((await grant(p.b.mfa_token, { code: wrong })).b.error_code).toBe('invalid_mfa');
    await resetCounter(u.id);  // ikinci faktör sayacı ayrı; token sınırını ölçüyoruz
    expect((await grant(p.b.mfa_token, { code: wrong })).b.error_code).toBe('invalid_mfa');   // 5.
    expect((await grant(p.b.mfa_token, { code: code(secret) })).b.error_code).toBe('mfa_token_expired');
    await resetCounter(u.id);
    const p2 = await login(u);
    offset += 301_000;
    expect((await grant(p2.b.mfa_token, { code: code(secret) })).b.error_code).toBe('mfa_token_expired');
    await resetCounter(u.id);
    next();
  });

  it('T-BF-01: 5 yanlış → 429 15 dk; şifre yeniden + restart sıfırlamaz; 20 → mfa_locked; admin-unlock-login açmaz; SA unlock açar', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const wrong = () => (code(secret) === '000001' ? '000002' : '000001');
    const fail = async () => { const p = await login(u); expect(p.s).toBe(401); return grant(p.b.mfa_token, { code: wrong() }); };
    const mark = lines.length;
    const since = (re: RegExp) => lines.slice(mark).filter((l) => re.test(l));
    await sql`delete from public.activity_events where user_id = ${u.id}::uuid and event_type = 'mfa_lockout'`;
    for (let i = 1; i <= 5; i++) expect((await fail()).s, `deneme ${i}`).toBe(400);
    const l1 = await fail();
    expect(l1.s).toBe(429);
    expect(l1.b.error).toBe('too_many_attempts');
    expect(Number(l1.h.get('retry-after'))).toBeGreaterThan(890);
    // doğru kod da 429; şifre yeniden girildi (yeni token) — sayaç sıfırlanmadı
    const p = await login(u);
    expect((await grant(p.b.mfa_token, { code: code(secret) })).s).toBe(429);
    await boot();   // restart: createMfa yeniden, login-guard belleği boş, aynı DB
    const p2 = await login(u);
    expect(p2.s).toBe(401);
    expect((await grant(p2.b.mfa_token, { code: code(secret) })).s).toBe(429);
    expect(await factor(u.id)).toMatchObject({ failed_count: 5 });
    // 15 dk geçti (DB saati) → 6..20
    for (let round = 0; round < 3; round++) {
      await sql`update mfa.factors set locked_until = now() - interval '1 second' where user_id = ${u.id}::uuid`;
      for (let i = 0; i < 5; i++) expect((await fail()).s).toBe(400);
    }
    expect(await factor(u.id)).toMatchObject({ failed_count: 20 });
    expect((await factor(u.id)).hard_locked_at).not.toBeNull();
    await sql`update mfa.factors set locked_until = now() - interval '1 second' where user_id = ${u.id}::uuid`;
    const h = await login(u).then((x) => grant(x.b.mfa_token, { code: code(secret) }));
    expect(h).toMatchObject({ s: 429, b: { error: 'mfa_locked', error_description: MFA_LOCKED_MESSAGE } });
    expect(h.h.get('retry-after')).toBeNull();
    // admin-unlock-login sert kilidi açmaz
    expect((await post('/functions/v1/admin-unlock-login', users.sa1!, { user_id: u.id })).s).toBe(200);
    expect((await login(u).then((x) => grant(x.b.mfa_token, { code: code(secret) }))).b.error).toBe('mfa_locked');
    expect(since(new RegExp(`^\\[mfa\\] lockout user=${u.id} count=20 hard=true$`))).toHaveLength(1);
    expect(since(new RegExp(`^\\[mfa\\] lockout user=${u.id} count=5 hard=false$`))).toHaveLength(1);
    expect(since(new RegExp(`^\\[mfa\\] lockout user=${u.id} `))).toHaveLength(4);
    const ev = await sql`select metadata from public.activity_events where user_id = ${u.id}::uuid and event_type = 'mfa_lockout' order by created_at`;
    expect(ev.map((e) => e.metadata)).toEqual([{ count: 5, hard: false }, { count: 10, hard: false }, { count: 15, hard: false }, { count: 20, hard: true }]);
    // SA mfa-users: kilit görünür
    const sa1 = users.sa1!;
    const sa1e = await enroll(sa1);
    (sa1 as any).secret = sa1e.secret;
    const list = await api('GET', '/auth/v1/admin/mfa-users', { token: await tok(sa1) });
    const row = list.b.users.find((x: any) => x.user_id === u.id);
    expect(row).toMatchObject({ failed_count: 20, locked: 'hard' });
    expect(row.last_lockout_at).toMatch(/Z$/);
    // SA unlock açar (yeniden doğrulamalı)
    const un = await post('/auth/v1/admin/mfa-reset', sa1, { user_id: u.id, action: 'unlock', ...reauth(sa1e.secret, sa1) });
    expect(un.b).toEqual({ ok: true, was_locked: true });
    next();
    const fin = await login(u).then((x) => grant(x.b.mfa_token, { code: code(secret) }));
    expect(fin.s).toBe(200);
    expect(await factor(u.id)).toMatchObject({ failed_count: 0 });
    expect(linesFor(new RegExp(`^\\[mfa\\] admin_unlock by=${sa1.id} target=${u.id}$`))).toHaveLength(1);
    next();
  });

  it('admin-unlock-login yumuşak kilidi açar, failed_count kalır', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    await sql`update mfa.factors set failed_count = 5, locked_until = now() + interval '10 minutes' where user_id = ${u.id}::uuid`;
    expect((await login(u).then((x) => grant(x.b.mfa_token, { code: code(secret) }))).s).toBe(429);
    expect((await post('/functions/v1/admin-unlock-login', users.sa1!, { user_id: u.id })).s).toBe(200);
    expect(await factor(u.id)).toMatchObject({ failed_count: 5, locked_until: null });
    await resetCounter(u.id);
  });

  it('T-BF-05: 3 yanlış disable + enroll/start (409, sayaçlara dokunmaz) + 2 yanlış → 429; etkin faktör yerinde', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const wrong = () => (code(secret) === '000001' ? '000002' : '000001');
    for (let i = 0; i < 3; i++) expect((await post('/auth/v1/mfa/disable', u, { password: u.pw, code: wrong() })).s).toBe(400);
    const e = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw });
    expect(e).toMatchObject({ s: 409, b: { error: 'mfa_already_enabled' } });
    const e2 = await post('/auth/v1/mfa/enroll/start', u, { password: 'yanlis' });   // şifreye bakılmaz
    expect(e2.s).toBe(409);
    expect(await factor(u.id)).toMatchObject({ failed_count: 3 });
    for (let i = 0; i < 2; i++) expect((await post('/auth/v1/mfa/recovery-codes', u, { password: u.pw, code: wrong() })).s).toBe(400);
    const l = await post('/auth/v1/mfa/disable', u, { password: u.pw, code: code(secret) });
    expect(l.s).toBe(429);
    expect(await factor(u.id)).toBeDefined();
    expect((await sql`select count(*)::int as n from mfa.pending_factors where user_id = ${u.id}::uuid`)[0]!.n).toBe(0);
    await resetCounter(u.id);
  });

  it('T-BF-06: aynı mfa_token, eşzamanlı geçerli TOTP + geçerli kurtarma kodu → tam bir 200, diğeri mfa_token_expired', async () => {
    const u = users.crew!;
    const p = await login(u);
    const rs = await Promise.all([
      grant(p.b.mfa_token, { code: code((u as any).secret) }),
      grant(p.b.mfa_token, { recovery_code: (u as any).codes[0] }),
    ]);
    expect(rs.map((r) => r.s).sort()).toEqual([200, 400]);
    expect(rs.find((r) => r.s === 400)!.b.error_code).toBe('mfa_token_expired');
    next();
  });

  it('T-RC-01 (PG): tek kullanım; eşzamanlı kullanımda tek başarı; yenileme eskileri geçersiz kılar', async () => {
    const u = users.rc!;
    const e = await enroll(u);
    const p1 = await login(u);
    expect((await grant(p1.b.mfa_token, { recovery_code: e.codes[0]! })).s).toBe(200);
    const p2 = await login(u);
    expect((await grant(p2.b.mfa_token, { recovery_code: e.codes[0]! })).s).toBe(400);
    const [a, b] = await Promise.all([login(u), login(u)]);
    const rs = await Promise.all([grant(a.b.mfa_token, { recovery_code: e.codes[1]! }), grant(b.b.mfa_token, { recovery_code: e.codes[1]! })]);
    expect(rs.map((r) => r.s).sort()).toEqual([200, 400]);
    await resetCounter(u.id);
    const g = await post('/auth/v1/mfa/recovery-codes', u, { password: u.pw, recovery_code: e.codes[2]! });
    expect(g.s).toBe(200);
    expect(g.b.recovery_codes).toHaveLength(10);
    secretsSeen.push(...g.b.recovery_codes);
    const p3 = await login(u);
    expect((await grant(p3.b.mfa_token, { recovery_code: e.codes[3]! })).s).toBe(400);
    await resetCounter(u.id);
    const p4 = await login(u);
    const ok = await grant(p4.b.mfa_token, { recovery_code: g.b.recovery_codes[0] });
    expect(ok.b.recovery_codes_remaining).toBe(9);
    expect(linesFor(new RegExp(`^\\[mfa\\] recovery_regenerated user=${u.id}$`))).toHaveLength(1);
    expect(linesFor(new RegExp(`^\\[mfa\\] recovery_used user=${u.id} remaining=`))).toHaveLength(3);
    (u as any).secret = e.secret;
  });

  it('T-BYP-02..10 + T-SES-02/03/04: token yolları', async () => {
    const u = users.crew!;
    const secret = (u as any).secret as string;
    const s = await fullLogin(u, secret);
    const pl = decodeJwt(s.refresh_token) as any;
    const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
    const sign = (claims: Record<string, unknown>, iat: number | string = Math.floor(Date.now() / 1000)) =>
      new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(iat as number).setExpirationTime('1h').sign(SECRET);
    const g = await gen(u.id);
    // 02: mfa claim'siz (doğru gen) → 400
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g }))).b.error_description).toBe('Oturum sona erdi. Yeniden giriş yapın.');
    // 03: eski gen (bump ile aynı saniyede basılmış dahil, T-SES-02) → 400
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g - 1, mfa: true, auth_time: pl.auth_time }))).s).toBe(400);
    // 04: off'ta basılmış (gen/mfa yok) → 400
    expect((await refresh(await cur!.auth.issueRefreshToken({ id: u.id, email: u.email, role: 'crew', active: true }))).s).toBe(400);
    // T-SES-04: auth_time 31 gün önce → 400; iat sayı değil → 400; mfa:'yes' → 400; gen negatif → 400
    const now = Math.floor(Date.now() / 1000);
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g, mfa: true, auth_time: now - 31 * 86400 }))).s).toBe(400);
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g, mfa: true, auth_time: now - 29 * 86400 }))).s).toBe(200);
    expect((await refresh(await new SignJWT({ sub: u.id, typ: 'refresh', gen: g, mfa: true, auth_time: now, iat: 'x' } as any).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(SECRET))).s).toBe(400);
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g, mfa: 'yes', auth_time: now }))).s).toBe(400);
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: -1 }))).s).toBe(400);
    expect((await refresh(await sign({ sub: u.id, typ: 'refresh', gen: g, mfa: true }))).s).toBe(400);
    // rotasyonda auth_time aynen korunur
    const r1 = await refresh(s.refresh_token);
    expect(r1.s).toBe(200);
    const p1 = decodeJwt(r1.b.refresh_token) as any;
    expect(p1).toMatchObject({ gen: g, mfa: true, auth_time: pl.auth_time });
    // T-SES-03: refresh floor'u okuduktan sonra bump → üretilen token sonraki refresh'te 400
    const r2 = await refresh(r1.b.refresh_token);
    expect(r2.s).toBe(200);
    await sql`update mfa.session_floor set gen = gen + 1 where user_id = ${u.id}::uuid`;
    expect((await refresh(r2.b.refresh_token)).s).toBe(400);
    await sql`update mfa.session_floor set gen = gen - 1 where user_id = ${u.id}::uuid`;
    // 2FA'sız kullanıcı: gen eklendi, mfa yok; refresh çalışır
    const c2 = await login(users.crew2!);
    expect(c2.s).toBe(200);
    const cp = decodeJwt(c2.b.refresh_token) as any;
    expect(cp.gen).toBe(0);
    expect(cp).not.toHaveProperty('mfa');
    expect((await refresh(c2.b.refresh_token)).s).toBe(200);
    // 06: enroll/confirm, disable, recovery-codes Bearer'sız → 401
    for (const p of ['/auth/v1/mfa/enroll/confirm', '/auth/v1/mfa/disable', '/auth/v1/mfa/recovery-codes']) {
      expect((await api('POST', p, { body: { code: '123456', password: u.pw } })).s).toBe(401);
    }
    // 07: signup / recover / PUT user → 404
    expect((await api('POST', '/auth/v1/signup', { body: { email: 'x@test.invalid', password: 'abcdefgh' } })).s).toBe(404);
    expect((await api('POST', '/auth/v1/recover', { body: { email: u.email } })).s).toBe(404);
    expect((await api('PUT', '/auth/v1/user', { token: s.access_token, body: { password: 'abcdefgh' } })).s).toBe(404);
    // 10: erişim token'ı refresh olarak → 400; refresh token'ı Bearer olarak → anon (401); mfa_token Bearer/refresh → reddedilir
    expect((await refresh(s.access_token)).s).toBe(400);
    expect((await api('GET', '/auth/v1/user', { token: s.refresh_token })).s).toBe(401);
    const mt = (await login(u)).b.mfa_token;
    expect((await api('GET', '/auth/v1/user', { token: mt })).s).toBe(401);
    expect((await api('GET', '/auth/v1/mfa/status', { token: mt })).b).toEqual({ feature: 'on' });
    expect((await refresh(mt)).s).toBe(400);
    next();
  });

  it('T-SES-01 (enable/disable) + kapatma: şifre+kod, eski refresh 400, yanıttaki oturum 200', async () => {
    const u = users.crew3!;
    const before = (await login(u)).b.refresh_token;
    expect((await refresh(before)).s).toBe(200);
    const e = await enroll(u);
    expect((await refresh(before)).s).toBe(400);                         // enable bump
    expect((await refresh(e.session.refresh_token)).s).toBe(200);
    const g0 = await gen(u.id);
    // yanlış şifre + doğru kod → 400 (hangisi söylenmez), kod tüketilmez
    const c = code(e.secret);
    expect((await post('/auth/v1/mfa/disable', u, { password: 'yanlis', code: c })).b).toEqual({ error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE });
    const d = await post('/auth/v1/mfa/disable', u, { password: u.pw, code: c });
    expect(d.s).toBe(200);
    expect(d.b.disabled).toBe(true);
    expect(await gen(u.id)).toBe(g0 + 1);
    expect(decodeJwt(d.b.session.refresh_token)).not.toHaveProperty('mfa');
    expect((await refresh(e.session.refresh_token)).s).toBe(400);
    expect((await refresh(d.b.session.refresh_token)).s).toBe(200);
    expect((await login(u)).s).toBe(200);
    expect((await sql`select count(*)::int as n from mfa.recovery_codes where user_id = ${u.id}::uuid`)[0]!.n).toBe(0);
    expect((await post('/auth/v1/mfa/disable', u, { password: u.pw, code: c })).s).toBe(409);
    expect(linesFor(new RegExp(`^\\[mfa\\] disabled user=${u.id}$`))).toHaveLength(1);
  });

  it('T-ENR-01: yeniden kurulum (telefon değişimi): eski sır onaya kadar geçerli, sonra 400; tek gen artışı; 10 yeni kod', async () => {
    const u = users.crew4!;
    const e = await enroll(u);
    const g0 = await gen(u.id);
    const old = await fullLogin(u, e.secret);
    // yalnız şifre → 409; şifre + yanlış kod → 400
    expect((await post('/auth/v1/mfa/enroll/start', u, { password: u.pw })).s).toBe(409);
    expect((await post('/auth/v1/mfa/enroll/start', u, { password: u.pw, code: code(e.secret) === '000001' ? '000002' : '000001' })).b).toEqual({ error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE });
    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw, code: code(e.secret) });
    expect(s.s).toBe(200);
    secretsSeen.push(s.b.secret, s.b.otpauth_uri);
    next();
    expect((await fullLogin(u, e.secret)).access_token).toBeTruthy();      // eski sır hâlâ geçerli
    const c = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(c.s).toBe(200);
    secretsSeen.push(...c.b.recovery_codes);
    expect(c.b.recovery_codes).toHaveLength(10);
    expect(await gen(u.id)).toBe(g0 + 1);
    next();
    const p = await login(u);
    expect((await grant(p.b.mfa_token, { code: code(e.secret) })).s).toBe(400);
    await resetCounter(u.id);
    const p2 = await login(u);
    expect((await grant(p2.b.mfa_token, { code: code(s.b.secret) })).s).toBe(200);
    expect((await refresh(old.refresh_token)).s).toBe(400);
    // eski kurtarma kodları geçersiz
    await resetCounter(u.id);
    const p3 = await login(u);
    expect((await grant(p3.b.mfa_token, { recovery_code: e.codes[0]! })).s).toBe(400);
    expect(linesFor(new RegExp(`^\\[mfa\\] enabled user=${u.id} reenroll=true$`))).toHaveLength(1);
    const ev = await sql`select metadata from public.activity_events where user_id = ${u.id}::uuid and event_type = 'mfa_enabled' order by created_at`;
    expect(ev.map((x) => x.metadata)).toEqual([{ reenroll: false }, { reenroll: true }]);
    await resetCounter(u.id);
    next();
  });

  it('T-SA-01: yetki, yeniden doğrulama, caller_mfa_required, SA başka SA\'yı sıfırlar', async () => {
    const sa1 = users.sa1!;
    const sa2 = users.sa2!;
    const s1 = (sa1 as any).secret as string;
    const target = users.crew!;
    expect((await api('POST', '/auth/v1/admin/mfa-reset', { body: { user_id: target.id } })).b).toEqual({ error: 'unauthorized' });
    expect((await post('/auth/v1/admin/mfa-reset', users.partner!, { user_id: target.id })).s).toBe(403);
    expect((await post('/auth/v1/admin/mfa-reset', users.captain!, { user_id: target.id })).s).toBe(403);
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: sa1.id, ...reauth(s1, sa1) })).b.detail).toBe("Kendi 2FA'nızı Güvenlik ekranından kapatın");
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: 'nope' })).s).toBe(400);
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: target.id, action: 'wipe' })).s).toBe(400);
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: target.id })).b).toEqual({ error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE });
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: target.id, caller_password: 'yanlis', caller_code: code(s1) })).s).toBe(400);
    expect((await post('/auth/v1/admin/mfa-users', sa1, {})).s).toBe(404);   // GET yalnız
    expect((await api('GET', '/auth/v1/admin/mfa-users', { token: await tok(users.partner!) })).s).toBe(403);
    // SA2'nin 2FA'sı yok → caller_mfa_required
    expect((await post('/auth/v1/admin/mfa-reset', sa2, { user_id: target.id, caller_password: sa2.pw, caller_code: '123456' })).b.error).toBe('caller_mfa_required');
    await resetCounter(sa1.id);
    // SA2 2FA açar; SA2'nin şifre kilidini kur (5 yanlış) → SA1 sıfırlar → kilit açılır, gen arttı, olay + admin_actions
    const e2 = await enroll(sa2);
    (sa2 as any).secret = e2.secret;
    const oldRt = e2.session.refresh_token;
    for (let i = 0; i < 5; i++) await login(sa2, 'yanlis');
    expect((await login(sa2)).s).toBe(429);
    const g0 = await gen(sa2.id);
    next();
    const r = await post('/auth/v1/admin/mfa-reset', sa1, { user_id: sa2.id, ...reauth(s1, sa1) });
    expect(r.b).toEqual({ ok: true, user_id: sa2.id, was_enabled: true });
    expect(await gen(sa2.id)).toBe(g0 + 1);
    expect((await refresh(oldRt)).s).toBe(400);
    expect((await login(sa2)).s).toBe(200);                                // şifre kilidi açıldı, 2FA yok
    const ev = await sql`select metadata from public.activity_events where user_id = ${sa1.id}::uuid and event_type = 'admin_mfa_reset' and target_id = ${sa2.id}::uuid`;
    expect(ev).toHaveLength(1);
    expect(ev[0]!.metadata).toMatchObject({ was_enabled: true });
    const aa = await sql`select action from mfa.admin_actions where actor_id = ${sa1.id}::uuid and target_id = ${sa2.id}::uuid`;
    expect(aa.map((x) => x.action)).toEqual(['mfa_reset']);
    expect(linesFor(new RegExp(`^\\[mfa\\] admin_reset by=${sa1.id} target=${sa2.id}$`))).toHaveLength(1);
    // aynı kod (tüketildi) ile ikinci işlem → 400
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: target.id, action: 'unlock', caller_password: sa1.pw, caller_code: code(s1) })).s).toBe(400);
    await resetCounter(sa1.id);
    // olmayan kullanıcı → 404 (yeniden doğrulamadan sonra)
    next();
    expect((await post('/auth/v1/admin/mfa-reset', sa1, { user_id: randomUUID(), ...reauth(s1, sa1) })).b).toEqual({ error: 'user_not_found' });
    next();
  });

  it('T-SA-02 + T-BYP-08: admin-set-password (on) — yeniden doğrulama, iki kişi kuralı, gen bump; yeni şifreyle 2FA yine istenir', async () => {
    const sa1 = users.sa1!;
    const sa2 = users.sa2!;
    const s1 = (sa1 as any).secret as string;
    const target = users.crew!;
    const tsecret = (target as any).secret as string;
    // 2FA'lı hedef, yeniden doğrulamasız → 400; SA hedef (sa2, 2FA'sız) yeniden doğrulamasız → 400
    expect((await post('/functions/v1/admin-set-password', sa1, { user_id: target.id, new_password: 'Yeni-Sifre-9' })).b.error).toBe('invalid_mfa');
    expect((await post('/functions/v1/admin-set-password', sa1, { user_id: sa2.id, new_password: 'Yeni-Sifre-9' })).b.error).toBe('invalid_mfa');
    await resetCounter(sa1.id);
    // SA1 → SA2'nin şifresi: SA1 24 sa içinde SA2'nin 2FA'sını sıfırladı (T-SA-01) → two_person_required
    next();
    const tp = await post('/functions/v1/admin-set-password', sa1, { user_id: sa2.id, new_password: 'Yeni-Sifre-9', ...reauth(s1, sa1) });
    expect(tp).toMatchObject({ s: 403, b: { error: 'two_person_required' } });
    next();
    // SA1 → 2FA'lı crew şifresi (yeniden doğrulamalı) → 200 + gen bump + eski oturum düşer
    const old = await fullLogin(target, tsecret);
    const g0 = await gen(target.id);
    const r = await post('/functions/v1/admin-set-password', sa1, { user_id: target.id, new_password: 'Yeni-Sifre-9', ...reauth(s1, sa1) });
    expect(r.b).toEqual({ ok: true, user_id: target.id, email: target.email });
    expect(await gen(target.id)).toBe(g0 + 1);
    expect((await refresh(old.refresh_token)).s).toBe(400);
    target.pw = 'Yeni-Sifre-9';
    const p = await login(target);
    expect(p.s).toBe(401);                                                // 2FA yine istenir (T-BYP-08)
    expect(p.b.error).toBe('mfa_required');
    expect(linesFor(new RegExp(`^\\[mfa\\] admin_password_reset by=${sa1.id} target=${target.id} mfa=true$`))).toHaveLength(1);
    next();
    // aynı SA aynı hedefin 2FA'sını 24 sa içinde sıfırlayamaz; başka SA yapabilir
    const blocked = await post('/auth/v1/admin/mfa-reset', sa1, { user_id: target.id, ...reauth(s1, sa1) });
    expect(blocked).toMatchObject({ s: 403, b: { error: 'two_person_required' } });
    const e2 = await enroll(sa2);
    (sa2 as any).secret = e2.secret;
    const other = await post('/auth/v1/admin/mfa-reset', sa2, { user_id: target.id, ...reauth(e2.secret, sa2) });
    expect(other.b).toMatchObject({ ok: true, was_enabled: true });
    next();
    // 2FA'sız, SA olmayan hedef: bugünkü gövdeyle 200 + gen bump (yeniden doğrulama yok)
    const cap = users.captain!;
    const capOld = (await login(cap)).b.refresh_token;
    const gc = await gen(cap.id);
    const rc = await post('/functions/v1/admin-set-password', sa1, { user_id: cap.id, new_password: 'Kaptan-Yeni-1' });
    expect(rc.b).toEqual({ ok: true, user_id: cap.id, email: cap.email });
    expect(await gen(cap.id)).toBe(gc + 1);
    expect((await refresh(capOld)).s).toBe(400);
    expect(linesFor(new RegExp(`^\\[mfa\\] admin_password_reset by=${sa1.id} target=${cap.id} mfa=false$`))).toHaveLength(1);
    const acts = await sql`select action from mfa.admin_actions where target_id = ${cap.id}::uuid`;
    expect(acts.map((x) => x.action)).toEqual(['password_reset']);
    // SA'nın kendi 2FA'sı yokken 2FA'lı hedef → caller_mfa_required (sa2'yi sıfırla, sonra dene)
    const e3 = await enroll(target);       // crew 2FA'yı yeniden açar
    (target as any).secret = e3.secret;
    (target as any).codes = e3.codes;
    next();
  });

  it('pasif kullanıcı: password 403; challenge sonrası pasifleşen mfa grant 403', async () => {
    const u = users.crew!;
    const p = await login(u);
    expect(p.s).toBe(401);
    await sql`update public.profiles set active = false where id = ${u.id}::uuid`;
    const g = await grant(p.b.mfa_token, { code: code((u as any).secret) });
    expect(g).toMatchObject({ s: 403, b: { error: 'invalid_grant', error_description: 'Hesap pasif' } });
    expect((await login(u)).s).toBe(403);
    await sql`update public.profiles set active = true where id = ${u.id}::uuid`;
    expect((await login(users.pasif!)).s).toBe(403);
    next();
  });

  it('T-RDY-02: anahtar dosyası yok → methods yalnız recovery_code; TOTP 503 (sayılmaz); kurtarma 200; kurulum 503', async () => {
    const u = users.crew!;
    await boot({ AUTH_2FA_KEY_FILE: path.join(keyDir, 'yok.key') });
    const p = await login(u);
    expect(p.b.methods).toEqual(['recovery_code']);
    const before = (await factor(u.id)).failed_count;
    const t = await grant(p.b.mfa_token, { code: code((u as any).secret) });
    expect(t).toMatchObject({ s: 503, b: { error: 'mfa_unavailable' } });
    expect((await factor(u.id)).failed_count).toBe(before);
    const st = await api('GET', '/auth/v1/mfa/status', { token: await tok(u) });
    expect(st.b).toMatchObject({ available: false, enabled: true, key_ok: false, recovery_codes_remaining: 10 });
    // challenge geri kondu: aynı token kurtarma koduyla (kurtarma kodu anahtardan bağımsız)
    const rr = await grant(p.b.mfa_token, { recovery_code: (u as any).codes[0] });
    expect(rr.s).toBe(200);
    expect(rr.b.recovery_codes_remaining).toBe(9);
    expect((await post('/auth/v1/mfa/enroll/start', users.crew2!, { password: users.crew2!.pw })).s).toBe(503);
    expect(lines).toContain('[mfa] hazır değil: key_file');
    await boot();
  });

  it('T-RDY-07: aynı id, farklı anahtar (GCM tutmuyor) → key_ok=false, yalnız kurtarma; kurtarma ile giriş ve yeniden kurulum 200', async () => {
    const u = users.keyless!;
    const e = await enroll(u);
    await boot({ AUTH_2FA_KEY_FILE: keyB });
    const p = await login(u);
    expect(p.s).toBe(401);
    expect(p.b.methods).toEqual(['recovery_code']);
    expect((await grant(p.b.mfa_token, { code: code(e.secret) })).s).toBe(503);
    const r = await grant(p.b.mfa_token, { recovery_code: e.codes[0]! });
    expect(r.s).toBe(200);
    expect(r.b.recovery_codes_remaining).toBe(9);
    expect(linesFor(new RegExp(`^\\[mfa\\] decrypt_failed user=${u.id} key=1$`)).length).toBeGreaterThanOrEqual(1);
    const st = await api('GET', '/auth/v1/mfa/status', { token: await tok(u) });
    expect(st.b).toMatchObject({ available: true, key_ok: false });
    // kodla yeniden kurulum 503; kurtarma koduyla 200
    expect((await post('/auth/v1/mfa/enroll/start', u, { password: u.pw, code: code(e.secret) })).s).toBe(503);
    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw, recovery_code: e.codes[1]! });
    expect(s.s).toBe(200);
    secretsSeen.push(s.b.secret, s.b.otpauth_uri);
    const c = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(c.s).toBe(200);
    secretsSeen.push(...c.b.recovery_codes);
    next();
    expect((await fullLogin(u, s.b.secret)).access_token).toBeTruthy();
    await boot();
  });

  it('T-LOG-01/02: loglarda sır, kod, kurtarma kodu, mfa_token, otpauth, e-posta yok; her olay tam bir [mfa] satırı', async () => {
    const all = lines.join('\n');
    expect(secretsSeen.length).toBeGreaterThan(50);
    for (const s of secretsSeen) expect(all.includes(s), 'logda sır').toBe(false);
    for (const u of Object.values(users)) expect(all.includes(u.email), `logda e-posta ${u.tag}`).toBe(false);
    expect(all).not.toMatch(/otpauth|secret_ct/i);
    const mfaLines = lines.filter((l) => l.startsWith('[mfa] '));
    for (const l of mfaLines) expect(l, l).toMatch(/^\[mfa\] (hazır değil: [a-z_]+|enabled user=[0-9a-f-]{36} reenroll=(true|false)|disabled user=[0-9a-f-]{36}|recovery_used user=[0-9a-f-]{36} remaining=\d+|recovery_regenerated user=[0-9a-f-]{36}|challenge_failed user=[0-9a-f-]{36} n=\d|lockout user=[0-9a-f-]{36} count=\d+ hard=(true|false)|clock_skew user=[0-9a-f-]{36} steps=-?\d+|decrypt_failed user=[0-9a-f-]{36} key=\d+|admin_reset by=[0-9a-f-]{36} target=[0-9a-f-]{36}|admin_unlock by=[0-9a-f-]{36} target=[0-9a-f-]{36}|admin_password_reset by=[0-9a-f-]{36} target=[0-9a-f-]{36} mfa=(true|false))$/);
    // T-LOG-02: her olay türünden en az bir satır görüldü (birebir sayılar yukarıdaki testlerde)
    for (const k of ['enabled', 'disabled', 'recovery_used', 'recovery_regenerated', 'lockout', 'admin_reset', 'admin_unlock', 'admin_password_reset', 'challenge_failed', 'clock_skew', 'decrypt_failed']) {
      expect(mfaLines.some((l) => l.startsWith(`[mfa] ${k} `)), k).toBe(true);
    }
    // DB'de düz sır yok: secret_ct 48 bayt, B32 sırrı değil
    const rows = await sql`select secret_ct from mfa.factors`;
    for (const r of rows) expect(Buffer.from(r.secret_ct).length).toBe(48);
  });
});
