/**
 * PARCA-F7 §8.3 T-ROLE (fin-kasa-roles-pg) — §4.7 rol matrisi (gerçek PG): fin.kasa_balances görünürlüğü her rol için ve
 * yazma uçlarının izinli / izinsiz örnekleri; F1 movement_guard Merkez satırını yönetici dışına doğrudan yazımda da reddeder.
 * Dosya sonunda F7, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newBooking, accountOf, key, type FinOut } from './fin-pg-helpers.js';
import { execAs, errOf } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 rol matrisi (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const con = (o: FinOut) => (o as any).error?.constraint_name;
  const view = async (uid: string, boat?: string) => {
    const r = ok(await kc(sql, uid, 'kasa_balances', boat ? { boat_id: boat } : {}));
    return {
      acc: new Set((r.accounts as any[]).map((a) => `${a.owner_kind}:${a.boat_name ?? '-'}:${a.kind}`)),
      people: new Set((r.people as any[]).map((p) => `${p.holder_id}:${p.boat_id}`)),
    };
  };

  beforeAll(async () => {
    sql = await openPg(4);
    k = await setupKasa(sql);
    // emanetler: C ve K B1'de, C2 B2'de
    for (const [uid, boat] of [[k.c, k.b1], [k.k, k.b1], [k.c2, k.b2]] as const) {
      const b = await newBooking(sql, { boat, price: 1000 });
      ok(await kc(sql, uid, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key() }));
    }
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownKasa(k);
  }, 180_000);

  it('görünürlük: SA Merkez dahil; P B1+CONSTANTINE (Merkez yok); P2 B2; A B1 salt okuma; K B1 nakit + kendi emaneti; C yalnız kendisi; C2 B1\'de hiç; pasif 403', async () => {
    const sa = await view(k.sa);
    expect([...sa.acc].some((x) => x.startsWith('merkez:'))).toBe(true);
    expect(sa.people.has(`${k.c}:${k.b1}`) && sa.people.has(`${k.c2}:${k.b2}`)).toBe(true);
    const p = await view(k.p);
    expect([...p.acc].some((x) => x.startsWith('merkez:'))).toBe(false);
    expect(p.acc.has('boat:FX-ALPHA:cash') && p.acc.has('boat:FX-ALPHA:bank')).toBe(true);
    expect(p.acc.has('boat:FX-BETA:cash')).toBe(false);
    expect(p.people.has(`${k.c}:${k.b1}`) && p.people.has(`${k.k}:${k.b1}`)).toBe(true);
    const p2 = await view(k.p2);
    expect(p2.acc.has('boat:FX-BETA:bank') && !p2.acc.has('boat:FX-ALPHA:cash')).toBe(true);
    const a = await view(k.a, k.b1);
    expect(a.acc.has('boat:FX-ALPHA:bank') && a.people.has(`${k.c}:${k.b1}`)).toBe(true);
    const kk = await view(k.k, k.b1);
    expect(kk.acc.has('boat:FX-ALPHA:cash')).toBe(true);
    expect(kk.acc.has('boat:FX-ALPHA:bank')).toBe(false);
    expect(kk.people.has(`${k.k}:${k.b1}`)).toBe(true);
    expect(kk.people.has(`${k.c}:${k.b1}`)).toBe(false);
    const c = await view(k.c);
    expect(c.acc.size).toBe(0);
    expect([...c.people]).toEqual([`${k.c}:${k.b1}`]);
    expect(con(await kc(sql, k.c2, 'kasa_balances', { boat_id: k.b1 }))).toBe('crm_guard_fin_role');
    expect(con(await kc(sql, k.inactive, 'kasa_balances', {}))).toBe('crm_guard_fin_auth');
    // hesap dökümü: K banka dökümünü göremez
    const bank = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'bank' })!;
    expect(con(await kc(sql, k.k, 'kasa_account_movements', { account_id: bank }))).toBe('crm_guard_fin_role');
    ok(await kc(sql, k.a, 'kasa_account_movements', { account_id: bank }));
  });

  it('yazma: muhasebeci yazamaz; kaptan düzeltme açar (tekne nakdi), onaylayamaz; tayfa düzeltme açamaz; Merkez hesabı yalnız yönetici; hesap ekleme yalnız yönetici', async () => {
    const cash = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    const bank = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'bank' })!;
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    const at = await kc(sql, k.a, 'kasa_transfer', { from_account_id: cash, to_account_id: bank, amount: '1', client_key: key() });
    expect(con(at), String((at as any).error?.message)).toBe('crm_guard_fin_role');
    expect(con(await kc(sql, k.a, 'kasa_adjust_open', { account_id: cash, target: '1', reason: 'x', client_key: key() }))).toBe('crm_guard_fin_role');
    expect(con(await kc(sql, k.c, 'kasa_adjust_open', { account_id: cash, target: '1', reason: 'x', client_key: key() }))).toBe('crm_guard_fin_role');
    // tayfa / muhasebeci bozdurma yapamaz (SQL üç değerli mantık: rolsüz kişi "boş" değil ret almalı)
    const eurCash = accountOf({ owner_kind: 'boat', boat: k.b1, currency: 'EUR', kind: 'cash' })!;
    for (const uid of [k.c, k.a]) {
      expect(con(await kc(sql, uid, 'kasa_exchange', { from_account_id: cash, to_account_id: eurCash, from_amount: '1', to_amount: '0.03', client_key: key() }))).toBe('crm_guard_fin_role');
    }
    expect(con(await kc(sql, k.k, 'kasa_adjust_open', { account_id: bank, target: '1', reason: 'x', client_key: key() }))).toBe('crm_guard_fin_role');
    const a = ok(await kc(sql, k.k, 'kasa_adjust_open', { account_id: cash, target: '10', reason: 'sayım', client_key: key() }));
    expect(con(await kc(sql, k.k, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve' }))).toBe('crm_guard_fin_role');
    expect(con(await kc(sql, k.p, 'kasa_adjust_open', { account_id: mz, target: '1', reason: 'x', client_key: key() }))).toBe('crm_guard_fin_role');
    ok(await kc(sql, k.p, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve' }));
    expect(con(await kc(sql, k.p, 'kasa_account_set', { owner_kind: 'merkez', kind: 'bank', currency: 'TRY', label: 'İş Bankası' }))).toBe('crm_guard_fin_role');
    const n = ok(await kc(sql, k.sa, 'kasa_account_set', { owner_kind: 'merkez', kind: 'bank', currency: 'TRY', label: 'İş Bankası' }));
    expect(n.account).toMatchObject({ owner_kind: 'merkez', label: 'İş Bankası', is_default: false, active: true });
    const off = ok(await kc(sql, k.sa, 'kasa_account_set', { id: n.account.id, active: false }));
    expect(off.account.active).toBe(false);
    expect((await kc(sql, k.sa, 'kasa_account_set', { id: cash, active: false }) as any).error?.message).toBe('account_not_empty');
    // tayfa teslimi alan taraf olamaz; K C'nin emanetini teslim alabilir
    const h = ok(await kc(sql, k.c, 'kasa_handover_open', { boat_id: k.b1, holder_id: k.c, lines: [{ currency: 'TRY', amount: '50' }], client_key: key() }));
    expect(con(await kc(sql, k.a, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }))).toBe('crm_guard_fin_role');
    ok(await kc(sql, k.k, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    expect(con(await kc(sql, k.c, 'kasa_handover_open', { boat_id: k.b1, holder_id: k.k, lines: [{ currency: 'TRY', amount: '1' }], client_key: key() }))).toBe('crm_guard_fin_role');
  });

  it('F1 movement_guard: Merkez satırını yönetici dışı doğrudan fin._kasa_insert ile yazamaz; kasa satırı kasa fonksiyonu dışından yazılamaz', async () => {
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    const ins = (uid: string) => execAs(sql, uid, `select fin._kasa_insert(fin._kasa_leg(a, 'adjust', 100, 100, '{"rate":1,"rate_source":"booking"}'::jsonb,
        fin._today(), $1::uuid, gen_random_uuid(), null, 'doğrudan')) from fin.account a where a.id = $2::uuid`, [uid, mz]);
    expect(errOf(await ins(k.p)).constraint).toBe('crm_guard_fin_role');
    const direct = await execAs(sql, k.sa, `insert into fin.movement(kind, account_id, currency, rate, rate_source, amount_minor, amount_try_minor,
        cash_effect, business_date, created_by, client_key, reason)
      values ('adjust', $1::uuid, 'TRY', 1, 'booking', 100, 100, true, fin._today(), $2::uuid, gen_random_uuid(), 'x')`, [mz, k.sa]);
    expect(errOf(direct).code).toBe('42501');
    expect(['crm_guard_fin_direct']).toContain(errOf(direct).constraint);
    const tbl = await execAs(sql, k.sa, `update fin.account set label = 'x' where id = $1::uuid`, [mz]);
    expect(errOf(tbl).constraint).toBe('crm_guard_fin_kasa_direct');
    expect(suJson<number>(`select count(*) from fin.movement where reason = 'doğrudan'`)).toBe(0);
  });
});
