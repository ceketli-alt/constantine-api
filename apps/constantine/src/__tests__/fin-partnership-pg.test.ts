/**
 * SPEC-FIN §9.3, PARCA-F6 §3.1, §7.2 T-8 — fin.partnership_set / bekçiler (gerçek PG; constantine_user + claim).
 *   sahip iki dönem açar (FX-ALPHA; tarihli oran değişimi); toplam ≠ 100, aynı kişi, profil yok, pct aralığı, absorb ortak
 *   değil, dönem sırası, özdeş yeni dönem → P0001 kodları, satır değişmez; son dönem düzeltmesi; sahip dışı yazma 42501
 *   crm_guard_owner_fin_partnership (crm_owner boşken sahip de); fonksiyonu atlayan doğrudan yazma COMMIT'te değişmez /
 *   dışlama kısıtına takılır; pasif ortak kabul.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { openPg } from './docs-pg-helpers.js';
import { suJson, setOwner, clearOwner, commitAs, loadOwnerFx, type OwnerFx } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installPartnership, uninstallPartnership } from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F6 ortaklık yazma yolu ve bekçiler (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: OwnerFx;
  let owner = '';
  let A = '';
  let B = '';
  const suffix = randomUUID().slice(0, 8);
  /** Bu dosyanın yazmalarından önceki son audit.change id'si: FX-ALPHA kalıcı fikstür, eski koşuların
   *  (ör. settlement-golden-partnership-pg'nin aktörsüz postgres yazmaları) denetim satırları silinemez. */
  let auditFloor = 0;

  beforeAll(async () => {
    installPartnership();
    sql = await openPg(4);
    clearOwner();
    fx = await loadOwnerFx(sql, suffix);
    owner = fx.u.sa;
    A = fx.u.partner;
    B = fx.u.accountant;
    setOwner(owner);
    auditFloor = suJson<number>('select coalesce(max(id), 0) from audit.change');
  });
  afterAll(async () => {
    if (!sql) return;
    try {
      clearOwner();
      uninstallPartnership();
      await sql`delete from boat_assignments where user_id = any(${fx.extra}::uuid[])`;
      await sql`delete from auth.users where id = any(${fx.extra}::uuid[])`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  type R = { ok: true; r: any } | { ok: false; error: any };
  const set = async (uid: string | null, body: unknown): Promise<R> => {
    try {
      const rows = await commitAs(sql, uid, (tx) => tx.unsafe('select fin.partnership_set($1::text::jsonb) as r', [JSON.stringify(body)]) as Promise<any[]>);
      return { ok: true, r: rows[0].r };
    } catch (e) { return { ok: false, error: e }; }
  };
  const p1 = (o: Record<string, unknown> = {}) => ({
    boat_id: fx.alpha, valid_from: '2026-07-01', absorb_to_profile_id: B,
    partners: [{ profile_id: A, pct: '50' }, { profile_id: B, pct: 50 }], ...o,
  });
  const p2 = (o: Record<string, unknown> = {}) => ({
    boat_id: fx.alpha, valid_from: '2026-07-15', absorb_to_profile_id: A,
    partners: [{ profile_id: A, pct: '60.00' }, { profile_id: B, pct: '40' }], ...o,
  });
  const rows = () => suJson<any[]>(`select coalesce(json_agg(json_build_object('p', partner_profile_id, 'pct', pct::text, 'f', valid_from::text,
      't', valid_to::text, 's', sort_order) order by valid_from, sort_order), '[]') from fin.partnership where boat_id = '${fx.alpha}'`);
  const rules = () => suJson<any[]>(`select coalesce(json_agg(json_build_object('f', valid_from::text, 't', valid_to::text, 'a', absorb_to_profile_id)
      order by valid_from), '[]') from fin.settlement_rule where boat_id = '${fx.alpha}'`);
  const p0001 = (o: R, code: string) => {
    expect(o.ok, `beklenen ${code}`).toBe(false);
    expect((o as any).error?.code, String((o as any).error?.message)).toBe('P0001');
    expect((o as any).error?.message).toBe(code);
  };
  const guard = (o: R, constraint: string) => {
    expect(o.ok, `beklenen ${constraint}`).toBe(false);
    expect((o as any).error?.code, String((o as any).error?.message)).toBe('42501');
    expect((o as any).error?.constraint_name).toBe(constraint);
  };

  it('sahip iki dönem açar: dönem 1 valid_to = 2026-07-14; liste 2 dönem; geçmişte aktör sahip', async () => {
    const a = await set(owner, p1());
    expect(a.ok, JSON.stringify((a as any).error?.message)).toBe(true);
    expect((a as any).r.replaced).toBe(false);
    const b = await set(owner, p2());
    expect(b.ok, JSON.stringify((b as any).error?.message)).toBe(true);
    expect(rows()).toEqual([
      { p: A, pct: '50.00', f: '2026-07-01', t: '2026-07-14', s: 1 }, { p: B, pct: '50.00', f: '2026-07-01', t: '2026-07-14', s: 2 },
      { p: A, pct: '60.00', f: '2026-07-15', t: null, s: 1 }, { p: B, pct: '40.00', f: '2026-07-15', t: null, s: 2 },
    ]);
    expect(rules()).toEqual([{ f: '2026-07-01', t: '2026-07-14', a: B }, { f: '2026-07-15', t: null, a: A }]);
    const list = (b as any).r.list;
    expect(list.is_owner).toBe(true);
    expect(list.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const boat = list.boats.find((x: any) => x.boat_id === fx.alpha);
    expect(boat.periods.map((p: any) => [p.valid_from, p.valid_to, p.absorb_to, p.partners.map((x: any) => [x.profile_id, Number(x.pct), x.sort_order])])).toEqual([
      ['2026-07-01', '2026-07-14', B, [[A, 50, 1], [B, 50, 2]]], ['2026-07-15', null, A, [[A, 60, 1], [B, 40, 2]]]]);
    expect(list.writable_boats.length).toBeGreaterThanOrEqual(3);
    const actors = suJson<string[]>(`select json_agg(distinct actor_id) from audit.change where table_schema = 'fin'
      and table_name in ('partnership','settlement_rule') and new_values->>'boat_id' = '${fx.alpha}' and id > ${auditFloor}`);
    expect(actors).toEqual([owner]);
  });

  it('toplam 99.99 / 100.01 → partnership_sum (+detail.sum); satırlar değişmez', async () => {
    const before = rows();
    const r1 = await set(owner, p2({ valid_from: '2026-08-01', partners: [{ profile_id: A, pct: '59.99' }, { profile_id: B, pct: '40' }] }));
    p0001(r1, 'partnership_sum');
    expect(JSON.parse((r1 as any).error.detail)).toEqual({ sum: '99.99' });
    p0001(await set(owner, p2({ valid_from: '2026-08-01', partners: [{ profile_id: A, pct: '60.01' }, { profile_id: B, pct: '40' }] })), 'partnership_sum');
    expect(rows()).toEqual(before);
  });

  it('bad_partner / bad_pct / absorb_not_partner / period_order / no_change / bad_boat / bad_range / bad_request', async () => {
    const before = rows();
    const d = '2026-08-01';
    p0001(await set(owner, p2({ valid_from: d, partners: [{ profile_id: A, pct: '50' }, { profile_id: A, pct: '50' }] })), 'bad_partner');
    p0001(await set(owner, p2({ valid_from: d, partners: [{ profile_id: A, pct: '50' }, { profile_id: randomUUID(), pct: '50' }] })), 'bad_partner');
    p0001(await set(owner, p2({ valid_from: d, partners: [{ profile_id: A, pct: '0' }, { profile_id: B, pct: '100' }] })), 'bad_pct');
    p0001(await set(owner, p2({ valid_from: d, partners: [{ profile_id: A, pct: '100.001' }] , absorb_to_profile_id: A })), 'bad_pct');
    p0001(await set(owner, p2({ valid_from: d, partners: [{ profile_id: A, pct: 'abc' }, { profile_id: B, pct: '50' }] })), 'bad_pct');
    p0001(await set(owner, p2({ valid_from: d, absorb_to_profile_id: fx.u.crew })), 'absorb_not_partner');
    const po = await set(owner, p2({ valid_from: '2026-07-10' }));
    p0001(po, 'period_order');
    expect(JSON.parse((po as any).error.detail)).toEqual({ last_from: '2026-07-15' });
    p0001(await set(owner, p2({ valid_from: d })), 'no_change');
    p0001(await set(owner, p2({ valid_from: d, boat_id: randomUUID() })), 'bad_boat');
    p0001(await set(owner, p2({ valid_from: '2019-12-31' })), 'bad_range');
    p0001(await set(owner, p2({ valid_from: '2026-02-30' })), 'bad_request');
    p0001(await set(owner, { boat_id: fx.alpha }), 'bad_request');
    expect(rows()).toEqual(before);
  });

  it('valid_from = son dönem başı → son dönem düzeltilir (replaced), önceki dönemin valid_to\'su aynı', async () => {
    const r = await set(owner, p2({ partners: [{ profile_id: A, pct: '70' }, { profile_id: B, pct: '30' }], absorb_to_profile_id: B }));
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect((r as any).r.replaced).toBe(true);
    expect(rows()).toEqual([
      { p: A, pct: '50.00', f: '2026-07-01', t: '2026-07-14', s: 1 }, { p: B, pct: '50.00', f: '2026-07-01', t: '2026-07-14', s: 2 },
      { p: A, pct: '70.00', f: '2026-07-15', t: null, s: 1 }, { p: B, pct: '30.00', f: '2026-07-15', t: null, s: 2 },
    ]);
    expect(rules()).toEqual([{ f: '2026-07-01', t: '2026-07-14', a: B }, { f: '2026-07-15', t: null, a: B }]);
    // geri: dönem 2 = 60/40 absorb A (sonraki testler bu hali bekler)
    expect((await set(owner, p2())).ok).toBe(true);
  });

  it('sahip dışı yazma: SA (sahip değil), partner, muhasebeci, claim\'li doğrudan INSERT → 42501 crm_guard_owner_fin_partnership', async () => {
    const before = rows();
    for (const uid of [fx.sa2, fx.u.partner, fx.u.accountant, fx.u.crew]) {
      guard(await set(uid, p2({ valid_from: '2026-09-01' })), 'crm_guard_owner_fin_partnership');
    }
    for (const uid of [fx.sa2, fx.u.partner, null]) {
      let err: any = null;
      try {
        await commitAs(sql, uid, (tx) => tx`insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from) values (${fx.beta}::uuid, ${A}::uuid, 100, '2026-01-01')`);
      } catch (e) { err = e; }
      expect(err?.code, String(err?.message)).toBe('42501');
      expect(err?.constraint_name).toBe('crm_guard_owner_fin_partnership');
    }
    let up: any = null;
    try { await commitAs(sql, fx.sa2, (tx) => tx`update fin.partnership set pct = 50 where boat_id = ${fx.alpha}::uuid`); } catch (e) { up = e; }
    expect(up?.constraint_name).toBe('crm_guard_owner_fin_partnership');
    expect(rows()).toEqual(before);
    // crm_owner boşken sahip de dahil herkes reddedilir
    clearOwner();
    try {
      guard(await set(owner, p2({ valid_from: '2026-09-01' })), 'crm_guard_owner_fin_partnership');
    } finally { setOwner(owner); }
    expect(rows()).toEqual(before);
  });

  it('fonksiyonu atlayan doğrudan yazma (sahip claim\'iyle): toplamı bozan → COMMIT\'te 42501 değişmez; çakışan satır → COMMIT\'te 23P01', async () => {
    const before = rows();
    let e1: any = null;
    try {
      await commitAs(sql, owner, (tx) => tx`update fin.partnership set pct = 55 where boat_id = ${fx.alpha}::uuid and partner_profile_id = ${A}::uuid and valid_to is null`);
    } catch (e) { e1 = e; }
    expect(e1?.code, String(e1?.message)).toBe('42501');
    expect(e1?.constraint_name).toBe('crm_guard_fin_partnership_invariant');
    expect(String(e1?.message)).toContain('sum:2026-07-15:95');
    expect(String(e1?.message)).not.toMatch(/\bfin\b|public\.|pg_/);
    let e2: any = null;
    try {
      await commitAs(sql, owner, (tx) => tx`insert into fin.partnership(boat_id, partner_profile_id, pct, valid_from, valid_to) values (${fx.alpha}::uuid, ${A}::uuid, 10, '2026-07-20', '2026-07-21')`);
    } catch (e) { e2 = e; }
    expect(e2?.code, String(e2?.message)).toBe('23P01');
    expect(e2?.constraint_name).toBe('partnership_no_overlap');
    let e3: any = null;
    try {
      await commitAs(sql, owner, (tx) => tx`delete from fin.settlement_rule where boat_id = ${fx.alpha}::uuid and valid_to is null`);
    } catch (e) { e3 = e; }
    expect(e3?.constraint_name).toBe('crm_guard_fin_partnership_invariant');
    expect(String(e3?.message)).toContain('rule:2026-07-15:0');
    // teknesi değiştirilemez
    let e4: any = null;
    try {
      await commitAs(sql, owner, (tx) => tx`update fin.settlement_rule set boat_id = ${fx.beta}::uuid where boat_id = ${fx.alpha}::uuid and valid_to is null`);
    } catch (e) { e4 = e; }
    expect(e4?.constraint_name).toBe('crm_guard_owner_fin_partnership');
    expect(rows()).toEqual(before);
  });

  it('pasif ortak kabul edilir (ortaklık hukuki durum, giriş hakkı değil); FX-BETA ilk dönem', async () => {
    const r = await set(owner, { boat_id: fx.beta, valid_from: '2026-01-01', absorb_to_profile_id: fx.pasifPartner,
      partners: [{ profile_id: fx.pasifPartner, pct: '33.33' }, { profile_id: A, pct: '33.33' }, { profile_id: B, pct: '33.34' }], note: 'test' });
    expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect(suJson<number>(`select count(*) from fin.partnership where boat_id = '${fx.beta}'`)).toBe(3);
    // sahip olmayan sva görünürlüğü: ataması olmayan teknede liste boş
    const [l] = await commitAs(sql, fx.u.partner, (tx) => tx`select fin.partnership_list(${fx.beta}::uuid) as r`) as any[];
    expect(l.r.boats).toEqual([]);
    expect(l.r.writable_boats).toEqual([]);
    expect(l.r.is_owner).toBe(false);
  });
});
