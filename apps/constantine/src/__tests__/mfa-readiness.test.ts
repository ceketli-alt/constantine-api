/**
 * SPEC-2FA §2.3, §2.4, §10 T-RDY-03/04/05/06 — hazırlık. Gerçek server.ts (AUTH_2FA=on) + sahte `sql`
 * (DB hatası, kısmi şema, 42P01 enjekte edilir) ve createMfaReadiness birim testleri (gerçek anahtar dosyası).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeJwt } from 'jose';

const H = vi.hoisted(() => {
  const state = {
    fetch: null as null | ((r: Request) => Promise<Response>),
    probe: 'present' as 'present' | 'absent' | 'partial' | 'throw',
    probeCalls: 0,
    mfaQueryError: null as null | { code: string },
    hash: '',
    sql: [] as string[],
  };
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.sql.push(text);
    if (/to_regclass\('mfa\.factors'\)/.test(text)) {
      state.probeCalls++;
      if (state.probe === 'throw') return Promise.reject(Object.assign(new Error('boom'), { code: '57P03' }));
      const all = state.probe === 'present';
      const none = state.probe === 'absent';
      return Promise.resolve([{ a: !none, b: all, c: all, d: all && state.probe !== 'partial', e: all }]);
    }
    if (/FROM mfa\.factors WHERE user_id/.test(text) || /mfa\.session_floor/.test(text)) {
      if (state.mfaQueryError) return Promise.reject(Object.assign(new Error('relation "mfa.factors" does not exist'), state.mfaQueryError));
      return Promise.resolve([{ mfa_on: null, gen: null }]);
    }
    if (/lower\(u\.email\)/.test(text)) {
      return Promise.resolve([{ id: '00000000-0000-0000-0000-0000000000c1', email: 'crew@test.invalid', password_hash: state.hash, role: 'crew', active: true }]);
    }
    if (/FROM auth\.users u\s+LEFT JOIN/.test(text)) {
      return Promise.resolve([{ id: '00000000-0000-0000-0000-0000000000c1', email: 'crew@test.invalid', created_at: new Date(0), role: 'crew', active: true, full_name: null }]);
    }
    return Promise.resolve([]);
  };
  sql.unsafe = () => Promise.resolve([]);
  sql.json = (v: unknown) => v;
  sql.begin = async (fn: (tx: unknown) => unknown) => fn(sql);
  sql.end = async () => {};
  return { state, sql };
});

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({ serve: (o: { fetch: (r: Request) => Promise<Response> }) => { H.state.fetch = o.fetch; return { close: () => {} }; } }));
vi.mock('../db.js', async (o) => ({ ...(await o<object>()), sql: H.sql }));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const keyDir = await mkdtemp(path.join(tmpdir(), 'mfa-rdy-'));
const keyFile = path.join(keyDir, 'totp.key');
await writeFile(keyFile, `1:${randomBytes(32).toString('base64')}\n`, { mode: 0o400 });

const KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'SUPABASE_JWT_SECRET'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) saved[k] = process.env[k];
process.env.AUTH_2FA = 'on';
process.env.AUTH_2FA_KEY_FILE = keyFile;
process.env.AUTH_2FA_KEY_ID = '1';
delete process.env.SUPABASE_JWT_SECRET;

const sig = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
await import('../server.js');
const fetchApp = H.state.fetch!;
const auth = await import('../auth.js');
const guard = await import('../login-guard.js');
const { createMfaReadiness } = await import('../mfa/readiness.js');
H.state.hash = await auth.hashPassword('Dogru-Sifre-1');

afterAll(async () => {
  for (const l of process.listeners('SIGTERM')) if (!sig.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sig.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await rm(keyDir, { recursive: true, force: true });
});

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  guard._resetLoginGuard();
  vi.restoreAllMocks();
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
});
const login = () => fetchApp(new Request('http://api.test/auth/v1/token?grant_type=password', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'crew@test.invalid', password: 'Dogru-Sifre-1' }),
}));

// Sıra önemli: modül düzeyindeki MFA'nın hazırlık memo'su testler arasında taşınır.
describe('hazırlık: gerçek server.ts + sahte sql', () => {
  it('T-RDY-05: dbProbe throw → password grant 503; 2. istek de 503 (saklanmadı, probe 2 kez), token yok', async () => {
    H.state.probe = 'throw';
    H.state.probeCalls = 0;
    const r1 = await login();
    const r2 = await login();
    expect([r1.status, r2.status]).toEqual([503, 503]);
    const b = await r2.json();
    expect(b).toEqual({ error: 'temporarily_unavailable', error_description: 'Giriş geçici olarak yapılamıyor. Biraz sonra tekrar deneyin.' });
    expect(JSON.stringify(b)).not.toMatch(/token/);
    expect(H.state.probeCalls).toBe(2);
    expect(lines.filter((l) => l === '[mfa] hazır değil: db')).toHaveLength(1); // en çok 60 sn'de bir
  });

  it('T-RDY-06a: kısmi şema (session_floor yok) → 503, saklanmaz', async () => {
    H.state.probe = 'partial';
    H.state.probeCalls = 0;
    expect((await login()).status).toBe(503);
    expect((await login()).status).toBe(503);
    expect(H.state.probeCalls).toBe(2);
    expect(lines).toContain('[mfa] hazır değil: partial');
  });

  it('present → 2FA\'sız giriş 200, refresh\'te gen=0; present memo (probe 1 kez)', async () => {
    H.state.probe = 'present';
    H.state.probeCalls = 0;
    const r = await login();
    expect(r.status).toBe(200);
    const p = decodeJwt(((await r.json()) as any).refresh_token);
    expect(p).toMatchObject({ typ: 'refresh', gen: 0 });
    expect(p).not.toHaveProperty('mfa');
    expect(p).not.toHaveProperty('auth_time');
    expect((await login()).status).toBe(200);
    expect(H.state.probeCalls).toBe(1);
  });

  it('T-BF-04: yanlış şifrede mfa sorgusu çalışmaz (yalnız şifre doğruysa)', async () => {
    H.state.sql.length = 0;
    const r = await fetchApp(new Request('http://api.test/auth/v1/token?grant_type=password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'crew@test.invalid', password: 'yanlis' }),
    }));
    expect(r.status).toBe(400);
    expect(H.state.sql.length).toBe(1);
    expect(H.state.sql.filter((t) => /mfa\./.test(t))).toEqual([]);
  });

  it('T-RDY-06b: present memo varken mfa sorgusu 42P01 → 503 + "[mfa] hazır değil: tables" + memo düştü', async () => {
    H.state.mfaQueryError = { code: '42P01' };
    H.state.probeCalls = 0;
    const r = await login();
    expect(r.status).toBe(503);
    expect(lines).toContain('[mfa] hazır değil: tables');
    H.state.mfaQueryError = null;
    H.state.probe = 'absent';
    const r2 = await login();
    expect(r2.status).toBe(200);           // şema yok → bugünkü giriş
    expect(H.state.probeCalls).toBe(1);    // memo düşmüştü, yeniden ölçüldü
    expect(decodeJwt(((await r2.json()) as any).refresh_token)).not.toHaveProperty('gen');
  });
});

describe('createMfaReadiness birim', () => {
  const okProbe = async () => [true, true, true, true, true];
  const mk = (env: Record<string, string | undefined>, over: Partial<Parameters<typeof createMfaReadiness>[0]> = {}) => {
    const log: string[] = [];
    let t = 1_000_000;
    const r = createMfaReadiness({
      env, dbProbe: okProbe, usageProbe: async () => false, expectedUid: process.getuid?.() ?? 0,
      log: (l) => log.push(l), now: () => t, ...over,
    });
    return { r, log, tick: (ms: number) => { t += ms; } };
  };

  it('geçerli anahtar → R-FULL ok, kalıcı memo', async () => {
    const usage = vi.fn(async () => false);
    const { r } = mk({ AUTH_2FA_KEY_FILE: keyFile, AUTH_2FA_KEY_ID: '1' }, { usageProbe: usage });
    expect((await r.full()).ok).toBe(true);
    expect((await r.full()).ok).toBe(true);
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it('T-RDY-03: dosya modu 0644 → hazır değil key_file; 60 sn memo, sonra yeniden', async () => {
    const f = path.join(keyDir, 'k644');
    await writeFile(f, `1:${randomBytes(32).toString('base64')}\n`);
    await chmod(f, 0o644);
    const { r, log, tick } = mk({ AUTH_2FA_KEY_FILE: f, AUTH_2FA_KEY_ID: '1' });
    expect(await r.full()).toEqual({ ok: false, step: 'key_file' });
    expect(log).toEqual(['hazır değil: key_file']);
    await chmod(f, 0o600);
    expect((await r.full()).ok).toBe(false);   // memo
    tick(60_001);
    expect((await r.full()).ok).toBe(true);
  });

  it('key_id eksik/anahtarlıkta yok → key_id', async () => {
    expect(await mk({ AUTH_2FA_KEY_FILE: keyFile }).r.full()).toEqual({ ok: false, step: 'key_id' });
    expect(await mk({ AUTH_2FA_KEY_FILE: keyFile, AUTH_2FA_KEY_ID: '2' }).r.full()).toEqual({ ok: false, step: 'key_id' });
    expect(await mk({ AUTH_2FA_KEY_FILE: path.join(keyDir, 'yok'), AUTH_2FA_KEY_ID: '1' }).r.full()).toEqual({ ok: false, step: 'key_file' });
  });

  it('T-RDY-04: SUPABASE_JWT_SECRET dolu → second_issuer; crm_rest USAGE → crm_rest_usage', async () => {
    expect(await mk({ AUTH_2FA_KEY_FILE: keyFile, AUTH_2FA_KEY_ID: '1', SUPABASE_JWT_SECRET: 'x' }).r.full()).toEqual({ ok: false, step: 'second_issuer' });
    expect(await mk({ AUTH_2FA_KEY_FILE: keyFile, AUTH_2FA_KEY_ID: '1' }, { usageProbe: async () => true }).r.full()).toEqual({ ok: false, step: 'crm_rest_usage' });
  });

  it('R-DB: absent 60 sn memo; error saklanmaz; log 60 sn\'de bir', async () => {
    let flags = [false, false, false, false, false];
    let calls = 0;
    const { r, log, tick } = mk({}, { dbProbe: async () => { calls++; return flags; } });
    expect(await r.db()).toBe('absent');
    expect(await r.db()).toBe('absent');
    expect(calls).toBe(1);
    tick(60_001);
    flags = [true, false, false, false, false];
    expect(await r.db()).toBe('error');
    expect(await r.db()).toBe('error');
    expect(calls).toBe(3);
    flags = [true, true, true, true, true];
    expect(await r.db()).toBe('present');
    expect(await r.db()).toBe('present');
    expect(calls).toBe(4);
    r.invalidate();
    expect(await r.db()).toBe('present');
    expect(calls).toBe(5);
    expect(log).toEqual(['hazır değil: tables', 'hazır değil: partial', 'hazır değil: tables']);
  });
});
