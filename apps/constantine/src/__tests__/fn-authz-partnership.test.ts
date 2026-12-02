/**
 * PARCA-F6 §4.7, §7.1 T-4 — FIN_PARTNERSHIP=on iken /functions/v1 kapısının hesaplaşma kuralı ?boat= ile istenen tekneye
 * bakar (gövde okunmaz). Bayrak modül yüklenirken okunduğu için ayrı dosya (fn-authz.test.ts bayrak kapalı süreçtir).
 * Kimlik sahte; uçlar sahte (yalnız kapı kararı ölçülür).
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { Hono } from 'hono';

const H = vi.hoisted(() => {
  const saved = { FIN_PARTNERSHIP: process.env.FIN_PARTNERSHIP, FIN_LEDGER: process.env.FIN_LEDGER };
  process.env.FIN_PARTNERSHIP = 'on';
  delete process.env.FIN_LEDGER;
  const ids = new Map<string, any>();
  return { saved, ids };
});

vi.mock('../rls-identity.js', () => {
  class IdentityUnavailableError extends Error { code = 'XX000'; }
  return {
    IdentityUnavailableError,
    getIdentity: vi.fn(async (userId: string) => H.ids.get(userId)),
    identityErrorOutcome: () => 'skip',
    reportIdentityError: vi.fn(() => true),
    ROLE_UNAVAILABLE_BODY: Object.freeze({ code: 'role_unavailable', message: 'x' }),
  };
});
vi.mock('../db.js', () => ({ sql: vi.fn(async () => { throw new Error('kapı settlement için sorgu yapmamalı'); }) }));

import { fnAuthz, CONSTANTINE_BOAT_ID, resetFnGateState, FN_RULES } from '../fn-authz.js';

const BOAT_A = '11111111-1111-4111-8111-111111111111';
const U = { settle: '00000000-0000-4000-8000-0000000000e1', sa: '00000000-0000-4000-8000-0000000000a1' };
const ident = (userId: string, role: string, asg: Array<{ boat_id: string; role: string }>, sva: boolean) => ({
  userId, profileRole: role, active: true, known: true, isSA: role === 'super_admin', roleSetP: new Set([role]),
  roleSetB: new Set([role, ...asg.map((a) => a.role)]), assignments: asg, sva, at: Date.now(),
});

const ENV_KEYS = ['RLS_FN_CHECKS', 'RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION'] as const;
let savedEnv: Record<string, string | undefined> = {};
let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  H.ids.clear();
  H.ids.set(U.settle, ident(U.settle, 'partner', [{ boat_id: CONSTANTINE_BOAT_ID, role: 'partner' }], true));
  H.ids.set(U.sa, ident(U.sa, 'super_admin', [], false));
  resetFnGateState();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const [k, v] of Object.entries(H.saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

function app() {
  const a = new Hono();
  a.use('*', async (c, next) => {
    const h = c.req.header('x-test-auth');
    if (h) c.set('auth' as never, JSON.parse(h) as never);
    await next();
  });
  a.use('/functions/v1/*', fnAuthz);
  a.post('/functions/v1/settlement-snapshot', (c) => c.json({ ok: true }));
  return a;
}
const call = (path: string, user: string, role = 'partner') => app().fetch(new Request(`http://localhost${path}`, {
  method: 'POST', headers: { 'x-test-auth': JSON.stringify({ userId: user, email: '', role, raw: 'jwt' }), 'content-type': 'application/json' },
  body: '{}',
}));
const shadow = () => logSpy.mock.calls.map((a: unknown[]) => String(a[0])).filter((s: string) => s.startsWith('[rls-shadow] '))
  .map((s: string) => JSON.parse(s.slice('[rls-shadow] '.length)).error.constraint);

describe('FIN_PARTNERSHIP=on: hesaplaşma kapısı ?boat=', () => {
  it('FN_RULES fin anahtarı (FIN.any)', () => {
    expect(FN_RULES.get('fin')).toBe('activeKnown');
  });

  it('enforce: CONSTANTINE (?boat yok ya da açık) 200; atamasız tekne 403; bozuk ?boat → kapı karar vermez (işleyiciye)', async () => {
    process.env.RLS_FN_CHECKS = 'enforce';
    expect((await call('/functions/v1/settlement-snapshot', U.settle)).status).toBe(200);
    expect((await call(`/functions/v1/settlement-snapshot?boat=${CONSTANTINE_BOAT_ID.toUpperCase()}`, U.settle)).status).toBe(200);
    expect((await call(`/functions/v1/settlement-snapshot?boat=${BOAT_A}`, U.settle)).status).toBe(403);
    expect((await call('/functions/v1/settlement-snapshot?boat=xyz', U.settle)).status).toBe(200);
    expect((await call(`/functions/v1/settlement-snapshot?boat=${BOAT_A}`, U.sa, 'super_admin')).status).toBe(200);
  });

  it('shadow: geçer, atamasız tekne crm_gate_fn_settlement_boat satırı yazar', async () => {
    process.env.RLS_FN_CHECKS = 'shadow';
    expect((await call(`/functions/v1/settlement-snapshot?boat=${BOAT_A}`, U.settle)).status).toBe(200);
    expect((await call('/functions/v1/settlement-snapshot', U.settle)).status).toBe(200);
    expect(shadow()).toEqual(['crm_gate_fn_settlement_boat']);
  });
});
