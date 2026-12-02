/**
 * SPEC-DOCS §12.1 T-OFF-01 / T-OFF-04: bayrak kapalıyken gerçek server.ts bit-aynı.
 *
 *   - DOCS_STORE tanımsız, '', 'ON', ' on', 'yes', '1', 'off' → app.routes tanımsızdakiyle birebir;
 *     /docs/ rotası yok; /docs/v1/* cevabı bilinmeyen yolla (status, başlıklar, gövde) bayt-eşit;
 *     [docs] log satırı yok, global sql çağrısı yok.
 *   - Yalnız 'on' → tam 8 /docs/v1 rotası /storage/v1/* bloğundan sonra; diğer rotalar aynı sırada.
 *   - Bilinmeyen değer → tek uyarı satırı; tanımsız ve 'off' → 0 satır.
 * Gerçek DB yok: global sql sahte; port açılmaz; .env okunmaz.
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = vi.hoisted(() => {
  const state = { fetch: null as null | ((r: Request) => Promise<Response>), sqlCalls: 0 };
  const sql: any = () => { state.sqlCalls++; return Promise.resolve([]); };
  sql.unsafe = () => { state.sqlCalls++; return Promise.resolve([]); };
  sql.begin = async () => { state.sqlCalls++; return []; };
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

const DOCS_KEYS = Object.keys(process.env).filter((k) => k.startsWith('DOCS_'));
const saved: Record<string, string | undefined> = {};
for (const k of DOCS_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };

function dropSignalListeners() {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
}

afterAll(() => {
  dropSignalListeners();
  delete process.env.DOCS_STORE;
  for (const k of DOCS_KEYS) if (saved[k] !== undefined) process.env[k] = saved[k];
});

interface Loaded {
  routes: string[];
  fetch: (r: Request) => Promise<Response>;
  warns: string[];
}

/** server.ts'i verilen DOCS_STORE ile sıfırdan yükler. */
async function load(value: string | undefined): Promise<Loaded> {
  vi.resetModules();
  if (value === undefined) delete process.env.DOCS_STORE; else process.env.DOCS_STORE = value;
  const warns: string[] = [];
  const w = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(a.map(String).join(' ')); });
  try {
    const mod = await import('../server.js');
    return { routes: mod.app.routes.map((r) => `${r.method} ${r.path}`), fetch: H.state.fetch!, warns };
  } finally {
    w.mockRestore();
    dropSignalListeners();
  }
}

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const crewToken = await new SignJWT({ sub: '00000000-0000-4000-8000-0000000000c1', email: 'crew@test.invalid', role: 'crew' })
  .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);

const DOC = '00000000-0000-4000-8000-0000000000d1';
const PROBES: Array<{ method: string; path: string }> = [
  { method: 'GET', path: '/docs/v1/status' },
  { method: 'GET', path: `/docs/v1/files?parent_kind=expense&parent_id=${DOC}` },
  { method: 'POST', path: `/docs/v1/files?parent_kind=expense&parent_id=${DOC}&kind=receipt` },
  { method: 'GET', path: `/docs/v1/files/${DOC}/content` },
  { method: 'DELETE', path: `/docs/v1/files/${DOC}` },
  { method: 'POST', path: `/docs/v1/files/${DOC}/restore` },
  { method: 'POST', path: `/docs/v1/files/${DOC}/purge` },
  { method: 'GET', path: '/docs/v1/stats' },
  { method: 'GET', path: '/docs/v1/' },
];

async function snap(fetch: Loaded['fetch'], method: string, path: string, auth: boolean) {
  const headers: Record<string, string> = {};
  if (auth) headers.Authorization = `Bearer ${crewToken}`;
  const res = await fetch(new Request(`http://api.test${path}`, { method, headers }));
  return {
    status: res.status,
    headers: [...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b)),
    body: await res.text(),
  };
}

const baseline = await load(undefined);

