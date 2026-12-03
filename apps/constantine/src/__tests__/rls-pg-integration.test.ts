/**
 * Gerçek PostgreSQL ile RLS entegrasyon testi (0019 + 0020 + SPEC-P7 §11). VARSAYILAN: ATLANIR.
 *
 * Kullanım (ATILABİLİR küme; canlı DB asla):
 *   src/__tests__/rls-testdb-setup.sh            # initdb 127.0.0.1:55440 (/root/p7-work/pg), canlıdan YALNIZ
 *                                          # şema (pg_dump --schema-only), roller, sentetik fikstürler
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run rls-pg-integration
 *   src/__tests__/rls-testdb-setup.sh stop       # küme durur, dizin kalır (reset: DB'yi sıfırdan kurar)
 * Bağlantı rolü constantine_user (crm_rest'e SET hakkı olan, BYPASSRLS sahip) olmalı.
 * Canlı DB gibi görünen URL (localhost/127.0.0.1:5432/constantine) ve canlı küme kimliği reddedilir.
 *
 * Her test kendi fixture'ını tek transaction içinde kurar ve ROLLBACK eder: kopyada iz kalmaz.
 * İstisna: §11 uçtan uca handleRest testleri gerçek API yolunu (global sql, kendi transaction'ı)
 * kullanır; yalnız reddedilen ya da 0 satıra dokunan istekler ve GET atılır, veri değişmez.
 * SPEC-P7 §11 blokları setup betiğinin kalıcı fikstürlerini (fx-*@example.invalid) kullanır.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  runInRlsSavepoint, shadowRead, getRlsConfig, sanitizeError, guardsReady, resetGuardCache,
  REQUIRED_GUARD_VERSION, applyRpcChecks, resetRpcCheckState, type RpcCheckMode,
  probeHiddenRow, mapRestError, ROW_FORBIDDEN_MSG,
} from '../rls.js';
import { applyRequestContext, type ContextTx } from '../db.js';
import { mapRpcError } from '../rpc-allowlist.js';
import { parseQuery } from '../pgrst-parser.js';
import { GATE_TABLE, GATE_TRANSITION, GATE_VIEWS, GATE_ROLES, type GateRole } from '../rls-gate.js';

const URL_ = process.env.RLS_TEST_DATABASE_URL ?? '';
function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const enabled = !!URL_ && !looksLive(URL_);

// 0023 (SPEC-P7 v4): activity_events partner U kalıcı → kapı ⊆ policy kuralı 0023'ü ister. Küme canlı
// şemadan (0023 öncesi) kurulmuş olabilir: dosya başında idempotent uygulanır (yalnız atılabilir kümede).
beforeAll(async () => {
  if (!enabled) return;
  const s = postgres(URL_, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const [r] = await s`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
    if (r!.sid === '7642740904576617368' || r!.db === 'constantine') throw new Error('canlı küme: 0023 uygulanmadı');
  } finally {
    await s.end({ timeout: 5 });
  }
  const mig = path.resolve(__dirname, '../../../../migrations/constantine/0023_activity_events_sales_update.sql');
  const p = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', URL_, '-f', mig], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  if (p.status !== 0) throw new Error(`0023: ${p.stderr}`);
});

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

  it('P7-SEC-1 dayanağı: postgres.js dize olmayan booking_id\'yi (["<uuid>"], [["<uuid>"]]) işleyicinin WHERE\'inde düz uuid yapar', async () => {
    // google-calendar.ts push işleyicisi: WHERE b.id = ${body.booking_id} (tipsiz). Kapı bu yüzden
    // dize olmayan booking_id'yi "işleyici hata verir" diye atlayamaz (fn-authz: crm_gate_fn_push_bad_id).
    await withFixture(async (tx) => {
      expect((await tx`select id::text as id from bookings where id = ${[BK] as any}`).map((r: any) => r.id)).toEqual([BK]);
      expect((await tx`select id::text as id from bookings where id = ${[[BK]] as any}`).map((r: any) => r.id)).toEqual([BK]);
    });
  });

  it('guard sürümü okunur', async () => {
    resetGuardCache();
    const ok = await guardsReady(async () => Number((await sql`select public.app_guard_version() as v`)[0]!.v));
    expect(ok).toBe(true);
    expect(REQUIRED_GUARD_VERSION).toBe(2);
    expect(Number((await sql`select public.app_guard_version() as v`)[0]!.v)).toBe(3); // 0023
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

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7 §11 entegrasyon: kalıcı sentetik fikstürler (src/__tests__/rls-testdb-setup.sh).
// Kişiler fx-<etiket>@example.invalid; tekneler FX-CONSTANTINE (settlement.ts sabiti), FX-ALPHA, FX-BETA.
//   partner: CONSTANTINE + ALPHA partner · accountant/captain/crew: ALPHA · mixed: profil captain, BETA partner
//   inactive: profil crew pasif, ALPHA crew · member: profil member, ALPHA crew · sa: atamasız super_admin
// ─────────────────────────────────────────────────────────────────────────────
type FxTag = 'sa' | 'partner' | 'accountant' | 'captain' | 'crew' | 'mixed' | 'inactive' | 'member';
interface Fx {
  u: Record<FxTag, string>;
  boat: { constantine: string; alpha: string; beta: string };
  bk: { constantine: string; alpha: string; beta: string; alphaCancelled: string };
}
const SETTLEMENT_CONSTANTINE = '222a10f8-6d66-41ec-9162-198d26d84cde';

describe.skipIf(!enabled)('SPEC-P7 §11 gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let F: Fx;
  beforeAll(async () => {
    sql = postgres(URL_, { max: 1, prepare: false, onnotice: () => {} });
    const [r] = await sql`select (select system_identifier::text from pg_control_system()) as sid, current_database() as db`;
    if (r!.sid === '7642740904576617368' && r!.db === 'constantine') {
      await sql.end();
      throw new Error('RLS_TEST_DATABASE_URL canlı constantine DB\'sine işaret ediyor; testler çalıştırılmadı');
    }
    const users = await sql`select substring(email from '^fx-([a-z]+)@example[.]invalid$') as tag, id::text as id
                              from auth.users where email like 'fx-%@example.invalid'`;
    const boats = await sql`select name, id::text as id from boats where name like 'FX-%'`;
    const bks = await sql`select b.id::text as id, bo.name, b.status::text as status from bookings b join boats bo on bo.id = b.boat_id where bo.name like 'FX-%'`;
    if (users.length !== 8 || boats.length !== 3) {
      throw new Error('§11 fikstürleri yok: src/__tests__/rls-testdb-setup.sh (gerekirse reset) çalıştırın');
    }
    const u = Object.fromEntries(users.map((x: any) => [x.tag, x.id])) as Fx['u'];
    const boat = Object.fromEntries(boats.map((x: any) => [x.name.slice(3).toLowerCase(), x.id])) as Fx['boat'];
    const bk = (name: string, status = 'confirmed') => bks.find((x: any) => x.name === name && x.status === status)!.id as string;
    F = { u, boat, bk: { constantine: bk('FX-CONSTANTINE'), alpha: bk('FX-ALPHA'), beta: bk('FX-BETA'), alphaCancelled: bk('FX-ALPHA', 'cancelled') } };
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); });

  /** fn'i tek transaction'da çalıştırır ve geri alır. */
  async function inTx(fn: (tx: any) => Promise<void>): Promise<void> {
    try {
      await sql.begin(async (tx: any) => { await fn(tx); throw ROLLBACK; });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
  }
  type Out = { ok: true; value: any } | { ok: false; error: any };
  async function asCrm(tx: any, uid: string, text: string, params: unknown[] = []): Promise<Out> {
    const r = await runInRlsSavepoint(tx, 3000, async (sp) => {
      await sp`select set_config('request.jwt.claim.sub', ${uid}, true)`;
      return Array.from(await sp.unsafe(text, params));
    });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
  }
  const pq = (table: string, q: string) => parseQuery(new URL(`http://x/rest/v1/${table}?${q}`));

  it('fikstür: CONSTANTINE teknesi settlement.ts sabitiyle aynı; 0019/0020/0023 şemada', async () => {
    expect(F.boat.constantine).toBe(SETTLEMENT_CONSTANTINE);
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../settlement.ts', import.meta.url), 'utf8');
    expect(src).toContain(`CONSTANTINE_BOAT_ID = '${SETTLEMENT_CONSTANTINE}'`);
    const [v] = await sql`select public.app_guard_version() as g,
      (select count(*)::int from pg_proc where proname = 'app_rpc_check') as rpc,
      (select count(*)::int from pg_policies where 'crm_rest' = any(roles)) as pol`;
    expect(v).toMatchObject({ g: 3, rpc: 1 }); // 0023 (dosya başında uygulanır)
    expect(v!.pol).toBeGreaterThan(150);
  });

  // ── §5.3 savepoint: RESET ROLE + ROLLBACK TO ────────────────────────────────
  it('§5.3 probeHiddenRow: savepoint içinde RESET ROLE + ROLLBACK TO → rol yeniden crm_rest; havuz bağlantısı constantine_user', async () => {
    await inTx(async (tx) => {
      await applyRequestContext(tx as ContextTx, { userId: F.u.captain, role: 'captain' }, { dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
      const [before] = await tx`select current_user as u, current_setting('statement_timeout') as t, current_setting('cy.rls', true) as g`;
      expect(before).toMatchObject({ u: 'crm_rest', g: 'enforce' });
      // RLS yabancı satırı gizliyor ama satır var
      expect((await tx`select count(*)::int as n from bookings where id = ${F.bk.beta}`)[0].n).toBe(0);
      const cfg = { shadowTimeoutMs: 2000 };
      expect(await probeHiddenRow(tx, cfg, 'bookings', pq('bookings', `id=eq.${F.bk.beta}`))).toBe(true);
      const [after] = await tx`select current_user as u, current_setting('statement_timeout') as t, current_setting('cy.rls', true) as g`;
      expect(after).toEqual(before);
      expect(await probeHiddenRow(tx, cfg, 'bookings', pq('bookings', `id=eq.${randomUUID()}`))).toBe(false);
      expect(await probeHiddenRow(tx, cfg, 'bookings', pq('bookings', `id=in.(${randomUUID()},${F.bk.beta})`))).toBe(true);
      // yoklama içi hata (uuid değil) → false; savepoint geri alındı, dış tx sağlam ve hâlâ crm_rest
      expect(await probeHiddenRow(tx, cfg, 'bookings', pq('bookings', 'id=eq.not-a-uuid'))).toBe(false);
      const [still] = await tx`select current_user as u, (select count(*)::int from bookings where id = ${F.bk.alpha}) as n`;
      expect(still).toEqual({ u: 'crm_rest', n: 1 });
    });
    // DB'de SA: skipRoleIfDbAdmin rolü değiştirmez → yoklama RESET ROLE yapmaz, false döner
    await inTx(async (tx) => {
      await applyRequestContext(tx as ContextTx, { userId: F.u.sa, role: 'super_admin' }, { dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
      expect((await tx`select current_user as u`)[0].u).toBe('constantine_user');
      expect(await probeHiddenRow(tx, { shadowTimeoutMs: 2000 }, 'bookings', pq('bookings', `id=eq.${F.bk.beta}`))).toBe(false);
    });
    // transaction bitti: havuzdaki (tek) bağlantı yeniden constantine_user, GUC sızmadı
    const [pool] = await sql`select current_user as u, coalesce(current_setting('cy.rls', true), '') as g`;
    expect(pool).toEqual({ u: 'constantine_user', g: '' });
  });

  // ── §5.2 postgres.js hata alanları ─────────────────────────────────────────
  it('§5.2 postgres.js: guard hatasında code/constraint_name/column_name dolu, routine exec_stmt_raise; RLS hatasında routine farklı', async () => {
    await inTx(async (tx) => {
      const g = await asCrm(tx, F.u.crew, 'update bookings set total_price = 999 where id = $1 returning id', [F.bk.alpha]);
      expect(g.ok).toBe(false);
      const ge = (g as { error: any }).error;
      expect(ge).toMatchObject({ code: '42501', constraint_name: 'crm_guard_bookings_q2_columns', column_name: 'total_price', routine: 'exec_stmt_raise' });
      expect(mapRestError(ge, { mode: 'enforce' })).toEqual({
        status: 403, body: { code: 'forbidden', message: ge.message, constraint: 'crm_guard_bookings_q2_columns', column: 'total_price' },
      });
      expect(ge.message).not.toMatch(/999/);
      expect(mapRestError(ge, { mode: 'shadow' })).toEqual({ status: 400, body: { message: ge.message, code: 'rest_error' } });

      // RLS (WITH CHECK): kaptan yabancı tekneye rezervasyon açamaz
      const r = await asCrm(tx, F.u.captain, `insert into bookings(boat_id, date, guest_name) values ($1, current_date + 40, 'FX RLS') returning id`, [F.boat.beta]);
      expect(r.ok).toBe(false);
      const re = (r as { error: any }).error;
      expect(re.code).toBe('42501');
      expect(re.routine).not.toBe('exec_stmt_raise');
      expect(re.constraint_name).toBeUndefined();
      expect(sanitizeError(re).kind).toBe('rls_policy');
      expect(mapRestError(re, { mode: 'enforce' })).toEqual({ status: 403, body: { code: 'forbidden', message: ROW_FORBIDDEN_MSG } });

      // grant yok (yalnız SA tablosu) → çekirdek mesajı maskelenir
      const p = await asCrm(tx, F.u.partner, 'select 1 from deleted_records limit 1');
      const pe = (p as { error: any }).error;
      expect(pe.code).toBe('42501');
      expect(pe.routine).not.toBe('exec_stmt_raise');
      expect(mapRestError(pe, { mode: 'enforce' })).toEqual({ status: 403, body: { code: 'forbidden', message: 'Yetki yok.' } });
    });
  });

  // ── §2.2 değişmez kural 2: kapı ⊆ crm_rest policy ───────────────────────────
  it('§2.2 kapı tablosu katalogla aynı; izinli her (rol, işlem) için o cmd\'de o rol dalını içeren crm_rest policy\'si var', async () => {
    const rels = await sql`select relname, relkind::text as k, has_table_privilege('crm_rest', oid, 'SELECT') as sel
                             from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p','v','m')`;
    const kind = new Map(rels.map((r: any) => [r.relname as string, r.k as string]));
    const sel = new Map(rels.map((r: any) => [r.relname as string, r.sel as boolean]));
    // kapsam: katalogdaki her tablo/view kapı tablosunda ve tersi (59 + 14; 0023 activity_event_transfers dahil)
    expect([...kind.keys()].sort()).toEqual(Object.keys(GATE_TABLE).sort());
    expect([...kind.entries()].filter(([, k]) => k === 'v').map(([n]) => n).sort()).toEqual([...GATE_VIEWS].sort());
    // yalnız-SA sınıfı: crm_rest'in grant'i bile yok (enforce'ta zaten 42501)
    for (const [t, row] of Object.entries(GATE_TABLE)) {
      if (row.cls === 'SA') expect([t, sel.get(t)]).toEqual([t, false]);
    }

    const pols = await sql`select tablename, cmd, qual, with_check, permissive from pg_policies
                             where schemaname = 'public' and 'crm_rest' = any(roles)`;
    expect(pols.every((p: any) => p.permissive === 'PERMISSIVE')).toBe(true);
    const rep: Record<GateRole, string> = { partner: F.u.partner, accountant: F.u.accountant, captain: F.u.captain, crew: F.u.crew };
    const leafCache = new Map<string, boolean>();

    const cmdOf = { R: 'SELECT', I: 'INSERT', U: 'UPDATE', D: 'DELETE' } as const;
    const missing: string[] = [];
    await inTx(async (tx) => {
      /** Rol temsilcisi olarak tek ifadeyi crm_rest altında değerlendirir (savepoint; hata dış tx'i bozmaz). */
      const evalAs = async (uid: string, expr: string): Promise<Out> => asCrm(tx, uid, `select (${expr}) as v`);
      const truthy = (v: unknown) => v === true || (Array.isArray(v) ? v.length > 0 : (v !== null && v !== undefined && v !== false));
      /** Yaprak: satır sütunu içermiyorsa doğrudan değerlendirilir; içeriyorsa içindeki `( SELECT app_*(…) AS app_*)` alt sorguları. */
      const leafAdmits = async (role: GateRole, leaf: string): Promise<boolean> => {
        const key = `${role}\u0000${leaf}`;
        const hit = leafCache.get(key);
        if (hit !== undefined) return hit;
        let res: boolean;
        const direct = await evalAs(rep[role], leaf);
        if (direct.ok) {
          res = direct.value[0]?.v === true;
        } else {
          const subs = extractAppSubqueries(leaf);
          res = true;
          for (const s of subs) {
            const o = await evalAs(rep[role], s);
            if (!o.ok) throw new Error(`policy yaprağı değerlendirilemedi: ${s}`);
            if (!truthy(o.value[0]?.v)) { res = false; break; }
          }
        }
        leafCache.set(key, res);
        return res;
      };
      const admits = async (role: GateRole, expr: string): Promise<boolean> => {
        const { op, parts } = splitBool(expr);
        if (op === 'OR') { for (const p of parts) if (await admits(role, p)) return true; return false; }
        if (op === 'AND') { for (const p of parts) if (!(await admits(role, p))) return false; return true; }
        return leafAdmits(role, parts[0]!);
      };
      const policyAdmits = async (table: string, cmd: string, role: GateRole): Promise<boolean> => {
        for (const p of pols.filter((x: any) => x.tablename === table && (x.cmd === cmd || x.cmd === 'ALL'))) {
          const exprs: string[] = cmd === 'INSERT' ? [p.with_check] : cmd === 'UPDATE' ? [p.qual, p.with_check ?? p.qual] : [p.qual];
          let ok = true;
          for (const e of exprs) { if (e == null || !(await admits(role, e))) { ok = false; break; } }
          if (ok) return true;
        }
        return false;
      };

      for (const [table, row] of Object.entries(GATE_TABLE)) {
        if (row.cls === 'SA') continue;
        for (const role of GATE_ROLES) {
          for (const letter of (row.cells[role] ?? '') as string) {
            if (GATE_TRANSITION[table]?.[role] === letter) continue; // geçiş hücreleri hariç
            if (kind.get(table) === 'v') {
              // view: policy yok; non-SA R için crm_rest'in SELECT grant'i (view'larda SA IUD hariç)
              if (letter !== 'R' || !sel.get(table)) missing.push(`${table}.${role}.${letter} (view grant)`);
              continue;
            }
            const cmd = cmdOf[letter as keyof typeof cmdOf];
            if (!(await policyAdmits(table, cmd, role))) missing.push(`${table}.${role}.${letter}`);
          }
        }
      }
    });
    expect(missing).toEqual([]);
  }, 60_000);

  it('§2.2 geçiş hücrelerinde crm_rest policy\'si GERÇEKTEN yok (bu yüzden karar shadow\'a zorlanıyor)', async () => {
    for (const [table, cells] of Object.entries(GATE_TRANSITION)) {
      for (const letter of Object.values(cells)) {
        const cmd = letter === 'D' ? 'DELETE' : 'UPDATE';
        const rows = await sql`select qual from pg_policies where tablename = ${table} and cmd in (${cmd}, 'ALL') and 'crm_rest' = any(roles)`;
        // ya policy yok ya da yalnız app_is_admin() dalı var
        for (const r of rows) expect(String(r.qual)).toMatch(/^\( SELECT app_is_admin\(\) AS app_is_admin\)$/);
      }
    }
  });

  // ── §9 #12 kendi kendine atama ─────────────────────────────────────────────
  it('§9 #12: partner crm_rest altında kendini boat_assignments\'a ekleyemez ve role=partner satırı ekleyemez', async () => {
    await inTx(async (tx) => {
      const ins = (uid: string, boat: string, role: string) => asCrm(tx, F.u.partner,
        'insert into boat_assignments(user_id, boat_id, role) values ($1, $2, $3::boat_role) returning id', [uid, boat, role]);
      const deniedRls = (o: Out) => !o.ok && o.error.code === '42501' && sanitizeError(o.error).kind === 'rls_policy';
      // kendini yabancı tekneye partner / kendi teknesine partner (zaten) / kendi teknesine captain
      expect(deniedRls(await ins(F.u.partner, F.boat.beta, 'partner'))).toBe(true);
      expect(deniedRls(await ins(F.u.partner, F.boat.beta, 'captain'))).toBe(true);
      expect(deniedRls(await ins(F.u.partner, F.boat.alpha, 'crew'))).toBe(true);
      // başkasını kendi teknesine partner yapamaz (kapsam devri)
      expect(deniedRls(await ins(F.u.captain, F.boat.alpha, 'partner'))).toBe(true);
      expect(deniedRls(await ins(F.u.captain, F.boat.constantine, 'accountant'))).toBe(true);
      // yabancı teknedeki personeli kendi teknesine çekemez (app_assignable_user)
      expect(deniedRls(await ins(F.u.mixed, F.boat.alpha, 'captain'))).toBe(true);
      // var olan atamasını partner'a yükseltemez
      const up = await asCrm(tx, F.u.partner, `update boat_assignments set role = 'partner' where user_id = $1 and boat_id = $2 returning id`, [F.u.captain, F.boat.alpha]);
      expect(up.ok).toBe(false);
      expect(sanitizeError((up as { error: unknown }).error)).toMatchObject({ code: '42501' });
      // pozitif kontrol: atamasız aktif personeli kendi teknesine captain olarak ekler
      const fresh = randomUUID();
      await tx`insert into auth.users(id, email) values (${fresh}, 'fx-tmp@example.invalid')`;
      await tx`update profiles set role = 'crew', active = true where id = ${fresh}`;
      const ok = await ins(fresh, F.boat.alpha, 'captain');
      expect(ok.ok).toBe(true);
      expect(deniedRls(await ins(fresh, F.boat.beta, 'crew'))).toBe(true);
      // bugünkü canlı yol (constantine_user) bu kısıtı uygulamaz: W3'te boat_assignments enforce listesine girmeli
      const live = await tx`insert into boat_assignments(user_id, boat_id, role) values (${F.u.partner}, ${F.boat.beta}, 'partner') returning id`;
      expect(live).toHaveLength(1);
    });
  });

  // ── uçtan uca: handleRest gerçek DB'ye bağlı ────────────────────────────────
  async function withApi(env: Record<string, string>, fn: (api: {
    req: (method: string, path: string, who: { uid: string; role: string } | null, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
    mod: { identity: typeof import('../rls-identity.js'); fnAuthz: typeof import('../fn-authz.js') };
  }) => Promise<void>): Promise<void> {
    const KEYS = ['DATABASE_URL', 'RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS'];
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { DATABASE_URL: URL_, ...env });
    vi.resetModules();
    const { Hono } = await import('hono');
    const rest = await import('../rest.js');
    const db = await import('../db.js');
    const identity = await import('../rls-identity.js');
    const fnAuthz = await import('../fn-authz.js');
    let who: { uid: string; role: string } | null = null;
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (who) c.set('auth', { userId: who.uid, role: who.role, email: 'x', raw: '{}' });
      await next();
    });
    app.all('/rest/v1/:table', (c) => rest.handleRest(c, c.req.method, c.req.param('table')));
    try {
      await fn({
        req: async (method, path, w, body, headers = {}) => {
          who = w;
          const init: RequestInit = { method, headers: { 'content-type': 'application/json', ...headers } };
          if (body !== undefined) init.body = JSON.stringify(body);
          return app.request(path, init);
        },
        mod: { identity, fnAuthz },
      });
    } finally {
      await db.sql.end({ timeout: 5 });
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.resetModules();
    }
  }

  it('P7-SEC-4 uçtan uca: profiles 0 satır PATCH ve forbidden_row 403 kimlik önbelleğini temizlemez', async () => {
    const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'profiles,boat_assignments' }, async ({ req, mod }) => {
        const cap = { uid: F.u.captain, role: 'captain' };
        expect((await req('GET', '/rest/v1/bookings?select=id&limit=1', cap)).status).toBe(200);
        expect((await req('GET', '/rest/v1/bookings?select=id&limit=1', { uid: F.u.partner, role: 'partner' })).status).toBe(200);
        expect(mod.identity.getIdentityStats().cached).toBe(2);
        const r0 = await req('PATCH', `/rest/v1/profiles?id=eq.${randomUUID()}`, cap, { full_name: 'fx-it' });
        expect(r0.status).toBe(204);
        expect(mod.identity.getIdentityStats().cached).toBe(2);
        const r1 = await req('PATCH', `/rest/v1/profiles?id=eq.${F.u.partner}`, cap, { full_name: 'fx-it' });
        expect(r1.status).toBe(403);
        expect(((await r1.json()) as any).code).toBe('forbidden_row');
        expect(mod.identity.getIdentityStats().cached).toBe(2);
      });
    } finally {
      spyLog.mockRestore();
      spyErr.mockRestore();
    }
    const [p] = await sql`select full_name from profiles where id = ${F.u.partner}`;
    expect(p!.full_name).not.toBe('fx-it');
  });

  it('§5.3 uçtan uca forbidden_row: kaptan yabancı tekne id\'siyle PATCH → 403; olmayan id → 204; id dışı filtre → 204', async () => {
    const logs: string[] = [];
    const spyLog = vi.spyOn(console, 'log').mockImplementation((x: unknown) => { logs.push(String(x)); });
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spyWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [before] = await sql`select notes, (select count(*)::int from activity_events) as ae from bookings where id = ${F.bk.beta}`;
    try {
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings,boat_assignments' }, async ({ req }) => {
        const cap = { uid: F.u.captain, role: 'captain' };
        const r1 = await req('PATCH', `/rest/v1/bookings?id=eq.${F.bk.beta}`, cap, { notes: 'fx-it' });
        expect(r1.status).toBe(403);
        expect(await r1.json()).toEqual({ code: 'forbidden_row', message: ROW_FORBIDDEN_MSG });
        const r1b = await req('PATCH', `/rest/v1/bookings?id=in.(${F.bk.beta})`, cap, { notes: 'fx-it' }, { Prefer: 'return=representation' });
        expect(r1b.status).toBe(403);
        const r2 = await req('PATCH', `/rest/v1/bookings?id=eq.${randomUUID()}`, cap, { notes: 'fx-it' });
        expect(r2.status).toBe(204);
        // id dışı filtre: yoklama yok (kehanet olmaz), bugünkü 204
        const r3 = await req('PATCH', `/rest/v1/bookings?id=eq.${F.bk.beta}&guest_name=eq.x`, cap, { notes: 'fx-it' });
        expect(r3.status).toBe(204);
        // pozitif kontrol (yazmasız): kendi teknesi görünür, yabancı görünmez
        const g = await req('GET', `/rest/v1/bookings?select=id&id=in.(${F.bk.alpha},${F.bk.beta})`, cap);
        expect(g.status).toBe(200);
        expect(await g.json()).toEqual([{ id: F.bk.alpha }]);
        // DB'de SA: crm_rest'e düşmez, yoklama yok; olmayan id → 204
        const sa = await req('PATCH', `/rest/v1/bookings?id=eq.${randomUUID()}`, { uid: F.u.sa, role: 'super_admin' }, { notes: 'fx-it' });
        expect(sa.status).toBe(204);
        // kapı: kaptan bookings D yok → 403 (forbidden_row değil)
        const d = await req('DELETE', `/rest/v1/bookings?id=eq.${F.bk.beta}`, cap);
        expect(d.status).toBe(403);
        expect(((await d.json()) as any).code).toBe('forbidden');
      });
    } finally {
      spyLog.mockRestore(); spyErr.mockRestore(); spyWarn.mockRestore();
    }
    const [after] = await sql`select notes, (select count(*)::int from activity_events) as ae from bookings where id = ${F.bk.beta}`;
    expect(after).toEqual(before);
    const fr = logs.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13))).filter((o) => o.error?.kind === 'forbidden_row');
    expect(fr.length).toBeGreaterThanOrEqual(1);
    expect(fr[0]).toMatchObject({ user: F.u.captain, role: 'captain', method: 'PATCH', table: 'bookings', would_status: 403, error: { code: '42501', kind: 'forbidden_row', constraint: 'crm_gate_forbidden_row' } });
    expect(logs.join('\n')).not.toContain(F.bk.beta);
    expect(logs.join('\n')).not.toMatch(/FX Misafir|fx-it/);
  });

  it('shadow uçtan uca (yazmasız): kaptan GET bugünkü gibi her satırı alır, fark içeriksiz loglanır; kapı reddi yalnız log', async () => {
    const logs: string[] = [];
    const spyLog = vi.spyOn(console, 'log').mockImplementation((x: unknown) => { logs.push(String(x)); });
    const spyWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withApi({ RLS_MODE: 'shadow' }, async ({ req }) => {
        const cap = { uid: F.u.captain, role: 'captain' };
        const g = await req('GET', `/rest/v1/bookings?select=id&id=in.(${F.bk.alpha},${F.bk.beta})&order=id`, cap);
        expect(g.status).toBe(200);
        expect(((await g.json()) as any[]).map((r: any) => r.id).sort()).toEqual([F.bk.alpha, F.bk.beta].sort());
        // [P] satış tablosu kaptana kapalı: shadow'da yanıt değişmez (200), satır loglanır
        const l = await req('GET', '/rest/v1/leads?select=id&limit=1', cap);
        expect(l.status).toBe(200);
      });
    } finally {
      spyLog.mockRestore(); spyWarn.mockRestore();
    }
    const lines = logs.filter((x) => x.startsWith('[rls-shadow] ')).map((x) => JSON.parse(x.slice(13)));
    expect(lines.find((o) => o.table === 'bookings' && o.method === 'GET')).toMatchObject({ real_rows: 2, rls_rows: 1, missing_ids: 1, error: null });
    expect(lines.find((o) => o.table === 'leads')).toMatchObject({ role: 'captain', would_status: 403, error: { kind: 'gate', constraint: 'crm_gate_select' } });
    expect(logs.join('\n')).not.toMatch(/FX Misafir/);
  });

  it('§9 #12 uçtan uca (W3: boat_assignments enforce): partner REST POST ile kendini/partner atayamaz → 403; id\'li DELETE forbidden_row', async () => {
    const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const spyErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spyWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [before] = await sql`select count(*)::int as n from boat_assignments`;
    try {
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments' }, async ({ req }) => {
        const p = { uid: F.u.partner, role: 'partner' };
        for (const body of [
          { user_id: F.u.partner, boat_id: F.boat.beta, role: 'partner' },
          { user_id: F.u.captain, boat_id: F.boat.alpha, role: 'partner' },
        ]) {
          const r = await req('POST', '/rest/v1/boat_assignments', p, body);
          expect(r.status).toBe(403);
          expect(await r.json()).toEqual({ code: 'forbidden', message: ROW_FORBIDDEN_MSG });
        }
        // id'li DELETE: yabancı teknedeki partner ataması (görünmez) ve kendi partner ataması → forbidden_row
        const [foreign] = await sql`select id::text as id from boat_assignments where user_id = ${F.u.mixed} and boat_id = ${F.boat.beta}`;
        const [own] = await sql`select id::text as id from boat_assignments where user_id = ${F.u.partner} and boat_id = ${F.boat.alpha}`;
        for (const aid of [foreign!.id, own!.id]) {
          const d = await req('DELETE', `/rest/v1/boat_assignments?id=eq.${aid}`, p);
          expect(d.status).toBe(403);
          expect(await d.json()).toEqual({ code: 'forbidden_row', message: ROW_FORBIDDEN_MSG });
        }
        expect((await req('DELETE', `/rest/v1/boat_assignments?id=eq.${randomUUID()}`, p)).status).toBe(204);
      });
    } finally {
      spyLog.mockRestore(); spyErr.mockRestore(); spyWarn.mockRestore();
    }
    const [after] = await sql`select count(*)::int as n from boat_assignments`;
    expect(after!.n).toBe(before!.n);
  });

  // ── §6.1 push tstar ↔ app_boat_ids() ───────────────────────────────────────
  it('§6.1 push kuralının tstar\'ı (gerçek kimlik sorgusuyla) app_boat_ids() ile aynı sonucu verir', async () => {
    const tags: FxTag[] = ['partner', 'accountant', 'captain', 'crew', 'mixed', 'inactive', 'member'];
    const bookings = await sql`select id::text as id, boat_id::text as boat_id, status::text as status, approval_status from bookings
                                 where id in ${sql([F.bk.constantine, F.bk.alpha, F.bk.beta, F.bk.alphaCancelled])}`;
    const db: Record<string, boolean> = {};
    await inTx(async (tx) => {
      for (const t of tags) {
        await tx`select set_config('request.jwt.claim.sub', ${F.u[t]}, true)`;
        for (const b of bookings) {
          const [r] = await tx`select ${b.boat_id}::uuid = any(public.app_boat_ids()) as t`;
          db[`${t}:${b.id}`] = r!.t === true;
        }
      }
    });
    const gate: Record<string, boolean> = {};
    await withApi({ RLS_FN_CHECKS: 'shadow' }, async ({ mod }) => {
      for (const t of tags) {
        const id = await mod.identity.getIdentity(F.u[t], { fresh: true });
        for (const b of bookings) {
          const d = mod.fnAuthz.decideFn('push', id, {
            action: 'upsert',
            booking: { boat_id: b.boat_id, status: b.status, approval_status: b.approval_status, requested_by: null, via_agency: false },
          });
          gate[`${t}:${b.id}`] = d.allow;
        }
      }
    });
    expect(gate).toEqual(db);
    // anlamlı karışım: hem true hem false var; mixed BETA'da (atamasıyla) true, pasif/member hep false
    expect(Object.values(db)).toContain(true);
    expect(Object.values(db)).toContain(false);
    expect(db[`mixed:${F.bk.beta}`]).toBe(true);
    expect(db[`partner:${F.bk.constantine}`]).toBe(true);
    expect(tags.filter((t) => t === 'inactive' || t === 'member').every((t) => bookings.every((b: any) => db[`${t}:${b.id}`] === false))).toBe(true);
  });
});

