/**
 * Gerçek PostgreSQL ile RLS entegrasyon testi (0019). VARSAYILAN: ATLANIR.
 *
 * Çalıştırmak için 0019 uygulanmış ATILABİLİR bir kopya gerekir (canlı DB asla):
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
  REQUIRED_GUARD_VERSION,
} from '../rls.js';
import { applyRequestContext, type ContextTx } from '../db.js';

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
    expect(REQUIRED_GUARD_VERSION).toBe(1);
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
