/**
 * PARCA-F5 §4.8, §8.3 (fin-fx-escrow-pg) — bahşiş emaneti ve "bahşiş dağıtıldı" (gerçek PG).
 *   E-1 bakiye kişi × tekne × para birimi (F5 bahşiş + F1 sınıflandırılmış bahşiş); E-2 görünürlük; E-3 dağıtım rolleri;
 *   E-4 escrow_insufficient; E-5 dağıtımdan sonra bahşiş ters kaydı → escrow_would_go_negative, dağıtım ters kaydı (ortak)
 *   bakiyeyi geri getirir; E-6 iki eşzamanlı dağıtım bakiyeyi aşamaz; E-7 "bahşiş" sınıflı fazla tahsilatın ters kaydı da
 *   denetlenir (tek satır F1 ve grup); E-8 emanet yazıldığı teknede kalır (rezervasyon taşınınca ikinci dağıtım yok).
 * Dosya sonunda 0036 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFx, uninstallFx, loadFinFx, newBooking, finCall, key, istDay, ingestBulletin, expectErr,
  type FinFx, type FinOut,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F5 emanet (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const deny = (o: FinOut, constraint: string) => {
    expect(o.ok).toBe(false);
    expect((o as any).error?.code).toBe('42501');
    expect((o as any).error?.constraint_name).toBe(constraint);
  };
  const escrow = (uid: string, q: Record<string, unknown> = {}) => finCall(sql, uid, 'escrow', q);
  const bal = async (holder: string, boat: string, cur: string) => {
    const r = ok(await escrow(fx.u.sa, { holder_id: holder, boat_id: boat }));
    return (r.rows as any[]).find((x) => x.currency === cur)?.balance_minor ?? 0;
  };
  const payout = (uid: string, o: { boat: string; holder: string; currency: string; amount: string; note?: string }) =>
    finCall(sql, uid, 'tip_payout', { boat_id: o.boat, holder_id: o.holder, currency: o.currency, amount: o.amount, note: o.note ?? 'dağıtıldı', client_key: key() });

  beforeAll(async () => {
    installFx();
    sql = await openPg(4);
    fx = await loadFinFx(sql);
    await ingestBulletin(sql, { date: istDay(-1) });
  }, 120_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    uninstallFx();
  }, 120_000);

  it('E-1: bakiye — F5 bahşiş (EUR, TRY) + F1 sınıflandırılmış bahşiş (rezervasyon para biriminde)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 10000 });
    ok(await finCall(sql, fx.u.captain, 'collect_fx', { booking_id: b, amount: '100', currency: 'EUR', method: 'cash', client_key: key(), tip: { amount: '10', currency: 'EUR' } }));
    ok(await finCall(sql, fx.u.captain, 'collect_fx', { booking_id: b, amount: '1000', method: 'cash', client_key: key(), tip: { amount: '50' } }));
    // F1: fiyatın üstünde, sınıf "bahşiş"
    const b2 = await newBooking(sql, { boat: fx.alpha, price: 100 });
    ok(await finCall(sql, fx.u.captain, 'collect', { booking_id: b2, amount: '130', method: 'cash', client_key: key(), overpay_class: 'tip' }));
    const r = ok(await escrow(fx.u.sa, { holder_id: fx.u.captain, boat_id: fx.alpha }));
    const by = Object.fromEntries((r.rows as any[]).map((x) => [x.currency, x]));
    expect(by.EUR).toMatchObject({ tips_minor: 1000, overpay_tips_minor: 0, payouts_minor: 0, balance_minor: 1000, boat_name: 'FX-ALPHA' });
    expect(by.TRY).toMatchObject({ tips_minor: 5000, overpay_tips_minor: 3000, payouts_minor: 0, balance_minor: 8000 });
  });

  it('E-2: görünürlük — yönetici hepsi; ortak/muhasebeci/kaptan kendi tekneleri; tayfa yalnız kendisi; başka tekne görünmez; pasif 42501', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 10000 });
    ok(await finCall(sql, fx.u.crew, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key(), tip: { amount: '7' } }));
    const holders = async (uid: string) => new Set(((ok(await escrow(uid)).rows) as any[]).map((x) => `${x.holder_profile_id}:${x.boat_id}`));
    const all = await holders(fx.u.sa);
    expect(all.has(`${fx.u.crew}:${fx.alpha}`) && all.has(`${fx.u.captain}:${fx.alpha}`)).toBe(true);
    for (const t of ['partner', 'accountant', 'captain'] as const) {
      const h = await holders(fx.u[t]);
      expect(h.has(`${fx.u.crew}:${fx.alpha}`), t).toBe(true);
      expect(h.has(`${fx.u.captain}:${fx.alpha}`), t).toBe(true);
    }
    const crew = await holders(fx.u.crew);
    expect([...crew].every((x) => x.startsWith(fx.u.crew))).toBe(true);
    expect(crew.size).toBeGreaterThan(0);
    const mixed = await holders(fx.u.mixed);                              // BETA ortağı: ALPHA satırları yok
    expect([...mixed].some((x) => x.endsWith(fx.alpha))).toBe(false);
    deny(await escrow(fx.u.inactive), 'crm_guard_fin_auth');
  });

  it('E-3/E-4: dağıtım — yönetici/ortak/kaptan ✓; tayfa/muhasebeci 403; bakiye üstü escrow_insufficient; not kısa bad_note', async () => {
    const before = await bal(fx.u.captain, fx.alpha, 'TRY');
    expect(before).toBe(8000);
    deny(await payout(fx.u.crew, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '1' }), 'crm_guard_fin_role');
    deny(await payout(fx.u.accountant, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '1' }), 'crm_guard_fin_role');
    expectErr(await payout(fx.u.sa, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '1', note: 'x ' }), 'P0001', 'bad_note', expect);
    const ins = await payout(fx.u.captain, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '80.01' });
    expectErr(ins, 'P0001', 'escrow_insufficient', expect);
    expect(JSON.parse((ins as any).error.detail)).toEqual({ balance_minor: 8000 });
    const p1 = ok(await payout(fx.u.captain, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '30' }));
    expect(p1.balance_minor).toBe(5000);
    expect(p1.movement).toMatchObject({ kind: 'tip_payout', amount_minor: -3000, boat_id: fx.alpha, booking_id: null, rate_source: 'booking', method: 'cash' });
    ok(await payout(fx.u.partner, { boat: fx.alpha, holder: fx.u.captain, currency: 'TRY', amount: '10' }));
    const pe = ok(await payout(fx.u.sa, { boat: fx.alpha, holder: fx.u.captain, currency: 'EUR', amount: '5' }));
    expect(pe.movement).toMatchObject({ amount_minor: -500, amount_try_minor: -27553, rate_source: 'tcmb_cash_buy', margin_pct: 0 });
    expect(await bal(fx.u.captain, fx.alpha, 'TRY')).toBe(4000);
    expect(await bal(fx.u.captain, fx.alpha, 'EUR')).toBe(500);
    // Hareketler sayfasında tekneye bağlı satır görünür
    const mv = ok(await finCall(sql, fx.u.partner, 'movements_fx', { kind: 'tip_payout', boat_id: fx.alpha }));
    expect((mv.rows as any[]).length).toBeGreaterThanOrEqual(2);
    expect(mv.totals.fx.tip_payout.find((x: any) => x.currency === 'TRY').amount_minor).toBe(-4000);
  });

  it('E-5: dağıtımdan sonra bahşiş ters kaydı → escrow_would_go_negative; dağıtım ters kaydı (ortak) bakiyeyi geri getirir', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 10000 });
    const r = ok(await finCall(sql, fx.u.crew, 'collect_fx', { booking_id: b, amount: '50', currency: 'USD', method: 'cash', client_key: key(), tip: { amount: '20', currency: 'USD' } }));
    const tip = (r.legs as any[]).find((x) => x.kind === 'tip');
    const p = ok(await payout(fx.u.captain, { boat: fx.alpha, holder: fx.u.crew, currency: 'USD', amount: '15' }));
    const x = await finCall(sql, fx.u.partner, 'reverse_fx', { movement_id: tip.id, reason: 'yanlış bahşiş', client_key: key() });
    expectErr(x, 'P0001', 'escrow_would_go_negative', expect);
    deny(await finCall(sql, fx.u.captain, 'reverse_fx', { movement_id: p.movement.id, reason: 'geri al', client_key: key() }), 'crm_guard_fin_role');
    const rv = ok(await finCall(sql, fx.u.partner, 'reverse_fx', { movement_id: p.movement.id, reason: 'yanlış dağıtım', client_key: key() }));
    expect(rv.movements[0]).toMatchObject({ kind: 'reversal', amount_minor: 1500, boat_id: fx.alpha });
    expect(await bal(fx.u.crew, fx.alpha, 'USD')).toBe(2000);
    ok(await finCall(sql, fx.u.partner, 'reverse_fx', { movement_id: tip.id, reason: 'yanlış bahşiş', client_key: key() }));
    expect(await bal(fx.u.crew, fx.alpha, 'USD')).toBe(0);
  });

  it('E-6: iki eşzamanlı dağıtım (iki bağlantı) toplamı bakiyeyi aşamaz', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 10000 });
    ok(await finCall(sql, fx.u.crew, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key(), tip: { amount: '10', currency: 'GBP' } }));
    expect(await bal(fx.u.crew, fx.alpha, 'GBP')).toBe(1000);
    const rs = await Promise.all([
      payout(fx.u.captain, { boat: fx.alpha, holder: fx.u.crew, currency: 'GBP', amount: '7' }),
      payout(fx.u.partner, { boat: fx.alpha, holder: fx.u.crew, currency: 'GBP', amount: '7' }),
    ]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    const bad = rs.find((r) => !r.ok)!;
    expect((bad as any).error?.message).toBe('escrow_insufficient');
    expect(await bal(fx.u.crew, fx.alpha, 'GBP')).toBe(300);
  });

  // İnceleme düzeltmesi (4 Ara): "bahşiş" sınıflı fazla tahsilat da emanettir; ters kaydı dağıtılmış bahşişi eksiye düşüremez.
  // Kişi: BETA'nın ortağı (mixed) — önceki testlerin bakiyelerine karışmaz.
  it('E-7: "bahşiş" sınıflı fazla tahsilat dağıtıldıktan sonra ters kaydı → escrow_would_go_negative (tek satır F1 ve grup)', async () => {
    const m = fx.u.mixed;
    // a) F1 tahsilatı (pair yok): ₺130, fiyat ₺100, fazla ₺30 "bahşiş"
    const b1 = await newBooking(sql, { boat: fx.beta, price: 100 });
    const c1 = ok(await finCall(sql, m, 'collect', { booking_id: b1, amount: '130', method: 'cash', client_key: key(), overpay_class: 'tip' }));
    expect(await bal(m, fx.beta, 'TRY')).toBe(3000);
    const p1 = ok(await payout(m, { boat: fx.beta, holder: m, currency: 'TRY', amount: '30' }));
    expect(await bal(m, fx.beta, 'TRY')).toBe(0);
    const x1 = await finCall(sql, m, 'reverse_fx', { movement_id: c1.movement.id, reason: 'yanlış tutar', client_key: key() });
    expectErr(x1, 'P0001', 'escrow_would_go_negative', expect);
    expect(await bal(m, fx.beta, 'TRY')).toBe(0);
    // b) F5 grubu (tahsilat + para üstü): ₺150 − ₺20 para üstü = ₺130, fazla ₺30 "bahşiş"
    const b2 = await newBooking(sql, { boat: fx.beta, price: 100 });
    const c2 = ok(await finCall(sql, m, 'collect_fx', { booking_id: b2, amount: '150', method: 'cash', client_key: key(),
      change: { amount: '20', currency: 'TRY' }, overpay_class: 'tip' }));
    const coll2 = (c2.legs as any[]).find((x) => x.kind === 'collection');
    expect(coll2).toMatchObject({ overpay_class: 'tip', overpay_minor: 3000, escrow_boat_id: fx.beta });
    expect(coll2.pair_id).not.toBeNull();
    const p2 = ok(await payout(m, { boat: fx.beta, holder: m, currency: 'TRY', amount: '30' }));
    const x2 = await finCall(sql, m, 'reverse_fx', { movement_id: coll2.id, reason: 'yanlış tutar', client_key: key() });
    expectErr(x2, 'P0001', 'escrow_would_go_negative', expect);
    expect(await bal(m, fx.beta, 'TRY')).toBe(0);
    // dağıtımlar ters kaydedilince ikisi de ters kaydedilir; bakiye 0'a iner, eksiye değil
    ok(await finCall(sql, m, 'reverse_fx', { movement_id: p1.movement.id, reason: 'yanlış dağıtım', client_key: key() }));
    ok(await finCall(sql, m, 'reverse_fx', { movement_id: p2.movement.id, reason: 'yanlış dağıtım', client_key: key() }));
    expect(await bal(m, fx.beta, 'TRY')).toBe(6000);
    ok(await finCall(sql, m, 'reverse_fx', { movement_id: c1.movement.id, reason: 'yanlış tutar', client_key: key() }));
    ok(await finCall(sql, m, 'reverse_fx', { movement_id: coll2.id, reason: 'yanlış tutar', client_key: key() }));
    expect(await bal(m, fx.beta, 'TRY')).toBe(0);
  });

  // İnceleme düzeltmesi (4 Ara): emanet bahşişin yazıldığı teknede kalır; rezervasyon sonra başka tekneye alınsa da aynı bahşiş
  // ikinci kez dağıtılamaz. Kişi: ortak (ALPHA + CONSTANTINE).
  it('E-8: rezervasyon başka tekneye alınınca emanet yer değiştirmez; ikinci dağıtım ve ters kayıt reddedilir', async () => {
    const pt = fx.u.partner;
    const b = await newBooking(sql, { boat: fx.alpha, price: 10000 });
    const r = ok(await finCall(sql, pt, 'collect_fx', { booking_id: b, amount: '100', method: 'cash', client_key: key(), tip: { amount: '20', currency: 'EUR' } }));
    const tip = (r.legs as any[]).find((x) => x.kind === 'tip');
    expect(tip.escrow_boat_id).toBe(fx.alpha);
    ok(await payout(pt, { boat: fx.alpha, holder: pt, currency: 'EUR', amount: '20' }));
    await sql`update public.bookings set boat_id = ${fx.constantine}::uuid where id = ${b}::uuid`;
    expect(await bal(pt, fx.alpha, 'EUR')).toBe(0);
    expect(await bal(pt, fx.constantine, 'EUR')).toBe(0);
    const again = await payout(pt, { boat: fx.constantine, holder: pt, currency: 'EUR', amount: '20' });
    expectErr(again, 'P0001', 'escrow_insufficient', expect);
    expectErr(await finCall(sql, pt, 'reverse_fx', { movement_id: tip.id, reason: 'yanlış bahşiş', client_key: key() }),
      'P0001', 'escrow_would_go_negative', expect);
    // F1'in tekneye sabitlenmemiş "bahşiş" sınıflı fazlası rezervasyonla taşınır; kişi toplamı aşılamaz (ikinci dağıtım yok)
    const b3 = await newBooking(sql, { boat: fx.alpha, price: 100 });
    ok(await finCall(sql, pt, 'collect', { booking_id: b3, amount: '130', method: 'cash', client_key: key(), overpay_class: 'tip' }));
    ok(await payout(pt, { boat: fx.alpha, holder: pt, currency: 'TRY', amount: '30' }));
    await sql`update public.bookings set boat_id = ${fx.constantine}::uuid where id = ${b3}::uuid`;
    const again3 = await payout(pt, { boat: fx.constantine, holder: pt, currency: 'TRY', amount: '30' });
    expectErr(again3, 'P0001', 'escrow_insufficient', expect);
    expect(JSON.parse((again3 as any).error.detail)).toEqual({ balance_minor: 0 });
  });
});
