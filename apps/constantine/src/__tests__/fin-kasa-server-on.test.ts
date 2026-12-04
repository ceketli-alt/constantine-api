/**
 * PARCA-F7 §8.1 (fin-kasa-server-on) — FIN_LEDGER + FIN_FX + FIN_KASA açık (+ OWNER_LAYER): gerçek server.ts kablolaması, sahte DB.
 *   kasa rotaları kayıtlı (yakalayıcıdan önce); açılış [fin] kasa=on + kasa_drift; status.kasa = 0038 ∧ 0039 (ayrı ek sorgu);
 *   her uç girişsiz 401, girdi 400 (field), doğru fin.* fonksiyonu ve parametre JSON'u; reconcile / resync yönetici dışına 403
 *   (DB'ye gitmeden); hata eşlemesi (§5.5); movements kasa türlerini kabul eder.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

const H = await vi.hoisted(async () => (await import('./fin-server-mock.js')).createFinServerMock());

vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.state.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>();
  return {
    ...real,
    sql: H.globalSql,
    withRequestContext: async (ctx: any, fn: (tx: unknown) => Promise<unknown>, opts?: any) => {
      const trace: Record<string, unknown>[] = [];
      H.state.wrc.push({ ctx, trace });
      const tx = H.fakeTx(ctx, trace);
      await real.applyRequestContext(tx, ctx, opts);
      return fn(tx);
    },
  };
});
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RPC_ALLOWLIST', 'AUTH_2FA', 'CORS_ORIGINS', 'FIN_LEDGER', 'FIN_CONFLICT',
  'FIN_PARTNERSHIP', 'FIN_FX', 'FIN_CANCEL', 'FIN_KASA'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
process.env.FIN_LEDGER = 'on';
process.env.FIN_FX = 'on';
process.env.FIN_KASA = 'on';
process.env.OWNER_LAYER = 'on';
const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
const bootLogs: string[] = [];
const origLog = console.log;
console.log = (...a: unknown[]) => { bootLogs.push(a.map(String).join(' ')); };
const server = await import('../server.js');
await new Promise((r) => setTimeout(r, 0));
console.log = origLog;
const appFetch = H.state.fetch!;
const { _resetDenied } = await import('../owner/denied.js');

afterAll(() => {
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
const tok = (sub: string, role: string) =>
  new SignJWT({ sub, email: 'x@test.invalid', role }).setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
const U = { sa: '00000000-0000-4000-8000-0000000000a1', partner: '00000000-0000-4000-8000-0000000000b1', crew: '00000000-0000-4000-8000-0000000000c2' };
const B = '11111111-1111-4111-8111-111111111111';
const K = '22222222-2222-4222-8222-222222222222';
const P = '/functions/v1/fin';

let logs: string[] = [];
beforeEach(() => {
  H.state.globalSql.length = 0; H.state.wrc.length = 0; H.state.denied.length = 0;
  H.state.finThrow = null; H.state.finResult = { ok: true }; H.state.installed = true; H.state.movementsPages = [];
  H.state.fxInstalled = true; H.state.kasaInstalled = true; H.state.kasaOn = true;
  H.state.users = { [U.sa]: { role: 'super_admin', active: true }, [U.partner]: { role: 'partner', active: true }, [U.crew]: { role: 'crew', active: true } };
  _resetDenied();
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { vi.restoreAllMocks(); });

async function req(method: string, p: string, sub: string | null, jwtRole: string, body?: unknown): Promise<Response> {
  const h: Record<string, string> = {};
  if (sub) h.Authorization = `Bearer ${await tok(sub, jwtRole)}`;
  let b: string | undefined;
  if (body !== undefined) { b = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  return appFetch(new Request(`http://api.test${p}`, { method, headers: h, body: b }));
}
const allTrace = () => H.state.wrc.flatMap((w) => w.trace);
const sqlOf = () => allTrace().map((t) => String(t.unsafe ?? t.text ?? ''));

import { KASA_ROUTES } from './fin-kasa-routes.js';

describe('kablolama (FIN_KASA açık)', () => {
  it('kasa rotaları kayıtlı, yakalayıcıdan önce', () => {
    const routes = server.app.routes;
    const iCatch = routes.findIndex((r) => r.path === '/functions/v1/:fn');
    const all = routes.map((r) => `${r.method} ${r.path}`);
    for (const r of KASA_ROUTES) expect(all, r).toContain(r);
    for (const r of routes.filter((x) => KASA_ROUTES.includes(`${x.method} ${x.path}`))) expect(routes.indexOf(r)).toBeLessThan(iCatch);
  });
  it('açılış: [fin] kasa=on ve [fin] kasa_drift=0', () => {
    expect(bootLogs).toContain('[fin] kasa=on');
    expect(bootLogs).toContain('[fin] kasa_drift=0');
  });
});

describe('status', () => {
  it('kasa = 0038 ∧ 0039 (ayrı ek sorgu); biri yoksa false', async () => {
    let r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(await r.json()).toEqual({ ledger: true, conflict: false, cancel: false, fx: true, partnership: false, kasa: true, cutover: null });
    const q = H.state.wrc.at(-1)!.trace.map((t) => String(t.text ?? '')).filter((t) => /to_regclass/.test(t));
    expect(q.some((t) => t.includes("to_regclass('fin.account') IS NOT NULL AS kasa_installed") && t.includes("tgname = 'fin_movement_kasa_stamp'"))).toBe(true);
    H.state.kasaOn = false;
    r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(((await r.json()) as any).kasa).toBe(false);
    H.state.kasaOn = true; H.state.kasaInstalled = false;
    r = await req('GET', `${P}/status`, U.crew, 'crew');
    expect(((await r.json()) as any).kasa).toBe(false);
  });
});

describe('kasa uçları', () => {
  const A = '33333333-3333-4333-8333-333333333333';
  const cases: Array<[string, string, unknown, string, Record<string, unknown>]> = [
    ['GET', `/accounts?boat_id=${B}&all=1`, undefined, 'kasa_accounts', { boat_id: B, all: true }],
    ['POST', '/accounts', { owner_kind: 'merkez', kind: 'bank', currency: 'TRY', label: ' Ziraat ' }, 'kasa_account_set', { owner_kind: 'merkez', kind: 'bank', currency: 'TRY', label: 'Ziraat' }],
    ['GET', `/balances?boat_id=${B}`, undefined, 'kasa_balances', { boat_id: B }],
    ['GET', `/accounts/${A}/movements?from=2026-12-01&limit=50`, undefined, 'kasa_account_movements', { account_id: A, from: '2026-12-01', limit: 50 }],
    ['POST', '/handover', { boat_id: B, holder_id: A, lines: [{ currency: 'TRY', amount: '500' }], client_key: K }, 'kasa_handover_open',
      { boat_id: B, holder_id: A, source_kind: 'escrow', lines: [{ currency: 'TRY', amount: '500' }], client_key: K }],
    ['POST', `/handover/${A}/confirm`, {}, 'kasa_handover_decide', { id: A, action: 'confirm' }],
    ['POST', `/handover/${A}/reject`, { note: 'eksik' }, 'kasa_handover_decide', { id: A, action: 'reject', note: 'eksik' }],
    ['GET', '/handovers?status=pending&mine=1', undefined, 'kasa_handovers', { status: 'pending', mine: true }],
    ['POST', '/count', { owner_kind: 'boat', boat_id: B, kind: 'cash', lines: [{ currency: 'TRY', counted: '0' }], client_key: K }, 'kasa_count_open',
      { owner_kind: 'boat', boat_id: B, kind: 'cash', lines: [{ currency: 'TRY', counted: '0' }], client_key: K }],
    ['POST', `/count/${A}/withdraw`, {}, 'kasa_count_decide', { id: A, action: 'withdraw' }],
    ['GET', '/counts', undefined, 'kasa_counts', {}],
    ['POST', '/adjust', { account_id: A, target: '-12.5', reason: 'sayım', client_key: K }, 'kasa_adjust_open', { account_id: A, target: '-12.5', reason: 'sayım', client_key: K }],
    ['POST', `/adjust/${A}/approve`, { allow_negative: true }, 'kasa_adjust_decide', { id: A, action: 'approve', allow_negative: true }],
    ['GET', '/adjusts?status=superseded', undefined, 'kasa_adjusts', { status: 'superseded' }],
    ['POST', '/transfer', { from_account_id: A, to_account_id: B, amount: 10, client_key: K, allow_negative: true, business_date: '2026-12-02' }, 'kasa_transfer',
      { from_account_id: A, to_account_id: B, amount: '10', client_key: K, allow_negative: true, business_date: '2026-12-02' }],
    ['GET', `/exchange/quote?from_account_id=${A}&to_account_id=${B}&from_amount=100`, undefined, 'kasa_exchange_quote', { from_account_id: A, to_account_id: B, from_amount: '100' }],
    ['POST', '/exchange', { from_account_id: A, to_account_id: B, from_amount: '100', to_amount: '3600', client_key: K }, 'kasa_exchange',
      { from_account_id: A, to_account_id: B, from_amount: '100', to_amount: '3600', client_key: K }],
    ['POST', '/kasa/reverse', { movement_id: A, reason: 'yanlış', client_key: K }, 'kasa_reverse', { movement_id: A, reason: 'yanlış', client_key: K }],
    ['GET', `/expense/sources?expense_id=${A}`, undefined, 'kasa_sources', { expense_id: A }],
    ['GET', '/expense/payments?from=2026-12-01&to=2026-12-31', undefined, 'expense_payments', { from: '2026-12-01', to: '2026-12-31' }],
    ['POST', `/expense/${A}/payment`, { account_id: null, client_key: K }, 'expense_payment_set', { expense_id: A, account_id: null, client_key: K }],
    ['POST', `/expense/${A}/approve`, { account_id: B, client_key: K }, 'expense_approve', { expense_id: A, account_id: B, client_key: K }],
    ['POST', `/expense/${A}/approve`, { client_key: K }, 'expense_approve', { expense_id: A, client_key: K }],
    ['POST', `/expense/${A}/amend`, { amount: '700', reason: 'fiş', client_key: K }, 'expense_amend', { expense_id: A, amount: '700', reason: 'fiş', client_key: K }],
    ['POST', '/merkez/allocate', { expense_id: A, lines: [{ boat_id: B, amount: '600' }], client_key: K }, 'merkez_allocate',
      { expense_id: A, lines: [{ boat_id: B, amount: '600' }], client_key: K }],
    ['GET', '/merkez/allocations?from=2026-12-01', undefined, 'merkez_allocations', { from: '2026-12-01' }],
  ];
  it('her uç girişsiz 401', async () => {
    for (const [m, p, b] of cases) expect((await req(m, `${P}${p}`, null, 'anon', b)).status, `${m} ${p}`).toBe(401);
    expect((await req('GET', `${P}/kasa/reconcile`, null, 'anon')).status).toBe(401);
    expect((await req('POST', `${P}/expense/${B}/resync`, null, 'anon', {})).status).toBe(401);
  });
  it('doğru fin.* fonksiyonu ve parametre JSON\'u', async () => {
    for (const [m, p, b, fn, want] of cases) {
      H.state.wrc.length = 0;
      const r = await req(m, `${P}${p}`, U.sa, 'super_admin', b);
      expect(r.status, `${m} ${p}`).toBe(200);
      const t = allTrace().find((x) => new RegExp(`fin\\.${fn}\\(`).test(String(x.unsafe ?? '')))!;
      expect(t, `${m} ${p}`).toBeTruthy();
      expect(String(t.unsafe)).toBe(`SELECT fin.${fn}($1::text::jsonb) AS r`);
      expect(JSON.parse((t.params as string[])[0]!), `${m} ${p}`).toEqual(want);
    }
  });
  it('girdi 400 (field)', async () => {
    const bad: Array<[string, string, unknown, string]> = [
      ['GET', '/balances?boat_id=x', undefined, 'boat_id'],
      ['POST', '/handover', { boat_id: B, holder_id: K, lines: [{ currency: 'TRY', amount: '1' }, { currency: 'TRY', amount: '2' }], client_key: K }, 'lines'],
      ['POST', '/handover', { boat_id: B, holder_id: K, lines: [{ currency: 'TRY', amount: '0' }], client_key: K }, 'amount'],
      ['POST', `/handover/${B}/reject`, {}, 'note'],
      ['POST', '/count', { owner_kind: 'boat', boat_id: B, lines: [{ currency: 'TRY', counted: '-1' }], client_key: K }, 'counted'],
      ['POST', '/adjust', { account_id: B, target: 'abc', reason: 'x', client_key: K }, 'target'],
      ['POST', '/transfer', { from_account_id: B, to_account_id: B, amount: '1', client_key: K }, 'to_account_id'],
      ['POST', '/transfer', { from_account_id: B, to_account_id: K, amount: '1', allow_negative: 'yes', client_key: K }, 'allow_negative'],
      ['POST', '/exchange', { from_account_id: B, to_account_id: K, from_amount: '1.234', client_key: K }, 'from_amount'],
      ['POST', `/expense/${B}/payment`, { client_key: K }, 'account_id'],
      ['POST', `/expense/${B}/amend`, { reason: 'fiş', client_key: K }, 'body'],
      ['POST', `/expense/${B}/amend`, { merkez: true, boat_id: B, reason: 'fiş', client_key: K }, 'boat_id'],
      ['GET', '/expense/sources?currency=try', undefined, 'currency'],
      ['GET', '/handovers?status=done', undefined, 'status'],
    ];
    for (const [m, p, b, field] of bad) {
      const r = await req(m, `${P}${p}`, U.sa, 'super_admin', b);
      expect(r.status, `${m} ${p}`).toBe(400);
      expect(((await r.json()) as any).field, `${m} ${p}`).toBe(field);
    }
  });
  it('reconcile / resync yönetici dışına 403 (DB\'ye gitmeden); yöneticiye fin.kasa_reconcile / fin.expense_resync', async () => {
    H.state.wrc.length = 0;
    expect((await req('GET', `${P}/kasa/reconcile`, U.partner, 'partner')).status).toBe(403);
    expect((await req('POST', `${P}/expense/${B}/resync`, U.partner, 'partner', {})).status).toBe(403);
    expect(H.state.wrc).toHaveLength(0);
    expect((await req('GET', `${P}/kasa/reconcile`, U.sa, 'super_admin')).status).toBe(200);
    expect((await req('POST', `${P}/expense/${B}/resync`, U.sa, 'super_admin', {})).status).toBe(200);
    expect(sqlOf().some((t) => t.includes('fin.kasa_reconcile()'))).toBe(true);
    expect(sqlOf().some((t) => t.includes('fin.expense_resync('))).toBe(true);
  });
  it('hata eşlemesi: would_go_negative 409 (detay), crm_guard_fin_negative 403 + ret kaydı, expense_locked 409, 40P01 409 busy', async () => {
    H.state.finThrow = { code: 'P0001', message: 'would_go_negative', detail: '{"balance_minor":700000,"shortfall_minor":100000,"currency":"TRY"}' };
    let r = await req('POST', '/functions/v1/fin/transfer', U.partner, 'partner', { from_account_id: B, to_account_id: K, amount: '1', client_key: K });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'conflict', code: 'would_go_negative', detail: { balance_minor: 700000, shortfall_minor: 100000, currency: 'TRY' } });
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_negative', message: 'Kasa eksiye düşer; yönetici ya da teknenin ortağı yapmalı.', routine: 'exec_stmt_raise' };
    r = await req('POST', `${P}/exchange`, U.crew, 'crew', { from_account_id: B, to_account_id: K, from_amount: '1', client_key: K });
    expect(r.status).toBe(403);
    expect(H.state.denied.length).toBe(1);
    H.state.finThrow = { code: '42501', constraint_name: 'crm_guard_fin_expense', message: 'x', routine: 'exec_stmt_raise' };
    r = await req('POST', `${P}/expense/${B}/approve`, U.partner, 'partner', { client_key: K });
    expect(((await r.json()) as any).code).toBe('expense_locked');
    H.state.finThrow = { code: '40P01', message: 'deadlock detected' };
    r = await req('POST', `${P}/transfer`, U.sa, 'super_admin', { from_account_id: B, to_account_id: K, amount: '1', client_key: K });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'conflict', code: 'busy' });
    expect(logs.join('\n')).not.toMatch(/@|FX |Misafir/);
  });
  it('movements kasa türlerini kabul eder', async () => {
    for (const kind of ['transfer', 'exchange', 'handover', 'adjust', 'expense_payment', 'tip']) {
      expect((await req('GET', `${P}/movements?kind=${kind}`, U.sa, 'super_admin')).status, kind).toBe(200);
    }
  });
});
