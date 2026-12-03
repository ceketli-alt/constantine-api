/**
 * PARCA-F8 §9.3 T-RULE (gerçek PG) — geçiş kuralı (fin.settlement_cutover_set / _state, fin.partnership_set geçiş-farkında):
 *   (1) sahip apply kuru → changed:true, tablo değişmez; (2) apply → [2026-01-01, 2026-11-30] C + [2026-12-01, —] boş/legacy C;
 *   ikinci apply → changed:false; (3) sahip olmayan yönetici → 42501 crm_guard_owner_fin_partnership; (4) partnership_set 2027-01-01
 *   A %50 / B %50 (absorb B) → üç kural; (5) aynı tarihle "son dönemi düzelt" → yine üç kural; (6) 2026-12-15'ten yeni dönem →
 *   [..11-30] C, [12-01, 12-14] boş/C, [12-15, —] boş/X; (7) sahibin genel geri alması apply işlemini geri alır; (8) revert → tek
 *   satır, split_at null; kesik yokken revert → changed:false; (+) cutover < milat → cutover_before_milat; değişmez her adımda.
 *   (10) inceleme: sahibin kendi girdiği, tam geçiş günü başlayan dönem (önceki dönemle aynı absorb) birleştirilmez: aynı tarihle
 *   düzeltme olur (eskiden rule:2026-12-01:2), revert 0037 durumunu aynen geri verir ve sonrasında düzeltme yine olur; (11) aynısı
 *   düzeltmesiz apply → revert (eskiden revert 01-01 satırını açık bırakıyordu).
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, commitAs } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, finCall, cutoverApply, type FinOut } from './fin-pg-helpers.js';
import { setupCutover, teardownCutover, okR, CONSTANTINE, type CutoverFx } from './fin-cutover-fixture.js';
import { loadSettlementConfig } from '../fin/partnership-config.js';

describe.skipIf(!FIN_PG_ENABLED)('F8 geçiş kuralı (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: CutoverFx;
  const err = (o: FinOut) => ({ code: (o as any).error?.code, message: (o as any).error?.message, constraint: (o as any).error?.constraint_name });
  const rules = (boat: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('f', valid_from::text, 't', valid_to::text,
      'a', absorb_to_profile_id, 'l', legacy_absorb_to) order by valid_from), '[]') from fin.settlement_rule where boat_id = '${boat}'`);
  const violation = (boat: string) => suJson(`select to_json(fin._pship_violation('${boat}'))`);
  const setP = (body: unknown) => finCall(sql, fx.sa, 'partnership_set', body);

  beforeAll(async () => {
    sql = await openPg(4);
    fx = await setupCutover(sql, { cut: false });
  }, 240_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownCutover(fx);
  }, 240_000);

  it('(1)(2) kuru → changed:true ama tablo aynı; uygula → iki kural; ikinci uygula → changed:false; durum ucu', async () => {
    const before = rules(CONSTANTINE);
    expect(before).toEqual([{ f: '2026-01-01', t: null, a: fx.C, l: null }]);
    const dry = okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE, dry_run: true }));
    expect(dry).toMatchObject({ cutover: '2026-12-01', action: 'apply', dry_run: true });
    expect(dry.boats[0]).toMatchObject({ boat_id: CONSTANTINE, changed: true });
    expect(dry.boats[0].after).toEqual([
      { valid_from: '2026-01-01', valid_to: '2026-11-30', absorb_to: fx.C, legacy_absorb_to: null },
      { valid_from: '2026-12-01', valid_to: null, absorb_to: null, legacy_absorb_to: fx.C }]);
    expect(rules(CONSTANTINE)).toEqual(before);
    const ap = okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE }));
    expect(ap.boats[0].changed).toBe(true);
    expect(rules(CONSTANTINE)).toEqual([{ f: '2026-01-01', t: '2026-11-30', a: fx.C, l: null }, { f: '2026-12-01', t: null, a: null, l: fx.C }]);
    expect(violation(CONSTANTINE)).toBeNull();
    expect(okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE })).boats[0].changed).toBe(false);
    const st = okR(await finCall(sql, fx.B, 'settlement_cutover_state', {}));
    expect(st.is_owner).toBe(false);
    expect(st.boats.find((b: any) => b.boat_id === CONSTANTINE)).toMatchObject({ split_at: '2026-12-01' });
    // F6 yolu (geri dönüş / karşılaştırma) eski kişiyi görür: Aralık segmentinin absorbTo = C
    const cfg = (await loadSettlementConfig(sql as any, CONSTANTINE, '2026-12-01', '2026-12-31'))!;
    expect(cfg.segments.map((s) => s.absorbTo)).toEqual([fx.C]);
    const nov = (await loadSettlementConfig(sql as any, CONSTANTINE, '2026-11-01', '2026-12-31'))!;
    expect(nov.segments).toHaveLength(1);   // coalesce sayesinde bitişik eş parçalar birleşir (F6 gövdesi bayt bayt aynı)
  });

  it('(3) sahip olmayan yönetici ve ortak → crm_guard_owner_fin_partnership; geçersiz girdi; cutover < milat', async () => {
    expect(err(await cutoverApply(sql, fx.sa2, { boat: CONSTANTINE })).constraint).toBe('crm_guard_owner_fin_partnership');
    expect(err(await cutoverApply(sql, fx.B, { boat: CONSTANTINE })).constraint).toBe('crm_guard_owner_fin_partnership');
    expect(err(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE, cutover: '2026-11-30' })).message).toBe('cutover_before_milat');
    expect(err(await finCall(sql, fx.sa, 'settlement_cutover_set', { cutover: '2026-12-01', action: 'x' })).message).toBe('bad_request');
    expect(err(await finCall(sql, fx.sa, 'settlement_cutover_set', { cutover: '2026-02-30', action: 'apply' })).message).toBe('bad_request');
    expect(err(await cutoverApply(sql, fx.sa, { boat: fx.b2 })).message).toBe('bad_boat');
  });

  it('(4)(5) partnership_set 2027-01-01 (absorb B) → üç kural; aynı tarihle düzeltme → yine üç kural', async () => {
    okR(await setP({ boat_id: CONSTANTINE, valid_from: '2027-01-01', absorb_to_profile_id: fx.B,
      partners: [{ profile_id: fx.A, pct: '50' }, { profile_id: fx.B, pct: '50' }] }));
    expect(rules(CONSTANTINE)).toEqual([
      { f: '2026-01-01', t: '2026-11-30', a: fx.C, l: null },
      { f: '2026-12-01', t: '2026-12-31', a: null, l: fx.C },
      { f: '2027-01-01', t: null, a: null, l: fx.B }]);
    expect(violation(CONSTANTINE)).toBeNull();
    okR(await setP({ boat_id: CONSTANTINE, valid_from: '2027-01-01', absorb_to_profile_id: fx.A,
      partners: [{ profile_id: fx.A, pct: '60' }, { profile_id: fx.B, pct: '40' }] }));
    expect(rules(CONSTANTINE)).toEqual([
      { f: '2026-01-01', t: '2026-11-30', a: fx.C, l: null },
      { f: '2026-12-01', t: '2026-12-31', a: null, l: fx.C },
      { f: '2027-01-01', t: null, a: null, l: fx.A }]);
    // aynı küme → no_change (kesik birleştirilip 0037 kontrolü aynen)
    expect(err(await setP({ boat_id: CONSTANTINE, valid_from: '2027-02-01', absorb_to_profile_id: fx.A,
      partners: [{ profile_id: fx.A, pct: '60' }, { profile_id: fx.B, pct: '40' }] })).message).toBe('no_change');
  });

  it('(6) geçişten sonra başlayan dönem (2026-12-15, ALPHA) → [..11-30] eski, [12-01, 12-14] boş/eski, [12-15, —] boş/yeni', async () => {
    okR(await setP({ boat_id: fx.b1, valid_from: '2026-06-01', absorb_to_profile_id: fx.p,
      partners: [{ profile_id: fx.p, pct: '50' }, { profile_id: fx.sa, pct: '50' }] }));
    okR(await cutoverApply(sql, fx.sa, { boat: fx.b1 }));
    okR(await setP({ boat_id: fx.b1, valid_from: '2026-12-15', absorb_to_profile_id: fx.sa,
      partners: [{ profile_id: fx.p, pct: '30' }, { profile_id: fx.sa, pct: '70' }] }));
    expect(rules(fx.b1)).toEqual([
      { f: '2026-06-01', t: '2026-11-30', a: fx.p, l: null },
      { f: '2026-12-01', t: '2026-12-14', a: null, l: fx.p },
      { f: '2026-12-15', t: null, a: null, l: fx.sa }]);
    expect(violation(fx.b1)).toBeNull();
  });

  it('(7) sahibin genel geri alması (audit.undo_apply {txid}) apply işlemini geri alır → tek satır', async () => {
    const boat = fx.b2;
    okR(await setP({ boat_id: boat, valid_from: '2026-03-01', absorb_to_profile_id: fx.p2,
      partners: [{ profile_id: fx.p2, pct: '100' }] }));
    const [r] = await commitAs(sql, fx.sa, (tx) => tx.unsafe(`select fin.settlement_cutover_set($1::text::jsonb) as r, txid_current()::bigint as txid`,
      [JSON.stringify({ cutover: '2026-12-01', action: 'apply', boat_id: boat })]) as Promise<any[]>);
    expect(r.r.boats[0].changed).toBe(true);
    expect(rules(boat)).toHaveLength(2);
    const as = (q: string, params: unknown[] = []) => commitAs(sql, fx.sa, (tx) => tx.unsafe(q, params) as Promise<any[]>);
    const p = (await as(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ txid: Number(r.txid) })]))[0].r;
    expect(p.ok, JSON.stringify(p)).toBe(true);
    const u = (await as(`select audit.undo_apply($1::text::jsonb, $2, false, false, 'test') as r`, [JSON.stringify({ txid: Number(r.txid) }), p.preview_token]))[0].r;
    expect(u.ok, JSON.stringify(u)).toBe(true);
    expect(rules(boat)).toEqual([{ f: '2026-03-01', t: null, a: fx.p2, l: null }]);
    expect(violation(boat)).toBeNull();
  });

  it('(8) revert → tek satır, split_at null; kesik yokken revert → changed:false; hepsi birden (boat_id yok)', async () => {
    const rv = okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE, action: 'revert' }));
    expect(rv.boats[0].changed).toBe(true);
    expect(rules(CONSTANTINE)).toEqual([
      { f: '2026-01-01', t: '2026-12-31', a: fx.C, l: null },
      { f: '2027-01-01', t: null, a: fx.A, l: null }]);
    expect(violation(CONSTANTINE)).toBeNull();
    expect(okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE, action: 'revert' })).boats[0].changed).toBe(false);
    const st = okR(await finCall(sql, fx.sa, 'settlement_cutover_state', { boat_id: CONSTANTINE }));
    expect(st.boats[0].split_at).toBeNull();
    // bütün teknelere apply → sonra revert
    const all = okR(await cutoverApply(sql, fx.sa, {}));
    expect(all.boats.map((b: any) => b.boat_id).sort()).toEqual([CONSTANTINE, fx.b1, fx.b2].sort());
    expect(all.boats.find((b: any) => b.boat_id === CONSTANTINE).changed).toBe(true);
    okR(await cutoverApply(sql, fx.sa, { action: 'revert' }));
    expect(suJson<number>(`select to_json(count(*)) from fin.settlement_rule where absorb_to_profile_id is null`)).toBe(0);
  });

  it('(9) bayrak açıkken POST fin/partnership yerine DB eşdeğeri: partnership_set + apply aynı işlemde (yeni tekne)', async () => {
    const boat = fx.b2;
    const r = await commitAs(sql, fx.sa, async (tx) => {
      await tx.unsafe('select fin.partnership_set($1::text::jsonb)', [JSON.stringify({ boat_id: boat, valid_from: '2026-04-01',
        absorb_to_profile_id: fx.p2, partners: [{ profile_id: fx.p2, pct: '50' }, { profile_id: fx.sa, pct: '50' }] })]);
      return tx.unsafe('select fin.settlement_cutover_set($1::text::jsonb) as r', [JSON.stringify({ boat_id: boat, action: 'apply', cutover: '2026-12-01' })]);
    }) as any[];
    expect(r[0].r.boats[0].changed).toBe(true);
    expect(rules(boat)).toEqual([
      { f: '2026-03-01', t: '2026-03-31', a: fx.p2, l: null },
      { f: '2026-04-01', t: '2026-11-30', a: fx.p2, l: null },
      { f: '2026-12-01', t: null, a: null, l: fx.p2 }]);
    expect(violation(boat)).toBeNull();
  });

  it('(10) inceleme: geçiş günü başlayan sahip dönemi (eş absorb) → aynı tarihle düzeltme, revert birleştirmez, revert sonrası düzeltme', async () => {
    const boat = randomUUID();
    await sql`insert into boats(id, name) values (${boat}::uuid, ${'FX-F8R-' + boat.slice(0, 8)})`;
    const two = (pA: string, pB: string, absorb: string, from: string) => ({ boat_id: boat, valid_from: from, absorb_to_profile_id: absorb,
      partners: [{ profile_id: fx.p, pct: pA }, { profile_id: fx.sa, pct: pB }] });
    try {
      okR(await setP(two('50', '50', fx.p, '2026-01-01')));
      okR(await setP(two('60', '40', fx.p, '2026-12-01')));
      const owner0037 = [{ f: '2026-01-01', t: '2026-11-30', a: fx.p, l: null }, { f: '2026-12-01', t: null, a: fx.p, l: null }];
      expect(rules(boat)).toEqual(owner0037);
      okR(await cutoverApply(sql, fx.sa, { boat }));
      const cut = [{ f: '2026-01-01', t: '2026-11-30', a: fx.p, l: null }, { f: '2026-12-01', t: null, a: null, l: fx.p }];
      expect(rules(boat)).toEqual(cut);
      // aynı tarihle düzeltme (0037'de olur; eskiden _cutover_unsplit sahibin 12-01 satırını 01-01 satırına katıyordu → rule:2026-12-01:2)
      const fix1 = await setP(two('70', '30', fx.p, '2026-12-01'));
      expect(err(fix1).message, JSON.stringify((fix1 as any).error ?? null)).toBeUndefined();
      expect(okR(fix1).replaced).toBe(true);
      expect(rules(boat)).toEqual(cut);
      expect(violation(boat)).toBeNull();
      // revert: kesiği geri alır ama sahibin dönem sınırını (12-01) birleştirmez → 0037 durumu aynen
      expect(okR(await cutoverApply(sql, fx.sa, { boat, action: 'revert' })).boats[0].changed).toBe(true);
      expect(rules(boat)).toEqual(owner0037);
      expect(violation(boat)).toBeNull();
      // revert sonrası (0037 eşdeğeri yol, kesik yok) aynı dönem yine düzeltilir; kural sayısı 2 kalır
      okR(await setP(two('70', '30', fx.sa, '2026-12-01')));
      expect(rules(boat)).toEqual([{ f: '2026-01-01', t: '2026-11-30', a: fx.p, l: null }, { f: '2026-12-01', t: null, a: fx.sa, l: null }]);
      expect(violation(boat)).toBeNull();
      // kesiğin kendi açtığı satırın (dönem sınırı olmayan gün) revert'te birleşmesi (8)'de: CONSTANTINE tek satıra döner
    } finally {
      su(['-c', `delete from fin.settlement_rule where boat_id = '${boat}'; delete from fin.partnership where boat_id = '${boat}';
                 delete from public.boats where id = '${boat}'`], true);
    }
  });

  it('(11) inceleme: geçiş günü başlayan sahip dönemi → apply → revert (düzeltmesiz) 0037 durumunu verir; sonra düzeltme olur', async () => {
    const boat = randomUUID();
    await sql`insert into boats(id, name) values (${boat}::uuid, ${'FX-F8S-' + boat.slice(0, 8)})`;
    const two = (pA: string, pB: string, absorb: string, from: string) => ({ boat_id: boat, valid_from: from, absorb_to_profile_id: absorb,
      partners: [{ profile_id: fx.p, pct: pA }, { profile_id: fx.sa, pct: pB }] });
    try {
      okR(await setP(two('50', '50', fx.sa, '2026-01-01')));
      okR(await setP(two('40', '60', fx.sa, '2026-12-01')));
      const owner0037 = [{ f: '2026-01-01', t: '2026-11-30', a: fx.sa, l: null }, { f: '2026-12-01', t: null, a: fx.sa, l: null }];
      okR(await cutoverApply(sql, fx.sa, { boat }));
      okR(await cutoverApply(sql, fx.sa, { boat, action: 'revert' }));
      expect(rules(boat)).toEqual(owner0037);
      const fix = await setP(two('45', '55', fx.sa, '2026-12-01'));
      expect(err(fix).message, JSON.stringify((fix as any).error ?? null)).toBeUndefined();
      expect(rules(boat)).toEqual(owner0037);
      expect(violation(boat)).toBeNull();
    } finally {
      su(['-c', `delete from fin.settlement_rule where boat_id = '${boat}'; delete from fin.partnership where boat_id = '${boat}';
                 delete from public.boats where id = '${boat}'`], true);
    }
  });
});
