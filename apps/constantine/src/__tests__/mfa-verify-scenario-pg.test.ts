/**
 * SPEC-2FA bağımsız doğrulama senaryosu (DOGRULA-RAPOR-v1 §3). Gerçek server.ts (AUTH_2FA=on) +
 * gerçek PG (ATILABİLİR küme) + gerçek anahtar dosyası. mfa-e2e-pg'den ayrı yazıldı: tek kullanıcının
 * baştan sona yolculuğu, adım adım. VARSAYILAN: ATLANIR.
 *
 *   RLS_TEST_DATABASE_URL="$(RLS_TESTDB_DIR=/root/2fa-work/pg RLS_TESTDB_PORT=55442 src/__tests__/rls-testdb-setup.sh url)" \
 *     npx vitest run --no-file-parallelism mfa-verify-scenario-pg
 *
 * Saat: TOTP/challenge için Date.now'a ofset; kilit süresi DB saatiyle (`locked_until`) ölçüldüğü için
 * "15 dk geçti" adımı `locked_until = now() - 1 sn` ile taklit edilir. Kişiler `@test.invalid`.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeJwt } from 'jose';
import { PG_ENABLED, PG_URL, psql, MIG, openPg } from './docs-pg-helpers.js';
import { base32Decode } from '../mfa/base32.js';
import { hotp, stepAt } from '../mfa/totp.js';
import { MFA_FAILED_MESSAGE, MFA_REQUIRED_MESSAGE, MFA_TOKEN_EXPIRED_MESSAGE } from '../mfa/messages.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({ serve: (o: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = o.fetch; return { close: () => {} }; } }));

const forceDown = () => psql(['-c', "set mfa.force_down = 'yes'", '-f', path.join(MIG, '0022_auth_mfa.down.sql')]);
const migrateUp = () => psql(['-f', path.join(MIG, '0022_auth_mfa.sql')]);

type Role = 'super_admin' | 'crew' | 'partner';
interface U { id: string; email: string; pw: string; role: Role }

describe.skipIf(!PG_ENABLED)('2FA doğrulama senaryosu (tek kullanıcı yolculuğu, gerçek PG)', () => {
  let sql: postgres.Sql;
  let keyDir = '';
  let keyFile = '';
  const lines: string[] = [];
  const created: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'DATABASE_URL', 'SUPABASE_JWT_SECRET', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'DOCS_STORE', 'RPC_ALLOWLIST'];

  let cur: { fetch: (r: Request) => Promise<Response>; end: () => Promise<void>; auth: typeof import('../auth.js') } | null = null;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  async function boot(flag: string | null) {
    if (cur) { await cur.end(); cur = null; }
    if (flag === null) delete process.env.AUTH_2FA; else process.env.AUTH_2FA = flag;
    process.env.AUTH_2FA_KEY_FILE = keyFile;
    process.env.AUTH_2FA_KEY_ID = '1';
    process.env.DATABASE_URL = PG_URL;
    for (const k of ['SUPABASE_JWT_SECRET', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'DOCS_STORE', 'RPC_ALLOWLIST']) delete process.env[k];
    vi.resetModules();
    await import('../server.js');
    const db = await import('../db.js');
    cur = { fetch: H.fetch!, end: () => db.sql.end(), auth: await import('../auth.js') };
    for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
    for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  }

  const realNow = Date.now.bind(Date);
  let offset = 0;
  const tick = (ms = 30_000) => { offset += ms; };
  const code = (secret: string) => hotp(base32Decode(secret), stepAt(Date.now()));

  let ipN = 10;
  let ip = '203.0.113.10';
  const newIp = () => { ip = `203.0.113.${++ipN}`; };
  interface R { s: number; b: any; text: string; h: Headers }
  async function api(method: string, p: string, o: { body?: unknown; token?: string } = {}): Promise<R> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-real-ip': ip };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    const res = await cur!.fetch(new Request(`http://api.test${p}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }));
    const text = await res.text();
    let b: any = text;
    try { b = JSON.parse(text); } catch { /* ham */ }
    seen.push({ method, path: p, status: res.status, body: b });
    return { s: res.status, b, text, h: res.headers };
  }
  /** Sözleşme dökümü (FE ayrıştırıcılarına beslenir): yalnız MFA_CONTRACT_DUMP=<dosya> verilirse yazılır. */
  const seen: Array<{ method: string; path: string; status: number; body: unknown }> = [];
  const login = (u: U) => api('POST', '/auth/v1/token?grant_type=password', { body: { email: u.email, password: u.pw } });
  const grant = (mfa_token: string, x: { code?: string; recovery_code?: string }) => api('POST', '/auth/v1/token?grant_type=mfa', { body: { mfa_token, ...x } });
  const refresh = (t: string) => api('POST', '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: t } });
  const factor = async (uid: string): Promise<any> => (await sql`select * from mfa.factors where user_id = ${uid}::uuid`)[0];
  const gen = async (uid: string) => Number((await sql`select gen from mfa.session_floor where user_id = ${uid}::uuid`)[0]?.gen ?? 0);

  async function mkUser(tag: string, role: Role): Promise<U> {
    const id = randomUUID();
    const u: U = { id, email: `dogrula-${tag}-${id.slice(0, 6)}@test.invalid`, pw: `Sifre-${tag}-${randomBytes(4).toString('hex')}`, role };
    await sql`insert into auth.users (id, email, password_hash) values (${id}::uuid, ${u.email}, ${await cur!.auth.hashPassword(u.pw)})`;
    await sql`update public.profiles set role = ${role}::public.user_role, active = true, full_name = ${'Dogrula ' + tag} where id = ${id}::uuid`;
    created.push(id);
    return u;
  }
  /** Gerçek giriş (2FA yoksa 200) → erişim token'ı. */
  async function accessOf(u: U): Promise<string> {
    const r = await login(u);
    expect(r.s, JSON.stringify(r.b)).toBe(200);
    return r.b.access_token;
  }
  async function enroll(token: string, pw: string) {
    const s = await api('POST', '/auth/v1/mfa/enroll/start', { token, body: { password: pw } });
    expect(s.s, JSON.stringify(s.b)).toBe(200);
    const c = await api('POST', '/auth/v1/mfa/enroll/confirm', { token, body: { code: code(s.b.secret) } });
    expect(c.s, JSON.stringify(c.b)).toBe(200);
    tick();
    return { secret: s.b.secret as string, codes: c.b.recovery_codes as string[], session: c.b.session };
  }

  let user: U, sa1: U, sa2: U, partner: U;
  let secret = '';
  let codes: string[] = [];
  let preRefresh = '';   // 2FA açılmadan önce basılmış refresh token
  let mfaRefresh = '';   // 2FA'lı oturumun refresh token'ı
  let sessAccess = '';   // enroll/confirm yanıtındaki oturum

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const cap = (...a: unknown[]) => { lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    vi.spyOn(console, 'error').mockImplementation(cap);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    keyDir = await mkdtemp(path.join(tmpdir(), 'mfa-dogrula-key-'));
    keyFile = path.join(keyDir, 'totp.key');
    await writeFile(keyFile, `1:${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
    forceDown();
    migrateUp();
    sql = await openPg(3);
    await boot('on');
    user = await mkUser('ayse', 'crew');
    sa1 = await mkUser('sa1', 'super_admin');
    sa2 = await mkUser('sa2', 'super_admin');
    partner = await mkUser('partner', 'partner');
  });

  afterAll(async () => {
    if (cur) await cur.end();
    if (sql) {
      if (created.length) {
        await sql`delete from public.activity_events where user_id = any(${created}::uuid[])`.catch(() => {});
        await sql`delete from public.profiles where id = any(${created}::uuid[])`.catch(() => {});
        await sql`delete from auth.users where id = any(${created}::uuid[])`.catch(() => {});
      }
      await sql.end();
    }
    forceDown();
    if (process.env.MFA_CONTRACT_DUMP) await writeFile(process.env.MFA_CONTRACT_DUMP, JSON.stringify(seen, null, 1), { mode: 0o600 });
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    vi.restoreAllMocks();
  });

  it('1) kullanıcı 2FA açar (önceki refresh saklanır)', async () => {
    const r = await login(user);
    expect(r.s).toBe(200);
    preRefresh = r.b.refresh_token;
    expect(decodeJwt(preRefresh)).toMatchObject({ gen: 0 });
    const e = await enroll(r.b.access_token, user.pw);
    secret = e.secret;
    codes = e.codes;
    sessAccess = e.session.access_token;
    expect(codes).toHaveLength(10);
    expect(await gen(user.id)).toBe(1);
    const st = await api('GET', '/auth/v1/mfa/status', { token: e.session.access_token });
    expect(st.b).toMatchObject({ feature: 'on', available: true, enabled: true, recovery_codes_remaining: 10, key_ok: true, locked: 'none' });
    expect(st.h.get('cache-control')).toBe('no-store');
  });

  it('2) çıkış → şifreyle giriş 401 mfa_required (token yok)', async () => {
    expect((await api('POST', '/auth/v1/logout', { token: sessAccess })).s).toBe(204);
    newIp();
    const p = await login(user);
    expect(p.s).toBe(401);
    expect(p.b).toMatchObject({ error: 'mfa_required', error_code: 'mfa_required', error_description: MFA_REQUIRED_MESSAGE, mfa_expires_in: 300, methods: ['totp', 'recovery_code'] });
    expect(p.b.mfa_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.b).not.toHaveProperty('access_token');
    expect(p.b).not.toHaveProperty('refresh_token');
  });

  it('3) yanlış kod ×5 → kilit; kilitliyken doğru kod 429; süre sonrası doğru kod → token', async () => {
    newIp();
    const p = await login(user);
    const wrong = () => (code(secret) === '000000' ? '111111' : '000000');
    const bodies: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const g = await grant(p.b.mfa_token, { code: wrong() });
      expect(g.s, `deneme ${i}`).toBe(400);
      bodies.push(g.text);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    const f = await factor(user.id);
    expect(f.failed_count).toBe(5);
    expect(f.locked_until).not.toBeNull();
    expect(f.hard_locked_at).toBeNull();
    // kilidi koyan denemeden sonra challenge silindi
    expect((await grant(p.b.mfa_token, { code: code(secret) })).b.error_code).toBe('mfa_token_expired');
    // kilitliyken: yeni şifre adımı + DOĞRU kod → 429, token yok, sayaç değişmez
    const p2 = await login(user);
    expect(p2.s).toBe(401);
    const locked = await grant(p2.b.mfa_token, { code: code(secret) });
    expect(locked.s).toBe(429);
    expect(locked.b.error).toBe('too_many_attempts');
    expect(Number(locked.h.get('retry-after'))).toBeGreaterThan(880);
    expect(locked.b).not.toHaveProperty('access_token');
    expect((await factor(user.id)).failed_count).toBe(5);
    // 15 dk geçti (DB saati) → doğru kod 200
    await sql`update mfa.factors set locked_until = now() - interval '1 second' where user_id = ${user.id}::uuid`;
    tick(15 * 60_000);
    newIp();
    const p3 = await login(user);
    const ok = await grant(p3.b.mfa_token, { code: code(secret) });
    expect(ok.s, JSON.stringify(ok.b)).toBe(200);
    expect(ok.b.access_token).toBeTruthy();
    expect(decodeJwt(ok.b.refresh_token)).toMatchObject({ mfa: true, gen: 1 });
    expect((await factor(user.id)).failed_count).toBe(0);
    mfaRefresh = ok.b.refresh_token;
  });

  it('4) replay: aynı adım kodu ikinci kez reddedilir', async () => {
    newIp();
    const c = code(secret);            // 3. adımda kullanılan kodla aynı adım (tick yok)
    const p = await login(user);
    const r = await grant(p.b.mfa_token, { code: c });
    expect(r.s).toBe(400);
    expect(r.b).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    tick();
    const r2 = await grant(p.b.mfa_token, { code: code(secret) });   // aynı challenge, yeni adım
    expect(r2.s).toBe(200);
    await sql`update mfa.factors set failed_count = 0 where user_id = ${user.id}::uuid`;
  });

  it('5) kurtarma koduyla giriş; aynı kodun ikinci kullanımı reddedilir', async () => {
    newIp();
    const p = await login(user);
    const r = await grant(p.b.mfa_token, { recovery_code: codes[0]!.toLowerCase() });
    expect(r.s, JSON.stringify(r.b)).toBe(200);
    expect(r.b.recovery_codes_remaining).toBe(9);
    const p2 = await login(user);
    const r2 = await grant(p2.b.mfa_token, { recovery_code: codes[0]! });
    expect(r2.s).toBe(400);
    expect(r2.b).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    expect(lines.filter((l) => l === `[mfa] recovery_used user=${user.id} remaining=9`)).toHaveLength(1);
    await sql`update mfa.factors set failed_count = 0 where user_id = ${user.id}::uuid`;
  });

  it('6) refresh token ile 2FA atlatma denemeleri', async () => {
    newIp();
    // 2FA açılmadan önce basılmış (gen 0, mfa claim'i yok) → 400
    const pre = await refresh(preRefresh);
    expect(pre.s).toBe(400);
    expect(pre.b).toEqual({ error: 'invalid_grant', error_description: 'Oturum sona erdi. Yeniden giriş yapın.' });
    // mfa_token refresh olarak → 400; Bearer olarak → anon
    const p = await login(user);
    expect((await refresh(p.b.mfa_token)).s).toBe(400);
    expect((await api('GET', '/auth/v1/mfa/status', { token: p.b.mfa_token })).b).toEqual({ feature: 'on' });
    // erişim token'ı refresh olarak → 400
    const acc = await refresh(mfaRefresh);
    expect(acc.s).toBe(200);
    expect((await refresh(acc.b.access_token)).s).toBe(400);
    // 2FA'lı oturumun refresh'i çalışır ve mfa/auth_time korunur
    const p0 = decodeJwt(mfaRefresh) as any;
    expect(decodeJwt(acc.b.refresh_token)).toMatchObject({ mfa: true, gen: p0.gen, auth_time: p0.auth_time });
    mfaRefresh = acc.b.refresh_token;
  });

  it('7) SA sıfırlama: SA olmayan 403, 2FA\'sız SA 403, SA (şifre+kod) 200; eski oturum düşer', async () => {
    newIp();
    const body = { user_id: user.id, action: 'reset' };
    const pt = await accessOf(partner);
    const np = await api('POST', '/auth/v1/admin/mfa-reset', { token: pt, body });
    expect(np.s).toBe(403);
    expect(np.b).toEqual({ error: 'forbidden', detail: 'Sadece super_admin 2FA sıfırlayabilir' });
    expect((await api('GET', '/auth/v1/admin/mfa-users', { token: pt })).s).toBe(403);
    expect((await api('POST', '/auth/v1/admin/mfa-reset', { body })).s).toBe(401);
    // SA'nın kendi 2FA'sı yok → 403 caller_mfa_required
    const s1 = await accessOf(sa1);
    const noMfa = await api('POST', '/auth/v1/admin/mfa-reset', { token: s1, body: { ...body, caller_password: sa1.pw, caller_code: '123456' } });
    expect(noMfa.s).toBe(403);
    expect(noMfa.b.error).toBe('caller_mfa_required');
    // SA 2FA açar; yanlış kod → 400; doğru → 200
    const se = await enroll(s1, sa1.pw);
    const sTok = se.session.access_token as string;
    const bad = await api('POST', '/auth/v1/admin/mfa-reset', { token: sTok, body: { ...body, caller_password: sa1.pw, caller_code: code(se.secret) === '000000' ? '111111' : '000000' } });
    expect(bad.s).toBe(400);
    const list = await api('GET', '/auth/v1/admin/mfa-users', { token: sTok });
    expect(list.b.users.some((x: any) => x.user_id === user.id)).toBe(true);
    const g0 = await gen(user.id);
    const ok = await api('POST', '/auth/v1/admin/mfa-reset', { token: sTok, body: { ...body, caller_password: sa1.pw, caller_code: code(se.secret) } });
    expect(ok.s, JSON.stringify(ok.b)).toBe(200);
    expect(ok.b).toEqual({ ok: true, user_id: user.id, was_enabled: true });
    expect(await gen(user.id)).toBe(g0 + 1);
    expect(await factor(user.id)).toBeUndefined();
    expect((await refresh(mfaRefresh)).s).toBe(400);       // diğer cihaz düşer
    const after = await login(user);
    expect(after.s).toBe(200);                               // artık yalnız şifre
    expect((await sql`select action from mfa.admin_actions where target_id = ${user.id}::uuid`).map((r) => r.action)).toEqual(['mfa_reset']);
    expect(lines.filter((l) => l === `[mfa] admin_reset by=${sa1.id} target=${user.id}`)).toHaveLength(1);
    tick();
    void sa2;
  });

  it('8) bayrak kapatılınca: 2FA uygulanmaz, rotalar 404; yeniden açılınca off-oturumu düşer, 2FA geri gelir', async () => {
    // kullanıcı 2FA'yı yeniden açar
    newIp();
    const e = await enroll(await accessOf(user), user.pw);
    secret = e.secret;
    const onRt = e.session.refresh_token as string;
    // OFF (AUTH_2FA tanımsız) + restart
    await boot(null);
    const p = await login(user);
    expect(p.s, JSON.stringify(p.b)).toBe(200);                                     // §11 geri alma: 2FA herkes için uygulanmaz
    expect(Object.keys(decodeJwt(p.b.refresh_token)).sort()).toEqual(['exp', 'iat', 'sub', 'typ']);
    const offRt = p.b.refresh_token as string;
    expect((await api('GET', '/auth/v1/mfa/status')).s).toBe(404);
    expect((await api('GET', '/auth/v1/mfa/status', { token: p.b.access_token })).s).toBe(404);
    expect((await grant('x'.repeat(43), { code: '123456' })).b.error).toBe('unsupported_grant_type');
    expect((await refresh(onRt)).s).toBe(200);                 // off: claim'lere bakılmaz
    expect(lines.filter((l) => l.startsWith('[mfa] ') && l.includes('hazır değil'))).toHaveLength(0);
    // veriler yerinde
    expect(await factor(user.id)).toBeTruthy();
    // ON + restart
    await boot('on');
    newIp();
    const back = await refresh(offRt);
    expect(back.s).toBe(400);                                  // off'ta basılan oturum düşer
    const p2 = await login(user);
    expect(p2.s).toBe(401);
    expect(p2.b.error).toBe('mfa_required');
    const g = await grant(p2.b.mfa_token, { code: code(secret) });
    expect(g.s, JSON.stringify(g.b)).toBe(200);
    // tanınmayan değer → başlatma hatası
    for (const v of ['ON', '1', ' on', '']) {
      await expect(boot(v)).rejects.toThrow('[mfa] AUTH_2FA yalnız on|off olabilir');
    }
    await boot('off');
    expect((await login(user)).s).toBe(200);
  });

  it('9) log: sır/kod/e-posta yok', async () => {
    const all = lines.join('\n');
    for (const u of [user, sa1, sa2, partner]) expect(all.includes(u.email)).toBe(false);
    expect(all.includes(secret)).toBe(false);
    for (const c of codes) expect(all.includes(c)).toBe(false);
    expect(all).not.toMatch(/otpauth/i);
    void MFA_TOKEN_EXPIRED_MESSAGE;
  });
});
