/**
 * PARCA-F5 §8.3 (fin-fx-settings-pg), S3 — döviz ayarları ve para birimleri (gerçek PG; constantine_user + claim, sahip).
 *   S-1 settings_set yalnız yönetici; doğrulama sınırları. S-2 her değişiklik audit.change'te (aktör = çağıran).
 *   S-3 sahibin geri alması önceki değeri döndürür (audit.undo_apply). S-4 eklenen ve kullanılan para biriminin geri alınması FK ile
 *   temiz reddedilir, kullanılmayanınki geçer.
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, setOwner, clearOwner, commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, loadFinFx, newBooking, finCall, istDay, ingestBulletin, expectErr, type FinFx, type FinOut,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F5 ayarlar ve para birimleri (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const as = (uid: string, q: string, params: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const preview = async (uid: string, t: object) => (await as(uid, `select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify(t)]))[0].r;
  const apply = async (uid: string, t: object, token: string) =>
    (await as(uid, `select audit.undo_apply($1::text::jsonb, $2, false, false, 'test') as r`, [JSON.stringify(t), token]))[0].r;

  beforeAll(async () => {
    installFx();
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    await ingestBulletin(sql, { date: istDay(-1) });
    clearOwner();
    setOwner(fx.u.sa);
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    clearOwner();
    await sql?.end({ timeout: 5 });
    uninstallFx();
  }, 120_000);

  it('S-1: settings_set yalnız yönetici; sınırlar; değişmeyen değer yazılmaz; settings herkese', async () => {
    for (const t of ['partner', 'accountant', 'captain', 'crew'] as const) {
      const r = await finCall(sql, fx.u[t], 'settings_set', { fx_margin_pct: '2' });
      expect(r.ok).toBe(false);
      expect((r as any).error?.constraint_name).toBe('crm_guard_fin_role');
    }
    for (const [k, v] of [['fx_margin_pct', '10.01'], ['fx_margin_pct', '-1'], ['card_fee_individual_pct', '30.5'], ['card_fee_corporate_pct', '1.234'],
      ['card_fee_individual_channels', ['nope']], ['card_fee_individual_channels', ['00000000-0000-4000-8000-00000000abcd']]] as const) {
      const r = await finCall(sql, fx.u.sa, 'settings_set', { [k]: v });
      expectErr(r, 'P0001', 'bad_setting', expect);
      expect(JSON.parse((r as any).error.detail)).toEqual({ key: k });
    }
    const n0 = suJson<number>(`select count(*) from audit.change where table_schema = 'fin' and table_name = 'setting'`);
    ok(await finCall(sql, fx.u.sa, 'settings_set', { fx_margin_pct: '1' }));                 // değişmedi → yazılmaz
    expect(suJson<number>(`select count(*) from audit.change where table_schema = 'fin' and table_name = 'setting'`)).toBe(n0);
    const s = ok(await finCall(sql, fx.u.sa, 'settings_set', { fx_margin_pct: '1.5', card_fee_individual_pct: '12' }));
    expect(s).toMatchObject({ fx_margin_pct: 1.5, card_fee_individual_pct: 12, card_fee_corporate_pct: 5, updated_by: fx.u.sa });
    const [crew] = await as(fx.u.crew, 'select fin.settings() as r');
    expect(crew.r).toMatchObject({ fx_margin_pct: 1.5, card_fee_individual_pct: 12, card_fee_individual_channels: [] });
  });

  it('S-2/S-3: değişiklik geçmişinde (aktör çağıran); sahip geri alması önceki değeri döndürür', async () => {
    const [r] = await commitAs(sql, fx.u.sa, (tx) => tx.unsafe(`select fin.settings_set('{"fx_margin_pct":"2.25"}'::jsonb) as r, txid_current()::bigint as txid`) as Promise<any[]>);
    expect(r.r.fx_margin_pct).toBe(2.25);
    const ch = suJson<any>(`select to_json(c) from (select id, actor_id::text, op, old_values->'value' as o, new_values->'value' as n from audit.change
      where table_schema = 'fin' and table_name = 'setting' and row_key = 'fx_margin_pct' order by id desc limit 1) c`);
    expect(ch).toMatchObject({ actor_id: fx.u.sa, op: 'U', o: 1.5, n: 2.25 });
    const p = await preview(fx.u.sa, { change_id: Number(ch.id) });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    const u = await apply(fx.u.sa, { change_id: Number(ch.id) }, p.preview_token);
    expect(u.ok, JSON.stringify(u)).toBe(true);
    expect(suJson<number>(`select fin._setting_num('fx_margin_pct')`)).toBe(1.5);
    ok(await finCall(sql, fx.u.sa, 'settings_set', { fx_margin_pct: '1', card_fee_individual_pct: '10' }));
  });

  it('S-4: eklenen ve kullanılan para biriminin geri alınması FK ile temiz reddedilir; kullanılmayanınki geçer', async () => {
    ok(await finCall(sql, fx.u.sa, 'currency_set', { code: 'CHF' }));
    ok(await finCall(sql, fx.u.sa, 'currency_set', { code: 'SEK' }));
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    su(['-c', `update public.bookings set currency = 'CHF', exchange_rate = 59 where id = '${b}'`]);
    const idOf = (code: string) => suJson<number>(`select id from audit.change where table_schema = 'fin' and table_name = 'currency' and op = 'I'
      and row_key = '${code}' order by id desc limit 1`);
    const chf = idOf('CHF');
    const p = await preview(fx.u.sa, { change_id: chf });
    let rejected = !p.ok;
    if (p.ok) {
      try {
        const u = await apply(fx.u.sa, { change_id: chf }, p.preview_token);
        rejected = !u.ok;
      } catch (e: any) {
        rejected = /foreign key|23503|violates/.test(String(e?.message)) || e?.code === '23503';
      }
    }
    expect(rejected).toBe(true);
    expect(suJson<number>(`select count(*) from fin.currency where code = 'CHF'`)).toBe(1);
    const sek = idOf('SEK');
    const p2 = await preview(fx.u.sa, { change_id: sek });
    expect(p2.ok, JSON.stringify(p2)).toBe(true);
    const u2 = await apply(fx.u.sa, { change_id: sek }, p2.preview_token);
    expect(u2.ok, JSON.stringify(u2)).toBe(true);
    expect(suJson<number>(`select count(*) from fin.currency where code = 'SEK'`)).toBe(0);
    su(['-c', `update public.bookings set currency = 'TRY', exchange_rate = 1 where id = '${b}'`]);
  });
});
