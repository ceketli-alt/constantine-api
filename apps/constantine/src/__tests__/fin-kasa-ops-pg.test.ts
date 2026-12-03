/**
 * PARCA-F7 §8.3 T-NEG + T-CNT + T-CC (fin-kasa-ops-pg) — eksi bakiye kapısı, iki taraflı sayım, eşzamanlılık (gerçek PG).
 *   T-NEG: onaylayıcı + allow_negative ile eksi (negative_ok); kaptanın eksiye düşüren bozdurması 403; onay anında yeniden
 *     kontrol (iki yön); F4 nakit iadesi emaneti onaysız eksiye düşürür ve reconcile (4)'te görünür.
 *   T-CNT: açan onaylayamaz; tayfa tekne kasası sayımını onaylayamaz; farklı satırlar düzeltme talebi açar, farksız açmaz;
 *     kapsam başına tek bekleyen; Merkez sayımında sahip zorunlu; emanet sayımı; late_entries; ret / geri çekme hareketsiz.
 *   T-CC: iki eşzamanlı gider onayı bakiyeyi aşamaz; aynı teslimin iki eşzamanlı onayı tek kez yazar; teslim onayı + F4 iadesi
 *     kilitlenmez; A→B ve B→A eşzamanlı transferler kilitlenmez.
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newBooking, newExpense, balanceOf, accountOf, key, istDay, type FinOut } from './fin-pg-helpers.js';
import { openCancel, execAs } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 eksi bakiye, sayım, eşzamanlılık (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const err = (o: FinOut) => {
    const e = (o as any).error ?? {};
    let detail: any; try { detail = JSON.parse(e.detail); } catch { detail = undefined; }
    return { code: e.code, message: e.message, constraint: e.constraint_name, detail };
  };
  const setBal = async (acc: string, tl: number) => {
    const a = ok(await kc(sql, k.sa, 'kasa_adjust_open', { account_id: acc, target: String(tl), reason: 'test bakiyesi', client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve', allow_negative: true }));
  };
  const cashOf = (boat: string, cur = 'TRY') => accountOf({ owner_kind: 'boat', boat, currency: cur, kind: 'cash' })!;
  const escOf = (holder: string, boat: string, cur = 'TRY') => suJson<string>(`select to_json(fin._kasa_account('escrow', '${boat}', '${holder}', '${cur}', 'cash'))`);
  const movCount = () => suJson<number>(`select count(*) from fin.movement`);

  beforeAll(async () => {
    sql = await openPg(6);
    k = await setupKasa(sql, { cancel: true });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownKasa(k);
  }, 180_000);

  // ── T-NEG ──
  it('T-NEG-1: B1 nakit 7.000, P 8.000 gideri onaylar → 409 would_go_negative {700000, 100000}; allow_negative → −1.000, negative_ok', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 7000);
    const g = await newExpense(sql, { boat: k.b1, amount: 8000, created_by: k.c, date: '2026-12-02' });
    const r = await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() });
    expect(err(r).message).toBe('would_go_negative');
    expect(err(r).detail).toMatchObject({ balance_minor: 700000, shortfall_minor: 100000, currency: 'TRY' });
    expect(suJson<string>(`select to_json(status) from public.expenses where id = '${g}'`)).toBe('pending');
    const a = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, allow_negative: true, client_key: key() }));
    expect(a.movement.negative_ok).toBe(true);
    expect(balanceOf(cash)).toBe(-100000);
  });

  it('T-NEG-2: kaptan bozdurmayla B1 nakit EUR\'u eksiye düşüremez (allow_negative olsa da) → crm_guard_fin_negative', async () => {
    const eur = cashOf(k.b1, 'EUR'), tr = cashOf(k.b1, 'TRY');
    const r = await kc(sql, k.k, 'kasa_exchange', { from_account_id: eur, to_account_id: tr, from_amount: '10', to_amount: '360',
      allow_negative: true, client_key: key() });
    expect(err(r).constraint).toBe('crm_guard_fin_negative');
  });

  it('T-NEG-3: onay anında yeniden kontrol — talep 1.000 iken Δ −500, araya 800 gider → onay 409; tersi: 400 iken Δ −500, araya 1.000 teslim → geçer', async () => {
    const cash = cashOf(k.b2);
    await setBal(cash, 1000);
    const a = ok(await kc(sql, k.p2, 'kasa_adjust_open', { account_id: cash, target: '500', reason: 'sayım farkı', client_key: key() }));
    expect(a.adjust.delta_minor).toBe(-50000);
    const g = await newExpense(sql, { boat: k.b2, amount: 800, created_by: k.p2, date: '2026-12-02' });
    ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const d = await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve' });
    expect(err(d).message).toBe('would_go_negative');
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'reject', note: 'yeniden sayılacak' }));
    // tersi: bakiye 400, Δ −500 (hedef −100), araya C2'nin 1.000 teslimi → 1.400 − 500 = 900, allow_negative'sız geçer
    await setBal(cash, 400);
    const a2 = ok(await kc(sql, k.p2, 'kasa_adjust_open', { account_id: cash, target: '-100', reason: 'eksik', client_key: key() }));
    expect(a2.adjust.delta_minor).toBe(-50000);
    const bk = await newBooking(sql, { boat: k.b2, price: 5000 });
    ok(await kc(sql, k.c2, 'collect_fx', { booking_id: bk, amount: '1000', method: 'cash', client_key: key() }));
    const h = ok(await kc(sql, k.c2, 'kasa_handover_open', { boat_id: k.b2, holder_id: k.c2, lines: [{ currency: 'TRY', amount: '1000' }], client_key: key() }));
    ok(await kc(sql, k.p2, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a2.adjust.id, action: 'approve' }));
    expect(balanceOf(cash)).toBe(90000);
  });

  it('T-NEG-5: F4 nakit iadesi emaneti onaysız eksiye düşürür; reconcile (4) listesinde', async () => {
    const bk = await newBooking(sql, { boat: k.b1, price: 500 });
    ok(await kc(sql, k.c, 'collect_fx', { booking_id: bk, amount: '500', method: 'cash', client_key: key() }));
    const esc = escOf(k.c, k.b1);
    const before = balanceOf(esc);
    const h = ok(await kc(sql, k.c, 'kasa_handover_open', { boat_id: k.b1, holder_id: k.c, lines: [{ currency: 'TRY', amount: String(before / 100) }], client_key: key() }));
    ok(await kc(sql, k.k, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    expect(balanceOf(esc)).toBe(0);
    const cx = await openCancel(sql, k.sa, bk, { refund_type: 'full', approve_now: true });
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    expect(balanceOf(esc)).toBe(-50000);
    const rec = await execAs(sql, k.sa, 'select fin.kasa_reconcile() as r');
    expect(rec.ok).toBe(true);
    expect(((rec as any).rows[0].r.negative as any[]).some((a) => a.id === esc)).toBe(true);
    const deny = await execAs(sql, k.p, 'select fin.kasa_reconcile() as r');
    expect((deny as any).error?.constraint_name).toBe('crm_guard_fin_role');
  });

  // ── T-CNT ──
  it('T-CNT: K açar, K/C onaylayamaz, P onaylar → TRY Δ −100, EUR farksız; tek bekleyen; Merkez sahip şartı; emanet sayımı; ret/geri çekme hareketsiz', async () => {
    const tr = cashOf(k.b1), eur = cashOf(k.b1, 'EUR');
    await setBal(tr, 4500); await setBal(eur, 200);
    const c = ok(await kc(sql, k.k, 'kasa_count_open', { owner_kind: 'boat', boat_id: k.b1, kind: 'cash',
      lines: [{ currency: 'TRY', counted: '4400' }, { currency: 'EUR', counted: '200' }], client_key: key() }));
    expect(err(await kc(sql, k.k, 'kasa_count_open', { owner_kind: 'boat', boat_id: k.b1, kind: 'cash', lines: [{ currency: 'TRY', counted: '1' }], client_key: key() })).message).toBe('count_pending');
    expect(err(await kc(sql, k.k, 'kasa_count_decide', { id: c.count.id, action: 'confirm' })).constraint).toBe('crm_guard_fin_self_confirm');
    expect(err(await kc(sql, k.c, 'kasa_count_decide', { id: c.count.id, action: 'confirm' })).constraint).toBe('crm_guard_fin_role');
    const d = ok(await kc(sql, k.p, 'kasa_count_decide', { id: c.count.id, action: 'confirm' }));
    expect(d.adjusts).toHaveLength(1);
    expect(d.adjusts[0]).toMatchObject({ account_id: tr, delta_minor: -10000, status: 'pending' });
    // Merkez: SA2 açar, SA2 onaylayamaz, sahip (SA) onaylar; sahipsiz iki yönetici (SA2 + SA3) → rol
    const m1 = ok(await kc(sql, k.sa2, 'kasa_count_open', { owner_kind: 'merkez', kind: 'bank', lines: [{ currency: 'TRY', counted: '0' }], client_key: key() }));
    expect(err(await kc(sql, k.sa2, 'kasa_count_decide', { id: m1.count.id, action: 'confirm' })).constraint).toBe('crm_guard_fin_self_confirm');
    expect(err(await kc(sql, k.sa3, 'kasa_count_decide', { id: m1.count.id, action: 'confirm' })).constraint).toBe('crm_guard_fin_role');
    expect(err(await kc(sql, k.p, 'kasa_count_decide', { id: m1.count.id, action: 'confirm' })).constraint).toBe('crm_guard_fin_role');
    const md = ok(await kc(sql, k.sa, 'kasa_count_decide', { id: m1.count.id, action: 'confirm' }));
    expect(md.count.status).toBe('confirmed');
    // emanet sayımı: C kendi emanetini açar, K onaylar
    const e1 = ok(await kc(sql, k.c, 'kasa_count_open', { owner_kind: 'escrow', boat_id: k.b1, holder_id: k.c, lines: [{ currency: 'TRY', counted: '0' }], client_key: key() }));
    expect(ok(await kc(sql, k.k, 'kasa_count_decide', { id: e1.count.id, action: 'confirm' })).count.status).toBe('confirmed');
    // late_entries: sayımdan sonra geriye (sayım gününe) tarihli satır
    const c2 = ok(await kc(sql, k.k, 'kasa_count_open', { owner_kind: 'boat', boat_id: k.b1, kind: 'cash', lines: [{ currency: 'TRY', counted: '1' }], client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: accountOf({ owner_kind: 'merkez', kind: 'cash' })!, to_account_id: tr, amount: '5',
      business_date: istDay(0), allow_negative: true, client_key: key() }));
    const d2 = ok(await kc(sql, k.p, 'kasa_count_decide', { id: c2.count.id, action: 'confirm' }));
    expect(d2.adjusts[0].late_entries).toBe(1);
    // ret notsuz → 400; ret ve geri çekme hareket yazmaz
    const n0 = movCount();
    const c3 = ok(await kc(sql, k.k, 'kasa_count_open', { owner_kind: 'boat', boat_id: k.b1, kind: 'cash', lines: [{ currency: 'TRY', counted: '7' }], client_key: key() }));
    expect(err(await kc(sql, k.p, 'kasa_count_decide', { id: c3.count.id, action: 'reject' })).message).toBe('bad_request');
    ok(await kc(sql, k.p, 'kasa_count_decide', { id: c3.count.id, action: 'reject', note: 'yanlış' }));
    const c4 = ok(await kc(sql, k.k, 'kasa_count_open', { owner_kind: 'boat', boat_id: k.b1, kind: 'cash', lines: [{ currency: 'TRY', counted: '7' }], client_key: key() }));
    ok(await kc(sql, k.k, 'kasa_count_decide', { id: c4.count.id, action: 'withdraw' }));
    expect(movCount()).toBe(n0);
  });

  // ── T-CC ──
  it('T-CC-1: aynı hesaptan iki eşzamanlı gider onayı (toplam bakiyeyi aşar) → biri would_go_negative', async () => {
    const cash = cashOf(k.b2, 'USD');
    await setBal(cash, 1000);
    const g1 = await newExpense(sql, { boat: k.b2, amount: 700, currency: 'USD', rate: 34, created_by: k.p2, date: '2026-12-02' });
    const g2 = await newExpense(sql, { boat: k.b2, amount: 600, currency: 'USD', rate: 34, created_by: k.p2, date: '2026-12-02' });
    const rs = await Promise.all([
      kc(sql, k.p2, 'expense_approve', { expense_id: g1, account_id: cash, client_key: key() }),
      kc(sql, k.sa, 'expense_approve', { expense_id: g2, account_id: cash, client_key: key() }),
    ]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.map((r) => err(r).message).filter(Boolean)).toEqual(['would_go_negative']);
    expect(balanceOf(cash)).toBeGreaterThanOrEqual(0);
  });

  it('T-CC-2/3: aynı teslimin iki eşzamanlı onayı tek kez yazar; teslim onayı + eşzamanlı F4 iadesi kilitlenmez', async () => {
    const bk = await newBooking(sql, { boat: k.b2, price: 900 });
    ok(await kc(sql, k.c2, 'collect_fx', { booking_id: bk, amount: '900', method: 'cash', client_key: key() }));
    const esc = escOf(k.c2, k.b2);
    const e0 = balanceOf(esc);
    const h = ok(await kc(sql, k.c2, 'kasa_handover_open', { boat_id: k.b2, holder_id: k.c2, lines: [{ currency: 'TRY', amount: '900' }], client_key: key() }));
    const rs = await Promise.all([
      kc(sql, k.p2, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }),
      kc(sql, k.sa, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }),
    ]);
    expect(rs.filter((r) => r.ok && !(r as any).r.replay)).toHaveLength(1);
    expect(suJson<number>(`select count(*) from fin.movement where pair_id = '${h.handover.id}'`)).toBe(2);
    expect(balanceOf(esc)).toBe(e0 - 90000);
    // teslim onayı + iade aynı anda (iade emaneti eksiye düşürebilir; kilitlenme yok)
    const bk2 = await newBooking(sql, { boat: k.b2, price: 300 });
    ok(await kc(sql, k.c2, 'collect_fx', { booking_id: bk2, amount: '300', method: 'cash', client_key: key() }));
    const h2 = ok(await kc(sql, k.c2, 'kasa_handover_open', { boat_id: k.b2, holder_id: k.c2, lines: [{ currency: 'TRY', amount: '300' }], client_key: key() }));
    const [hc, cx] = await Promise.all([
      kc(sql, k.p2, 'kasa_handover_decide', { id: h2.handover.id, action: 'confirm' }),
      openCancel(sql, k.sa, bk2, { refund_type: 'full', approve_now: true }),
    ]);
    expect(err(hc).code === '40P01' || err(cx as any).code === '40P01').toBe(false);
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    if (hc.ok) expect(balanceOf(esc)).toBe(e0 - 90000 - 30000);   // teslim + iade: emanet eksi (belgelenen sıra)
    else expect(err(hc).message).toBe('escrow_insufficient');
  });

  it('T-CC-4: A→B ve B→A eşzamanlı transferler kilitlenmez (id sırasıyla kilit)', async () => {
    const a = cashOf(k.b1, 'GBP'), b = cashOf(k.b2, 'GBP');
    await setBal(a, 100); await setBal(b, 100);
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => kc(sql, k.sa, 'kasa_transfer', {
      from_account_id: i % 2 ? a : b, to_account_id: i % 2 ? b : a, amount: '1', client_key: key() })));
    for (const r of rs) expect(r.ok, String((r as any).error?.message)).toBe(true);
    expect(balanceOf(a) + balanceOf(b)).toBe(20000);
  });
});
