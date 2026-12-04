/**
 * PARCA-F7 §8.3 T-API (fin-kasa-api-pg) — gerçek server.ts (FIN_LEDGER + FIN_FX + FIN_KASA, OWNER_LAYER=on, RLS_MODE=shadow) +
 * atılabilir PG (0029/0030 + 0036 + 0038 [+ 0039]).
 *   fin/status.kasa 0039'suz false, 0039'la true; uçtan uca tahsilat → teslim → sayım → düzeltme → gider onayı HTTP üstünden;
 *   hata gövdeleri (§5.5); reddedilen bekçi denemesi sahip katmanının ret kaydına düşer; log satırlarında kişi adı yok.
 * Dosya sonunda F7, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL, MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newBooking, newExpense, balanceOf, accountOf } from './fin-pg-helpers.js';
import { setupKasa, teardownKasa, type KasaFx } from './fin-kasa-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_PARTNERSHIP', 'FIN_FX', 'FIN_KASA', 'RLS_SHADOW_SAMPLE'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!FIN_PG_ENABLED)('F7 uçtan uca (server.ts + PG, FIN_KASA=on)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let appSqlEnd: () => Promise<void>;
  let k: KasaFx;
  const logs: string[] = [];
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const role = (uid: string) => (uid === k.sa ? 'super_admin' : uid === k.p ? 'partner' : uid === k.k ? 'captain' : 'crew');
  const call = async (method: string, p: string, uid: string | null, body?: unknown) => {
    const h: Record<string, string> = {};
    if (uid) h.Authorization = `Bearer ${await tok(uid, role(uid))}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: await r.json() as any };
  };
  const F = '/functions/v1/fin';
  const denied = (c: string) => suJson<number>(`select count(*) from audit.denied_attempt where constraint_name = '${c}'`) ?? 0;

  beforeAll(async () => {
    sql = await openPg(3);
    k = await setupKasa(sql, { on: false });
    for (const x of KEYS) { saved[x] = process.env[x]; delete process.env[x]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_LEDGER = 'on'; process.env.FIN_FX = 'on'; process.env.FIN_KASA = 'on';
    process.env.OWNER_LAYER = 'on'; process.env.RLS_MODE = 'shadow'; process.env.RLS_SHADOW_SAMPLE = '1';
    const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    vi.spyOn(console, 'error').mockImplementation(cap);
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    appSqlEnd = () => dbm.sql.end({ timeout: 5 });
  }, 180_000);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
      await appSqlEnd?.();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const x of KEYS) { if (saved[x] === undefined) delete process.env[x]; else process.env[x] = saved[x]; }
      vi.restoreAllMocks();
      if (FIN_PG_ENABLED) teardownKasa(k);
    }
  }, 180_000);

  it('açılış satırları; fin/status.kasa 0039\'suz false, 0039\'la true', async () => {
    await new Promise((r) => setTimeout(r, 200));
    expect(logs).toContain('[fin] kasa=on');
    expect(logs.some((l) => /^\[fin\] kasa_drift=\d+/.test(l))).toBe(true);
    let s = await call('GET', `${F}/status`, k.c);
    expect(s.body).toMatchObject({ ledger: true, fx: true, kasa: false });
    su(['-f', path.join(MIG, '0039_fin_kasa_on.sql')]);
    s = await call('GET', `${F}/status`, k.c);
    expect(s.body.kasa).toBe(true);
  });

  it('uçtan uca: tahsilat → teslim → sayım → düzeltme → gider onayı (HTTP)', async () => {
    const bk = await newBooking(sql, { boat: k.b1, price: 2000 });
    const c = await call('POST', `${F}/collect`, k.c, { booking_id: bk, amount: '500', method: 'cash', client_key: randomUUID() });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.movement.account_id).toBeTruthy();
    const bal = await call('GET', `${F}/balances?boat_id=${k.b1}`, k.c);
    expect(bal.status).toBe(200);
    expect(bal.body.people).toEqual([expect.objectContaining({ holder_id: k.c, currency: 'TRY', escrow_minor: 50000 })]);
    expect(bal.body.accounts).toEqual([]);
    const h = await call('POST', `${F}/handover`, k.c, { boat_id: k.b1, holder_id: k.c, lines: [{ currency: 'TRY', amount: '500' }], client_key: randomUUID() });
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    const self = await call('POST', `${F}/handover/${h.body.handover.id}/confirm`, k.c, {});
    expect(self.status).toBe(403);
    const hc = await call('POST', `${F}/handover/${h.body.handover.id}/confirm`, k.k, {});
    expect(hc.status, JSON.stringify(hc.body)).toBe(200);
    const cash = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    expect(balanceOf(cash)).toBe(50000);
    const cnt = await call('POST', `${F}/count`, k.k, { owner_kind: 'boat', boat_id: k.b1, kind: 'cash', lines: [{ currency: 'TRY', counted: '450' }], client_key: randomUUID() });
    expect(cnt.status, JSON.stringify(cnt.body)).toBe(200);
    const cc = await call('POST', `${F}/count/${cnt.body.count.id}/confirm`, k.p, {});
    expect(cc.status).toBe(200);
    expect(cc.body.adjusts[0].delta_minor).toBe(-5000);
    const ap = await call('POST', `${F}/adjust/${cc.body.adjusts[0].id}/approve`, k.p, {});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(balanceOf(cash)).toBe(45000);
    const g = await newExpense(sql, { boat: k.b1, amount: 100, created_by: k.c });
    const src = await call('GET', `${F}/expense/sources?expense_id=${g}`, k.p);
    expect(src.status).toBe(200);
    expect((src.body.rows as any[]).some((r) => r.account_id === cash && r.balance_minor === 45000)).toBe(true);
    const ea = await call('POST', `${F}/expense/${g}/approve`, k.p, { account_id: cash, client_key: randomUUID() });
    expect(ea.status, JSON.stringify(ea.body)).toBe(200);
    expect(ea.body).toMatchObject({ status: 'approved', kasa: 'paid' });
    expect(balanceOf(cash)).toBe(35000);
    const mv = await call('GET', `${F}/accounts/${cash}/movements`, k.p);
    // iş günü sırası: gider ödemesi giderin tarihiyle (2 Ara), teslim ve düzeltme bugün
    expect(mv.body.rows.map((r: any) => r.kind)).toEqual(['expense_payment', 'handover', 'adjust']);
    expect(mv.body.rows.at(-1).running_minor).toBe(35000);
  });

  it('hata gövdeleri ve ret kaydı: would_go_negative 409 (detay), crm_guard_fin_role 403 + denied_attempt, bad_request 400, function adları gizli', async () => {
    const cash = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    const g = await newExpense(sql, { boat: k.b1, amount: 1000, created_by: k.c });
    const neg = await call('POST', `${F}/expense/${g}/approve`, k.p, { account_id: cash, client_key: randomUUID() });
    expect(neg.status).toBe(409);
    expect(neg.body).toEqual({ error: 'conflict', code: 'would_go_negative', detail: { balance_minor: 35000, shortfall_minor: 65000, currency: 'TRY', account_id: cash } });
    const before = denied('crm_guard_fin_role');
    const r = await call('POST', `${F}/transfer`, k.p, { from_account_id: cash, to_account_id: mz, amount: '1', client_key: randomUUID() });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('forbidden');
    expect(denied('crm_guard_fin_role')).toBe(before + 1);
    const bad = await call('POST', `${F}/transfer`, k.p, { from_account_id: cash, to_account_id: cash, amount: '1', client_key: randomUUID() });
    expect(bad).toEqual({ status: 400, body: { error: 'bad_request', code: 'bad_request', field: 'to_account_id' } });
    expect(JSON.stringify(neg.body) + JSON.stringify(r.body)).not.toMatch(/fin\.|pg_|SQLSTATE/);
    expect((await call('GET', `${F}/kasa/reconcile`, k.p)).status).toBe(403);
    const rec = await call('GET', `${F}/kasa/reconcile`, k.sa);
    expect(rec.status).toBe(200);
    expect(rec.body).toHaveProperty('negative');
    // log satırlarında kişi adı / e-posta yok
    const names = suJson<string[]>(`select json_agg(full_name) from public.profiles where full_name is not null and (email like 'fx-%' or email like 'kasa-%')`);
    const all = logs.join('\n');
    for (const n of names) expect(all.includes(n), n).toBe(false);
    expect(all).not.toMatch(/@example\.invalid|@test\.invalid/);
  });
});