// ── pg_policies ifadesi için küçük ayrıştırıcı (yalnız testte) ──────────────────
/** Tırnak dışında, en dış seviyede tamamen saran parantezleri soyar. */
function stripOuter(s: string): string {
  let t = s.trim();
  for (;;) {
    if (!t.startsWith('(') || !t.endsWith(')')) return t;
    let depth = 0; let q = false; let closesAtEnd = true;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === "'") q = !q;
      if (q) continue;
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0 && i !== t.length - 1) { closesAtEnd = false; break; } }
    }
    if (!closesAtEnd) return t;
    t = t.slice(1, -1).trim();
  }
}
/** PG deparse'ı her BoolExpr'i parantezler: en dış seviyede yalnız bir tür (AND ya da OR) bulunur. */
function splitBool(expr: string): { op: 'AND' | 'OR' | null; parts: string[] } {
  const t = stripOuter(expr);
  for (const op of ['OR', 'AND'] as const) {
    const parts: string[] = [];
    let depth = 0; let q = false; let start = 0;
    const sep = ` ${op} `;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === "'") q = !q;
      if (q) continue;
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (depth === 0 && t.startsWith(sep, i)) { parts.push(t.slice(start, i)); start = i + sep.length; i += sep.length - 1; }
    }
    if (parts.length > 0) { parts.push(t.slice(start)); return { op, parts }; }
  }
  return { op: null, parts: [t] };
}
/** Yaprak içindeki `( SELECT app_x(…) AS app_x)` alt sorguları (satır sütunu içermez). */
function extractAppSubqueries(leaf: string): string[] {
  const out: string[] = [];
  const re = /\( SELECT (app_[a-z_]+)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(leaf))) {
    let depth = 0; let q = false;
    for (let i = m.index; i < leaf.length; i++) {
      const ch = leaf[i];
      if (ch === "'") q = !q;
      if (q) continue;
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) { out.push(leaf.slice(m.index, i + 1)); break; } }
    }
  }
  return out;
}
