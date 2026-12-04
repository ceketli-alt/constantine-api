/**
 * PARCA-F8 §9.2 (altın, geçiş) + §9.3 T-API / T-ROLE / KF-S2 / KF-S3 — gerçek server.ts + atılabilir PG; bayraklar: FIN_LEDGER,
 * FIN_FX, FIN_KASA, FIN_CANCEL, FIN_PARTNERSHIP açık, FIN_CUTOVER_DATE=2026-12-01.
 *   Önce (0040 YOK → hazır değil → F6 işleyicisi; bayrak kapalı sunucunun yolu): CONSTANTINE altın verisi (0037 tohumu: M/H/C, absorb
 *   C) + Aralık tahsilatı; 2026-03 … 2026-12 her ay, Haz–Kas ve 15 Kas–15 Ara gövdeleri saklanır.
 *   Sonra 0040 + sahip geçiş kesiği: geçişten önce biten her dönem JSON.stringify ile birebir; loadSettlementConfig Aralık absorbTo = C;
 *   status.cutover = '2026-12-01'; Aralık yeni yol (path cash, sıfır toplam); kesen dönem iki parça (toplam = parçalar, KF-S2);
 *   compare=1 → compare.old = önceki F6 gövdesi (eski kural, geri dönüş) ve rezervasyon sayıları aynı (KF-S3); combined yeni anahtarlar.
 *   T-ROLE: uç × rol durum kodları (DB kuralları kodla doğrulandı; plan tablosundan farkları PARCA-F8 §15'te).
 * Dosya sonunda bütün katmanlar ve CONSTANTINE satırları KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { PG_URL, openPg } from './docs-pg-helpers.js';
import { su } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installPartnership, uninstallPartnership, ensureGoldenPartners, installCutover, uninstallCutover, cutoverApply, finCall,
  newBooking, key,
} from './fin-pg-helpers.js';
import { setupKasa, teardownKasa, type KasaFx } from './fin-kasa-fixture.js';
import {
  GOLDEN_BOAT, GOLDEN_BOOKINGS, GOLDEN_EXPENSES, GOLDEN_TRANSACTIONS, GOLDEN_PEOPLE, GOLDEN_START, GOLDEN_END, P_M, P_H,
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
  'FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_PARTNERSHIP', 'FIN_FX', 'FIN_KASA', 'FIN_CUTOVER_DATE'] as const;
const saved: Record<string, string | undefined> = {};
const P_C = 'da35626e-4fb6-4515-81be-777e2ea66b49';

describe.skipIf(!FIN_PG_ENABLED)('F8 altın + API + roller (server.ts + PG, FIN_CUTOVER_DATE=2026-12-01)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let db: any;
  let sqlEnd: () => Promise<void>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let k: KasaFx | undefined;
  let createdPartners: string[] = [];
  const extraPeople = GOLDEN_PEOPLE.filter((p) => ![P_M, P_H, P_C].includes(p.id)).map((p) => p.id);
  const extraUsers: string[] = [];
  const extraBookings: string[] = [];
  const U: Record<string, string> = {};
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const roleOf: Record<string, string> = {};
  const req = async (method: string, path: string, user: string, body?: unknown) => {
    const h: Record<string, string> = { Authorization: `Bearer ${await tok(user, roleOf[user] ?? 'partner')}` };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test/functions/v1/${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    const text = await r.text();
    return { status: r.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
  };
  const snap = (start: string, end: string, extra = '') => req('POST', `settlement-snapshot?boat=${GOLDEN_BOAT}${extra}`, U.viewer!, { start, end });
  const months: Array<[string, string]> = [];
  for (let m = 3; m <= 11; m++) {
    const mm = String(m).padStart(2, '0');
    months.push([`2026-${mm}-01`, `2026-${mm}-${String(new Date(Date.UTC(2026, m, 0)).getUTCDate()).padStart(2, '0')}`]);
  }
  months.push([GOLDEN_START, GOLDEN_END]);
  const before: Record<string, string> = {};
  let beforeDec: any;
  let beforeSplit: any;

  beforeAll(async () => {
    for (const x of KEYS) { saved[x] = process.env[x]; delete process.env[x]; }
    process.env.DATABASE_URL = PG_URL;
    for (const x of ['FIN_LEDGER', 'FIN_FX', 'FIN_KASA', 'FIN_CANCEL', 'FIN_PARTNERSHIP']) process.env[x] = 'on';
    process.env.FIN_CUTOVER_DATE = '2026-12-01';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    sql = await openPg(4);
    k = await setupKasa(sql, { cancel: true });
    installPartnership();
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    createdPartners = await ensureGoldenPartners(db);
    for (const p of GOLDEN_PEOPLE) {
      if (!extraPeople.includes(p.id)) continue;
      await db`insert into auth.users(id, email) values (${p.id}::uuid, ${`fin-golden-${p.id}@test.invalid`}) on conflict do nothing`;
      await db`update profiles set full_name = ${p.name}, active = true where id = ${p.id}::uuid`;
    }
    for (const b of GOLDEN_BOOKINGS) { const { id: _i, ...cols } = b; await db`insert into bookings ${db({ ...cols, id: b.id, boat_id: GOLDEN_BOAT } as any)}`; }
    for (const e of GOLDEN_EXPENSES) await db`insert into expenses ${db({ ...e, boat_id: GOLDEN_BOAT } as any)}`;
    for (const t of GOLDEN_TRANSACTIONS) {
      await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by })}`;
    }
    // roller (T-ROLE): fx kişileri + CONSTANTINE'de sva'sız ortak, muhasebeci, kaptan, tayfa
    const who = async (tag: string) => (await db`select id::text as id from profiles where email = ${`fx-${tag}@example.invalid`}`)[0].id as string;
    U.owner = k.sa; U.sa2 = k.sa2; U.viewer = await who('partner'); U.pOther = await who('mixed'); U.pasif = await who('inactive');
    await db`update profiles set settlement_view_access = true where id in ${db([U.owner, U.sa2, U.pOther])}`;
    for (const [tag, role, brole] of [['pNoSva', 'partner', 'partner'], ['acc', 'accountant', 'accountant'], ['cap', 'captain', 'captain'], ['crew', 'crew', 'crew']] as const) {
      const id = randomUUID();
      await db`insert into auth.users(id, email) values (${id}::uuid, ${`cut-${tag}-${id.slice(0, 8)}@test.invalid`})`;
      await db`update profiles set role = ${role}, active = true, full_name = ${`Cut ${tag}`} where id = ${id}::uuid`;
      await db`insert into boat_assignments(user_id, boat_id, role) values (${id}::uuid, ${GOLDEN_BOAT}::uuid, ${brole})`;
      U[tag] = id; extraUsers.push(id);
    }
    Object.assign(roleOf, { [U.owner!]: 'super_admin', [U.sa2!]: 'super_admin', [U.viewer!]: 'partner', [U.pOther!]: 'captain', [U.pasif!]: 'crew',
      [U.pNoSva!]: 'partner', [U.acc!]: 'accountant', [U.cap!]: 'captain', [U.crew!]: 'crew' });
    // Aralık: tahsilat (kaptan → emaneti) ve gider (yönetici onayı, kaynaksız)
    const bk = await newBooking(sql, { boat: GOLDEN_BOAT, price: 2000, our_share: 2000, date: '2026-12-05' });
    extraBookings.push(bk);
    const c1 = await finCall(sql, U.cap!, 'collect_fx', { booking_id: bk, amount: '2000', method: 'cash', client_key: key() });
    expect(c1.ok, String((c1 as any).error?.message)).toBe(true);
    // ÖNCE: 0040 yok → hazır değil → F6 işleyicisi
    for (const [s, e] of months) before[s + e] = (await snap(s, e)).text;
    beforeDec = (await snap('2026-12-01', '2026-12-31')).body;
    beforeSplit = (await snap('2026-11-15', '2026-12-15')).body;
    expect(beforeDec.cutover).toBeUndefined();
    // SONRA: 0040 + sahip geçiş kesiği
    installCutover();
    const ap = await cutoverApply(sql, k.sa, { boat: GOLDEN_BOAT });
    expect(ap.ok, String((ap as any).error?.message)).toBe(true);
  }, 300_000);

  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      uninstallCutover();
      await db`delete from bookings where id in ${db([...GOLDEN_BOOKINGS.map((b) => b.id)])}`;
      await db`delete from expenses where id in ${db(GOLDEN_EXPENSES.map((e) => e.id))}`;
      await db`delete from partner_transactions where id in ${db(GOLDEN_TRANSACTIONS.map((t) => t.id))}`;
      uninstallPartnership();
      teardownKasa(k);
      su(['-c', `delete from public.bookings where id in (${extraBookings.map((x) => `'${x}'`).join(',') || 'null'});
                 delete from public.notifications where user_id in (${extraUsers.map((x) => `'${x}'`).join(',') || 'null'});
                 delete from public.boat_assignments where user_id in (${extraUsers.map((x) => `'${x}'`).join(',') || 'null'});`], true);
      await db`update profiles set settlement_view_access = false where id in ${db([U.owner, U.sa2, U.pOther].filter(Boolean) as string[])}`;
      await db`delete from auth.users where id = any(${[...extraUsers, ...createdPartners, ...extraPeople]}::uuid[])`;
      await sql?.end({ timeout: 5 });
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const x of KEYS) { if (saved[x] === undefined) delete process.env[x]; else process.env[x] = saved[x]; }
      vi.restoreAllMocks();
    }
  }, 300_000);

  it('altın: geçişten önce biten her dönem (2026-03 … 2026-11, Haz–Kas) kesik + Aralık hareketiyle JSON.stringify birebir', async () => {
    for (const [s, e] of months) expect((await snap(s, e)).text, `${s}..${e}`).toBe(before[s + e]);
    expect(JSON.parse(before[GOLDEN_START + GOLDEN_END]!).cutover).toBeUndefined();
  });

  it('F6 yolu kesik varken eski kişiyi görür (geri dönüş tek adım): loadSettlementConfig Aralık absorbTo = C', async () => {
    const { loadSettlementConfig } = await import('../fin/partnership-config.js');
    const cfg = (await loadSettlementConfig(db, GOLDEN_BOAT, '2026-12-01', '2026-12-31'))!;
    expect(cfg.segments.map((x) => x.absorbTo)).toEqual([P_C]);
  });

  it('T-API-2: status.cutover = 2026-12-01 (0039 + 0040)', async () => {
    const r = await req('GET', 'fin/status', U.viewer!);
    expect(r.body).toMatchObject({ ledger: true, fx: true, kasa: true, cancel: true, partnership: true, cutover: '2026-12-01' });
  });

  it('T-API-4: Aralık → yeni yol (path cash); kaptanın tahsilatı havuzda; sıfır toplam', async () => {
    const r = await snap('2026-12-01', '2026-12-31');
    expect(r.status, r.text).toBe(200);
    expect(r.body.cutover).toMatchObject({ date: '2026-12-01', path: 'cash' });
    expect(r.body.summary.gross_revenue_try).toBe(2000);
    expect(r.body.summary.pool.held_try).toBe(2000);
    expect(r.body.partners.every((p: any) => p.collected_to_pocket_try === 0 && p.absorbs_unassigned === false)).toBe(true);
    expect(Math.round(r.body.partners.reduce((s: number, p: any) => s + p.balance_try * 100, 0))).toBe(0);
    expect(r.body.compare).toBeUndefined();
  });

  it('T-API-5 / KF-S2: 15 Kas–15 Ara → iki parça; toplam = parçaların toplamı; eski parça = F6 gövdesi', async () => {
    const r = await snap('2026-11-15', '2026-12-15');
    expect(r.body.cutover.path).toBe('split');
    const [leg, cash] = r.body.cutover.parts;
    expect([leg.key, leg.start, leg.end, cash.key, cash.start, cash.end]).toEqual(['legacy', '2026-11-15', '2026-11-30', 'cash', '2026-12-01', '2026-12-15']);
    const f6Nov = (await snap('2026-11-15', '2026-11-30')).body;
    expect(leg.body).toStrictEqual(f6Nov);
    for (const kk of ['gross_revenue_try', 'expense_try', 'net_profit_try', 'paid_booking_count']) {
      expect(r.body.summary[kk], kk).toBe(Math.round((leg.body.summary[kk] + cash.body.summary[kk]) * 100) / 100);
    }
    for (const p of r.body.partners) {
      const a = leg.body.partners.find((x: any) => x.partner_id === p.partner_id)?.balance_try ?? 0;
      const b = cash.body.partners.find((x: any) => x.partner_id === p.partner_id)?.balance_try ?? 0;
      expect(p.balance_try).toBe(Math.round((a + b) * 100) / 100);
    }
  });

  it('T-API-6 / KF-S3: compare=1 → compare.old = bayrak öncesi F6 gövdesi (eski kural); rezervasyon sayıları aynı girdiden', async () => {
    const r = await snap('2026-12-01', '2026-12-31', '&compare=1');
    expect(r.body.compare.old).toStrictEqual(beforeDec);
    expect(r.body.summary.total_booking_count).toBe(r.body.compare.old.summary.total_booking_count);
    expect(r.body.summary.paid_booking_count).toBe(r.body.compare.old.summary.paid_booking_count);
    // eski kuralda kaptanın tahsilatı C'ye yazılır: C −0,7 × 2.000
    expect(r.body.compare.old.partners.find((p: any) => p.partner_id === P_C).balance_try).toBe(-1400);
    const s = await snap('2026-11-15', '2026-12-15', '&compare=1');
    expect(s.body.compare.old).toStrictEqual(beforeSplit);
    // geçişten önce biten dönemde compare yok sayılır (F6 gövdesi aynen)
    expect((await snap('2026-11-01', '2026-11-30', '&compare=1')).text).toBe(before['2026-11-012026-11-30']);
  });

  it('T-API-9: combined → bayrak açıkken yeni anahtarlar toplamda', async () => {
    const r = await req('GET', `fin/partnership/combined?partner_id=${P_C}&start=2026-12-01&end=2026-12-31`, U.owner!);
    expect(r.status, r.text).toBe(200);
    expect(Object.keys(r.body.totals)).toEqual(expect.arrayContaining(['balance_try', 'kasa_given_try', 'kasa_received_try', 'pool_share_try']));
    expect(r.body.boats[0].standing.absorbs_unassigned).toBe(false);
  });

  it('T-ROLE: uç × rol durum kodları', async () => {
    const cases: Array<[string, string, string, unknown, Record<string, number>]> = [
      ['snapshot', 'POST', `settlement-snapshot?boat=${GOLDEN_BOAT}`, { start: '2026-12-01', end: '2026-12-31' },
        { owner: 200, sa2: 200, viewer: 200, pOther: 403, pNoSva: 403, acc: 403, cap: 403, crew: 403, pasif: 403 }],
      ['snapshot+compare', 'POST', `settlement-snapshot?boat=${GOLDEN_BOAT}&compare=1`, { start: '2026-12-01', end: '2026-12-31' },
        { owner: 200, sa2: 200, viewer: 200, pOther: 403, pNoSva: 403, acc: 403, cap: 403, crew: 403, pasif: 403 }],
      ['cutover GET', 'GET', 'fin/settlement/cutover', undefined,
        { owner: 200, sa2: 200, viewer: 200, pOther: 200, pNoSva: 200, acc: 200, cap: 200, crew: 200, pasif: 200 }],
      ['cutover POST', 'POST', 'fin/settlement/cutover', { action: 'apply', dry_run: true, boat_id: GOLDEN_BOAT },
        { owner: 200, sa2: 403, viewer: 403, pOther: 403, pNoSva: 403, acc: 403, cap: 403, crew: 403, pasif: 403 }],
      ['cutover-snapshot', 'POST', 'fin/cutover-snapshot', { dry_run: true },
        { owner: 200, sa2: 200, viewer: 403, pOther: 403, pNoSva: 403, acc: 403, cap: 403, crew: 403, pasif: 403 }],
      ['collections', 'GET', `fin/collections?boat_id=${GOLDEN_BOAT}&to=2026-12-31`, undefined,
        { owner: 200, sa2: 200, viewer: 200, pOther: 403, pNoSva: 200, acc: 200, cap: 403, crew: 403, pasif: 403 }],
      ['cash-in', 'GET', `fin/cash-in?boat_id=${GOLDEN_BOAT}&from=2026-12-01&to=2026-12-31`, undefined,
        { owner: 200, sa2: 200, viewer: 200, pOther: 403, pNoSva: 200, acc: 200, cap: 403, crew: 403, pasif: 403 }],
      ['expense/payers', 'GET', `fin/expense/payers?boat_id=${GOLDEN_BOAT}&from=2026-12-01&to=2026-12-31`, undefined,
        { owner: 200, sa2: 200, viewer: 200, pOther: 200, pNoSva: 200, acc: 200, cap: 200, crew: 200, pasif: 403 }],
      ['reminders/run', 'POST', 'fin/reminders/run', { dry_run: true },
        { owner: 200, sa2: 200, viewer: 403, pOther: 403, pNoSva: 403, acc: 403, cap: 403, crew: 403, pasif: 403 }],
    ];
    const got: Record<string, Record<string, number>> = {};
    for (const [name, method, path, body, exp] of cases) {
      got[name] = {};
      for (const who of Object.keys(exp)) got[name]![who] = (await req(method, path, U[who]!, body)).status;
    }
    expect(got).toEqual(Object.fromEntries(cases.map(([n, , , , e]) => [n, e])));
    // görünürlük: başka teknenin ortağı ve sva'sız ortak boş liste; sahip CONSTANTINE'i görür
    expect((await req('GET', 'fin/settlement/cutover', U.pOther!)).body.boats).toEqual([]);
    expect((await req('GET', 'fin/settlement/cutover', U.pNoSva!)).body.boats).toEqual([]);
    expect((await req('GET', 'fin/settlement/cutover', U.owner!)).body).toMatchObject({ is_owner: true, cutover: '2026-12-01' });
    // expense/payers başka teknenin ortağına boş
    expect((await req('GET', `fin/expense/payers?boat_id=${GOLDEN_BOAT}&from=2026-12-01&to=2026-12-31`, U.pOther!)).body.rows).toEqual([]);
  });
});
