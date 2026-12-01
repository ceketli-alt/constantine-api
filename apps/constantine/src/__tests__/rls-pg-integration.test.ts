/**
 * Gerçek PostgreSQL ile RLS entegrasyon testi (0019 + 0020). VARSAYILAN: ATLANIR.
 *
 * Çalıştırmak için 0019 VE 0020 uygulanmış ATILABİLİR bir kopya gerekir (canlı DB asla):
 *   RLS_TEST_DATABASE_URL=postgres://constantine_user:…@127.0.0.1:55440/constantine_rlstest npx vitest run rls-pg-integration
 * Bağlantı rolü constantine_user (crm_rest'e SET hakkı olan, BYPASSRLS sahip) olmalı.
 * Canlı DB gibi görünen URL (localhost/127.0.0.1:5432/constantine) reddedilir.
 *
 * Her test kendi fixture'ını tek transaction içinde kurar ve ROLLBACK eder: kopyada iz kalmaz.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import postgres from 'postgres';
import {
  runInRlsSavepoint, shadowRead, getRlsConfig, sanitizeError, guardsReady, resetGuardCache,
  REQUIRED_GUARD_VERSION, applyRpcChecks, resetRpcCheckState, type RpcCheckMode,
} from '../rls.js';
import { applyRequestContext, type ContextTx } from '../db.js';
import { mapRpcError } from '../rpc-allowlist.js';

const URL_ = process.env.RLS_TEST_DATABASE_URL ?? '';
function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const enabled = !!URL_ && !looksLive(URL_);

const ROLLBACK = Symbol('rb');
const id = (n: number) => `f1000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const CAP = id(1), CREW = id(2), BOAT = id(10), OTHER = id(11), BK = id(20), BK2 = id(21);

describe.skipIf(!enabled)('0019 gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = postgres(URL_, { max: 1, prepare: false, onnotice: () => {} });
    // Adres kontrolü atlatılabilir; bağlandıktan sonra küme kimliği + DB adıyla canlıyı reddet.
    const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
    if (r!.sid === '7642740904576617368' && r!.db === 'constantine') {
      await sql.end();
      throw new Error('RLS_TEST_DATABASE_URL canlı constantine DB\'sine işaret ediyor; testler çalıştırılmadı');
    }
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); });

  /** Fixture'ı kurar, fn'i çalıştırır, her şeyi geri alır. */
  async function withFixture(fn: (tx: any) => Promise<void>): Promise<void> {
    try {
      await sql.begin(async (tx: any) => {
        await tx`insert into auth.users(id, email) values (${CAP}, 'it-cap@x'), (${CREW}, 'it-crew@x')`;
        await tx`update profiles set role = 'captain', active = true, full_name = 'IT Cap' where id = ${CAP}`;
        await tx`update profiles set role = 'crew', active = true, full_name = 'IT Crew' where id = ${CREW}`;
        await tx`insert into boats(id, name) values (${BOAT}, 'IT-A'), (${OTHER}, 'IT-B')`;
        await tx`insert into boat_assignments(user_id, boat_id, role) values (${CAP}, ${BOAT}, 'captain'), (${CREW}, ${BOAT}, 'crew')`;
        await tx`insert into bookings(id, boat_id, date, guest_name) values (${BK}, ${BOAT}, '2026-12-01', 'IT Guest'), (${BK2}, ${OTHER}, '2026-12-01', 'IT Other')`;
        await fn(tx);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
  }

  it('guard sürümü okunur', async () => {
    resetGuardCache();
    const ok = await guardsReady(async () => Number((await sql`select public.app_guard_version() as v`)[0]!.v));
    expect(ok).toBe(true);
    expect(REQUIRED_GUARD_VERSION).toBe(2);
    expect(Number((await sql`select public.app_guard_version() as v`)[0]!.v)).toBe(2);
    resetGuardCache();
  });

  it('runInRlsSavepoint: içeride crm_rest + cy.rls, sonrasında rol ve GUC geri döner', async () => {
    await withFixture(async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${CAP}, true)`;
      const out = await runInRlsSavepoint(tx, 500, async (sp) => {
        const [r] = await sp`select current_user as u, current_setting('cy.rls', true) as g, (select count(*)::int from bookings where id in (${BK}, ${BK2})) as n`;
        return r;
      });
      expect(out).toEqual({ ok: true, value: { u: 'crm_rest', g: 'enforce', n: 1 } });
      const [after] = await tx`select current_user as u, coalesce(current_setting('cy.rls', true), '') as g`;
      expect(after).toEqual({ u: 'constantine_user', g: '' });
    });
  });

  it('shadowRead: kaptan yabancı tekne satırını göremez → fark loglanır (içeriksiz)', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    await withFixture(async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${CAP}, true)`;
      const text = 'select * from bookings where id = any($1::uuid[]) order by id';
      const params = [[BK, BK2]];
      const real = await tx.unsafe(text, params);
      await shadowRead(tx, getRlsConfig({ RLS_MODE: 'shadow' }), { user: CAP, role: 'captain', method: 'GET', table: 'bookings', query: 'id=in.(?x2)' },
        { sqlText: text, params, realRows: Array.from(real) });
      const [after] = await tx`select current_user as u`;
      expect(after.u).toBe('constantine_user');
    });
    spy.mockRestore();
    const l = lines.find((x) => x.startsWith('[rls-shadow] '));
    expect(l).toBeDefined();
    expect(JSON.parse(l!.slice(13))).toMatchObject({ real_rows: 2, rls_rows: 1, missing_ids: 1, extra_ids: 0, error: null });
    expect(l).not.toMatch(/IT Guest|IT Other/);
  });

  it('enforce: tayfa fiyat değiştiremez (guard), tahsilat girer; hata yalnız ad taşır', async () => {
    await withFixture(async (tx) => {
      const denied = await runInRlsSavepoint(tx, 2000, async (sp) => {
        await sp`select set_config('request.jwt.claim.sub', ${CREW}, true)`;
        return sp`update bookings set total_price = 999 where id = ${BK} returning id`;
      });
      expect(denied.ok).toBe(false);
      const err = sanitizeError((denied as { error: unknown }).error);
      expect(err).toEqual({ code: '42501', kind: 'guard', constraint: 'crm_guard_bookings_q2_columns', column: 'total_price' });

      const allowed = await runInRlsSavepoint(tx, 2000, async (sp) => {
        await sp`select set_config('request.jwt.claim.sub', ${CREW}, true)`;
        return sp`update bookings set payment_status = 'paid', deposit_amount = 10 where id = ${BK} returning id`;
      });
      expect(allowed.ok).toBe(true);
      expect((allowed as { value: unknown[] }).value).toHaveLength(1);
    });
  });

  it('applyRequestContext: crm_rest seçeneği rolü değiştirir; seçeneksiz değiştirmez', async () => {
    await withFixture(async (tx) => {
      await tx.savepoint(async (sp: any) => {
        await applyRequestContext(sp as ContextTx, { userId: CAP, role: 'captain' }, { dbRole: 'crm_rest', rlsGuc: 'enforce' });
        const [r] = await sp`select current_user as u, current_setting('cy.rls', true) as g, (select count(*)::int from bookings where id = ${BK2}) as n`;
        expect(r).toEqual({ u: 'crm_rest', g: 'enforce', n: 0 });
        throw ROLLBACK;
      }).catch((e: unknown) => { if (e !== ROLLBACK) throw e; });
      await applyRequestContext(tx as ContextTx, { userId: CAP, role: 'captain' });
      const [r2] = await tx`select current_user as u, (select count(*)::int from bookings where id = ${BK2}) as n`;
      expect(r2).toEqual({ u: 'constantine_user', n: 1 });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 0020 (zorlamadan önce 8 madde): DB-SPEC §7'den seçilmiş senaryolar, API'nin kullandığı yolla
// (postgres.js unsafe + adlı argümanlar, applyRpcChecks, runInRlsSavepoint). Hepsi ROLLBACK.
// ─────────────────────────────────────────────────────────────────────────────
const g = (n: number) => `f2000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const U = { PA: g(1), PB: g(2), CA: g(3), XA: g(4), XM: g(5), AC: g(6), PX: g(7) };
const BA = g(10), BB = g(11);
const R = { c1: g(20), cx: g(21), b1: g(22), slotM: g(30), slotG: g(31), photo: g(40), price: g(50), agency: g(60), req: g(61), tPend: g(70) };

describe.skipIf(!enabled)('0020 gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  beforeAll(async () => {
    sql = postgres(URL_, { max: 1, prepare: false, onnotice: () => {} });
    const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
    if (r!.sid === '7642740904576617368' && r!.db === 'constantine') {
      await sql.end();
      throw new Error('RLS_TEST_DATABASE_URL canlı constantine DB\'sine işaret ediyor; testler çalıştırılmadı');
    }
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); });

  async function withFixture(fn: (tx: any) => Promise<void>): Promise<void> {
    try {
      await sql.begin(async (tx: any) => {
        const users: Array<[string, string, boolean]> = [
          [U.PA, 'partner', true], [U.PB, 'partner', true], [U.CA, 'captain', true], [U.XA, 'crew', true],
          [U.XM, 'crew', true], [U.AC, 'accountant', true], [U.PX, 'crew', false],
        ];
        for (const [id, role, active] of users) {
          await tx`insert into auth.users(id, email) values (${id}, ${'it20-' + id.slice(-2) + '@x'})`;
          await tx`update profiles set role = ${role}, active = ${active}, full_name = ${'IT20 ' + role} where id = ${id}`;
        }
        await tx`insert into boats(id, name, default_duration_hours) values (${BA}, 'IT20-A', 2), (${BB}, 'IT20-B', 3)`;
        await tx`insert into boat_assignments(user_id, boat_id, role) values
          (${U.PA}, ${BA}, 'partner'), (${U.PB}, ${BB}, 'partner'), (${U.CA}, ${BA}, 'captain'), (${U.XA}, ${BA}, 'crew'),
          (${U.XM}, ${BA}, 'crew'), (${U.XM}, ${BB}, 'crew'), (${U.AC}, ${BA}, 'crew')`;
        await tx`insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status) values
          (${R.c1}, ${BA}, current_date + 3, '10:00', 2, 'IT20 Misafir', 100, 'confirmed', 'approved'),
          (${R.cx}, ${BA}, current_date + 4, '10:00', 2, 'IT20 Iptal', 50, 'cancelled', 'approved'),
          (${R.b1}, ${BB}, current_date + 3, '14:00', 3, 'IT20 Yabanci', 300, 'confirmed', 'approved')`;
        await tx`insert into boat_busy_slots(id, boat_id, date, start_time, end_time, source) values
          (${R.slotM}, ${BA}, current_date + 3, '18:00', '20:00', 'manual'), (${R.slotG}, ${BA}, current_date + 3, '20:00', '21:00', 'google')`;
        await tx`insert into boat_photos(id, boat_id, url) values (${R.photo}, ${BA}, 'https://x/it20.jpg')`;
        await tx`insert into boat_pricing_rows(id, boat_id, label, price) values (${R.price}, ${BA}, '2 saat', 100)`;
        await tx`insert into agencies(id, name) values (${R.agency}, 'IT20 Acente')`;
        await tx`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, status) values
          (${R.req}, ${R.agency}, ${BB}, current_date + 3, '16:00', 2, 4, 'pending')`;
        await tx`insert into time_off(id, user_id, start_date, end_date, status) values (${R.tPend}, ${U.XA}, current_date + 10, current_date + 11, 'pending')`;
        await fn(tx);
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
  }

  type Out = { ok: true; value: any } | { ok: false; error: any };
  /** server.ts'in RPC yolu: istek bağlamı + RLS_RPC_CHECKS kapısı + `SELECT public."fn"("a" => $1 …)`. Savepoint'te, geri alınır. */
  async function rpc(tx: any, uid: string, role: string, fn: string, params: Record<string, unknown>, mode: RpcCheckMode): Promise<Out> {
    let out: Out = { ok: false, error: new Error('çalışmadı') };
    await tx.savepoint(async (sp: any) => {
      try {
        await applyRequestContext(sp as ContextTx, { userId: uid, role });
        await applyRpcChecks(sp, mode, getRlsConfig({}), { userId: uid, role, email: 'x', raw: 'j' }, fn, params);
        const names = Object.keys(params);
        const rows = await sp.unsafe(`SELECT public."${fn}"(${names.map((n, i) => `"${n}" => $${i + 1}`).join(', ')}) AS result`, names.map((n) => params[n]));
        out = { ok: true, value: rows[0]?.result };
      } catch (e) { out = { ok: false, error: e }; }
      throw ROLLBACK;
    }).catch((e: unknown) => { if (e !== ROLLBACK) throw e; });
    return out;
  }
  /** crm_rest altında (REST enforce yolu) tek ifade. */
  async function asCrm(tx: any, uid: string, text: string, params: unknown[] = []): Promise<Out> {
    const r = await runInRlsSavepoint(tx, 3000, async (sp) => {
      await sp`select set_config('request.jwt.claim.sub', ${uid}, true)`;
      return Array.from(await sp.unsafe(text, params));
    });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
  }
  const constraintOf = (o: Out) => (o.ok ? null : sanitizeError(o.error).constraint ?? sanitizeError(o.error).code);

  it('API istemcisi (db.ts tip ayarları) argüman nesnesini jsonb olarak TEK kez kodlar (shadow kontrolü)', async () => {
    vi.resetModules();
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = URL_;
    const db = await import('../db.js');
    try {
      const args = { p_booking_id: R.c1, p_mode: 'full', p_amount: 150.5 };
      const [r] = await (db.sql as any).unsafe(`select jsonb_typeof($1::jsonb) as t, $1::jsonb ->> 'p_booking_id' as b, ($1::jsonb ->> 'p_amount')::numeric as a`, [args], { simple: false });
      expect(r).toEqual({ t: 'object', b: R.c1, a: 150.5 });
      const [c] = await (db.sql as any).unsafe('SELECT public.app_rpc_check($1, $2::jsonb) AS r', ['heartbeat', {}], { simple: false });
      expect(c.r).toBe('crm_rpc_inactive');   // bağlamsız (kullanıcı yok) → D4
    } finally {
      await db.sql.end({ timeout: 5 });
      process.env.DATABASE_URL = saved;
      vi.resetModules();
    }
  });

  it('M1: tayfa full≠fiyat — enforce 403 (Türkçe mesaj), off bugünkü gibi geçer, kaptan geçer', async () => {
    await withFixture(async (tx) => {
      const args = { p_booking_id: R.c1, p_mode: 'full', p_amount: 150, p_method: 'cash' };
      const denied = await rpc(tx, U.XA, 'crew', 'record_collection', args, 'enforce');
      expect(constraintOf(denied)).toBe('crm_rpc_collection_price');
      const m = mapRpcError((denied as { error: unknown }).error);
      expect(m.status).toBe(403);
      expect(m.body.message).toMatch(/^Tayfa tam tahsilatta/);
      expect(m.body.message).not.toMatch(/150|100/);
      expect((await rpc(tx, U.XA, 'crew', 'record_collection', { ...args, p_amount: 100 }, 'enforce')).ok).toBe(true);
      expect((await rpc(tx, U.XA, 'crew', 'record_collection', args, 'off')).ok).toBe(true);       // bugünkü canlı yol
      expect((await rpc(tx, U.CA, 'captain', 'record_collection', args, 'enforce')).ok).toBe(true); // Q2 full
      expect(constraintOf(await rpc(tx, U.XA, 'crew', 'record_collection', { ...args, p_booking_id: R.cx, p_mode: 'deposit', p_amount: 10 }, 'enforce'))).toBe('crm_rpc_collection_cancelled');
    });
  });

  it('M1 shadow: kontrol loglanır, RPC yine çalışır, rol değişmez; değer loga girmez', async () => {
    resetRpcCheckState();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((x: string) => { lines.push(String(x)); });
    await withFixture(async (tx) => {
      const out = await rpc(tx, U.XA, 'crew', 'record_collection', { p_booking_id: R.c1, p_mode: 'full', p_amount: 150, p_method: 'cash' }, 'shadow');
      expect(out.ok).toBe(true);
      const [who] = await tx`select current_user as u`;
      expect(who.u).toBe('constantine_user');
    });
    spy.mockRestore();
    const l = lines.filter((x) => x.startsWith('[rls-shadow] ')).map((x) => JSON.parse(x.slice(13)));
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ method: 'RPC', table: 'rpc:record_collection', error: { code: '42501', kind: 'rpc_check', constraint: 'crm_rpc_collection_price' } });
    expect(lines.join('\n')).not.toMatch(/150|IT20/);
  });

  it('M2: acente talebi reviewed_by := ben; satış tek başına red; time_off approved_by := ben', async () => {
    await withFixture(async (tx) => {
      const rej = await asCrm(tx, U.PA, `update agency_requests set status = 'rejected', reviewed_by = $1, notes = 'x' where id = $2 returning reviewed_by`, [U.PB, R.req]);
      expect(rej).toEqual({ ok: true, value: [{ reviewed_by: U.PA }] });
      expect(constraintOf(await asCrm(tx, U.PA, `update agency_requests set sale_amount = 9 where id = $1 returning id`, [R.req]))).toBe('crm_guard_agency_requests_sale');
      expect(constraintOf(await asCrm(tx, U.PA, `update agency_requests set converted_booking_id = $1 where id = $2 returning id`, [R.b1, R.req]))).toBe('crm_guard_agency_requests_columns');
      const ins = await asCrm(tx, U.PA, `insert into time_off(user_id, start_date, end_date, status, approved_by) values ($1, current_date + 20, current_date + 21, 'approved', $2) returning approved_by`, [U.XA, U.PB]);
      expect(ins).toEqual({ ok: true, value: [{ approved_by: U.PA }] });
    });
  });

  it('M3: kendi pending → cancelled (yalnız bu); cancelled onaylanamaz (her modda)', async () => {
    await withFixture(async (tx) => {
      expect(await asCrm(tx, U.XA, `update time_off set status = 'cancelled' where id = $1 and status = 'pending' returning id`, [R.tPend])).toEqual({ ok: true, value: [{ id: R.tPend }] });
      expect(constraintOf(await asCrm(tx, U.XA, `update time_off set status = 'cancelled', end_date = end_date + 1 where id = $1 returning id`, [R.tPend]))).toBe('crm_guard_time_off_cancel');
      expect(await asCrm(tx, U.PA, `update time_off set status = 'cancelled' where id = $1 returning id`, [R.tPend])).toEqual({ ok: true, value: [] });
      await tx`update time_off set status = 'cancelled' where id = ${R.tPend}`;   // constantine_user: CHECK kabul eder
      const ap = await rpc(tx, U.PA, 'partner', 'approve_time_off', { p_id: R.tPend }, 'off');
      expect(ap.ok).toBe(false);
      expect((ap as { error: any }).error.code).toBe('22023');
      expect(mapRpcError((ap as { error: unknown }).error).status).toBe(400);
    });
  });

  it('M4/M5/M6: atama hedef profili, tayfa iptal→tamamlandı, çok ortaklı personel pasife', async () => {
    await withFixture(async (tx) => {
      expect(await asCrm(tx, U.PA, `update boat_assignments set role = 'captain' where user_id = $1 returning id`, [U.AC])).toEqual({ ok: true, value: [] });
      expect((await asCrm(tx, U.PA, `update boat_assignments set role = 'captain' where user_id = $1 returning id`, [U.XA])) .ok).toBe(true);
      expect(constraintOf(await asCrm(tx, U.XA, `update bookings set status = 'completed' where id = $1 returning id`, [R.cx]))).toBe('crm_guard_bookings_q2_status_from');
      expect(await asCrm(tx, U.XA, `update bookings set status = 'completed' where id = $1 returning id`, [R.c1])).toEqual({ ok: true, value: [{ id: R.c1 }] });
      expect(constraintOf(await asCrm(tx, U.PA, `update profiles set active = false where id = $1 returning id`, [U.XM]))).toBe('crm_guard_profiles_active');
      expect(await asCrm(tx, U.PA, `update profiles set active = false where id = $1 returning id`, [U.XA])).toEqual({ ok: true, value: [{ id: U.XA }] });
      // bugünkü canlı yol (constantine_user): hiçbiri etkilenmez
      await tx`select set_config('request.jwt.claim.sub', ${U.XA}, true)`;
      expect((await tx`update bookings set status = 'completed' where id = ${R.cx} returning id`).length).toBe(1);
    });
  });

  it('M7: daraltılmış bookings_cross_calendar (iki yolda da "Dolu", total_price yok), v_boat_busy metin saat', async () => {
    await withFixture(async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${U.CA}, true)`;
      const live = await tx`select * from bookings_cross_calendar where boat_id = ${BB}`;
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ id: R.b1, guest_name: 'Dolu', adult: null, status: 'confirmed', approval_status: 'approved', tentative: false });
      expect(Object.prototype.hasOwnProperty.call(live[0], 'total_price')).toBe(false);
      const crm = await asCrm(tx, U.CA, `select guest_name from bookings_cross_calendar where boat_id = $1`, [BB]);
      expect(crm).toEqual({ ok: true, value: [{ guest_name: 'Dolu' }] });
      const busy = await asCrm(tx, U.XA, `select source, starts_at, ends_at, tentative from v_boat_busy where boat_id = $1 order by starts_at`, [BB]);
      expect(busy.ok).toBe(true);
      const rows = (busy as { value: any[] }).value;
      expect(rows.map((r) => r.source)).toEqual(['booking', 'agency_request']);
      expect(typeof rows[0].starts_at).toBe('string');
      expect(rows[0].starts_at).toMatch(/T14:00:00$/);
      expect(rows[0].ends_at).toMatch(/T17:00:00$/);
      expect(Object.keys(rows[0])).not.toContain('guest_name');
      expect(constraintOf(await asCrm(tx, U.PX, `select count(*)::int as n from v_boat_busy`))).toBeNull(); // pasif: hata değil 0 satır
      expect((await asCrm(tx, U.PX, `select count(*)::int as n from v_boat_busy`) as { value: any[] }).value[0].n).toBe(0);
    });
  });

  it('M7: check_booking_conflicts API biçimiyle (metin tarih/saat, ondalık süre) tek jsonb dizi döner', async () => {
    await withFixture(async (tx) => {
      const [{ d }] = await tx`select (current_date + 3)::text as d`;
      const foreign = await rpc(tx, U.CA, 'captain', 'check_booking_conflicts', { p_boat_id: BB, p_date: d, p_start: '15:00', p_duration: 1.5, p_guest_name: 'IT20 Yabanci' }, 'off');
      expect(foreign.ok).toBe(true);
      const arr = (foreign as { value: any[] }).value;
      expect(Array.isArray(arr)).toBe(true);
      expect(arr.map((e) => `${e.kind}/${e.source}/${e.guest_name}`)).toEqual(['overlap/booking/null', 'overlap/agency_request/null']);
      const own = await rpc(tx, U.CA, 'captain', 'check_booking_conflicts', { p_boat_id: BA, p_date: d, p_start: '10:30', p_duration: 1, p_guest_name: ' it20 misafir ' }, 'off');
      expect((own as { value: any[] }).value.map((e) => `${e.kind}/${e.guest_name}`).sort()).toEqual(['duplicate/IT20 Misafir', 'overlap/IT20 Misafir']);
      const inactive = await rpc(tx, U.PX, 'crew', 'check_booking_conflicts', { p_boat_id: BA, p_date: d }, 'off');
      expect(mapRpcError((inactive as { error: unknown }).error)).toMatchObject({ status: 403, body: { constraint: 'crm_rpc_inactive' } });
    });
  });

  it('D5 dar silme RPC\'leri: partner kendi teknesinde (busy slot yalnız manual); REST DELETE crm_rest\'te 0 satır', async () => {
    await withFixture(async (tx) => {
      expect((await rpc(tx, U.PA, 'partner', 'delete_busy_slot', { p_id: R.slotM }, 'off')).ok).toBe(true);
      const g1 = await rpc(tx, U.PA, 'partner', 'delete_busy_slot', { p_id: R.slotG }, 'off');
      expect(mapRpcError((g1 as { error: unknown }).error)).toMatchObject({ status: 403, body: { code: 'forbidden', constraint: 'crm_rpc_delete_busy_slot' } });
      expect(await rpc(tx, U.PA, 'partner', 'delete_boat_photo', { p_id: R.photo }, 'off')).toEqual({ ok: true, value: 'https://x/it20.jpg' });
      expect(constraintOf(await rpc(tx, U.PB, 'partner', 'delete_pricing_row', { p_id: R.price }, 'off'))).toBe('crm_rpc_delete_pricing_row');
      expect(constraintOf(await rpc(tx, U.CA, 'captain', 'delete_pricing_row', { p_id: R.price }, 'off'))).toBe('crm_rpc_delete_pricing_row');
      expect(await asCrm(tx, U.PA, `delete from boat_busy_slots where id = $1 returning id`, [R.slotM])).toEqual({ ok: true, value: [] });
      // bugünkü canlı yol: constantine_user REST DELETE etkilenmez
      expect((await tx`delete from boat_busy_slots where id = ${R.slotM} returning id`).length).toBe(1);
    });
  });

  it('§7 diğer: enforce\'ta pasif heartbeat 403, off\'ta geçer; partner B A tayfasının iznini onaylayamaz', async () => {
    await withFixture(async (tx) => {
      expect(constraintOf(await rpc(tx, U.PX, 'crew', 'heartbeat', { p_seconds_delta: 30 }, 'enforce'))).toBe('crm_rpc_inactive');
      expect((await rpc(tx, U.PX, 'crew', 'heartbeat', { p_seconds_delta: 30 }, 'off')).ok).toBe(true);
      expect(constraintOf(await rpc(tx, U.PB, 'partner', 'approve_time_off', { p_id: R.tPend }, 'enforce'))).toBe('crm_rpc_time_off_scope');
      expect((await rpc(tx, U.PB, 'partner', 'approve_time_off', { p_id: R.tPend }, 'off')).ok).toBe(true);  // bugünkü
      expect((await rpc(tx, U.PA, 'partner', 'approve_time_off', { p_id: R.tPend }, 'enforce')).ok).toBe(true);
      expect(constraintOf(await rpc(tx, U.PA, 'partner', 'approve_agency_request', { p_request_id: R.req, p_total_price: 100, p_channel_id: null, p_user_id: U.PB }, 'enforce'))).toBe('crm_rpc_agency_actor');
    });
  });
});
