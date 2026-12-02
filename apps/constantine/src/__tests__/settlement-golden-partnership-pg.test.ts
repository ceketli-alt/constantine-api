/**
 * SPEC-FIN §9.3, PARCA-F6 §7.2 T-12 / T-13 — hesaplaşmanın TABLO YOLU (FIN_PARTNERSHIP=on, 0037 kurulu, tohum) gerçek
 * sorgu hali: server.ts + atılabilir PG kümesi. settlement-golden-pg.test.ts kalıbı; o dosya DEĞİŞMEZ (0037'siz tabanda
 * koşar ve açık bayrakta sabit yola düşer — T-14).
 *
 *   T-12: F0 altın verisi + gürültü → gövde, `partnership` anahtarı hariç ve adlar eşlenerek (kümede tekne adı
 *         FX-CONSTANTINE, ortak adları profillerden 'Golden Ortak M/H/C') SETTLEMENT_GOLDEN_EXPECTED ile birebir.
 *   T-13: FX-ALPHA tarihli oran değişimi (T-3 değerleri), transferlerin tekneye göre ayrımı (boat_id null = CONSTANTINE),
 *         settlement-transfer?boat= yazımı, erişim (atamasız tekne 403, SA 200, dönemsiz tekne 404, bozuk ?boat 400).
 * Kişiler sentetik (@test.invalid); ortak kimlikleri settlement.ts sabitleri.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { PG_URL } from './docs-pg-helpers.js';
import { su } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installPartnership, uninstallPartnership, ensureGoldenPartners } from './fin-pg-helpers.js';
import {
  GOLDEN_BOAT, GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_PEOPLE, GOLDEN_START, GOLDEN_END,
  SETTLEMENT_GOLDEN_EXPECTED, P_M, P_H,
} from './fin-golden-fixture.js';
import { alphaData, ALPHA_START, ALPHA_END, ALPHA_EXPECTED, ALPHA_TX_ID, NULLBOAT_TX_ID } from './fin-partnership-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_PARTNERSHIP'] as const;
const saved: Record<string, string | undefined> = {};

const NOISE_BOOKINGS = [
  { id: '9f000000-0000-4000-8000-0000000000a1', date: '2026-07-04', status: 'cancelled', boat: 'golden' },
  { id: '9f000000-0000-4000-8000-0000000000a2', date: '2026-07-05', status: 'completed', boat: 'other' },
  { id: '9f000000-0000-4000-8000-0000000000a3', date: '2026-05-31', status: 'completed', boat: 'golden' },
  { id: '9f000000-0000-4000-8000-0000000000a4', date: '2026-12-01', status: 'completed', boat: 'golden' },
] as const;
const NOISE_EXPENSES = [
  { id: '9e000000-0000-4000-8000-0000000000a1', date: '2026-07-06', status: 'pending', boat: 'golden' },
  { id: '9e000000-0000-4000-8000-0000000000a2', date: '2026-07-07', status: 'rejected', boat: 'golden' },
  { id: '9e000000-0000-4000-8000-0000000000a3', date: '2026-07-08', status: 'approved', boat: 'other' },
  { id: '9e000000-0000-4000-8000-0000000000a4', date: '2026-12-01', status: 'approved', boat: 'golden' },
] as const;
const NOISE_TX = { id: '9d000000-0000-4000-8000-0000000000a1', date: '2026-12-01' };

/** Sabit yol ortak adı → kümedeki profil adı. */
const CODE_NAME = Object.fromEntries(SETTLEMENT_GOLDEN_EXPECTED.profit_share.map((p) => [p.name, GOLDEN_PEOPLE.find((g) => g.id === p.partner_id)!.name]));
function expectedOnCluster(): unknown {
  const e = structuredClone(SETTLEMENT_GOLDEN_EXPECTED) as any;
  e.period.boat = 'FX-CONSTANTINE';
  for (const p of e.profit_share) p.name = CODE_NAME[p.name];
  for (const p of e.partners) p.name = CODE_NAME[p.name];
  for (const t of e.suggested_transfers) { t.from_name = CODE_NAME[t.from_name]; t.to_name = CODE_NAME[t.to_name]; }
  return e;
}

