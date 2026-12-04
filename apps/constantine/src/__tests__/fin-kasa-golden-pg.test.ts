/**
 * PARCA-F7 §8.2 (fin-kasa-golden-pg) — kasa kurulu ve damga açıkken hesaplaşma (Haz–Kas 2026) kasa kurulmadan önceki çıktıyla
 * BİREBİR; Aralık hesaplaşması Merkez giderini İÇERMEZ. Gerçek server.ts (bayraklar kapalı: hesaplaşma bugünkü yoldan) +
 * atılabilir PG. Altın fikstür CONSTANTINE'e yazılır; Aralık'ta aynı teknede Merkez gideri, gider ödemesi, transfer ve teslim.
 * Dosya sonunda F7, F5, F1 ve bütün CONSTANTINE satırları KALDIRILMIŞ bırakılır (altın testler o teknede başka satır görmesin).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL, openPg } from './docs-pg-helpers.js';
import { su } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newBooking, newExpense, accountOf, finCall, key } from './fin-pg-helpers.js';
import { setupKasa, teardownKasa, type KasaFx } from './fin-kasa-fixture.js';
import {
  GOLDEN_BOAT, GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_PEOPLE, GOLDEN_START, GOLDEN_END, SETTLEMENT_GOLDEN_EXPECTED,
} from './fin-golden-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_PARTNERSHIP', 'FIN_FX', 'FIN_KASA'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!FIN_PG_ENABLED)('F7 altın: kasa hesaplaşmaya dokunmaz (server.ts + PG)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let db: any;
  let sqlEnd: () => Promise<void>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let k: KasaFx | undefined;
  let viewer = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const snapshot = async (start: string, end: string) => {
    const r = await fetchApp(new Request('http://api.test/functions/v1/settlement-snapshot', {
      method: 'POST', headers: { Authorization: `Bearer ${await tok(viewer, 'partner')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ start, end }),
    }));
    return { status: r.status, body: await r.json() as any };
  };
  const months = [['2026-06-01', '2026-06-30'], ['2026-07-01', '2026-07-31'], ['2026-08-01', '2026-08-31'], ['2026-09-01', '2026-09-30'],
    ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], [GOLDEN_START, GOLDEN_END]] as const;
  const before: Record<string, unknown> = {};
  const extraExpenses: string[] = [];
  const extraBookings: string[] = [];

  async function cleanup(): Promise<void> {
    await db`delete from bookings where id in ${db(GOLDEN_BOOKINGS.map((b) => b.id))}`;
    await db`delete from expenses where id in ${db(GOLDEN_EXPENSES.map((e) => e.id))}`;
    await db`delete from partner_transactions where id in ${db(GOLDEN_TRANSACTIONS.map((t) => t.id))}`;
    await db`delete from auth.users where id in ${db(GOLDEN_PEOPLE.map((p) => p.id))}`;
  }

  beforeAll(async () => {
    for (const x of KEYS) { saved[x] = process.env[x]; delete process.env[x]; }
    process.env.DATABASE_URL = PG_URL;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    sql = await openPg(3);
    viewer = (await db`select id::text as id from profiles where email = 'fx-partner@example.invalid'`)[0].id;
    await cleanup();
    for (const p of GOLDEN_PEOPLE) {
      await db`insert into auth.users(id, email) values (${p.id}::uuid, ${`fin-golden-${p.id}@test.invalid`})`;
      await db`update profiles set full_name = ${p.name}, active = true where id = ${p.id}::uuid`;
    }
    for (const b of GOLDEN_BOOKINGS) { const { id: _i, ...cols } = b; await db`insert into bookings ${db({ ...cols, id: b.id, boat_id: GOLDEN_BOAT } as any)}`; }
    for (const e of GOLDEN_EXPENSES) await db`insert into expenses ${db({ ...e, boat_id: GOLDEN_BOAT } as any)}`;
    for (const t of GOLDEN_TRANSACTIONS) {
      await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by })}`;
    }
    for (const [s, e] of months) before[s + e] = (await snapshot(s, e)).body;
  }, 180_000);

  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await sql?.end({ timeout: 5 });
      teardownKasa(k);
      if (extraBookings.length) su(['-c', `delete from public.bookings where id in (${extraBookings.map((x) => `'${x}'`).join(',')})`]);
      if (extraExpenses.length) su(['-c', `delete from public.expenses where id in (${extraExpenses.map((x) => `'${x}'`).join(',')})`]);
      await cleanup();
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const x of KEYS) { if (saved[x] === undefined) delete process.env[x]; else process.env[x] = saved[x]; }
      vi.restoreAllMocks();
    }
  }, 180_000);

  it('kasa kurulmadan: Haz–Kas toplam altın çıktıyla birebir', () => {
    expect(before[GOLDEN_START + GOLDEN_END]).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });

  it('kasa + damga + Aralık hareketleri (Merkez gideri, gider ödemesi, transfer, teslim) sonrası her ay fark 0; Aralık\'ta Merkez gideri yok', async () => {
    k = await setupKasa(sql);
    const ok = (o: any) => { expect(o.ok, String(o.error?.message)).toBe(true); return o.r; };
    const cash = accountOf({ owner_kind: 'boat', boat: GOLDEN_BOAT, kind: 'cash' })!;
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    // Aralık tahsilatı (ortak, CONSTANTINE) → emanet → teslim (yönetici alır)
    const bk = await newBooking(sql, { boat: GOLDEN_BOAT, price: 2000, date: '2026-12-02' });
    extraBookings.push(bk);
    ok(await finCall(sql, k.p, 'collect_fx', { booking_id: bk, amount: '2000', method: 'cash', client_key: key() }));
    const h = ok(await finCall(sql, k.p, 'kasa_handover_open', { boat_id: GOLDEN_BOAT, holder_id: k.p, lines: [{ currency: 'TRY', amount: '2000' }], client_key: key() }));
    ok(await finCall(sql, k.sa, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    // CONSTANTINE gideri tekne nakdinden, Merkez gideri Merkez nakdinden, CONSTANTINE → Merkez transfer
    const g = await newExpense(sql, { boat: GOLDEN_BOAT, amount: 300, created_by: k.p, date: '2026-12-02' });
    extraExpenses.push(g);
    ok(await finCall(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const m = await newExpense(sql, { boat: null, amount: 900, created_by: k.sa, date: '2026-12-02', category: 'Muhasebe' });
    extraExpenses.push(m);
    ok(await finCall(sql, k.sa, 'expense_approve', { expense_id: m, account_id: mz, allow_negative: true, client_key: key() }));
    ok(await finCall(sql, k.sa, 'merkez_allocate', { expense_id: m, lines: [{ boat_id: GOLDEN_BOAT, amount: '900' }], client_key: key() }));
    ok(await finCall(sql, k.sa, 'kasa_transfer', { from_account_id: cash, to_account_id: mz, amount: '500', client_key: key() }));
    for (const [s, e] of months) {
      expect((await snapshot(s, e)).body, `${s}..${e}`).toStrictEqual(before[s + e]);
    }
    const dec = await snapshot('2026-12-01', '2026-12-31');
    expect(dec.status).toBe(200);
    // Aralık: yalnız CONSTANTINE'in onaylı 300'lük gideri (Merkez'in 900'ü yok; dağıtım F7'de hesaplaşmaya girmez)
    const totals = JSON.stringify(dec.body);
    expect(totals).toMatch(/"expense_try":300[,}]/);
    expect(totals).toMatch(/"expense_count":1[,}]/);
    void randomUUID; void m;
  });
});