describe('T-OFF-01 bayrak kapalı: rota listesi ve cevaplar', () => {
  it('tanımsız: /docs/ rotası yok', () => {
    expect(baseline.routes.some((r) => r.includes('/docs/'))).toBe(false);
    expect(baseline.warns.join('\n')).not.toMatch(/\[docs\]/);
  });

  for (const v of ['', 'ON', ' on', 'yes', '1', 'off', 'on ', 'On']) {
    it(`DOCS_STORE=${JSON.stringify(v)} → app.routes tanımsızla birebir, /docs/v1/* bilinmeyen yolla bayt-eşit`, async () => {
      const L = await load(v);
      expect(L.routes).toEqual(baseline.routes);
      const logs: string[] = [];
      const lg = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
      const sqlBefore = H.state.sqlCalls;
      try {
        for (const auth of [false, true]) {
          const unknown = await snap(L.fetch, 'GET', '/nope-not-a-route', auth);
          expect(unknown.status).toBe(404);
          expect(unknown.body).toBe('{"message":"Bulunamadı","code":"not_found"}');
          for (const p of PROBES) {
            const got = await snap(L.fetch, p.method, p.path, auth);
            expect(got, `${p.method} ${p.path} auth=${auth}`).toEqual(unknown);
          }
        }
      } finally {
        lg.mockRestore();
      }
      expect(H.state.sqlCalls - sqlBefore).toBe(0);
      expect(logs.join('\n')).not.toMatch(/\[docs\]/);
    });
  }
});

describe('T-OFF-04 açılış uyarısı', () => {
  it('bilinmeyen değer → tek satır; tanımsız ve off → 0 satır', async () => {
    expect((await load('yes')).warns.filter((w) => w.includes('[docs]'))).toEqual(['[docs] bilinmeyen DOCS_STORE değeri → kapalı']);
    expect((await load(' on')).warns.filter((w) => w.includes('[docs]'))).toEqual(['[docs] bilinmeyen DOCS_STORE değeri → kapalı']);
    expect((await load('off')).warns.filter((w) => w.includes('[docs]'))).toEqual([]);
    expect((await load(undefined)).warns.filter((w) => w.includes('[docs]'))).toEqual([]);
  });
});

describe('T-OFF-01 bayrak açık', () => {
  it("yalnız 'on' → 8 /docs/v1 rotası, /storage/v1/* bloğundan sonra; diğer rotalar aynı sırada", async () => {
    const L = await load('on');
    expect(L.warns.join('\n')).not.toMatch(/\[docs\]/);
    const docs = L.routes.filter((r) => r.includes('/docs/'));
    expect(docs).toEqual([
      'GET /docs/v1/status',
      'GET /docs/v1/files',
      'POST /docs/v1/files',
      'GET /docs/v1/files/:id/content',
      'DELETE /docs/v1/files/:id',
      'POST /docs/v1/files/:id/restore',
      'POST /docs/v1/files/:id/purge',
      'GET /docs/v1/stats',
    ]);
    expect(L.routes.filter((r) => !r.includes('/docs/'))).toEqual(baseline.routes);
    const iStorage = L.routes.indexOf('ALL /storage/v1/*');
    expect(iStorage).toBeGreaterThanOrEqual(0);
    expect(L.routes.indexOf('GET /docs/v1/status')).toBe(iStorage + 1);
  });

  it("'on' + girişsiz → 401 unauthorized (hazırlık ölçülmez, DB'ye gidilmez)", async () => {
    const L = await load('on');
    const before = H.state.sqlCalls;
    for (const p of PROBES.slice(0, 8)) {
      const r = await snap(L.fetch, p.method, p.path, false);
      expect(r.status, `${p.method} ${p.path}`).toBe(401);
      expect(JSON.parse(r.body)).toEqual({ code: 'unauthorized', message: 'Giriş gerekli.' });
    }
    expect(H.state.sqlCalls - before).toBe(0);
  });
});
