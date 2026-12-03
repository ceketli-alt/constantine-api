/**
 * PARCA-F5 §4, §8.3 (fin-fx-collect-pg) — döviz tahsilatı (gerçek PG). Bülten: örnek dosyanın değerleri D−1 tarihiyle;
 * D = İstanbul bugünü; marj %1 (tohum). Beklenen değerler §4.2 R-1…R-14 (birebir).
 *   C-1 R-1…R-9 satır alanları; C-2 kur farkı (R-12, R-13); C-3 bahşiş S'ye ve rezervasyon sütunlarına girmez;
 *   C-4 para üstü; C-5 kart farkı; C-6 elle kur; C-7 expect → rate_changed; C-8 tekrar ve 10 dk uyarısı;
 *   C-9 grup ters kaydı (ertesi gün kuru farklıyken de toplamlar sıfır), F1 reverse grup bacağını reddeder;
 *   C-10 doğrudan yazma bekçisi; C-11 para birimi listesi; C-12 GBP rezervasyonda karışık tahsilatla paid;
 *   C-13 para üstü önerisi change_currency ipucuyla.
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, asClaim, inTx, expectGuard } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, loadFinFx, newBooking, finCall, key, istDay, cols, movements, ingestBulletin, expectErr,
  type FinFx, type FinOut,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F5 döviz tahsilatı (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  let D = '';
  let Dm1 = '';
  let chInd = '';

  const nb = (o: { price: number; currency?: string; rate?: number; channel?: string | null }) =>
    newBooking(sql, { boat: fx.alpha, price: o.price, currency: (o.currency ?? 'TRY') as any, rate: o.rate ?? 1 }).then((id) => {
      if (o.channel) su(['-c', `update public.bookings set channel_id = '${o.channel}' where id = '${id}'`]);
      return id;
    });
  const cfx = (uid: string, booking: string, amount: string, extra: Record<string, unknown> = {}): Promise<FinOut> =>
    finCall(sql, uid, 'collect_fx', { booking_id: booking, amount, method: 'cash', client_key: key(), ...extra });
  const quote = (uid: string, booking: string, amount: string, extra: Record<string, unknown> = {}) =>
    finCall(sql, uid, 'collect_quote', { booking_id: booking, amount, method: 'cash', ...extra });
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const leg = (r: any, kind: string) => (r.legs as any[]).find((x) => x.kind === kind);
  const pick = (m: any) => ({
    amount_minor: Number(m.amount_minor), amount_try_minor: Number(m.amount_try_minor), amount_bc_minor: Number(m.amount_bc_minor),
    currency: m.currency, rate: String(m.rate), rate_source: m.rate_source,
  });
  /** claim'li tek değer (ledger_fx(uuid), fx_latest()) */
  const callSql = async (uid: string, text: string, params: unknown[] = []): Promise<FinOut> => {
    try {
      const r = await sql.begin(async (tx: any) => {
        await tx`select set_config('request.jwt.claim.sub', ${uid}, true)`;
        await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
        return (await tx.unsafe(text, params))[0]?.r;
      });
      return { ok: true, r };
    } catch (e) { return { ok: false, error: e }; }
  };
  const ledgerFx = (uid: string, b: string) => callSql(uid, 'select fin.ledger_fx($1::uuid) as r', [b]);
  const S = (b: string) => suJson<number>(`select (fin.expected_summary('${b}') ->> 'S')::bigint`);

  beforeAll(async () => {
    installFx();
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    D = istDay(0);
    Dm1 = istDay(-1);
    await ingestBulletin(sql, { date: Dm1 });
    chInd = randomUUID();
    await sql`insert into channels(id, name) values (${chInd}::uuid, ${'FX F5 Direkt ' + chInd.slice(0, 6)})`;
    ok(await finCall(sql, fx.u.sa, 'settings_set', { card_fee_individual_channels: [chInd] }));
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    try {
      await sql`update bookings set channel_id = null where channel_id = ${chInd}::uuid`;
      await sql`delete from channels where id = ${chInd}::uuid`;
    } finally {
      await sql?.end({ timeout: 5 });
      uninstallFx();
    }
  }, 120_000);

  it('C-1 R-1/R-9: TRY rez. €100 nakit (alış −%1) ve bahşiş €10 (değerleme, S değişmez)', async () => {
    const b = await nb({ price: 10000 });
    const r = ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', tip: { amount: '10', currency: 'EUR' } }));
    const c = leg(r, 'collection');
    expect(pick(c)).toEqual({ amount_minor: 10000, amount_try_minor: 545542, amount_bc_minor: 545542, currency: 'EUR', rate: '54.554247', rate_source: 'tcmb_cash_buy' });
    expect(c).toMatchObject({ rate_base: 55.1053, margin_pct: 1, bulletin_date: Dm1 });
    expect(c.rate_fetched_at).toBeTruthy();
    const t = leg(r, 'tip');
    expect(pick(t)).toEqual({ amount_minor: 1000, amount_try_minor: 55105, amount_bc_minor: 55105, currency: 'EUR', rate: '55.1053', rate_source: 'tcmb_cash_buy' });
    expect(t.margin_pct).toBe(0);
    expect(t.pair_id).toBe(c.pair_id);
    expect(S(b)).toBe(545542);
    expect((await cols(sql, b)).payment_status).toBe('deposit');
  });

  it('C-1 R-2/R-3/R-4 + C-2 R-12/R-13: EUR rez. (kur 54) ₺ nakit, € kart, $ havale; kur farkı', async () => {
    const b2 = await nb({ price: 500, currency: 'EUR', rate: 54 });
    const r2 = ok(await cfx(fx.u.sa, b2, '10000', { currency: 'TRY' }));
    expect(pick(r2.movement)).toEqual({ amount_minor: 1000000, amount_try_minor: 1000000, amount_bc_minor: 17896, currency: 'TRY', rate: '55.879361', rate_source: 'tcmb_cash_sell' });
    expect(r2.movement.pair_id).toBeNull();
    const b3 = await nb({ price: 500, currency: 'EUR', rate: 54 });
    const r3 = ok(await cfx(fx.u.sa, b3, '200', { method: 'card' }));
    expect(pick(r3.movement)).toEqual({ amount_minor: 20000, amount_try_minor: 1102878, amount_bc_minor: 20000, currency: 'EUR', rate: '55.1439', rate_source: 'tcmb_fx_buy' });
    expect(r3.movement.margin_pct).toBe(0);
    expect(r3.legs).toHaveLength(1);                                    // ilk ödeme kartla → kart farkı yok
    const b4 = await nb({ price: 500, currency: 'EUR', rate: 54 });
    const r4 = ok(await cfx(fx.u.sa, b4, '100', { currency: 'USD', method: 'transfer' }));
    expect(pick(r4.movement)).toEqual({ amount_minor: 10000, amount_try_minor: 502600, amount_bc_minor: 9008, currency: 'USD', rate: '50.260023', rate_source: 'tcmb_fx_buy' });
    expect(r4.movement).toMatchObject({ bc_rate: 55.795632, bc_rate_source: 'tcmb_fx_sell', bc_rate_base: 55.2432, margin_pct: 1 });
    // C-2: kur farkı (ledger_fx)
    const l2 = ok(await ledgerFx(fx.u.sa, b2));
    expect(l2.rows[0].fx_diff_try_minor).toBe(33616);
    expect(l2.fx.fx_diff_try_minor).toBe(33616);
    const l3 = ok(await ledgerFx(fx.u.captain, b3));
    expect(l3.rows[0].fx_diff_try_minor).toBe(22878);
    // F1 satırı (rezervasyon kuru) → null; TRY rezervasyonda 0
    const bF1 = await nb({ price: 500, currency: 'EUR', rate: 54 });
    ok(await finCall(sql, fx.u.sa, 'collect', { booking_id: bF1, amount: '50', method: 'cash', client_key: key() }));
    expect(ok(await ledgerFx(fx.u.sa, bF1)).rows[0].fx_diff_try_minor).toBeNull();
    const bT = await nb({ price: 10000 });
    ok(await cfx(fx.u.sa, bT, '100', { currency: 'EUR' }));
    expect(ok(await ledgerFx(fx.u.sa, bT)).rows[0].fx_diff_try_minor).toBe(0);
  });

  it('C-1 R-5: GBP rez. ₺10.000 nakit → GBP efektif satış +%1', async () => {
    const b = await nb({ price: 500, currency: 'GBP', rate: 66 });
    const r = ok(await cfx(fx.u.sa, b, '10000', { currency: 'TRY' }));
    expect(pick(r.movement)).toEqual({ amount_minor: 1000000, amount_try_minor: 1000000, amount_bc_minor: 14905, currency: 'TRY', rate: '67.091472', rate_source: 'tcmb_cash_sell' });
  });

  it('C-1 R-6/R-7 + C-4: para üstü (öneri, bacak, S); kartta change_not_cash; para üstü ≥ giriş → bad_change', async () => {
    const b6 = await nb({ price: 3000 });
    const q6 = ok(await quote(fx.u.sa, b6, '100', { currency: 'EUR' }));
    expect(q6.change_suggest_minor).toBe(245542);
    expect(q6.remaining_in_currency_minor).toBe(Math.round(300000 / 54.554247));
    const r6 = ok(await cfx(fx.u.sa, b6, '100', { currency: 'EUR', change: { amount: '2455.42', currency: 'TRY' } }));
    const ch6 = leg(r6, 'change');
    expect(pick(ch6)).toEqual({ amount_minor: -245542, amount_try_minor: -245542, amount_bc_minor: -245542, currency: 'TRY', rate: '1', rate_source: 'booking' });
    expect(S(b6)).toBe(300000);
    expect((await cols(sql, b6)).payment_status).toBe('paid');
    const b7 = await nb({ price: 80, currency: 'EUR', rate: 54 });
    expect(ok(await quote(fx.u.sa, b7, '100')).change_suggest_minor).toBe(109108);
    const r7 = ok(await cfx(fx.u.sa, b7, '100', { change: { amount: '1091.08', currency: 'TRY' } }));
    expect(pick(leg(r7, 'change'))).toEqual({ amount_minor: -109108, amount_try_minor: -109108, amount_bc_minor: -2000, currency: 'TRY', rate: '54.554247', rate_source: 'tcmb_cash_buy' });
    expect(S(b7)).toBe(8000);
    expect((await cols(sql, b7)).payment_status).toBe('paid');
    const b8 = await nb({ price: 100, currency: 'EUR', rate: 54 });
    expectErr(await cfx(fx.u.sa, b8, '100', { method: 'card', change: { amount: '10', currency: 'TRY' } }), 'P0001', 'change_not_cash', expect);
    expectErr(await cfx(fx.u.sa, b8, '10', { change: { amount: '10', currency: 'EUR' } }), 'P0001', 'bad_change', expect);
    expectErr(await cfx(fx.u.sa, b8, '10', { change: { amount: '1000', currency: 'TRY' } }), 'P0001', 'bad_change', expect);
    expect(await movements(sql, b8)).toHaveLength(0);
  });

  it('C-1 R-8 + C-5: kart farkı yalnız kalan ödemesinde; bireysel %10 / kurumsal %5; tayfa değiştiremez, kaptan değiştirir; oran 0 → satır yok; S\'ye girmez', async () => {
    const b = await nb({ price: 500, currency: 'EUR', rate: 54, channel: chInd });
    ok(await cfx(fx.u.sa, b, '100'));
    const q = ok(await quote(fx.u.sa, b, '400', { method: 'card' }));
    expect(q.card_fee_default).toEqual({ apply: true, segment: 'individual', pct: 10 });
    const r = ok(await cfx(fx.u.sa, b, '400', { method: 'card' }));
    const f = leg(r, 'card_fee');
    expect(pick(f)).toEqual({ amount_minor: 4000, amount_try_minor: 220576, amount_bc_minor: 4000, currency: 'EUR', rate: '55.1439', rate_source: 'tcmb_fx_buy' });
    expect(f).toMatchObject({ fee_pct: 10, fee_segment: 'individual', method: 'card' });
    expect(S(b)).toBe(50000);
    expect((await cols(sql, b)).payment_status).toBe('paid');
    // kurumsal
    const bc = await nb({ price: 500, currency: 'EUR', rate: 54 });
    ok(await cfx(fx.u.sa, bc, '100'));
    expect(leg(ok(await cfx(fx.u.sa, bc, '400', { method: 'card' })), 'card_fee').amount_minor).toBe(2000);
    // ilk ödeme kartla → yok
    const b1 = await nb({ price: 500, currency: 'EUR', rate: 54 });
    expect(ok(await cfx(fx.u.crew, b1, '100', { method: 'card' })).legs).toHaveLength(1);
    // tayfa kalan ödemesinde kapatamaz (403), kaptan kapatır
    expectGuard({ ok: false, error: (await cfx(fx.u.crew, b1, '100', { method: 'card', card_fee: { apply: false } }) as any).error },
      'crm_guard_fin_card_fee', expect);
    expect(ok(await cfx(fx.u.captain, b1, '100', { method: 'card', card_fee: { apply: false } })).legs).toHaveLength(1);
    // tayfa varsayılanı aynen gönderebilir
    expect(leg(ok(await cfx(fx.u.crew, b1, '50', { method: 'card', card_fee: { apply: true, segment: 'corporate' } })), 'card_fee').amount_minor).toBe(250);
    // nakitte apply → card_fee_not_card
    expectErr(await cfx(fx.u.sa, b1, '10', { card_fee: { apply: true } }), 'P0001', 'card_fee_not_card', expect);
    // oran 0 → satır yok
    ok(await finCall(sql, fx.u.sa, 'settings_set', { card_fee_corporate_pct: '0' }));
    expect(ok(await cfx(fx.u.sa, b1, '20', { method: 'card' })).legs).toHaveLength(1);
    ok(await finCall(sql, fx.u.sa, 'settings_set', { card_fee_corporate_pct: '5' }));
  });

  it('C-3: bahşiş S\'ye ve hiçbir rezervasyon ödeme sütununa girmez (bahşişsiz aynı tahsilatla birebir)', async () => {
    const a = await nb({ price: 1000 });
    const b = await nb({ price: 1000 });
    ok(await cfx(fx.u.captain, a, '400'));
    ok(await cfx(fx.u.captain, b, '400', { tip: { amount: '50' } }));
    const ca = await cols(sql, a); const cb = await cols(sql, b);
    const strip = (c: any) => ({ ...c, payment_date: null, deposit_date: null });
    expect(strip(cb)).toEqual(strip(ca));
    expect(S(a)).toBe(S(b));
    const t = (await movements(sql, b)).find((m: any) => m.kind === 'tip');
    expect(t).toMatchObject({ kind: 'tip', amount_minor: '5000', currency: 'TRY', holder_profile_id: fx.u.captain });
  });

  it('C-6: elle kur — tayfa 403; kaptan → manual (kişi, saat, marj yok); %10 sapma → manual_rate_far, onayla geçer; bülten yokken bozdurma rate_unavailable, aynı para birimi rezervasyon kuru', async () => {
    const b = await nb({ price: 500, currency: 'EUR', rate: 54 });
    expectGuard({ ok: false, error: (await cfx(fx.u.crew, b, '1000', { currency: 'TRY', manual_rates: { EUR: '55.5' } }) as any).error },
      'crm_guard_fin_manual_rate', expect);
    const r = ok(await cfx(fx.u.captain, b, '1000', { currency: 'TRY', manual_rates: { EUR: '55.5' } }));
    expect(pick(r.movement)).toEqual({ amount_minor: 100000, amount_try_minor: 100000, amount_bc_minor: Math.round(100000 / 55.5), currency: 'TRY', rate: '55.5', rate_source: 'manual' });
    expect(r.movement).toMatchObject({ rate_entered_by: fx.u.captain, margin_pct: null, rate_base: 55.5 });
    expect(r.movement.rate_fetched_at).toBeTruthy();
    const far = await cfx(fx.u.captain, b, '1000', { currency: 'TRY', manual_rates: { EUR: '70' } });
    expectErr(far, 'P0001', 'manual_rate_far', expect);
    expect(JSON.parse((far as any).error.detail).far[0]).toMatchObject({ code: 'EUR' });
    ok(await cfx(fx.u.captain, b, '1000', { currency: 'TRY', manual_rates: { EUR: '70' }, manual_confirm: true, dup_ok: true }));
    // bülten yok
    su(['-c', `alter table fin.fx_rate disable trigger user; delete from fin.fx_rate; alter table fin.fx_rate enable trigger user`]);
    try {
      const u = await cfx(fx.u.sa, b, '1000', { currency: 'TRY', dup_ok: true });
      expectErr(u, 'P0001', 'rate_unavailable', expect);
      expect(JSON.parse((u as any).error.detail).needs_manual).toEqual(['EUR']);
      const same = ok(await cfx(fx.u.sa, b, '10'));
      expect(pick(same.movement)).toMatchObject({ rate: '54', rate_source: 'booking', amount_try_minor: 54000 });
      expect(same.movement.margin_pct).toBeNull();
    } finally {
      await ingestBulletin(sql, { date: Dm1 });
    }
  });

  it('C-7: expect farklı → rate_changed (409; detay yeni plan), satır yazılmaz; aynı → geçer', async () => {
    const b = await nb({ price: 500, currency: 'EUR', rate: 54 });
    const x = await cfx(fx.u.sa, b, '1000', { currency: 'TRY', expect: { rate: '55.1' } });
    expectErr(x, 'P0001', 'rate_changed', expect);
    expect(JSON.parse((x as any).error.detail).legs[0].rate).toBe(55.879361);
    expect(await movements(sql, b)).toHaveLength(0);
    ok(await cfx(fx.u.sa, b, '1000', { currency: 'TRY', expect: { rate: '55.879361' } }));
  });

  it('C-8: aynı client_key → aynı satırlar (bacaklar yeniden yazılmaz); 10 dakika uyarısı', async () => {
    const b = await nb({ price: 30000 });
    const body = { booking_id: b, amount: '100', currency: 'EUR', method: 'cash', client_key: key(), change: { amount: '100', currency: 'TRY' }, tip: { amount: '5' } };
    const r1 = ok(await finCall(sql, fx.u.sa, 'collect_fx', body));
    const r2 = ok(await finCall(sql, fx.u.sa, 'collect_fx', body));
    expect(r2.replay).toBe(true);
    expect(r2.legs.map((m: any) => m.id).sort()).toEqual(r1.legs.map((m: any) => m.id).sort());
    expect(await movements(sql, b)).toHaveLength(3);
    expectErr(await cfx(fx.u.sa, b, '100', { currency: 'EUR' }), 'P0001', 'possible_duplicate', expect);
    ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', dup_ok: true }));
  });

  it('C-9: grup ters kaydı — bütün bacaklar, S/özet önceki hal; ertesi gün kuru farklıyken Σ TL = 0, Σ kur farkı = 0; F1 reverse bacağı reddeder; pair\'siz satır F1 sonucu', async () => {
    const b = await nb({ price: 3000 });
    const before = await cols(sql, b);
    const r = ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', change: { amount: '2455.42', currency: 'TRY' }, tip: { amount: '10', currency: 'EUR' } }));
    expect(r.legs).toHaveLength(3);
    // F1 fin.reverse grup bacağını tek başına ters kaydedemez
    const f1 = await finCall(sql, fx.u.sa, 'reverse', { movement_id: leg(r, 'change').id, reason: 'deneme ters', client_key: key() });
    expectGuard({ ok: false, error: (f1 as any).error }, 'crm_guard_fin_pair', expect);
    // ertesi günün (bugünün) bülteni farklı
    await ingestBulletin(sql, { date: D, override: { EUR: { banknote_buy: '60.0000', banknote_sell: '61.0000' } } });
    try {
      const k = key();
      const rv = ok(await finCall(sql, fx.u.partner, 'reverse_fx', { movement_id: leg(r, 'tip').id, reason: 'yanlış giriş', client_key: k }));
      expect(rv.movements).toHaveLength(3);
      const rv2 = ok(await finCall(sql, fx.u.partner, 'reverse_fx', { movement_id: leg(r, 'tip').id, reason: 'yanlış giriş', client_key: k }));
      expect(rv2.replay).toBe(true);
      expect(rv2.movements).toHaveLength(3);
      const sums = suJson<any>(`select json_build_object('try', sum(amount_try_minor), 'bc', sum(amount_bc_minor), 'n', count(*)) from fin.movement where booking_id = '${b}'`);
      expect(sums).toEqual({ try: 0, bc: 0, n: 6 });
      const l = ok(await ledgerFx(fx.u.sa, b));
      expect(l.fx.fx_diff_try_minor).toBe(0);
      expect(l.fx.tips).toEqual([]);
      const after = await cols(sql, b);
      expect({ ...after, payment_date: null }).toEqual({ ...before, payment_date: null });
      expectErr(await finCall(sql, fx.u.sa, 'reverse_fx', { movement_id: leg(r, 'collection').id, reason: 'ikinci kez', client_key: key() }), 'P0001', 'already_reversed', expect);
    } finally {
      su(['-c', `alter table fin.fx_rate disable trigger user; delete from fin.fx_rate where bulletin_date = '${D}'; alter table fin.fx_rate enable trigger user`]);
    }
    // pair'siz satır: reverse_fx = F1 fin.reverse sonucu (aynı biçim)
    const b2 = await nb({ price: 10000 });
    const one = ok(await cfx(fx.u.sa, b2, '100', { currency: 'EUR' }));
    const rr = ok(await finCall(sql, fx.u.sa, 'reverse_fx', { movement_id: one.movement.id, reason: 'tek satır', client_key: key() }));
    expect(Object.keys(rr).sort()).toEqual(['movement', 'ok', 'summary']);
    expect(rr.movement).toMatchObject({ kind: 'reversal', amount_minor: -10000, rate_source: 'tcmb_cash_buy', margin_pct: 1 });
    // tayfa ters kaydedemez
    expectGuard({ ok: false, error: (await finCall(sql, fx.u.crew, 'reverse_fx', { movement_id: leg(r, 'tip').id, reason: 'tayfa ters', client_key: key() }) as any).error },
      'crm_guard_fin_role', expect);
  });

  it('C-10: doğrudan INSERT (cy.fin_api var, cy.fin_fx yok) → crm_guard_fin_direct; ters kayıtta F5 sütunu farklı → crm_guard_fin_reversal', async () => {
    const b = await nb({ price: 10000 });
    const r = ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR' }));
    await inTx(sql, async (tx) => {
      const ins = `select set_config('cy.fin_api', '1', true);
        insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
          cash_effect, holder_profile_id, pair_id, business_date, created_by, client_key)
        values ('tip', '${b}', 100, 'TRY', 1, 'booking', 100, 100, 'cash', true, '${fx.u.sa}', gen_random_uuid(), current_date, '${fx.u.sa}', gen_random_uuid())`;
      expectGuard(await asClaim(tx, fx.u.sa, ins), 'crm_guard_fin_direct', expect);
      const col = `select set_config('cy.fin_api', '1', true);
        insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
          cash_effect, business_date, created_by, client_key, rate_base, margin_pct, bulletin_date, rate_fetched_at)
        values ('collection', '${b}', 100, 'EUR', 55, 'tcmb_cash_buy', 5500, 5500, 'cash', true, current_date, '${fx.u.sa}', gen_random_uuid(), 55, 0, current_date - 1, now())`;
      expectGuard(await asClaim(tx, fx.u.sa, col), 'crm_guard_fin_direct', expect);
      const m = r.movement;
      const rev = `select set_config('cy.fin_api', '1', true), set_config('cy.fin_fx', '1', true);
        insert into fin.movement(kind, booking_id, amount_minor, currency, rate, rate_source, amount_try_minor, amount_bc_minor, method,
          cash_effect, holder_profile_id, reverses_id, reason, business_date, created_by, client_key, rate_base, margin_pct, bulletin_date, rate_fetched_at)
        values ('reversal', '${b}', -${m.amount_minor}, 'EUR', ${m.rate}, '${m.rate_source}', -${m.amount_try_minor}, -${m.amount_bc_minor}, 'cash', true,
          '${m.holder_profile_id}', '${m.id}', 'deneme', current_date, '${fx.u.sa}', gen_random_uuid(), ${m.rate_base}, 0, '${m.bulletin_date}', '${m.rate_fetched_at}')`;
      expectGuard(await asClaim(tx, fx.u.sa, rev), 'crm_guard_fin_reversal', expect);
    });
  });

  it('C-11: para birimi listesi — pasif → bad_currency; JPY/KWD exponent_not_supported; XDR bad_currency; bültende yok not_in_tcmb; CHF eklenir ve çalışır; ortak 403; TRY kapatılamaz', async () => {
    ok(await finCall(sql, fx.u.sa, 'currency_set', { code: 'GBP', active: false }));
    const bg = await nb({ price: 100, currency: 'EUR', rate: 54 });
    expectErr(await cfx(fx.u.sa, bg, '10', { currency: 'GBP' }), 'P0001', 'bad_currency', expect);
    ok(await finCall(sql, fx.u.sa, 'currency_set', { code: 'GBP', active: true }));
    const jpy = await finCall(sql, fx.u.sa, 'currency_set', { code: 'JPY' });
    expectErr(jpy, 'P0001', 'exponent_not_supported', expect);
    expect(JSON.parse((jpy as any).error.detail)).toEqual({ exponent: 0 });
    expectErr(await finCall(sql, fx.u.sa, 'currency_set', { code: 'KWD' }), 'P0001', 'exponent_not_supported', expect);
    expectErr(await finCall(sql, fx.u.sa, 'currency_set', { code: 'XDR' }), 'P0001', 'bad_currency', expect);
    expectErr(await finCall(sql, fx.u.sa, 'currency_set', { code: 'BGN' }), 'P0001', 'not_in_tcmb', expect);
    expectErr(await finCall(sql, fx.u.sa, 'currency_set', { code: 'TRY', active: false }), 'P0001', 'bad_currency', expect);
    expectGuard({ ok: false, error: (await finCall(sql, fx.u.partner, 'currency_set', { code: 'CHF' }) as any).error }, 'crm_guard_fin_role', expect);
    const l = ok(await finCall(sql, fx.u.sa, 'currency_set', { code: 'CHF' }));
    expect(l.rows.map((x: any) => x.code)).toEqual(['TRY', 'EUR', 'USD', 'CHF', 'GBP']);
    expect(suJson<any>(`select to_json(c) from (select name, minor_exponent, added_by::text from fin.currency where code = 'CHF') c`))
      .toEqual({ name: 'İSVİÇRE FRANGI', minor_exponent: 2, added_by: fx.u.sa });
    const bchf = await nb({ price: 100, currency: 'CHF', rate: 59 });
    const r = ok(await cfx(fx.u.sa, bchf, '100'));
    expect(pick(r.movement)).toMatchObject({ currency: 'CHF', amount_try_minor: Math.round(10000 * 59.6326), rate_source: 'tcmb_cash_buy' });
    expect((await cols(sql, bchf)).payment_status).toBe('paid');
    const latest = ok(await callSql(fx.u.crew, 'select fin.fx_latest() as r'));
    expect(latest.attempts).toBeNull();
    expect(latest.rows.find((x: any) => x.code === 'CHF')).toMatchObject({ listed: true, addable: false });
    expect(latest.rows.find((x: any) => x.code === 'SEK')).toMatchObject({ listed: false, addable: true });
    expect(latest.rows.find((x: any) => x.code === 'JPY')).toMatchObject({ addable: false, iso_exponent: 0 });
    expect(Array.isArray(ok(await callSql(fx.u.sa, 'select fin.fx_latest() as r')).attempts)).toBe(true);
  });

  it('C-12: GBP rezervasyonda TL, EUR ve GBP tahsilatlarıyla paid; tol doğru', async () => {
    const b = await nb({ price: 300, currency: 'GBP', rate: 66 });
    ok(await cfx(fx.u.sa, b, '6709.15', { currency: 'TRY' }));               // ≈ £100
    ok(await cfx(fx.u.sa, b, '100', { currency: 'EUR', method: 'transfer' }));
    let s = suJson<any>(`select fin.expected_summary('${b}')`);
    expect(s.payment_status).toBe('deposit');
    expect(s.tol).toBe(2);
    const q = ok(await quote(fx.u.sa, b, '1', { currency: 'GBP' }));
    const rem = q.remaining_in_currency_minor as number;
    ok(await cfx(fx.u.sa, b, (rem / 100).toFixed(2), { currency: 'GBP' }));
    s = suJson<any>(`select fin.expected_summary('${b}')`);
    expect(s.payment_status).toBe('paid');
    expect(s.S).toBe(30000);
    expect((await cols(sql, b)).payment_status).toBe('paid');
  });

  // İnceleme düzeltmesi (4 Ara): para üstü tutarı yazılmadan seçilen para biriminde öneri (change_currency ipucu).
  it('C-13: change_currency ipucu — €400 kalan, €500 nakit, para üstü EUR → öneri €100; bacak yazılmaz; pasif kod bad_currency', async () => {
    const b = await nb({ price: 400, currency: 'EUR', rate: 54 });
    const q = ok(await quote(fx.u.sa, b, '500', { change_currency: 'EUR' }));
    expect(q.change_currency).toBe('EUR');
    expect(q.change_suggest_minor).toBe(10000);
    expect((q.legs as any[]).map((l) => l.kind)).toEqual(['collection']);
    // ipucu yokken bugünkü davranış: TL önerisi
    const qt = ok(await quote(fx.u.sa, b, '500'));
    expect(qt.change_currency).toBe('TRY');
    expect(qt.change_suggest_minor).toBe(Math.round(10000 * 54.554247));
    // tutarlı para üstü verilirse onun para birimi geçer (ipucu yok sayılır)
    const qc = ok(await quote(fx.u.sa, b, '500', { change_currency: 'USD', change: { amount: '100', currency: 'EUR' } }));
    expect(qc.change_currency).toBe('EUR');
    expectErr(await quote(fx.u.sa, b, '500', { change_currency: 'JPY' }), 'P0001', 'bad_currency', expect);
  });
});
