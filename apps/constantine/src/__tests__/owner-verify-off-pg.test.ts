/**
 * SPEC-OWNER bağımsız doğrulama (DOGRULA-RAPOR-v1) — OWNER_LAYER TANIMSIZ (canlıdaki bugünkü .env) + RLS shadow,
 * 0024–0027 uygulanmış atılabilir PG. İki durum:
 *   F-1 crm_owner BOŞ: bugünkü davranış (yönetici rol verir, SA şifresi sıfırlar, restore_deleted_record SA'ya açık),
 *       owner uçları 404, X-Client-Batch okunmaz, CORS listesi aynı; geçmiş yine de yazılır (K4).
 *   F-2 crm_owner DOLU, bayrak kapalı (geçiş anı): REST'teki sahip kısıtları DB'de çalışır; admin-set-password'ün
 *       SA hedefi açık kalır (şartname §2 dört durum tablosu).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, setOwner, clearOwner, suJson } from './owner-pg-helpers.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};
const TAG = `F${randomUUID().slice(0, 6)}`;

describe.skipIf(!OWNER_PG_ENABLED)('DOGRULA v1: OWNER_LAYER kapalı + shadow', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  let alpha = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'f@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const req = async (method: string, path: string, sub: string | null, role: string, body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { ...extra };
    if (sub) headers.Authorization = `Bearer ${await tok(sub, role)}`;
    let b: string | undefined;
    if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; headers.Prefer ??= 'return=representation'; }
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers, body: b }));
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed, headers: r.headers };
  };
  const lastChange = (table: string, key: string, op?: string) =>
    suJson<any>(`select to_json(c) from audit.change c where table_name = '${table}' and row_key = '${key}'${op ? ` and op = '${op}'` : ''} order by id desc limit 1`);

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '1';
    process.env.RLS_RPC_CHECKS = 'shadow';
    process.env.RLS_FN_CHECKS = 'shadow';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    for (const r of await db`select id::text as id, split_part(split_part(email, '@', 1), '-', 2) as tag from profiles where email like 'fx-%@example.invalid'`) u[r.tag] = r.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    u.sa2 = randomUUID(); u.sa3 = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`f-sa2-${TAG}@test.invalid`}), (${u.sa3}::uuid, ${`f-sa3-${TAG}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', full_name = 'F Yonetici 2' where id = ${u.sa2}::uuid`;
    await db`update profiles set role = 'super_admin', full_name = 'F Yonetici 3' where id = ${u.sa3}::uuid`;
    clearOwner();
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await db`update profiles set role = 'crew' where id = ${u.crew}::uuid`;
      await db`delete from bookings where guest_name like ${TAG + '%'}`;
      await db`delete from expenses where description like ${TAG + '%'}`;
      await db`delete from auth.users where id in (${u.sa2}::uuid, ${u.sa3}::uuid)`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  it('F-1a owner uçları yok (404 function_not_found), CORS listesi X-Client-Batch içermiyor', async () => {
    for (const p of ['me', 'changes', 'undo/preview']) {
      const r = await req(p === 'undo/preview' ? 'POST' : 'GET', `/functions/v1/owner/${p}`, u.sa!, 'super_admin', p === 'undo/preview' ? { change_id: 1 } : undefined);
      expect(r.status, p).toBe(404);
      expect(r.body).toMatchObject({ error: 'function_not_found' });
    }
    const pre = await req('OPTIONS', '/rest/v1/bookings', null, 'anon', undefined,
      { Origin: 'http://fe.test', 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-client-batch' });
    expect(String(pre.headers.get('access-control-allow-headers') ?? '').toLowerCase()).not.toContain('x-client-batch');
  });

  it('F-1b sahip satırı yok: yönetici rol verir, başka SA şifresini sıfırlar, silineni geri yükler (bugünkü davranış)', async () => {
    const p = await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin', { role: 'super_admin' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect((await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin', { role: 'crew' })).status).toBe(200);
    const pw = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.sa3, new_password: 'yeni-sifre-12345' });
    expect(pw.status, JSON.stringify(pw.body)).toBe(200);
    // geçmiş: şifre yazması bayrak kapalıyken sistem olarak (origin boş), hash değeri yok
    const pc = lastChange('users', u.sa3!, 'U');
    expect(pc).toMatchObject({ actor_kind: 'system', origin: null, redacted_cols: ['password_hash'] });
    expect(JSON.stringify(pc)).not.toContain('argon2');
    // gider sil + restore_deleted_record SA'ya açık
    const e = randomUUID();
    expect((await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin', { id: e, boat_id: alpha, amount: 3, category: 'other', date: '2027-02-01', description: `${TAG}-f1` })).status).toBe(201);
    await req('DELETE', `/rest/v1/expenses?id=eq.${e}`, u.sa2!, 'super_admin');
    const arch = (await db`select id::int from deleted_records where table_name = 'expenses' and record_id = ${e}::uuid`)[0].id;
    const rr = await req('POST', '/rest/v1/rpc/restore_deleted_record', u.sa2!, 'super_admin', { p_id: arch });
    expect(rr.status, JSON.stringify(rr.body)).toBe(200);
    expect((await db`select count(*)::int n from expenses where id = ${e}::uuid`)[0].n).toBe(1);
    // ayar yazması açık
    const ac = await req('POST', '/rest/v1/app_config', u.sa2!, 'super_admin', { key: `f.${TAG}`, value: '1' });
    expect(ac.status, JSON.stringify(ac.body)).toBe(201);
    await db`delete from app_config where key = ${`f.${TAG}`}`;
    // geçmiş yine de yazılıyor (K4) ama X-Client-Batch okunmuyor
    const cb = randomUUID();
    const bk = randomUUID();
    expect((await req('POST', '/rest/v1/bookings', u.sa2!, 'super_admin', { id: bk, boat_id: alpha, date: '2027-02-02', guest_name: `${TAG}-f1` }, { 'X-Client-Batch': cb })).status).toBe(201);
    expect(lastChange('bookings', bk, 'I')).toMatchObject({ actor_id: u.sa2, actor_kind: 'user', client_batch: null });
    expect(suJson<number>(`select count(*) from audit.denied_attempt where actor_id = '${u.sa2}'`)).toBe(0);
  });

  it('F-1c sır okuma kapısı kapalıyken yok (kaptanın app_config okuması bugünkü kod yolundan)', async () => {
    const r = await req('GET', '/rest/v1/app_config?select=key', u.captain!, 'captain');
    expect(r.body?.code).not.toBe('secret_table');
  });

  it('F-2 sahip satırı var + bayrak kapalı: REST kısıtları DB\'de; Sürüm 3 (F3) admin-set-password SA ve sahip hedefi DB\'de kapalı', async () => {
    setOwner(u.sa!);
    try {
      const p = await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin', { role: 'super_admin' });
      expect(p).toMatchObject({ status: 400, body: { code: 'rest_error' } });
      expect(p.body.message).toMatch(/yalnız sahip/);
      const hash = async (id: string) => (await db`select password_hash from auth.users where id = ${id}::uuid`)[0].password_hash;
      const before = { sa3: await hash(u.sa3!), owner: await hash(u.sa!) };
      // Bayrak kapalı: API kapısı yok, yazma claim'siz (sistem). Sahip satırı varken DB claim'siz şifre yazmasını
      // sahip / SA hedefinde yalnız postgres oturumuna bırakır → yanıt bugünkü hata yolu (500), şifre değişmez.
      for (const t of [u.sa3!, u.sa!]) {
        const pw = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: t, new_password: 'yeni-sifre-12345' });
        expect(pw.status, t).toBe(500);
      }
      expect(await hash(u.sa3!)).toBe(before.sa3);
      expect(await hash(u.sa!)).toBe(before.owner);
      // kaptan hedefi bugünkü gibi açık
      const cap = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.captain, new_password: 'yeni-sifre-12345' });
      expect(cap.status).toBe(200);
      // bayrak kapalıyken ret kaydı da yok
      expect(suJson<number>(`select count(*) from audit.denied_attempt where actor_id = '${u.sa2}'`)).toBe(0);
    } finally {
      clearOwner();
    }
  });
});
