/**
 * SPEC-FIN §9, PARCA-F6 §4.5, §7.2 T-10 / T-11 (+ T-9 HTTP katmanı) — fin/partnership uçları gerçek PG ile
 * (server.ts, FIN_PARTNERSHIP=on, OWNER_LAYER=on; sahip = fx-sa).
 *   T-10: GET liste görünürlüğü (sahip: bütün dönemli tekneler + writable_boats; sva partner: atandığı dönemli tekneler;
 *         sva'sız / tayfa: boş); POST sahip 200 (iki dönem), sahip dışı SA 403 owner_only + audit.denied_attempt satırı.
 *   T-11: combined — ortak M için CONSTANTINE (tohum) + FX-ALPHA (tarihli oran değişimi) satırları ve toplamları;
 *         erişimsiz tekne (FX-BETA) yalnız sayı olarak (hidden_boat_count).
 *   T-9 (HTTP): /owner/undo ile tek satırlık geri alma COMMIT'te değişmeze takılır → 409 guard_rejected; tablo değişmez.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { PG_URL } from './docs-pg-helpers.js';
import { su, suJson, setOwner, clearOwner } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installPartnership, uninstallPartnership, ensureGoldenPartners, PSHIP_PARTNERS } from './fin-pg-helpers.js';
import { alphaData, alphaBooking, ALPHA_START, ALPHA_END, ALPHA_EXPECTED } from './fin-partnership-fixture.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_PARTNERSHIP', 'FIN_CANCEL'] as const;
const saved: Record<string, string | undefined> = {};
const CONSTANTINE = '222a10f8-6d66-41ec-9162-198d26d84cde';
const [M, Hh] = [PSHIP_PARTNERS[0].id, PSHIP_PARTNERS[1].id];
const C_BOOKING = '9c000000-0000-4000-8000-0000000000c1';

describe.skipIf(!FIN_PG_ENABLED)('F6 fin/partnership uçları (server.ts + PG)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let db: any;
  let sqlEnd: () => Promise<void>;
  const u: Record<string, string> = {};
  let alpha = '';
  let beta = '';
  let sa2 = '';
  let createdPartners: string[] = [];
  let ad: ReturnType<typeof alphaData>;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);

  async function call(method: string, path: string, user: string, role: string, body?: unknown) {
    const h: Record<string, string> = { Authorization: `Bearer ${await tok(user, role)}` };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test/functions/v1/${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: await r.json() as any };
  }

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_PARTNERSHIP = 'on';
    process.env.OWNER_LAYER = 'on';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    installPartnership();
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    for (const r of await db`select id::text as id, split_part(split_part(email, '@', 1), '-', 2) as tag from profiles where email like 'fx-%@example.invalid'`) u[r.tag] = r.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    beta = (await db`select id::text as id from boats where name = 'FX-BETA'`)[0].id;
    sa2 = randomUUID();
    await db`insert into auth.users(id, email) values (${sa2}::uuid, ${`f6api-sa2-${sa2.slice(0, 8)}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', active = true, full_name = 'F6 Yonetici 2' where id = ${sa2}::uuid`;
    createdPartners = await ensureGoldenPartners(db);
    clearOwner();
    setOwner(u.sa!);
    ad = alphaData({ A: M, B: Hh, X: u.crew! });
    const [pre] = await db`select (select count(*)::int from bookings where boat_id in (${alpha}::uuid, ${CONSTANTINE}::uuid) and date between ${ALPHA_START} and ${ALPHA_END}) as b,
                                  (select count(*)::int from partner_transactions where occurred_at between ${ALPHA_START} and ${ALPHA_END}) as t`;
    expect(pre, 'kümede Temmuz 2026\'da başka satır var').toEqual({ b: 0, t: 0 });
    for (const b of ad.bookings) await db`insert into bookings ${db({ ...b, boat_id: alpha } as any)}`;
    for (const e of ad.expenses) await db`insert into expenses ${db({ ...e, boat_id: alpha, exchange_rate: 1 } as any)}`;
    const t = ad.transactions[0]!;
    await db`insert into partner_transactions ${db({ id: t.id, payer_id: t.payer_id, payee_id: t.payee_id, amount_try: t.amount_try, occurred_at: t.occurred_at, note: t.note, created_by: t.created_by, boat_id: alpha })}`;
    await db`insert into bookings ${db({ ...alphaBooking(91, '2026-07-03', 10000, true, M), id: C_BOOKING, boat_id: CONSTANTINE } as any)}`;
    // FX-BETA: M %100 (fx-partner'ın ataması yok → combined'da gizli)
    su(['-c', `begin; insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from, sort_order) values ('${beta}', '${M}', 100, '2026-01-01', 1);
      insert into fin.settlement_rule(boat_id, valid_from, absorb_to_profile_id) values ('${beta}', '2026-01-01', '${M}'); commit;`]);
  });

  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      clearOwner();
      await db`delete from bookings where id in ${db([...ad.bookings.map((b) => b.id), C_BOOKING])}`;
      await db`delete from expenses where id in ${db(ad.expenses.map((e) => e.id))}`;
      await db`delete from partner_transactions where id in ${db(ad.transactions.map((t) => t.id))}`;
      uninstallPartnership();
      await db`delete from auth.users where id = any(${[sa2, ...createdPartners]}::uuid[])`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  const P1 = () => ({ boat_id: alpha, valid_from: '2026-07-01', absorb_to_profile_id: Hh, partners: [{ profile_id: M, pct: '50' }, { profile_id: Hh, pct: '50' }] });
  const P2 = () => ({ boat_id: alpha, valid_from: '2026-07-15', absorb_to_profile_id: M, partners: [{ profile_id: M, pct: '60' }, { profile_id: Hh, pct: '40' }] });

  it('T-10 POST: sahip 200 (iki dönem); sahip dışı SA 403 owner_only + ret kaydı; satırlar değişmez', async () => {
    const before = suJson<number>(`select count(*) from audit.denied_attempt where target = 'fn:fin/partnership'`);
    const d = await call('POST', 'fin/partnership', sa2, 'super_admin', P1());
    expect(d.status).toBe(403);
    expect(d.body.code).toBe('owner_only');
    expect(suJson<number>(`select count(*) from audit.denied_attempt where target = 'fn:fin/partnership' and constraint_name = 'owner_only'`)).toBe(before + 1);
    expect(suJson<number>(`select count(*) from fin.partnership where boat_id = '${alpha}'`)).toBe(0);
    const a = await call('POST', 'fin/partnership', u.sa!, 'super_admin', P1());
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.replaced).toBe(false);
    const b = await call('POST', 'fin/partnership', u.sa!, 'super_admin', P2());
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.list.boats[0].periods.map((p: any) => [p.valid_from, p.valid_to])).toEqual([['2026-07-01', '2026-07-14'], ['2026-07-15', null]]);
    const sum = await call('POST', 'fin/partnership', u.sa!, 'super_admin', { ...P2(), valid_from: '2026-08-01', partners: [{ profile_id: M, pct: '60' }, { profile_id: Hh, pct: '39.99' }] });
    expect(sum.status).toBe(422);
    expect(sum.body).toEqual({ error: 'unprocessable', code: 'partnership_sum', detail: { sum: '99.99' } });
  });

  it('T-10 GET: sahip bütün dönemli tekneler + writable_boats; sva partner atandığı tekneler; sva\'sız ve tayfa boş', async () => {
    const o = await call('GET', 'fin/partnership', u.sa!, 'super_admin');
    expect(o.status).toBe(200);
    expect(o.body.is_owner).toBe(true);
    expect(o.body.boats.map((b: any) => b.boat_name)).toEqual(['FX-ALPHA', 'FX-BETA', 'FX-CONSTANTINE']);
    expect(o.body.writable_boats.map((b: any) => b.boat_name)).toEqual(expect.arrayContaining(['FX-ALPHA', 'FX-BETA', 'FX-CONSTANTINE']));
    const c = o.body.boats.find((b: any) => b.boat_id === CONSTANTINE);
    expect(c.periods).toEqual([{ valid_from: '2026-01-01', valid_to: null, absorb_to: PSHIP_PARTNERS[2].id,
      partners: PSHIP_PARTNERS.map((p, i) => ({ profile_id: p.id, name: p.name, pct: [40, 30, 30][i], sort_order: i + 1 })) }]);
    const p = await call('GET', 'fin/partnership', u.partner!, 'partner');
    expect(p.body.is_owner).toBe(false);
    expect(p.body.boats.map((b: any) => b.boat_name)).toEqual(['FX-ALPHA', 'FX-CONSTANTINE']);
    expect(p.body.writable_boats).toEqual([]);
    expect((await call('GET', `fin/partnership?boat_id=${beta}`, u.partner!, 'partner')).body.boats).toEqual([]);
    for (const [who, role] of [['mixed', 'captain'], ['crew', 'crew']] as const) {
      const r = await call('GET', 'fin/partnership', u[who]!, role);
      expect(r.status).toBe(200);
      expect(r.body.boats, who).toEqual([]);
    }
  });

  it('T-11 combined: M için CONSTANTINE + FX-ALPHA satırları ve toplamlar; FX-BETA gizli (yalnız sayı)', async () => {
    const r = await call('GET', `fin/partnership/combined?partner_id=${M}&start=${ALPHA_START}&end=${ALPHA_END}`, u.partner!, 'partner');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.partner_name).toBe(PSHIP_PARTNERS[0].name);
    expect(r.body.boats.map((b: any) => b.boat_name)).toEqual(['FX-ALPHA', 'FX-CONSTANTINE']);
    const al = r.body.boats[0].standing;
    expect([al.profit_share_try, al.expense_paid_from_pocket_try, al.collected_to_pocket_try, al.earned_try, al.paid_to_partners_try, al.balance_try])
      .toEqual([ALPHA_EXPECTED.A.profit_share_try, ALPHA_EXPECTED.A.expense_paid_from_pocket_try, ALPHA_EXPECTED.A.collected_to_pocket_try,
        ALPHA_EXPECTED.A.earned_try, ALPHA_EXPECTED.A.paid_to_partners_try, ALPHA_EXPECTED.A.balance_try]);
    const co = r.body.boats[1].standing;
    expect([co.pct, co.profit_share_try, co.collected_to_pocket_try, co.balance_try]).toEqual([40, 4000, 10000, -6000]);
    expect(r.body.totals).toEqual({ profit_share_try: 19300, expense_paid_from_pocket_try: 2000, collected_to_pocket_try: 40000, earned_try: 21300,
      received_from_partners_try: 0, paid_to_partners_try: 1000, balance_try: -17700 });
    expect(r.body.hidden_boat_count).toBe(1);
    // settlement_view_access'i olmayan çağıran (fx-sa) 403
    const s = await call('GET', `fin/partnership/combined?partner_id=${M}&start=${ALPHA_START}&end=${ALPHA_END}`, u.sa!, 'super_admin');
    expect(s.status).toBe(403);   // fx-sa'nın settlement_view_access'i yok
  });

  it('T-9 HTTP: /owner/undo tek satır (dönem 2 INSERT\'i) → 409 guard_rejected, tablo değişmez', async () => {
    const before = suJson<number>(`select count(*) from fin.partnership where boat_id = '${alpha}'`);
    const ch = suJson<number>(`select id from audit.change where table_schema = 'fin' and table_name = 'partnership' and op = 'I'
      and new_values->>'boat_id' = '${alpha}' and new_values->>'valid_from' = '2026-07-15' order by id desc limit 1`);
    const p = await call('POST', 'owner/undo/preview', u.sa!, 'super_admin', { change_id: ch });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const r = await call('POST', 'owner/undo', u.sa!, 'super_admin', { change_id: ch, preview_token: p.body.preview_token });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.code).toBe('guard_rejected');
    expect(r.body.message).toContain('Ortaklık tablosu tutarsız kalır');
    expect(suJson<number>(`select count(*) from fin.partnership where boat_id = '${alpha}'`)).toBe(before);
  });
});
