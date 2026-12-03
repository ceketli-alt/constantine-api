/**
 * PARCA-F5 §3.3, §8.3 (fin-fx-agency-pg), spec §14 S4-1 — acente onayıyla açılan rezervasyonun para birimi (gerçek PG).
 *   A-1 GUC yok → yazılan rezervasyon satırı (bütün sütunlar) ve audit.change satırı 0036 öncesiyle birebir (TRY / 1 / 0).
 *   A-2 GUC 'EUR' + bülten → EUR, kur = döviz alışı (marj yok), total_price_try = round(fiyat × kur, 2); bülten yok → EUR / 1 / 0.
 *   A-3 0036 kuruluyken 0031 up/down gövdeye dokunmaz ("zaten uygulanmış"); 0036 down gövdeyi bayt bayt geri verir (CRLF ve LF).
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, commitAs } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, installFx, uninstallFx, loadFinFx, istDay, ingestBulletin, type FinFx } from './fin-pg-helpers.js';

const APR = 'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)';
const APR_H = `create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to 'public'`;
const src = () => suJson<string>(`select to_json(prosrc) from pg_proc where oid = to_regprocedure('${APR}')`);
function setBody(expr: string): void {
  su(['-c', `do $$ declare s text := (select prosrc from pg_proc where oid = to_regprocedure('${APR}')); begin
    execute ${"'"}${APR_H.replace(/'/g, "''")}${"'"} || ' as ' || quote_literal(${expr}); end $$;`]);
}
const f = (n: string) => path.join(MIG, n);
const TAG = `F5A${Date.now().toString(36).toUpperCase()}`;

describe.skipIf(!FIN_PG_ENABLED)('F5 S4-1 acente onayı para birimi (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let boat = '';
  let agency = '';

  const approve = async (price: number, guc: string | null) => {
    const ar = randomUUID();
    await sql`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, notes)
              values (${ar}::uuid, ${agency}::uuid, ${boat}::uuid, '2031-06-02', '10:00', 2, 3, ${'Misafir ' + TAG}, ${'not ' + TAG})`;
    const r = await commitAs(sql, fx.u.sa, async (tx: any) => {
      if (guc) await tx`select set_config('cy.fin_fx_agency', ${guc}, true)`;
      return tx`select public._rpc0020_approve_agency_request(${ar}::uuid, ${price}, null, ${fx.u.sa}::uuid)::text as id`;
    });
    const id = (r as any[])[0].id as string;
    const [b] = await sql`select to_jsonb(b) - 'id' - 'created_at' - 'updated_at' as j, currency, exchange_rate::text as rate,
                                 total_price_try::text as tpt, our_share::text as os, our_share_try::text as ost
                            from bookings b where id = ${id}::uuid`;
    const audit = suJson<any>(`select new_values - 'id' - 'created_at' - 'updated_at' from audit.change
      where table_schema = 'public' and table_name = 'bookings' and op = 'I' and row_key = '${id}' order by id desc limit 1`);
    return { id, ...(b as any), audit };
  };

  beforeAll(async () => {
    if (suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)) uninstallFx();
    installFin(true);
    sql = await openPg(3);
    fx = await loadFinFx(sql);
    boat = randomUUID(); agency = randomUUID();
    await sql`insert into boats(id, name) values (${boat}::uuid, ${'FX-F5A-' + TAG})`;
    await sql`insert into agencies(id, name, phone) values (${agency}::uuid, ${TAG + ' acente'}, '+90 000 000 00 00')`;
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await sql`delete from agency_requests where boat_id = ${boat}::uuid`;
      await sql`delete from bookings where boat_id = ${boat}::uuid`;
      await sql`delete from agencies where id = ${agency}::uuid`;
      await sql`delete from boats where id = ${boat}::uuid`;
    } finally {
      await sql?.end({ timeout: 5 });
      uninstallFx();
    }
  }, 120_000);

  it('A-1: GUC yok → satır ve değişiklik geçmişi 0036 öncesiyle birebir (TRY / 1 / 0)', async () => {
    const before = await approve(700, null);
    expect(before.audit).toBeTruthy();
    installFx();
    await ingestBulletin(sql, { date: istDay(-1) });
    const after = await approve(700, null);
    expect(after.j).toEqual(before.j);
    expect(after.audit).toEqual(before.audit);
    expect([after.currency, after.rate, after.tpt]).toEqual(['TRY', '1.0000', '0.00']);
  });

  it('A-2: GUC EUR + bülten → EUR, döviz alışı, TL karşılığı; our_share 0 kalır; bülten yok → EUR / 1 / 0', async () => {
    installFx();
    if (suJson<number>(`select count(*) from fin.fx_rate`) === 0) await ingestBulletin(sql, { date: istDay(-1) });
    const a = await approve(700, 'EUR');
    expect([a.currency, a.rate, a.tpt, a.os, a.ost]).toEqual(['EUR', '55.1439', '38600.73', '0.00', '0.00']);
    // bilinmeyen kod → EUR
    expect((await approve(100, 'XYZ')).currency).toBe('EUR');
    su(['-c', 'alter table fin.fx_rate disable trigger user; delete from fin.fx_rate; alter table fin.fx_rate enable trigger user']);
    const n = await approve(700, 'EUR');
    expect([n.currency, n.rate, n.tpt]).toEqual(['EUR', '1.0000', '0.00']);
  });

  it('A-3: 0036 kuruluyken 0031 up/down gövdeye dokunmaz; 0036 down gövdeyi bayt bayt geri verir (CRLF ve LF)', () => {
    installFx();
    const g36 = src();
    expect(g36).toContain("cy.fin_fx_agency");
    su(['-f', f('0031_fin_categories.sql')]);
    expect(src()).toBe(g36);
    su(['-f', f('0031_fin_categories.down.sql')]);
    expect(src()).toBe(g36);
    const check = (eol: string) => {
      uninstallFx();
      installFin(true);
      const g0 = src();
      expect(g0.includes('cy.fin_fx_agency')).toBe(false);
      if (eol === '\r\n') expect(g0.includes('\r\n')).toBe(true);
      else expect(g0.includes('\r')).toBe(false);
      installFx();
      const g1 = src();
      expect(g1.split(eol).length).toBe(g0.split(eol).length);
      su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);
      expect(src()).toBe(g0);
      su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);       // ikinci down: 'zaten uygulanmış'
      expect(src()).toBe(g0);
      installFx();
    };
    check('\r\n');
    uninstallFx();
    installFin(true);
    setBody(`replace(s, E'\\r\\n', E'\\n')`);
    try {
      check('\n');
    } finally {
      if (suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)) su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);
      setBody(`replace(s, E'\\n', E'\\r\\n')`);
    }
    expect(src().includes('\r\n')).toBe(true);
  }, 240_000);
});
