/**
 * SPEC-FIN §3 (F0) — hesaplaşma altın testinin GERÇEK sorgu hali: server.ts + atılabilir PG kümesi, bayraklar kapalı.
 * fin-golden-fixture.ts verisi CONSTANTINE'e yazılır; yanına sorgunun DIŞARIDA bırakması gerekenler eklenir
 * (iptal, başka tekne, dönem dışı, onaysız/reddedilmiş gider, dönem dışı transfer). Uç noktanın gövdesi saf testin
 * beklenen çıktısıyla BİREBİR aynı olmalı: işleyici = sorgu + computeSettlement.
 *
 * Kişiler sentetik (@test.invalid); ortak id'leri settlement.ts sabitleri (kümede sahte adla açılır).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { PG_URL, PG_ENABLED } from './docs-pg-helpers.js';
import {
  GOLDEN_BOAT, GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_PEOPLE, GOLDEN_START, GOLDEN_END,
  SETTLEMENT_GOLDEN_EXPECTED, P_M, P_H,
} from './fin-golden-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};

/** Sorgunun dışarıda bırakması gereken satırlar (id'ler fixture'dan ayrı aralıkta). */
const NOISE_BOOKINGS = [
  { id: '9f000000-0000-4000-8000-0000000000a1', date: '2026-07-04', status: 'cancelled', boat: 'golden' },   // iptal
  { id: '9f000000-0000-4000-8000-0000000000a2', date: '2026-07-05', status: 'completed', boat: 'other' },    // başka tekne
  { id: '9f000000-0000-4000-8000-0000000000a3', date: '2026-05-31', status: 'completed', boat: 'golden' },   // dönem öncesi
  { id: '9f000000-0000-4000-8000-0000000000a4', date: '2026-12-01', status: 'completed', boat: 'golden' },   // dönem sonrası
] as const;
const NOISE_EXPENSES = [
  { id: '9e000000-0000-4000-8000-0000000000a1', date: '2026-07-06', status: 'pending', boat: 'golden' },
  { id: '9e000000-0000-4000-8000-0000000000a2', date: '2026-07-07', status: 'rejected', boat: 'golden' },
  { id: '9e000000-0000-4000-8000-0000000000a3', date: '2026-07-08', status: 'approved', boat: 'other' },
  { id: '9e000000-0000-4000-8000-0000000000a4', date: '2026-12-01', status: 'approved', boat: 'golden' },
] as const;
const NOISE_TX = { id: '9d000000-0000-4000-8000-0000000000a1', date: '2026-12-01' };

describe.skipIf(!PG_ENABLED)('F0 hesaplaşma altın testi — gerçek sorgu (server.ts + PG, bayraklar kapalı)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let db: any;
  let sqlEnd: () => Promise<void>;
  let viewer = '';
  let otherBoat = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const bookingIds = [...GOLDEN_BOOKINGS.map((b) => b.id), ...NOISE_BOOKINGS.map((b) => b.id)];
  const expenseIds = [...GOLDEN_EXPENSES.map((e) => e.id), ...NOISE_EXPENSES.map((e) => e.id)];
  const txIds = [...GOLDEN_TRANSACTIONS.map((t) => t.id), NOISE_TX.id];
  const peopleIds = GOLDEN_PEOPLE.map((p) => p.id);

  async function cleanup(): Promise<void> {
    await db`delete from bookings where id in ${db(bookingIds)}`;
    await db`delete from expenses where id in ${db(expenseIds)}`;
    await db`delete from partner_transactions where id in ${db(txIds)}`;
    // deleted_records'a düşen arşiv satırları silinemez (0016 bekçisi); atılabilir kümede kalır.
    await db`delete from auth.users where id in ${db(peopleIds)}`;
  }

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    viewer = (await db`select id::text as id from profiles where email = 'fx-partner@example.invalid'`)[0].id;
    otherBoat = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    await cleanup();
    const [pre] = await db`select
        (select count(*)::int from bookings where boat_id = ${GOLDEN_BOAT}::uuid and date between ${GOLDEN_START} and ${GOLDEN_END}) as b,
        (select count(*)::int from expenses where boat_id = ${GOLDEN_BOAT}::uuid and date between ${GOLDEN_START} and ${GOLDEN_END}) as e,
        (select count(*)::int from partner_transactions where occurred_at between ${GOLDEN_START} and ${GOLDEN_END}) as t`;
    expect(pre, 'kümede altın dönemde başka satır var').toEqual({ b: 0, e: 0, t: 0 });

    for (const p of GOLDEN_PEOPLE) {
      await db`insert into auth.users(id, email) values (${p.id}::uuid, ${`fin-golden-${p.id}@test.invalid`})`;
      await db`update profiles set full_name = ${p.name}, active = true where id = ${p.id}::uuid`;
    }
    for (const b of GOLDEN_BOOKINGS) {
      const { id: _i, ...cols } = b;
      await db`insert into bookings ${db({ ...cols, id: b.id, boat_id: GOLDEN_BOAT } as any)}`;
    }
    const base = GOLDEN_BOOKINGS[0]!;
    for (const n of NOISE_BOOKINGS) {
      await db`insert into bookings ${db({ ...base, id: n.id, date: n.date, status: n.status, boat_id: n.boat === 'golden' ? GOLDEN_BOAT : otherBoat } as any)}`;
    }
    for (const e of GOLDEN_EXPENSES) {
      await db`insert into expenses ${db({ ...e, boat_id: GOLDEN_BOAT } as any)}`;
    }
    const ebase = GOLDEN_EXPENSES[0]!;
    for (const n of NOISE_EXPENSES) {
      await db`insert into expenses ${db({ ...ebase, id: n.id, date: n.date, status: n.status, boat_id: n.boat === 'golden' ? GOLDEN_BOAT : otherBoat } as any)}`;
    }
    for (const t of GOLDEN_TRANSACTIONS) {
      await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by })}`;
    }
    await db`insert into partner_transactions ${db({ id: NOISE_TX.id, payer_id: P_M, payee_id: P_H, amount_try: 999, occurred_at: NOISE_TX.date, note: 'Golden noise', created_by: P_M })}`;
  });

  afterAll(async () => {
    if (!PG_ENABLED) return;
    try {
      await cleanup();
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  const snapshot = async () => {
    const r = await fetchApp(new Request('http://api.test/functions/v1/settlement-snapshot', {
      method: 'POST',
      headers: { Authorization: `Bearer ${await tok(viewer, 'partner')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: GOLDEN_START, end: GOLDEN_END }),
    }));
    return { status: r.status, body: await r.json() };
  };

  it('uç noktanın gövdesi saf altın çıktıyla birebir aynı (sorgu süzgeçleri dahil)', async () => {
    const r = await snapshot();
    expect(r.status).toBe(200);
    expect(r.body).toStrictEqual(SETTLEMENT_GOLDEN_EXPECTED);
  });

  it('kısmi tahsilat satırları DB\'den aynı sütunlarla döner (deposit_amount = S)', async () => {
    const rows = await db`select id::text as id, payment_status::text as ps, deposit_amount, total_price
                          from bookings where id in ${db(['9f000000-0000-4000-8000-000000000005', '9f000000-0000-4000-8000-000000000013'])} order by id`;
    expect(rows.map((x: any) => [x.ps, x.deposit_amount, x.total_price])).toEqual([['deposit', 9000, 15000], ['deposit', 2500, 0]]);
  });
});
