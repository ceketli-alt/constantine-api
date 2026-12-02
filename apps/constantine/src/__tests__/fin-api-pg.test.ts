/**
 * SPEC-FIN F1 uçtan uca: gerçek server.ts (FIN_LEDGER=on) + atılabilir PG (0029 + 0030). HTTP → withRequestContext (claim)
 * → fin.* → bookings özeti. F0 altın verisindeki kısmi tahsilat biçimleri (G05: deposit + deposit_amount = S; G06: paid,
 * kapora yuvası ilk kişi, kalan yuvası son kişi) defterden birebir aynı sütun desenini üretir. Eski RPC 409, REST ödeme
 * sütunu reddi, mükerrer uyarısı, Hareketler CSV. Dosya sonunda fin kaldırılır.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL, openPg } from './docs-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, loadFinFx, newBooking, cols, ledgerCols, istDay, type FinFx } from './fin-pg-helpers.js';
import { GOLDEN_BOOKINGS } from './fin-golden-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL', 'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!FIN_PG_ENABLED)('F1 uçtan uca (server.ts + PG, FIN_LEDGER=on)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let appSqlEnd: () => Promise<void>;
  let fx: FinFx;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const call = async (method: string, path: string, uid: string | null, role: string, body?: unknown) => {
    const h: Record<string, string> = {};
    if (uid) h.Authorization = `Bearer ${await tok(uid, role)}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, body: ct.includes('json') ? await r.json() as any : await r.text(), headers: r.headers };
  };
  const collect = (uid: string, role: string, booking: string, amount: string, extra: Record<string, unknown> = {}) =>
    call('POST', '/functions/v1/fin/collect', uid, role, { booking_id: booking, amount, method: 'cash', client_key: randomUUID(), ...extra });

  beforeAll(async () => {
    installFin(true);
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_LEDGER = 'on';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    appSqlEnd = () => dbm.sql.end({ timeout: 5 });
    sql = await openPg(2);
    fx = await loadFinFx(sql);
  });

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
      await appSqlEnd?.();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
      if (FIN_PG_ENABLED) uninstallFin();
    }
  });

  it('status: girişsiz 401, tayfa 200 ledger=true', async () => {
    expect((await call('GET', '/functions/v1/fin/status', null, 'anon')).status).toBe(401);
    const r = await call('GET', '/functions/v1/fin/status', fx.u.crew, 'crew');
    expect(r.status).toBe(200);
    expect(r.body.ledger).toBe(true);
  });

  it('G05/G06 deseni defterden: 3 × 3000 → deposit, deposit_amount = S; 4. tahsilatla paid (kapora yuvası ilk kişi, kalan yuvası son kişi)', async () => {
    const g05 = GOLDEN_BOOKINGS.find((b) => b.id.endsWith('000000000005'))!;
    const g06 = GOLDEN_BOOKINGS.find((b) => b.id.endsWith('000000000006'))!;
    const b = await newBooking(sql, { boat: fx.alpha, price: 15000, our_share: 12000 });
    for (let i = 0; i < 3; i++) {
      const r = await collect(fx.u.crew, 'crew', b, '3000', { dup_ok: i > 0 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const c5 = await cols(sql, b);
    expect([c5.payment_status, c5.deposit_amount, c5.deposit_method, c5.payment_method, c5.remaining_method])
      .toEqual([g05.payment_status, g05.deposit_amount, g05.deposit_method, null, null]);
    expect(c5.deposit_collector_id).toBe(fx.u.crew);
    const r4 = await collect(fx.u.partner, 'partner', b, '6000', { method: 'transfer' });
    expect(r4.status).toBe(200);
    const c6 = ledgerCols(await cols(sql, b));
    const today = istDay(0);
    expect(c6).toEqual({ payment_status: g06.payment_status, deposit_amount: g06.deposit_amount, deposit_method: g06.deposit_method,
      deposit_collector_id: fx.u.crew, deposit_date: today, payment_method: g06.payment_method, payment_collector_id: fx.u.partner,
      payment_date: today, remaining_method: g06.remaining_method, remaining_collector: fx.u.partner });
    const l = await call('GET', `/functions/v1/fin/ledger?booking_id=${b}`, fx.u.accountant, 'accountant');
    expect(l.status).toBe(200);
    expect(l.body.rows).toHaveLength(4);
    expect(l.body.summary).toMatchObject({ S: 1500000, P: 1500000, payment_status: 'paid' });
  });

  it('mükerrer: 409 possible_duplicate → dup_ok ile 200; aynı client_key tekrarında replay', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(fx.u.crew, 'crew', b, '100')).status).toBe(200);
    const d = await collect(fx.u.crew, 'crew', b, '100');
    expect(d.status).toBe(409);
    expect(d.body.code).toBe('possible_duplicate');
    expect(typeof d.body.detail.movement_id).toBe('string');
    const k = randomUUID();
    const a = await collect(fx.u.crew, 'crew', b, '100', { dup_ok: true, client_key: k });
    const r = await collect(fx.u.crew, 'crew', b, '100', { dup_ok: true, client_key: k });
    expect([a.status, r.status, r.body.replay, r.body.movement.id]).toEqual([200, 200, true, a.body.movement.id]);
  });

  it('eski RPC 409 fin_ledger_active; REST ödeme sütunu yazması 0030 bekçisine takılır; not yazması geçer', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const r = await call('POST', '/rest/v1/rpc/record_collection', fx.u.crew, 'crew', { p_booking_id: b, p_mode: 'deposit', p_amount: 50, p_method: 'cash' });
    expect([r.status, r.body.code]).toEqual([409, 'fin_ledger_active']);
    const p = await call('PATCH', `/rest/v1/bookings?id=eq.${b}`, fx.u.sa, 'super_admin', { deposit_amount: 50 });
    expect(p.status).toBeGreaterThanOrEqual(400);
    expect(p.body.message).toBe('Tahsilatlar hareket kaydında; Tahsilatlar panelinden girin.');
    const ok = await call('PATCH', `/rest/v1/bookings?id=eq.${b}`, fx.u.sa, 'super_admin', { notes: 'not', payment_status: 'pending', deposit_amount: 0 });
    expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
  });

  it('Hareketler: ortak kendi teknesi JSON + CSV (BOM); kaptan 403', async () => {
    const today = istDay(0);
    const j = await call('GET', `/functions/v1/fin/movements?from=${today}&to=${today}`, fx.u.partner, 'partner');
    expect(j.status).toBe(200);
    expect(j.body.rows.length).toBeGreaterThan(0);
    expect(j.body.totals.by_kind.some((t: any) => t.kind === 'collection')).toBe(true);
    const c = await fetchApp(new Request(`http://api.test/functions/v1/fin/movements?from=${today}&to=${today}&format=csv`, {
      headers: { Authorization: `Bearer ${await tok(fx.u.partner, 'partner')}` } }));
    expect(c.status).toBe(200);
    const bytes = new Uint8Array(await c.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toContain(';Tahsilat;3000,00;TRY;');
    expect((await call('GET', `/functions/v1/fin/movements`, fx.u.captain, 'captain')).status).toBe(403);
  });
});
