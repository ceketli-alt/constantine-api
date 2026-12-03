/**
 * SPEC-FIN §2.5, PARCA-F6 §3.5, §7.2 T-9 — sahip geri alması ile %100 değişmezi (gerçek PG; constantine_user + sahip claim'i).
 *   {txid} (dönem 2'yi açan işlem) → önceki hal, değişmez korunur; {client_batch} → geçer;
 *   {change_id} (dönem 2'nin tek INSERT'i / dönem 1'in kapanış UPDATE'i) → audit.undo_apply işlemi COMMIT'te reddedilir
 *   (42501 crm_guard_fin_partnership_invariant ya da 23P01 dışlama), tablo değişmez; sahip uçlarının eşlemesi 409.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { openPg } from './docs-pg-helpers.js';
import { suJson, setOwner, clearOwner, commitAs, loadOwnerFx, type OwnerFx } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installPartnership, uninstallPartnership } from './fin-pg-helpers.js';
import { mapOwnerDbError } from '../owner/routes.js';

describe.skipIf(!FIN_PG_ENABLED)('F6 ortaklık × sahip geri alması (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: OwnerFx;
  let owner = '';
  let A = '';
  let B = '';
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    installPartnership();
    sql = await openPg(4);
    clearOwner();
    fx = await loadOwnerFx(sql, suffix);
    owner = fx.u.sa;
    A = fx.u.partner;
    B = fx.u.accountant;
    setOwner(owner);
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

  const setP = (body: unknown, clientBatch?: string) => commitAs(sql, owner, async (tx) => {
    if (clientBatch) await tx`select set_config('audit.client_batch', ${clientBatch}, true)`;
    return tx.unsafe('select fin.partnership_set($1::text::jsonb) as r, txid_current()::bigint as txid', [JSON.stringify(body)]);
  }) as Promise<any[]>;
  const as = (q: string, params: unknown[] = []) => commitAs(sql, owner, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const preview = async (t: object) => (await as(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify(t)]))[0].r;
  const apply = async (t: object, token: string) =>
    (await as(`select audit.undo_apply($1::text::jsonb, $2, false, false, 'test') as r`, [JSON.stringify(t), token]))[0].r;
  const rows = (boat: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('p', partner_profile_id, 'pct', pct::text,
      'f', valid_from::text, 't', valid_to::text) order by valid_from, sort_order), '[]') from fin.partnership where boat_id = '${boat}'`);
  const rules = (boat: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('f', valid_from::text, 't', valid_to::text,
      'a', absorb_to_profile_id) order by valid_from), '[]') from fin.settlement_rule where boat_id = '${boat}'`);
  const P1 = (boat: string) => ({ boat_id: boat, valid_from: '2026-07-01', absorb_to_profile_id: B,
    partners: [{ profile_id: A, pct: '50' }, { profile_id: B, pct: '50' }] });
  const P2 = (boat: string) => ({ boat_id: boat, valid_from: '2026-07-15', absorb_to_profile_id: A,
    partners: [{ profile_id: A, pct: '60' }, { profile_id: B, pct: '40' }] });

  it('{txid}: dönem 2\'yi açan işlem geri alınır → tek dönem, valid_to null; değişmez korunur', async () => {
    const boat = fx.alpha;
    await setP(P1(boat));
    const one = { r: rows(boat), k: rules(boat) };
    const [r2] = await setP(P2(boat));
    expect(rows(boat)).toHaveLength(4);
    const p = await preview({ txid: Number(r2.txid) });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    const u = await apply({ txid: Number(r2.txid) }, p.preview_token);
    expect(u.ok, JSON.stringify(u)).toBe(true);
    expect(rows(boat)).toEqual(one.r);
    expect(rules(boat)).toEqual(one.k);
    expect(rows(boat).every((x: any) => x.t === null)).toBe(true);
    expect(suJson(`select to_json(fin._pship_violation('${boat}'))`)).toBeNull();
  });

  it('{change_id}: dönem 2\'nin tek INSERT\'i ve dönem 1\'in kapanış UPDATE\'i → COMMIT\'te reddedilir, tablo değişmez; sahip ucu 409', async () => {
    const boat = fx.alpha;
    await setP(P2(boat));
    const before = { r: rows(boat), k: rules(boat) };
    const ins = suJson<any>(`select to_json(c) from audit.change c where table_schema = 'fin' and table_name = 'partnership' and op = 'I'
      and new_values->>'boat_id' = '${boat}' and new_values->>'partner_profile_id' = '${A}' and new_values->>'valid_from' = '2026-07-15'
      order by id desc limit 1`);
    // UPDATE satırı yalnız değişen sütunları taşır: dönem 1'deki A satırının row_key'i ile bulunur
    const p1a = suJson<string>(`select to_json(id::text) from fin.partnership where boat_id = '${boat}' and partner_profile_id = '${A}'
      and valid_from = '2026-07-01'`);
    const upd = suJson<any>(`select to_json(c) from audit.change c where table_schema = 'fin' and table_name = 'partnership' and op = 'U'
      and row_key = '${p1a}' and new_values->>'valid_to' = '2026-07-14' order by id desc limit 1`);
    expect(ins?.id && upd?.id).toBeTruthy();

    for (const [ch, expected] of [[ins, ['crm_guard_fin_partnership_invariant']], [upd, ['crm_guard_fin_partnership_invariant', 'partnership_no_overlap']]] as const) {
      const p = await preview({ change_id: ch.id });
      expect(p.ok, JSON.stringify(p)).toBe(true);   // önizleme tetikleyici çalıştırmaz: reddi öngöremez
      let err: any = null;
      try { await apply({ change_id: ch.id }, p.preview_token); } catch (e) { err = e; }
      expect(err, 'undo_apply COMMIT\'te reddedilmeliydi').not.toBeNull();
      expect(expected).toContain(err.constraint_name);
      const m = mapOwnerDbError(err);
      expect(m.status).toBe(409);
      expect(['guard_rejected', 'exclusion_conflict']).toContain(m.body.code);
      if (m.body.code === 'guard_rejected') expect(String(m.body.message)).toContain('Ortaklık tablosu tutarsız kalır');
      expect({ r: rows(boat), k: rules(boat) }).toEqual(before);
    }
  });

  it('{client_batch}: formdan gelen grup geri alınır', async () => {
    const boat = fx.beta;
    await setP(P1(boat));
    const one = rows(boat);
    const cb = randomUUID();
    await setP(P2(boat), cb);
    const p = await preview({ client_batch: cb });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    const u = await apply({ client_batch: cb }, p.preview_token);
    expect(u.ok, JSON.stringify(u)).toBe(true);
    expect(rows(boat)).toEqual(one);
    expect(suJson(`select to_json(fin._pship_violation('${boat}'))`)).toBeNull();
  });
});
