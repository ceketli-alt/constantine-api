/**
 * SPEC-2FA Sürüm 3 (§16) — inceleme bulgularının gerçek PG testleri. Gerçek server.ts (AUTH_2FA=on) +
 * gerçek PG (ATILABİLİR küme) + gerçek anahtar dosyası. VARSAYILAN: ATLANIR.
 *
 *   RLS_TEST_DATABASE_URL="$(RLS_TESTDB_DIR=<kendi dizinin> RLS_TESTDB_PORT=<kendi portun> src/__tests__/rls-testdb-setup.sh url)" \
 *     npx vitest run --no-file-parallelism mfa-v3-pg
 *
 * Her test bir bulguya bağlı (başlıktaki id). Kişiler `@test.invalid`, rastgele uuid; afterAll'da silinir.
 * 0022 başta force-down + up, sonda force-down.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PG_ENABLED, PG_URL, psql, MIG, openPg } from './docs-pg-helpers.js';
import { base32Decode } from '../mfa/base32.js';
import { hotp, stepAt } from '../mfa/totp.js';
import { preCount, onFailure, onSuccess } from '../mfa/attempts.js';
import { MFA_FAILED_MESSAGE } from '../mfa/messages.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({ serve: (o: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = o.fetch; return { close: () => {} }; } }));

const forceDown = () => psql(['-c', "set mfa.force_down = 'yes'", '-f', path.join(MIG, '0022_auth_mfa.down.sql')]);
const migrateUp = () => psql(['-f', path.join(MIG, '0022_auth_mfa.sql')]);

type Role = 'super_admin' | 'crew' | 'captain';
interface U { id: string; email: string; pw: string; role: Role; tag: string; secret?: string; codes?: string[] }

describe.skipIf(!PG_ENABLED)('2FA Sürüm 3 bulguları (gerçek server.ts + gerçek PG)', () => {
  let sql: postgres.Sql;
  let keyDir = '';
  let keyFile = '';
  const lines: string[] = [];
  const users: Record<string, U> = {};
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'DATABASE_URL', 'SUPABASE_JWT_SECRET', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'DOCS_STORE', 'RPC_ALLOWLIST'];

  let cur: { fetch: (r: Request) => Promise<Response>; end: () => Promise<void>; auth: typeof import('../auth.js'); guard: typeof import('../login-guard.js') } | null = null;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  async function boot(over: Record<string, string | undefined> = {}) {
    if (cur) await cur.end();
    process.env.AUTH_2FA = 'on';
    process.env.AUTH_2FA_KEY_FILE = keyFile;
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

  const realNow = Date.now.bind(Date);
  let offset = 0;
  const next = () => { offset += 30_000; };
  const code = (secret: string, d = 0) => hotp(base32Decode(secret), stepAt(Date.now()) + d);
  const wrongFor = (secret: string) => (code(secret) === '000001' ? '000002' : '000001');

  let ip = '203.0.113.1';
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
  const grant = (mfa_token: string, x: { code?: string; recovery_code?: string }, o: { ip?: string } = {}) =>
    api('POST', '/auth/v1/token?grant_type=mfa', { body: { mfa_token, ...x }, ip: o.ip });
  const refresh = (t: string) => api('POST', '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: t } });
  const tok = (u: U) => cur!.auth.issueAccessToken({ id: u.id, email: u.email, role: u.role, active: true });
  const post = async (p: string, u: U, body: unknown, o: { ip?: string } = {}) => api('POST', p, { token: await tok(u), body, ip: o.ip });
  const reauth = (u: U) => ({ caller_password: u.pw, caller_code: code(u.secret!) });
  const gen = async (uid: string) => Number((await sql`select gen from mfa.session_floor where user_id = ${uid}::uuid`)[0]?.gen ?? 0);
  const factor = async (uid: string): Promise<any> => (await sql`select * from mfa.factors where user_id = ${uid}::uuid`)[0];
  const resetCounter = (uid: string) => sql`update mfa.factors set failed_count = 0, locked_until = null, hard_locked_at = null where user_id = ${uid}::uuid`;

  async function enroll(u: U) {
    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw });
    expect(s.s, JSON.stringify(s.b)).toBe(200);
    const c = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(c.s, JSON.stringify(c.b)).toBe(200);
    next();
    u.secret = s.b.secret;
    u.codes = c.b.recovery_codes;
    return { secret: s.b.secret as string, codes: c.b.recovery_codes as string[], session: c.b.session };
  }

  async function mkUser(tag: string, role: Role): Promise<U> {
    const id = randomUUID();
    const u: U = { id, email: `mfa3-${tag}-${id.slice(0, 6)}@test.invalid`, pw: `Sifre-${tag}-${randomBytes(4).toString('hex')}`, role, tag };
    const hash = await cur!.auth.hashPassword(u.pw);
    await sql`insert into auth.users (id, email, password_hash) values (${id}::uuid, ${u.email}, ${hash})`;
    await sql`update public.profiles set role = ${role}::public.user_role, active = true, full_name = ${'Test ' + tag} where id = ${id}::uuid`;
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
    keyDir = await mkdtemp(path.join(tmpdir(), 'mfa-v3-key-'));
    keyFile = path.join(keyDir, 'a.key');
    await writeFile(keyFile, `1:${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });
    forceDown();
    migrateUp();
    sql = await openPg(4);
    await boot();
    for (const [t, r] of [['sa1', 'super_admin'], ['sa2', 'super_admin'], ['sa3', 'super_admin'], ['crewA', 'crew'], ['crewF', 'crew'],
      ['crewIp', 'crew'], ['crewAtt', 'crew'], ['crewRe', 'crew'], ['crewX', 'crew'], ['cap', 'captain']] as Array<[string, Role]>) await mkUser(t, r);
    await enroll(users.sa1!);
  }, 60_000);

  afterAll(async () => {
    if (cur) await cur.end();
    const ids = Object.values(users).map((u) => u.id);
    if (sql) {
      await sql`drop trigger if exists mfa_v3_fail on mfa.admin_actions`.catch(() => {});
      await sql`drop function if exists public.mfa_v3_fail()`.catch(() => {});
      if (ids.length) {
        await sql`delete from public.activity_events where user_id = any(${ids}::uuid[])`.catch(() => {});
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
    ip = `203.0.113.${++ipN}`;
    cur?.guard._resetLoginGuard();
  });

  // ───────────────────────────────────────────────────────────
  it('SEC-01 / CONF-01 / CONF-06 (T-SA-02 ters sıra): mfa_reset → aynı SA şifre sıfırlaması (2FA\'sı az önce silinen crew) → 403 two_person_required', async () => {
    const sa1 = users.sa1!;
    const t = users.crewA!;
    await enroll(t);
    const r = await post('/auth/v1/admin/mfa-reset', sa1, { user_id: t.id, ...reauth(sa1) });
    expect(r.b).toMatchObject({ ok: true, was_enabled: true });
    next();
    // Hedefin artık 2FA'sı yok, SA değil: yeniden doğrulama istenmez ama iki kişi kuralı yine işler.
    const p = await post('/functions/v1/admin-set-password', sa1, { user_id: t.id, new_password: 'Ele-Gecirme-1' });
    expect(p).toMatchObject({ s: 403, b: { error: 'two_person_required' } });
    expect((await login(t)).s).toBe(200);                       // eski şifre geçerli: yazılmadı
    expect((await login(t, 'Ele-Gecirme-1')).s).toBe(400);
    const acts = await sql`select action from mfa.admin_actions where target_id = ${t.id}::uuid order by id`;
    expect(acts.map((x) => x.action)).toEqual(['mfa_reset']);
    // Başka SA yapabilir (yeniden doğrulama gerekmez: hedef 2FA'sız, SA değil).
    const o = await post('/functions/v1/admin-set-password', users.sa2!, { user_id: t.id, new_password: 'Baska-Yonetici-1' });
    expect(o.s).toBe(200);
    t.pw = 'Baska-Yonetici-1';
  });

  it('SEC-02: eşzamanlı mfa-reset (TOTP) + admin-set-password (kurtarma kodu), aynı SA → aynı SA hedef: hiçbir denemede ikisi birden 200 değil', async () => {
    const sa1 = users.sa1!;
    const t = users.sa2!;
    const outcomes: string[] = [];
    for (let i = 0; i < 8; i++) {
      await sql`delete from mfa.admin_actions where actor_id = ${sa1.id}::uuid and target_id = ${t.id}::uuid`;
      await resetCounter(sa1.id);
      next();
      const [a, b] = await Promise.all([
        post('/auth/v1/admin/mfa-reset', sa1, { user_id: t.id, caller_password: sa1.pw, caller_code: code(sa1.secret!) }),
        post('/functions/v1/admin-set-password', sa1, { user_id: t.id, new_password: t.pw, caller_password: sa1.pw, caller_recovery_code: sa1.codes![i] }),
      ]);
      outcomes.push(`${a.s}/${b.s}`);
      const ok = [a, b].filter((x) => x.s === 200);
      expect(ok.length, `deneme ${i}: ${outcomes.join(' ')}`).toBe(1);
      const other = [a, b].find((x) => x.s !== 200)!;
      expect(other.b.error, JSON.stringify(other.b)).toBe('two_person_required');
      const acts = await sql`select action from mfa.admin_actions where actor_id = ${sa1.id}::uuid and target_id = ${t.id}::uuid`;
      expect(acts).toHaveLength(1);
    }
    await sql`delete from mfa.admin_actions where actor_id = ${sa1.id}::uuid and target_id = ${t.id}::uuid`;
    await resetCounter(sa1.id);
    next();
  }, 60_000);

  it('SEC-04 / REG-03 / CONF-04: admin-set-password (on) tek transaction — kayıt adımı düşerse şifre değişmez, 503 + yalnız e.code', async () => {
    const t = users.crewF!;
    await sql.unsafe(`create or replace function public.mfa_v3_fail() returns trigger language plpgsql as $f$
      begin if new.target_id = '${t.id}'::uuid then raise exception 'mfa-v3-gizli-ayrinti'; end if; return new; end $f$`);
    await sql.unsafe('create trigger mfa_v3_fail before insert on mfa.admin_actions for each row execute function public.mfa_v3_fail()');
    try {
      const old = (await login(t)).b.refresh_token as string;
      const g0 = await gen(t.id);
      const mark = lines.length;
      const r = await post('/functions/v1/admin-set-password', users.sa1!, { user_id: t.id, new_password: 'Yarim-Kalan-1' });
      expect(r.s).toBe(503);
      expect(r.b.error).toBe('temporarily_unavailable');
      expect(r.text).not.toMatch(/mfa-v3-gizli-ayrinti/);
      expect((await login(t, 'Yarim-Kalan-1')).s).toBe(400);     // şifre yazılmadı
      expect((await login(t)).s).toBe(200);
      expect(await gen(t.id)).toBe(g0);
      expect((await refresh(old)).s).toBe(200);
      const logs = lines.slice(mark).join('\n');
      expect(logs).not.toMatch(/mfa-v3-gizli-ayrinti/);
      expect(lines.slice(mark)).toContain('[mfa] db_error code=P0001');
    } finally {
      await sql`drop trigger if exists mfa_v3_fail on mfa.admin_actions`;
      await sql`drop function if exists public.mfa_v3_fail()`;
    }
    // tetikleyici yokken aynı istek 200, gen +1
    const g1 = await gen(t.id);
    expect((await post('/functions/v1/admin-set-password', users.sa1!, { user_id: t.id, new_password: 'Tamam-Sifre-1' })).s).toBe(200);
    expect(await gen(t.id)).toBe(g1 + 1);
    t.pw = 'Tamam-Sifre-1';
  });

  it('SEC-05: pasifleştirilmiş SA (geçerli token + şifre + kod) mfa-reset/unlock, mfa-users ve admin-set-password (on) yapamaz → 403', async () => {
    const sa3 = users.sa3!;
    await enroll(sa3);
    await sql`update public.profiles set active = false where id = ${sa3.id}::uuid`;
    try {
      const u = await post('/auth/v1/admin/mfa-reset', sa3, { user_id: users.sa1!.id, action: 'unlock', ...reauth(sa3) });
      expect(u.s, JSON.stringify(u.b)).toBe(403);
      expect(u.b).toMatchObject({ error: 'forbidden', detail: 'Hesap pasif' });
      next();
      const r = await post('/auth/v1/admin/mfa-reset', sa3, { user_id: users.crewX!.id, ...reauth(sa3) });
      expect(r.s).toBe(403);
      const l = await api('GET', '/auth/v1/admin/mfa-users', { token: await tok(sa3) });
      expect(l.s).toBe(403);
      next();
      const p = await post('/functions/v1/admin-set-password', sa3, { user_id: users.cap!.id, new_password: 'Pasif-SA-1', ...reauth(sa3) });
      expect(p).toMatchObject({ s: 403, b: { detail: 'Hesap pasif' } });
      expect((await login(users.cap!, 'Pasif-SA-1')).s).toBe(400);
      expect(await sql`select 1 from mfa.admin_actions where actor_id = ${sa3.id}::uuid`).toHaveLength(0);
    } finally {
      await sql`update public.profiles set active = true where id = ${sa3.id}::uuid`;
      next();
    }
  });

  it('CONF-02: Bearer uçlarında yanlış kod IP sayacına yazılır (şifre doğru, kod yanlış → net +1)', async () => {
    const u = users.crewIp!;
    await enroll(u);
    for (let i = 0; i < 28; i++) cur!.guard.recordInvalidInput(ip);
    const d = await post('/auth/v1/mfa/disable', u, { password: u.pw, code: wrongFor(u.secret!) });
    expect(d.s).toBe(400);
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(true);     // 30. kayıt: kilidi koyar
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(false);    // eski kodda 29+1=30 → hâlâ açık
    // doğru kod IP sayacında iz bırakmaz
    cur!.guard._resetLoginGuard();
    await resetCounter(u.id);
    for (let i = 0; i < 28; i++) cur!.guard.recordInvalidInput(ip);
    const ok = await post('/auth/v1/mfa/recovery-codes', u, { password: u.pw, code: code(u.secret!) });
    expect(ok.s).toBe(200);
    next();
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(true);     // 29
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(true);     // 30 (kilidi koyar)
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(false);
    await resetCounter(u.id);
  });

  it('CONF-02: SA yeniden doğrulamasında yanlış kod IP sayacına yazılır', async () => {
    const sa1 = users.sa1!;
    for (let i = 0; i < 28; i++) cur!.guard.recordInvalidInput(ip);
    const r = await post('/auth/v1/admin/mfa-reset', sa1, { user_id: users.crewX!.id, action: 'unlock', caller_password: sa1.pw, caller_code: wrongFor(sa1.secret!) });
    expect(r.s).toBe(400);
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(true);
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(false);
    await resetCounter(sa1.id);
  });

  it('CONF-03: grant_type=mfa + JSON olmayan gövde → 400 invalid_mfa (tam gövde) + no-store + IP sayımı', async () => {
    for (let i = 0; i < 28; i++) cur!.guard.recordInvalidInput(ip);
    const r = await api('POST', '/auth/v1/token?grant_type=mfa', { raw: 'xx' });
    expect(r.s).toBe(400);
    expect(r.b).toEqual({ error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE });
    expect(r.h.get('cache-control')).toBe('no-store');
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(true);
    expect(cur!.guard.recordInvalidInput(ip).ok).toBe(false);
    // password grant'te JSON olmayan gövde bugünkü gibi
    const p = await api('POST', '/auth/v1/token?grant_type=password', { raw: 'xx', ip: '203.0.113.250' });
    expect(p).toMatchObject({ s: 400, b: { error: 'invalid_request' } });
  });

  it('SEC-03: 30 eşzamanlı ön sayım → yalnız 5\'i doğrulamaya geçer (yumuşak kilit ön sayımda konur)', async () => {
    const u = users.crewAtt!;
    await enroll(u);
    await resetCounter(u.id);
    const rs = await Promise.all(Array.from({ length: 30 }, () => preCount(sql, u.id)));
    const ok = rs.filter((r) => r.ok) as Array<{ ok: true; count: number }>;
    expect(ok.length).toBe(5);
    expect(ok.map((r) => r.count).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(rs.filter((r) => !r.ok && r.kind === 'soft')).toHaveLength(25);
    expect(await factor(u.id)).toMatchObject({ failed_count: 5 });
    expect((await factor(u.id)).locked_until).not.toBeNull();
    await resetCounter(u.id);
  });

  it('SEC-03: 20. ön sayım sert kilidi hemen koyar; kilitten önce ön sayımı geçmiş doğru kod oturum ALMAZ', async () => {
    const u = users.crewAtt!;
    await sql`update mfa.factors set failed_count = 18, locked_until = null, hard_locked_at = null where user_id = ${u.id}::uuid`;
    const a = await preCount(sql, u.id);                 // doğru kod (19)
    const b = await preCount(sql, u.id);                 // yanlış kod (20)
    expect(a).toMatchObject({ ok: true, count: 19 });
    expect(b).toMatchObject({ ok: true, count: 20 });
    expect((await factor(u.id)).hard_locked_at).not.toBeNull();       // ön sayımda konmuş
    expect((await preCount(sql, u.id)).ok).toBe(false);              // 21. istek doğrulamaya giremez
    await onFailure(sql, u.id, 20);
    const won = await sql.begin((tx: any) => onSuccess(tx, u.id, a as any));
    expect(won).toBe(false);
    const f = await factor(u.id);
    expect(f.failed_count).toBe(20);
    expect(f.hard_locked_at).not.toBeNull();
    // 20. denemenin kendisi doğruysa: kendi koyduğu sert kilidi kaldırır
    await sql`update mfa.factors set failed_count = 19, locked_until = null, hard_locked_at = null where user_id = ${u.id}::uuid`;
    const own = await preCount(sql, u.id);
    expect(own).toMatchObject({ ok: true, count: 20 });
    expect(await sql.begin((tx: any) => onSuccess(tx, u.id, own as any))).toBe(true);
    expect(await factor(u.id)).toMatchObject({ failed_count: 0, locked_until: null, hard_locked_at: null });
    // 5. deneme doğruysa: kendi yumuşak kilidini kaldırır
    await sql`update mfa.factors set failed_count = 4 where user_id = ${u.id}::uuid`;
    const five = await preCount(sql, u.id);
    expect(five).toMatchObject({ ok: true, count: 5 });
    expect((await factor(u.id)).locked_until).not.toBeNull();
    expect(await sql.begin((tx: any) => onSuccess(tx, u.id, five as any))).toBe(true);
    expect(await factor(u.id)).toMatchObject({ failed_count: 0, locked_until: null });
  });

  it('SEC-03 (HTTP): 12 eşzamanlı yanlış mfa grant → en çok 5\'i doğrulanır; sayaç ≤ 5', async () => {
    const u = users.crewAtt!;
    await resetCounter(u.id);
    const toks: string[] = [];
    for (let i = 0; i < 12; i++) { const p = await login(u); expect(p.s).toBe(401); toks.push(p.b.mfa_token); }
    const w = wrongFor(u.secret!);
    const rs = await Promise.all(toks.map((t, i) => grant(t, { code: w }, { ip: `203.0.113.${100 + i}` })));
    // doğrulamaya giren = 400 invalid_mfa (mfa_token_expired değil; kişi başı challenge sınırı da devrede, SEC-06)
    const verified = rs.filter((r) => r.s === 400 && r.b.error_code === 'invalid_mfa').length;
    expect(verified, rs.map((r) => `${r.s}:${r.b.error_code ?? r.b.error}`).join(' ')).toBeLessThanOrEqual(5);
    expect(Number((await factor(u.id)).failed_count)).toBeLessThanOrEqual(5);
    await resetCounter(u.id);
  });

  it('CONF-06 (T-SES-01 yeniden kurulum): onay yanıtındaki oturum refresh 200, eski oturum 400', async () => {
    const u = users.crewRe!;
    const e = await enroll(u);
    const s = await post('/auth/v1/mfa/enroll/start', u, { password: u.pw, code: code(e.secret) });
    expect(s.s).toBe(200);
    next();
    const c = await post('/auth/v1/mfa/enroll/confirm', u, { code: code(s.b.secret) });
    expect(c.s).toBe(200);
    expect((await refresh(e.session.refresh_token)).s).toBe(400);
    expect((await refresh(c.b.session.refresh_token)).s).toBe(200);
    next();
  });

  it('REG-01: §11 adım 4 — SA hedefe şifre sıfırlama, çağıran SA 2FA açmadan 403 caller_mfa_required (şifre yazılmaz)', async () => {
    const sa2 = users.sa2!;
    const sa1 = users.sa1!;
    const r = await post('/functions/v1/admin-set-password', sa2, { user_id: sa1.id, new_password: 'Eski-FE-Govde-1' });
    expect(r).toMatchObject({ s: 403, b: { error: 'caller_mfa_required' } });
    const p = await login(sa1, 'Eski-FE-Govde-1');
    expect(p.s).toBe(400);
  });

  it('CONF-06 (T-RDY-04 uç düzeyi): SUPABASE_JWT_SECRET dolu → enroll/start 503 mfa_unavailable + "hazır değil: second_issuer"', async () => {
    await boot({ SUPABASE_JWT_SECRET: 'ikinci-imzaci-0123456789abcdef0123456789' });
    try {
      const r = await post('/auth/v1/mfa/enroll/start', users.crewX!, { password: users.crewX!.pw });
      expect(r).toMatchObject({ s: 503, b: { error: 'mfa_unavailable' } });
      expect(lines).toContain('[mfa] hazır değil: second_issuer');
    } finally {
      await boot();
    }
  });
});
