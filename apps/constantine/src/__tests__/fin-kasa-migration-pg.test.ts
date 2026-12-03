/**
 * PARCA-F7 §8.3 T-MG (fin-kasa-migration-pg) — 0038 / 0039 migration'ları (gerçek PG, atılabilir küme).
 *   1 up×2 / down×2 her adımda pg_dump -s eşit; _guard_broken() null; tracked_table +6 / −6.
 *   2 tohum: aktif kendi tekne × aktif para birimi × {nakit, banka} + Merkez × para birimi × {nakit, banka} (varsayılan); ikinci
 *     çalıştırma satır eklemez; acente teknesi tohumda yok.
 *   3 0038 down: 0039 kuruluyken, kasa hareketi varken DURUR; tohum dışı satırda fin_drop_ok ister.
 *   4 0039 down: Merkez gideri varken DURUR; yokken boat_id NOT NULL geri.
 *   5 0036 down 0038 kuruluyken DURUR.
 *   6 F4 (0034) ile tür listesi iki kurulum sırasında aynı metin; 0034 down kasa türlerini korur.
 *   7 crm_rest (gölge oynatma) ile expenses INSERT / PATCH ve bookings PATCH → "permission denied for schema fin" yok.
 *   8 fin._kasa_milat() = fin._cx_milat() (F4 kuruluyken).
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg, MIG } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema, asClaim, inTx } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, uninstallKasa, loadFinFx, newBooking, newExpense, finCall, key, type FinFx,
} from './fin-pg-helpers.js';
import { uninstallCancel } from './fin-cancel-helpers.js';

const f = (n: string) => path.join(MIG, n);
const up38 = () => su(['-f', f('0038_fin_kasa.sql')]);
const up39 = () => su(['-f', f('0039_fin_kasa_on.sql')]);
const down39 = (allowFail = false) => su(['-f', f('0039_fin_kasa_on.down.sql')], allowFail);
const down38 = (drop = false, allowFail = false) => su([...(drop ? ['-v', 'fin_drop_ok=1'] : []), '-f', f('0038_fin_kasa.down.sql')], allowFail);
const tracked = () => suJson<number>('select count(*) from audit.tracked_table');
const broken = () => suJson<string | null>('select to_json(audit._guard_broken())');
const kindCheck = () => suJson<string>(`select to_json(pg_get_constraintdef(oid)) from pg_constraint where conrelid = 'fin.movement'::regclass and conname = 'movement_kind_check'`);

describe.skipIf(!FIN_PG_ENABLED)('F7 migration 0038 / 0039 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;

  beforeAll(async () => {
    installFx(true);
    sql = await openPg(4);
    fx = await loadFinFx(sql);
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    uninstallKasa();
    su(['-c', `delete from public.expenses where description like 'FX F7%'`]);
    if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) uninstallCancel(false);
    uninstallFx();
  }, 180_000);

  it('T-MG-1/2: up×2 / down×2 pg_dump -s eşit; guard sağlam; tracked +6/−6; tohum ve ikinci çalıştırma', () => {
    const s0 = suDumpSchema(); const t0 = tracked();
    up38(); const n1 = suJson<number>('select count(*) from fin.account');
    up38(); const s1 = suDumpSchema();
    expect(suJson<number>('select count(*) from fin.account')).toBe(n1);
    expect(tracked()).toBe(t0 + 6);
    expect(broken()).toBeNull();
    const own = suJson<number>(`select count(*) from public.boats where active is true and agency_only is not true`);
    const cur = suJson<number>(`select count(*) from fin.currency where active`);
    expect(n1).toBe(own * cur * 2 + cur * 2);
    expect(suJson<number>(`select count(*) from fin.account where owner_kind = 'merkez' and is_default and created_by is null`)).toBe(cur * 2);
    expect(suJson<number>(`select count(*) from fin.account a join public.boats b on b.id = a.boat_id where b.agency_only`)).toBe(0);
    expect(suJson<number>(`select count(*) from fin.count`)).toBe(0);
    up39(); up39(); const s2 = suDumpSchema();
    expect(broken()).toBeNull();
    expect(suJson<string>(`select to_json(is_nullable) from information_schema.columns where table_schema = 'public' and table_name = 'expenses' and column_name = 'boat_id'`)).toBe('YES');
    down39(); down39();
    expect(suDumpSchema()).toBe(s1);
    expect(suJson<string>(`select to_json(is_nullable) from information_schema.columns where table_schema = 'public' and table_name = 'expenses' and column_name = 'boat_id'`)).toBe('NO');
    down38(); down38();
    expect(suDumpSchema()).toBe(s0);
    expect(tracked()).toBe(t0);
    expect(broken()).toBeNull();
    expect(s2).not.toBe(s1);
  });

  it('T-MG-3/4/5: 0038 down 0039 kuruluyken / kasa hareketi varken durur, tohum dışında fin_drop_ok; 0039 down Merkez gideri varken durur; 0036 down 0038 kuruluyken durur', async () => {
    up38(); up39();
    expect(down38(false, true).stderr).toMatch(/önce 0039 down/);
    expect(su(['-f', f('0036_fin_fx.down.sql')], true).stderr).toMatch(/0036 down: F7 kasa \(0038\) kurulu/);
    // Merkez gideri → 0039 down durur
    const g = await newExpense(sql, { boat: null, amount: 10, created_by: fx.u.sa });
    expect(down39(true).stderr).toMatch(/Merkez gideri var/);
    su(['-c', `delete from public.expenses where id = '${g}'`]);
    // kasa hareketi → 0038 down HER ZAMAN durur (fin_drop_ok da aşmaz)
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    const r = await finCall(sql, fx.u.crew, 'collect_fx', { booking_id: b, amount: '50', method: 'cash', client_key: key() });
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect(suJson<number>(`select count(*) from fin.movement where booking_id = '${b}' and account_id is not null`)).toBe(1);
    down39();
    expect(down38(true, true).stderr).toMatch(/kasa hareketi/);
    su(['-c', `alter table fin.movement disable trigger user; delete from fin.movement where booking_id = '${b}'; alter table fin.movement enable trigger user`]);
    // tohum dışı satır (tembel açılmış emanet hesabı) → fin_drop_ok ister
    expect(down38(false, true).stderr).toMatch(/tohum dışı satır/);
    down38(true);
    expect(suJson<boolean>(`select to_json(to_regclass('fin.account') is null)`)).toBe(true);
  });

  it('T-MG-6/8: F4 ile tür listesi iki sırada aynı; 0034 down kasa türlerini korur; milat F4 ile aynı', () => {
    // sıra A: 0038 sonra 0034
    up38();
    su(['-f', f('0034_fin_cancel.sql')]);
    const a = kindCheck();
    expect(suJson<string>(`select to_json(fin._kasa_milat()::text)`)).toBe(suJson<string>(`select to_json(fin._cx_milat()::text)`));
    // 0034 down → kasa türleri kalır
    su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')]);
    const mid = kindCheck();
    expect(mid).toMatch(/'transfer'.*'expense_payment'/);
    expect(mid).not.toMatch(/'refund'/);
    // sıra B: 0038 down, 0034, 0038
    down38(true);
    su(['-f', f('0034_fin_cancel.sql')]);
    up38();
    expect(kindCheck()).toBe(a);
    const order = ['reversal', 'refund', 'forfeit', 'tip', 'card_fee', 'transfer', 'exchange', 'handover', 'adjust', 'expense_payment']
      .map((x) => a.indexOf(`'${x}'`));
    expect(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1]!))).toBe(true);
    down38(true);
    uninstallCancel(false);
  });

  it('T-MG-7: crm_rest ile expenses INSERT / PATCH ve bookings PATCH → fin şema yetki hatası yok', async () => {
    up38(); up39();
    const noFinPerm = (o: any) => expect(String(o.error?.message ?? '')).not.toMatch(/permission denied for (schema|table|function) .*fin|schema fin/);
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await finCall(sql, fx.u.captain, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key() })).ok).toBe(true);
    for (const t of ['sa', 'partner', 'captain', 'crew'] as const) {
      await inTx(sql, async (tx) => {
        const id = randomUUID();
        const i = await asClaim(tx, fx.u[t], `insert into public.expenses(id, date, category, amount, currency, status, created_by, boat_id, description)
          values ($1::uuid, '2026-12-02', 'Yakıt', 10, 'TRY', 'pending', $2::uuid, $3::uuid, 'FX F7 rest')`, [id, fx.u[t], fx.alpha], { crmRest: true });
        noFinPerm(i);
        expect(i.ok, `${t}: ${String((i as any).error?.message)}`).toBe(true);
        // gölge oynatma savepoint'i geri alınır: güncelleme için kalıcı (sistem) gider
        const cid = await newExpense(sql, { boat: fx.alpha, amount: 10, created_by: fx.u[t] });
        const u = await asClaim(tx, fx.u[t], `update public.expenses set description = 'FX F7 rest 2' where id = $1::uuid`, [cid], { crmRest: true });
        noFinPerm(u);
        const ap = await asClaim(tx, fx.u[t], `update public.expenses set status = 'approved' where id = $1::uuid`, [cid], { crmRest: true });
        noFinPerm(ap);
        // yönetici / ortak: politika izin verir, 0039 bekçisi reddeder; kaptan / tayfa: politika satırı hiç güncellemez
        if (t === 'sa' || t === 'partner') expect((ap as any).error?.constraint_name).toBe('crm_guard_fin_expense');
        const n = await asClaim(tx, fx.u[t], `update bookings set notes = 'crm_rest not' where id = $1::uuid`, [b], { crmRest: true });
        noFinPerm(n);
      });
    }
    down39();
    uninstallKasa();
  });
});
