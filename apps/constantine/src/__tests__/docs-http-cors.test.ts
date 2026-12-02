/**
 * SPEC-DOCS §12.7 T-H-02: gerçek server.ts (DOCS_STORE=on) üzerinde CORS preflight
 * (Authorization, Content-Type) geçer; global CORS değişmemiş (expose yalnız Content-Range);
 * global secureHeaders docs cevaplarında da var (CORP same-origin, Referrer-Policy no-referrer).
 * Gerçek DB yok (sql sahte); DOCS_DIR geçici ve bilerek hazır değil → hazırlık 503; port açılmaz.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const H = vi.hoisted(() => {
  const state = { fetch: null as null | ((r: Request) => Promise<Response>) };
  const sql: any = () => Promise.reject(new Error('sql yok'));
  sql.unsafe = () => Promise.reject(new Error('sql yok'));
  sql.begin = async () => { throw new Error('sql yok'); };
  sql.json = (v: unknown) => v;
  sql.end = async () => {};
  return { state, sql };
});

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => {
    H.state.fetch = opts.fetch;
    return { close: (cb?: () => void) => cb?.() };
  },
}));
vi.mock('../db.js', async (orig) => ({ ...(await orig<object>()), sql: H.sql }));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['DOCS_STORE', 'DOCS_DIR', 'DOCS_KEK_ID', 'DOCS_KEYRING_FILE'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const dir = await mkdtemp(path.join(tmpdir(), 'docs-cors-'));   // mod 0700 değil/objects yok → hazır değil
process.env.DOCS_STORE = 'on';
process.env.DOCS_DIR = dir;
process.env.DOCS_KEYRING_FILE = path.join(dir, 'yok');
process.env.DOCS_KEK_ID = '1';
vi.spyOn(console, 'warn').mockImplementation(() => {});
vi.spyOn(console, 'log').mockImplementation(() => {});
await import('../server.js');
const fetch = H.state.fetch!;

afterAll(async () => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const ORIGIN = 'https://crm.test.invalid';
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const token = await new SignJWT({ sub: '00000000-0000-4000-8000-0000000000c1', email: 'crew@test.invalid', role: 'crew' })
  .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
const DOC = '00000000-0000-4000-8000-0000000000d1';

describe('T-H-02 CORS', () => {
  for (const [method, p] of [
    ['POST', `/docs/v1/files?parent_kind=expense&parent_id=${DOC}&kind=receipt`],
    ['GET', `/docs/v1/files/${DOC}/content`],
    ['DELETE', `/docs/v1/files/${DOC}`],
  ] as const) {
    it(`preflight ${method} ${p.split('?')[0]}: Authorization + Content-Type izinli`, async () => {
      const r = await fetch(new Request(`http://api.test${p}`, {
        method: 'OPTIONS',
        headers: { Origin: ORIGIN, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization, content-type' },
      }));
      expect(r.status).toBe(204);
      expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      const allowH = (r.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
      expect(allowH).toEqual(expect.arrayContaining(['authorization', 'content-type']));
      expect((r.headers.get('access-control-allow-methods') ?? '').split(',')).toContain(method);
    });
  }

  it('docs cevapları: expose yalnız Content-Range (Retry-After eklenmez); CORP + Referrer-Policy global', async () => {
    const un = await fetch(new Request('http://api.test/docs/v1/status', { headers: { Origin: ORIGIN } }));
    expect(un.status).toBe(401);
    expect(await un.json()).toEqual({ code: 'unauthorized', message: 'Giriş gerekli.' });
    const au = await fetch(new Request('http://api.test/docs/v1/status', { headers: { Origin: ORIGIN, Authorization: `Bearer ${token}` } }));
    expect(au.status).toBe(503);
    expect(((await au.json()) as any).code).toBe('docs_unavailable');
    for (const r of [un, au]) {
      expect(r.headers.get('access-control-expose-headers')).toBe('Content-Range');
      expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      expect(r.headers.get('cache-control')).toBe('no-store, private, max-age=0');
    }
  });
});
