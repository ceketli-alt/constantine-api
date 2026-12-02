/**
 * SPEC-2FA §2.2, §10 T-OFF-02/03 — AUTH_2FA tanımsızken (api-vayo) gerçek server.ts:
 *   7 yeni rota 404, grant_type=mfa → 400 unsupported_grant_type, refresh payload {sub,typ,iat,exp};
 *   `sql`'e `mfa.` içeren sorgu gitmez, console satırı yok, setTimeout/setInterval yok.
 * Ayrıca `src/mfa/*` import'unun yan etkisiz olduğu (sorgu/console/timer yok) ölçülür.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { decodeJwt } from 'jose';

const H = vi.hoisted(() => {
  const state = { fetch: null as null | ((r: Request) => Promise<Response>), sql: [] as string[], hash: '' };
  const sql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.sql.push(text);
    if (/lower\(u\.email\)/.test(text)) {
      return Promise.resolve([{ id: '00000000-0000-0000-0000-0000000000c1', email: 'crew@test.invalid', password_hash: state.hash, role: 'crew', active: true }]);
    }
    if (/FROM auth\.users u\s+LEFT JOIN/.test(text)) {
      return Promise.resolve([{ id: values[0], email: 'crew@test.invalid', created_at: new Date(0), role: 'crew', active: true, full_name: null }]);
    }
    return Promise.resolve([]);
  };
  sql.unsafe = (t: string) => { state.sql.push(t); return Promise.resolve([]); };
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

const KEYS = ['AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID', 'DOCS_STORE', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }

// src/mfa/* import'u yan etkisiz (sunucudan ÖNCE, kendi başına).
const sideFx = { log: 0, timers: 0 };
{
  const l = vi.spyOn(console, 'log').mockImplementation(() => { sideFx.log++; });
  const w = vi.spyOn(console, 'warn').mockImplementation(() => { sideFx.log++; });
  const t1 = vi.spyOn(globalThis, 'setTimeout');
  const t2 = vi.spyOn(globalThis, 'setInterval');
  const before = H.state.sql.length;
  await import('../mfa/index.js');
  await import('../mfa/rewrap.js');
  sideFx.timers = t1.mock.calls.length + t2.mock.calls.length + (H.state.sql.length - before);
  l.mockRestore(); w.mockRestore(); t1.mockRestore(); t2.mockRestore();
}

const sig = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
await import('../server.js');
const fetchApp = H.state.fetch!;
const auth = await import('../auth.js');
H.state.hash = await auth.hashPassword('Dogru-Sifre-1');

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sig.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sig.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const access = await auth.issueAccessToken({ id: '00000000-0000-0000-0000-0000000000a1', email: 'sa@test.invalid', role: 'super_admin', active: true });
const call = (method: string, path: string, body?: unknown, token?: string) => fetchApp(new Request(`http://api.test${path}`, {
  method,
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}));

describe('mfa off (T-OFF-02/03)', () => {
  it('src/mfa import\'u yan etkisiz', () => {
    expect(sideFx).toEqual({ log: 0, timers: 0 });
  });

  it('T-OFF-02: 7 rota 404, grant_type=mfa unsupported, refresh payload {sub,typ,iat,exp}', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/auth/v1/mfa/status'], ['POST', '/auth/v1/mfa/enroll/start'], ['POST', '/auth/v1/mfa/enroll/confirm'],
      ['POST', '/auth/v1/mfa/disable'], ['POST', '/auth/v1/mfa/recovery-codes'], ['POST', '/auth/v1/admin/mfa-reset'],
      ['GET', '/auth/v1/admin/mfa-users'],
    ];
    for (const [m, p] of routes) {
      for (const tok of [undefined, access]) {
        const r = await call(m, p, m === 'POST' ? { password: 'x' } : undefined, tok);
        expect(r.status, `${m} ${p}`).toBe(404);
        expect(await r.json()).toEqual({ message: 'Bulunamadı', code: 'not_found' });
      }
    }
    const g = await call('POST', '/auth/v1/token?grant_type=mfa', { mfa_token: 'x', code: '123456' });
    expect(g.status).toBe(400);
    expect(((await g.json()) as any).error).toBe('unsupported_grant_type');

    const pw = await call('POST', '/auth/v1/token?grant_type=password', { email: 'crew@test.invalid', password: 'Dogru-Sifre-1' });
    expect(pw.status).toBe(200);
    const b: any = await pw.json();
    expect(Object.keys(decodeJwt(b.refresh_token)).sort()).toEqual(['exp', 'iat', 'sub', 'typ']);
    const rf = await call('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: b.refresh_token });
    expect(rf.status).toBe(200);
    expect(Object.keys(decodeJwt(((await rf.json()) as any).refresh_token)).sort()).toEqual(['exp', 'iat', 'sub', 'typ']);
  });

  it('T-OFF-03: mfa. sorgusu yok, console yok, timer yok', async () => {
    H.state.sql.length = 0;
    const logs: string[] = [];
    for (const k of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { const s = a.map(String).join(' '); if (!/^\s*(<--|-->)/.test(s)) logs.push(s); });
    }
    const t1 = vi.spyOn(globalThis, 'setTimeout');
    const t2 = vi.spyOn(globalThis, 'setInterval');
    const pw = await call('POST', '/auth/v1/token?grant_type=password', { email: 'crew@test.invalid', password: 'Dogru-Sifre-1' });
    const rt = ((await pw.json()) as any).refresh_token;
    await call('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: rt });
    await call('POST', '/auth/v1/token?grant_type=password', { email: 'crew@test.invalid', password: 'yanlis' });
    await call('POST', '/auth/v1/token?grant_type=mfa', { mfa_token: 'x', code: '123456' });
    await call('POST', '/functions/v1/admin-unlock-login', { user_id: '00000000-0000-0000-0000-0000000000c1' }, access);
    await call('POST', '/functions/v1/admin-set-password', { user_id: '00000000-0000-0000-0000-0000000000c1', new_password: 'abcdefgh' }, access);
    await call('GET', '/auth/v1/mfa/status', undefined, access);
    expect(H.state.sql.length).toBeGreaterThan(0);
    expect(H.state.sql.filter((t) => /mfa\./i.test(t))).toEqual([]);
    expect(logs).toEqual([]);
    expect(t1).not.toHaveBeenCalled();
    expect(t2).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