describe.skipIf(!FIN_PG_ENABLED)('F6 hesaplaşma tablo yolu — gerçek sorgu (server.ts + PG, FIN_PARTNERSHIP=on)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let db: any;
  let sqlEnd: () => Promise<void>;
  let viewer = '';      // fx-partner: sva, CONSTANTINE + ALPHA ataması
  let accountant = '';
  let crew = '';
  let alpha = '';
  let beta = '';
  const extraUsers: string[] = [];
  let createdPartners: string[] = [];
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const bookingIds = [...GOLDEN_BOOKINGS.map((b) => b.id), ...NOISE_BOOKINGS.map((b) => b.id)];
  const expenseIds = [...GOLDEN_EXPENSES.map((e) => e.id), ...NOISE_EXPENSES.map((e) => e.id)];
  const txIds = [...GOLDEN_TRANSACTIONS.map((t) => t.id), NOISE_TX.id, ALPHA_TX_ID, NULLBOAT_TX_ID];
  const extraPeople = GOLDEN_PEOPLE.filter((p) => ![P_M, P_H, 'da35626e-4fb6-4515-81be-777e2ea66b49'].includes(p.id)).map((p) => p.id);
  let alphaBookingIds: string[] = [];
  let alphaExpenseIds: string[] = [];
  const createdTx: string[] = [];

  async function cleanup(): Promise<void> {
    await db`delete from bookings where id in ${db([...bookingIds, ...alphaBookingIds])}`;
    await db`delete from expenses where id in ${db([...expenseIds, ...alphaExpenseIds])}`;
    await db`delete from partner_transactions where id in ${db([...txIds, ...createdTx])}`;
  }

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_PARTNERSHIP = 'on';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installPartnership();
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    const who = async (tag: string) => (await db`select id::text as id from profiles where email = ${`fx-${tag}@example.invalid`}`)[0].id as string;
    viewer = await who('partner');
    accountant = await who('accountant');
    crew = await who('crew');
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    beta = (await db`select id::text as id from boats where name = 'FX-BETA'`)[0].id;
    const ad = alphaData({ A: viewer, B: accountant, X: crew });
    alphaBookingIds = ad.bookings.map((b) => b.id);
    alphaExpenseIds = ad.expenses.map((e) => e.id);
    await cleanup();
    const [pre] = await db`select
        (select count(*)::int from bookings where boat_id = ${GOLDEN_BOAT}::uuid and date between ${GOLDEN_START} and ${GOLDEN_END}) as b,
        (select count(*)::int from expenses where boat_id = ${GOLDEN_BOAT}::uuid and date between ${GOLDEN_START} and ${GOLDEN_END}) as e,
        (select count(*)::int from partner_transactions where occurred_at between ${GOLDEN_START} and ${GOLDEN_END}) as t,
        (select count(*)::int from bookings where boat_id = ${alpha}::uuid and date between ${ALPHA_START} and ${ALPHA_END}) as a`;
    expect(pre, 'kümede altın dönemde başka satır var').toEqual({ b: 0, e: 0, t: 0, a: 0 });

    createdPartners = await ensureGoldenPartners(db);   // üç ortak + 0037 tohumu
    for (const p of GOLDEN_PEOPLE) {
      if (!extraPeople.includes(p.id)) continue;
      await db`insert into auth.users(id, email) values (${p.id}::uuid, ${`fin-golden-${p.id}@test.invalid`}) on conflict do nothing`;
      await db`update profiles set full_name = ${p.name}, active = true where id = ${p.id}::uuid`;
    }
    for (const b of GOLDEN_BOOKINGS) {
      const { id: _i, ...cols } = b;
      await db`insert into bookings ${db({ ...cols, id: b.id, boat_id: GOLDEN_BOAT } as any)}`;
    }
    const base = GOLDEN_BOOKINGS[0]!;
    for (const n of NOISE_BOOKINGS) {
      await db`insert into bookings ${db({ ...base, id: n.id, date: n.date, status: n.status, boat_id: n.boat === 'golden' ? GOLDEN_BOAT : beta } as any)}`;
    }
    for (const e of GOLDEN_EXPENSES) await db`insert into expenses ${db({ ...e, boat_id: GOLDEN_BOAT } as any)}`;
    const ebase = GOLDEN_EXPENSES[0]!;
    for (const n of NOISE_EXPENSES) {
      await db`insert into expenses ${db({ ...ebase, id: n.id, date: n.date, status: n.status, boat_id: n.boat === 'golden' ? GOLDEN_BOAT : beta } as any)}`;
    }
    for (const t of GOLDEN_TRANSACTIONS) {
      await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by })}`;
    }
    await db`insert into partner_transactions ${db({ id: NOISE_TX.id, payer_id: P_M, payee_id: P_H, amount_try: 999, occurred_at: NOISE_TX.date, note: 'Golden noise', created_by: P_M })}`;

    // FX-ALPHA: iki dönem (postgres oturumuyla; değişmez COMMIT'te denetlenir) + Temmuz verisi
    su(['-c', `begin;
      insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from, valid_to, sort_order) values
        ('${alpha}', '${viewer}', 50, '2026-07-01', '2026-07-14', 1), ('${alpha}', '${accountant}', 50, '2026-07-01', '2026-07-14', 2),
        ('${alpha}', '${viewer}', 60, '2026-07-15', null, 1), ('${alpha}', '${accountant}', 40, '2026-07-15', null, 2);
      insert into fin.settlement_rule(boat_id, valid_from, valid_to, absorb_to_profile_id) values
        ('${alpha}', '2026-07-01', '2026-07-14', '${accountant}'), ('${alpha}', '2026-07-15', null, '${viewer}');
      commit;`]);
    for (const b of ad.bookings) await db`insert into bookings ${db({ ...b, boat_id: alpha } as any)}`;
    for (const e of ad.expenses) {
      const { ...cols } = e;
      await db`insert into expenses ${db({ ...cols, boat_id: alpha, exchange_rate: 1 } as any)}`;
    }
    const t = ad.transactions[0]!;
    await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by, boat_id: alpha })}`;
  });

  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await cleanup();
      uninstallPartnership();
      await db`delete from boat_assignments where user_id = any(${extraUsers}::uuid[])`;
      await db`delete from auth.users where id = any(${[...extraUsers, ...createdPartners, ...extraPeople]}::uuid[])`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  const post = async (path: string, user: string, role: string, body: unknown) => {
    const r = await fetchApp(new Request(`http://api.test/functions/v1/${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${await tok(user, role)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    return { status: r.status, body: await r.json() as any };
  };

  it('T-12: CONSTANTINE (?boat yok) Haz–Kas: partnership hariç gövde altın beklentiyle birebir (adlar kümeden)', async () => {
    const r = await post('settlement-snapshot', viewer, 'partner', { start: GOLDEN_START, end: GOLDEN_END });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { partnership, ...rest } = r.body;
    expect(rest).toStrictEqual(expectedOnCluster());
    expect(partnership.boat_id).toBe(GOLDEN_BOAT);
    expect(partnership.segments).toHaveLength(1);
    expect(partnership.uncovered).toBeNull();
    // ?boat=<CONSTANTINE> açıkça verilse de aynı
    const r2 = await post(`settlement-snapshot?boat=${GOLDEN_BOAT.toUpperCase()}`, viewer, 'partner', { start: GOLDEN_START, end: GOLDEN_END });
    expect(r2.body).toStrictEqual(r.body);
  });

  it('T-13: FX-ALPHA Temmuz tarihli oran değişimi = T-3 değerleri; transferler tekneye göre ayrılır', async () => {
    // boat_id null (eski satır) = CONSTANTINE; T-12'den sonra eklenir (altın aralığa düşer)
    await db`insert into partner_transactions ${db({ id: NULLBOAT_TX_ID, payer_id: P_M, payee_id: P_H, amount_try: 500, occurred_at: '2026-07-05', note: 'FX6 eski satır', created_by: P_M })}`;
    const r = await post(`settlement-snapshot?boat=${alpha}`, viewer, 'partner', { start: ALPHA_START, end: ALPHA_END });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.period.boat).toBe('FX-ALPHA');
    expect(r.body.summary).toStrictEqual(ALPHA_EXPECTED.summary);
    expect(r.body.profit_share.map((p: any) => [p.partner_id, p.pct, p.amount_try])).toEqual([[viewer, null, 15300], [accountant, null, 11700]]);
    const pick = (p: any) => ({ pct: p.pct, profit_share_try: p.profit_share_try, expense_paid_from_pocket_try: p.expense_paid_from_pocket_try,
      collected_to_pocket_try: p.collected_to_pocket_try, earned_try: p.earned_try, received_from_partners_try: p.received_from_partners_try,
      paid_to_partners_try: p.paid_to_partners_try, balance_try: p.balance_try, absorbs_unassigned: p.absorbs_unassigned });
    expect(pick(r.body.partners[0])).toStrictEqual(ALPHA_EXPECTED.A);
    expect(pick(r.body.partners[1])).toStrictEqual(ALPHA_EXPECTED.B);
    expect(r.body.transactions.map((t: any) => t.id)).toEqual([ALPHA_TX_ID]);
    const c = await post('settlement-snapshot', viewer, 'partner', { start: ALPHA_START, end: ALPHA_END });
    expect(c.status).toBe(200);
    const ids = c.body.transactions.map((t: any) => t.id);
    expect(ids).toContain(NULLBOAT_TX_ID);
    expect(ids).not.toContain(ALPHA_TX_ID);
  });

  it('T-13: settlement-transfer?boat=ALPHA boat_id=ALPHA yazar; ?boat yoksa CONSTANTINE kimliği', async () => {
    const a = await post(`settlement-transfer?boat=${alpha}`, viewer, 'partner', { payer_id: viewer, payee_id: accountant, amount_try: 1, occurred_at: '2026-07-29' });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    createdTx.push(a.body.transaction.id);
    expect(a.body.transaction.boat_id).toBe(alpha);
    const c = await post('settlement-transfer', viewer, 'partner', { payer_id: P_M, payee_id: P_H, amount_try: 1, occurred_at: '2026-07-29' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    createdTx.push(c.body.transaction.id);
    expect(c.body.transaction.boat_id).toBe(GOLDEN_BOAT);
    const rows = await db`select id::text, boat_id::text from partner_transactions where id in ${db(createdTx)} order by occurred_at, boat_id`;
    expect(new Set(rows.map((x: any) => x.boat_id))).toEqual(new Set([alpha, GOLDEN_BOAT]));
  });

  it('T-13 erişim: atamasız tekne 403 settlement_boat; sva SA 200; dönemsiz tekne 404 no_partnership; bozuk ?boat 400; sva yok 403', async () => {
    const onlyC = randomUUID();
    const sa = randomUUID();
    const noSva = randomUUID();
    extraUsers.push(onlyC, sa, noSva);
    await db`insert into auth.users(id, email) values (${onlyC}::uuid, ${`f6-c-${onlyC.slice(0, 8)}@test.invalid`}),
      (${sa}::uuid, ${`f6-sa-${sa.slice(0, 8)}@test.invalid`}), (${noSva}::uuid, ${`f6-n-${noSva.slice(0, 8)}@test.invalid`})`;
    await db`update profiles set role = 'partner', active = true, settlement_view_access = true, full_name = 'F6 Test C' where id = ${onlyC}::uuid`;
    await db`update profiles set role = 'super_admin', active = true, settlement_view_access = true, full_name = 'F6 Test SA' where id = ${sa}::uuid`;
    await db`update profiles set role = 'partner', active = true, settlement_view_access = false, full_name = 'F6 Test N' where id = ${noSva}::uuid`;
    await db`insert into boat_assignments(user_id, boat_id, role) values (${onlyC}::uuid, ${GOLDEN_BOAT}::uuid, 'partner'), (${noSva}::uuid, ${alpha}::uuid, 'partner')`;
    const body = { start: ALPHA_START, end: ALPHA_END };
    const d = await post(`settlement-snapshot?boat=${alpha}`, onlyC, 'partner', body);
    expect(d.status).toBe(403);
    expect(d.body).toEqual({ error: 'Bu teknenin hesaplaşmasına erişim yetkin yok', code: 'settlement_boat' });
    expect((await post('settlement-snapshot', onlyC, 'partner', body)).status).toBe(200);
    expect((await post(`settlement-transfer?boat=${alpha}`, onlyC, 'partner', { payer_id: viewer, payee_id: accountant, amount_try: 1 })).status).toBe(403);
    expect((await post(`settlement-snapshot?boat=${alpha}`, sa, 'super_admin', body)).status).toBe(200);
    const nb = await post(`settlement-snapshot?boat=${beta}`, sa, 'super_admin', body);
    expect(nb.status).toBe(404);
    expect(nb.body).toEqual({ error: 'Bu tekne için ortaklık tanımlı değil', code: 'no_partnership' });
    const bad = await post('settlement-snapshot?boat=xyz', sa, 'super_admin', body);
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'boat geçersiz', code: 'bad_request', field: 'boat' });
    const ns = await post(`settlement-snapshot?boat=${alpha}`, noSva, 'partner', body);
    expect(ns.status).toBe(403);
    expect(ns.body).toEqual({ error: 'Hesaplaşma sayfasına erişim yetkin yok' });
  });

  it('§8 adım 2 karşılaştırması (kümede, sentetik): CONSTANTINE 2026-03 … 2027-06 her ay + Haz–Kas: sabit yol = tablo yolu; ALPHA\'nın ara dönem oran değişimi CONSTANTINE\'e sızmaz', async () => {
    // dinamik: db.js DATABASE_URL beforeAll'da ayarlandıktan sonra yüklenmeli
    const { compareRange, monthRanges, otherBoatTransfers } = await import('../fin/partnership-compare.js');
    const ranges = [...monthRanges('2026-03', '2027-06'), { start: GOLDEN_START, end: GOLDEN_END }];
    expect(ranges).toHaveLength(17);
    expect(ranges[11]).toEqual({ start: '2027-02-01', end: '2027-02-28' });
    for (const r of ranges) {
      const c = await compareRange(db, r.start, r.end, true);   // adlar kümede profil adı (Golden Ortak *), sabit yolda kod adı
      expect(c.diff, `${r.start}..${r.end}: ${c.paths.join(',')}`).toBe(0);
      expect(c.uncovered).toBe(false);
    }
    // adlar dahil edilirse fark yalnız ad alanlarında
    const named = await compareRange(db, GOLDEN_START, GOLDEN_END, false);
    expect(named.diff).toBeGreaterThan(0);
    expect(named.paths.every((p) => /\.(name|from_name|to_name)$/.test(p) || p === '.period.boat')).toBe(true);
    expect(await otherBoatTransfers(db)).toBeGreaterThanOrEqual(1);   // ALPHA transferi (geri dönüşte uyarılır)
  });
});
