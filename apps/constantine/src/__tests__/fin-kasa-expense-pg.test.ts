/**
 * PARCA-F7 §8.3 T-EX (fin-kasa-expense-pg) — gider bekçisi (0039), onay / düzelt / ödeme kaynağı, Merkez gideri ve dağıtım,
 * silme, sahip geri alması, sistem yolu, F4 Merkez iptali, reconcile + resync (gerçek PG; JWT yolu = constantine_user + claim,
 * gölge modda REST'in yazdığı gibi).
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson, su } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newExpense, balanceOf, accountOf, key, kasaOn, kasaOff, type FinOut } from './fin-pg-helpers.js';
import { openCancel, decide, execAs, errOf, cancelOff, cancelOn } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 gider: bekçi, onay, düzelt, kaynak, Merkez (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const err = (o: FinOut) => ({ code: (o as any).error?.code, message: (o as any).error?.message, constraint: (o as any).error?.constraint_name });
  const setBal = async (acc: string, tl: number) => {
    const a = ok(await kc(sql, k.sa, 'kasa_adjust_open', { account_id: acc, target: String(tl), reason: 'test bakiyesi', client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve', allow_negative: true }));
  };
  const cashOf = (boat: string, cur = 'TRY') => accountOf({ owner_kind: 'boat', boat, currency: cur, kind: 'cash' })!;
  const person = (kind: 'escrow' | 'advance', holder: string, boat: string, cur = 'TRY') =>
    suJson<string>(`select to_json(fin._kasa_account('${kind}', '${boat}', '${holder}', '${cur}', 'cash'))`);
  const live = (exp: string) => suJson<any[]>(`select coalesce(json_agg(json_build_object('a', m.account_id, 'amt', m.amount_minor)), '[]')
     from fin.movement m where m.expense_id = '${exp}' and m.kind = 'expense_payment' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)`);
  const restInsert = (uid: string, o: { boat: string | null; amount: number; status?: string; tpl?: string; period?: string }) => {
    const id = randomUUID();
    return execAs(sql, uid, `insert into public.expenses(id, date, category, amount, currency, exchange_rate, amount_try, status, created_by, boat_id,
        description, recurring_template_id, recurring_period)
      values ($1::uuid, '2026-12-02', 'Yakıt', $2, 'TRY', 1, $2, $3::public.expense_status, $4::uuid, $5::uuid, 'FX F7 rest', $6::uuid, $7)
      returning id::text`, [id, o.amount, o.status ?? 'pending', uid, o.boat, o.tpl ?? null, o.period ?? null]).then((r) => ({ ...r, id }));
  };

  beforeAll(async () => {
    sql = await openPg(6);
    k = await setupKasa(sql, { cancel: true });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    su(['-c', `delete from public.recurring_expense_templates where title like 'FX F7%'`]);
    teardownKasa(k);
  }, 180_000);

  it('T-EX-12: 0039 kapalı penceresinde REST reddi → reconcile (1) listeler → resync düzeltir → liste boş', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 1000);
    const g = await newExpense(sql, { boat: k.b1, amount: 300, created_by: k.c });
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    expect(balanceOf(cash)).toBe(70000);
    kasaOff(); cancelOff();
    try {
      const u = await execAs(sql, k.p, `update public.expenses set status = 'rejected' where id = $1::uuid`, [g]);
      expect(u.ok, errOf(u).message).toBe(true);
      expect(balanceOf(cash)).toBe(70000);
    } finally { cancelOn(); kasaOn(); }
    const rec = await execAs(sql, k.sa, 'select fin.kasa_reconcile() as r');
    expect((rec as any).rows[0].r.unapproved_paid).toContain(g);
    expect(suJson<number>('select fin.kasa_drift()')).toBeGreaterThanOrEqual(1);
    ok(await kc(sql, k.sa, 'expense_resync', { expense_id: g }));
    expect(balanceOf(cash)).toBe(100000);
    const rec2 = await execAs(sql, k.sa, 'select fin.kasa_reconcile() as r');
    expect((rec2 as any).rows[0].r.unapproved_paid).not.toContain(g);
    expect(err(await kc(sql, k.p, 'expense_resync', { expense_id: g })).constraint).toBe('crm_guard_fin_role');
  });

  it('T-EX-1/2/3: JWT pending → approved ve approved INSERT reddi; onaylı giderde tutar değişikliği reddi (yönetici dahil); açıklama ve aynı tutar geçer', async () => {
    const g = await newExpense(sql, { boat: k.b1, amount: 120, created_by: k.c });
    const r1 = await execAs(sql, k.p, `update public.expenses set status = 'approved' where id = $1::uuid`, [g]);
    expect(errOf(r1).constraint).toBe('crm_guard_fin_expense');
    expect(errOf(r1).code).toBe('42501');
    const r2 = await restInsert(k.sa, { boat: k.b1, amount: 10, status: 'approved' });
    expect(errOf(r2).constraint).toBe('crm_guard_fin_expense');
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, client_key: key() }));
    const r3 = await execAs(sql, k.sa, `update public.expenses set amount = 130 where id = $1::uuid`, [g]);
    expect(errOf(r3).constraint).toBe('crm_guard_fin_expense');
    const r4 = await execAs(sql, k.p, `update public.expenses set description = 'FX F7 açıklama', amount = 120, currency = 'TRY' where id = $1::uuid`, [g]);
    expect(r4.ok, errOf(r4).message).toBe(true);
    // S-24: otomatik onaylı tekrarlayan gider şablonu satırı JWT ile de geçer (ödemesiz tahakkuk)
    const tpl = randomUUID();
    su(['-c', `insert into public.recurring_expense_templates(id, title, category, amount, currency, frequency, day_of_month, default_boat_id, auto_approve)
               values ('${tpl}', 'FX F7 şablon', 'rent', 50, 'TRY', 'monthly', 1, '${k.b1}', true)`]);
    const r5 = await restInsert(k.sa, { boat: k.b1, amount: 50, status: 'approved', tpl, period: '2026-12' });
    expect(r5.ok, errOf(r5).message).toBe(true);
    expect(live(r5.id)).toEqual([]);
  });

  it('T-EX-4: amend → ters + yeni, amount_try = round(tutar × kur, 2); TRY → EUR: kaynak aynı teknenin EUR nakdine taşınır', async () => {
    const tr = cashOf(k.b1), eur = cashOf(k.b1, 'EUR');
    await setBal(tr, 2000); await setBal(eur, 100);
    const g = await newExpense(sql, { boat: k.b1, amount: 500, created_by: k.c });
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: tr, client_key: key() }));
    const a = ok(await kc(sql, k.p, 'expense_amend', { expense_id: g, amount: '450.55', reason: 'fiş düzeltildi', client_key: key() }));
    expect(a.movements.map((m: any) => m.amount_minor)).toEqual([50000, -45055]);
    expect(balanceOf(tr)).toBe(200000 - 45055);
    const b = ok(await kc(sql, k.p, 'expense_amend', { expense_id: g, amount: '12.34', currency: 'EUR', exchange_rate: '36.1234',
      reason: 'para birimi yanlış', client_key: key() }));
    expect(b.expense).toMatchObject({ currency: 'EUR', amount: 12.34, amount_try: Math.round(12.34 * 36.1234 * 100) / 100 });
    expect(balanceOf(tr)).toBe(200000);
    expect(balanceOf(eur)).toBe(10000 - 1234);
    expect(live(g)).toEqual([{ a: eur, amt: -1234 }]);
  });

  it('T-EX-5/6: tayfa "avansımdan" planlar, ortak onaylar → avanstan düşer; avans 0 → 409; emanet kaynak → escrow_not_spendable; başkasının avansı → bad_account', async () => {
    const adv = person('advance', k.c, k.b1), esc = person('escrow', k.c, k.b1), kAdv = person('advance', k.k, k.b1);
    const g = await newExpense(sql, { boat: k.b1, amount: 80, created_by: k.c });
    expect(err(await kc(sql, k.c, 'expense_payment_set', { expense_id: g, account_id: esc, client_key: key() })).message).toBe('escrow_not_spendable');
    expect(err(await kc(sql, k.c, 'expense_payment_set', { expense_id: g, account_id: kAdv, client_key: key() })).message).toBe('bad_account');
    expect(err(await kc(sql, k.c, 'expense_payment_set', { expense_id: g, account_id: accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'bank' })!, client_key: key() })).message).toBe('bad_account');
    ok(await kc(sql, k.c, 'expense_payment_set', { expense_id: g, account_id: adv, client_key: key() }));
    const src = ok(await kc(sql, k.c, 'kasa_sources', { expense_id: g }));
    expect(src.planned_account_id).toBe(adv);
    expect((src.rows as any[]).map((r) => r.owner_kind).sort()).toEqual(['advance', 'boat']);
    const balA = balanceOf(adv);
    expect(err(await kc(sql, k.p, 'expense_approve', { expense_id: g, client_key: key() })).message).toBe('would_go_negative');
    await setBal(cashOf(k.b1), 1000);
    ok(await kc(sql, k.k, 'kasa_transfer', { from_account_id: cashOf(k.b1), to_account_id: adv, amount: '100', client_key: key() }));
    const ap = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, client_key: key() }));
    expect(ap.movement).toMatchObject({ account_id: adv, holder_profile_id: k.c, amount_minor: -8000, boat_id: k.b1 });
    expect(balanceOf(adv)).toBe(balA + 10000 - 8000);
  });

  it('T-EX-7: Merkez gideri — ortak giremez; yönetici girer, onaylar (Merkez Banka), dağıtır (≤ tutar); teknesi olan gidere dağıtım yok', async () => {
    const p = await restInsert(k.p, { boat: null, amount: 1000 });
    expect(errOf(p).constraint).toBe('crm_guard_fin_merkez');
    const s = await restInsert(k.sa, { boat: null, amount: 1000 });
    expect(s.ok, errOf(s).message).toBe(true);
    const bank = accountOf({ owner_kind: 'merkez', kind: 'bank' })!;
    await setBal(bank, 5000);
    expect(err(await kc(sql, k.p, 'expense_approve', { expense_id: s.id, account_id: bank, client_key: key() })).constraint).toBe('crm_guard_fin_role');
    const ap = ok(await kc(sql, k.sa, 'expense_approve', { expense_id: s.id, account_id: bank, client_key: key() }));
    expect(ap.movement).toMatchObject({ account_id: bank, boat_id: null, booking_id: null });
    expect(balanceOf(bank)).toBe(400000);
    // tekne hesabı Merkez giderinin kaynağı olamaz
    const s2 = await restInsert(k.sa, { boat: null, amount: 10 });
    expect(err(await kc(sql, k.sa, 'expense_approve', { expense_id: s2.id, account_id: cashOf(k.b1), client_key: key() })).message).toBe('bad_account');
    const al = ok(await kc(sql, k.sa, 'merkez_allocate', { expense_id: s.id, lines: [{ boat_id: k.b1, amount: '600' }, { boat_id: k.b2, amount: '400' }], client_key: key() }));
    expect((al.rows as any[]).map((r) => r.amount_minor).sort()).toEqual([40000, 60000]);
    expect(err(await kc(sql, k.sa, 'merkez_allocate', { expense_id: s.id, lines: [{ boat_id: k.b1, amount: '1200' }], client_key: key() })).message).toBe('allocation_exceeds');
    expect(suJson<number>(`select count(*) from fin.merkez_allocation where expense_id = '${s.id}'`)).toBe(2);
    const g = await newExpense(sql, { boat: k.b1, amount: 5, created_by: k.c, status: 'approved' });
    expect(err(await kc(sql, k.sa, 'merkez_allocate', { expense_id: g, lines: [], client_key: key() })).message).toBe('not_merkez');
    expect(err(await kc(sql, k.p, 'merkez_allocate', { expense_id: s.id, lines: [], client_key: key() })).constraint).toBe('crm_guard_fin_role');
    // P Merkez gideri göremez/kaynak listesi alamaz
    expect(err(await kc(sql, k.p, 'kasa_sources', { expense_id: s.id })).constraint).toBe('crm_guard_fin_role');
  });

  it('T-EX-8: ödemesi olan gider silinemez (yönetici dahil); ödemesiz bekleyen gider silinir, planlanan kaynak cascade ile gider', async () => {
    const cash = cashOf(k.b2);
    await setBal(cash, 100);
    const g = await newExpense(sql, { boat: k.b2, amount: 10, created_by: k.p2 });
    ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const d = await execAs(sql, k.sa, `delete from public.expenses where id = $1::uuid`, [g]);
    expect(errOf(d).constraint).toBe('crm_guard_fin_expense_paid');
    const g2 = await newExpense(sql, { boat: k.b2, amount: 10, created_by: k.p2 });
    ok(await kc(sql, k.p2, 'expense_payment_set', { expense_id: g2, account_id: cash, client_key: key() }));
    const d2 = await execAs(sql, k.sa, `delete from public.expenses where id = $1::uuid`, [g2]);
    expect(d2.ok, errOf(d2).message).toBe(true);
    expect(suJson<number>(`select count(*) from fin.expense_source where expense_id = '${g2}'`)).toBe(0);
  });

  it('T-EX-9/10: sahip geri alması (onay → bekliyor: ters; tutar: ters + yeniden); sistem yolu ödemeli gideri değiştiremez', async () => {
    const cash = cashOf(k.b2);
    await setBal(cash, 1000);
    const g = await newExpense(sql, { boat: k.b2, amount: 200, created_by: k.p2 });
    ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    expect(balanceOf(cash)).toBe(80000);
    const u1 = await execAs(sql, k.sa, `update public.expenses set amount = 250, amount_try = 250 where id = $1::uuid`, [g], { 'cy.undoing': '1' });
    expect(u1.ok, errOf(u1).message).toBe(true);
    expect(balanceOf(cash)).toBe(75000);
    expect(live(g)).toEqual([{ a: cash, amt: -25000 }]);
    const u2 = await execAs(sql, k.sa, `update public.expenses set status = 'pending' where id = $1::uuid`, [g], { 'cy.undoing': '1' });
    expect(u2.ok, errOf(u2).message).toBe(true);
    expect(balanceOf(cash)).toBe(100000);
    expect(live(g)).toEqual([]);
    // sistem (claim'siz) yolu: ödemeli onaylı gideri reddedemez; ödemesiz olanı reddedebilir
    ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const s1 = await execAs(sql, null, `update public.expenses set status = 'rejected' where id = $1::uuid`, [g]);
    expect(errOf(s1).constraint).toBe('crm_guard_fin_expense_paid');
    const g2 = await newExpense(sql, { boat: k.b2, amount: 5, created_by: k.p2, status: 'approved' });
    const s2 = await execAs(sql, null, `update public.expenses set status = 'rejected' where id = $1::uuid`, [g2]);
    expect(s2.ok, errOf(s2).message).toBe(true);
  });

  it('T-EX-11: F4 Merkez gideri iptali — ortak onaylayamaz, yönetici onaylar → ödeme ters kaydı', async () => {
    const bank = accountOf({ owner_kind: 'merkez', kind: 'bank' })!;
    const s = await restInsert(k.sa, { boat: null, amount: 70 });
    ok(await kc(sql, k.sa, 'expense_approve', { expense_id: s.id, account_id: bank, allow_negative: true, client_key: key() }));
    const b0 = balanceOf(bank);
    const cx = await openCancel(sql, k.sa2, s.id, { target_kind: 'expense', reason_code: 'wrong_entry', approve_now: false });
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    const rid = (cx as any).r.request.id;
    expect(errOf(await decide(sql, k.p, rid, 'approve')).constraint).toBe('crm_guard_fin_role');
    const d = await decide(sql, k.sa, rid, 'approve');
    expect(d.ok, errOf(d).message).toBe(true);
    expect(balanceOf(bank)).toBe(b0 + 7000);
  });

  it('expense_payments: Ödeme sütunu (canlı hesap, planlanan); onaylı giderde kaynak değişikliği (ters + yeni), "ödenmedi"ye çevirme', async () => {
    const c1 = cashOf(k.b2), mzc = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    await setBal(c1, 500);
    const g = await newExpense(sql, { boat: k.b2, amount: 40, created_by: k.p2 });
    ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: c1, client_key: key() }));
    const pay = ok(await kc(sql, k.p2, 'expense_payments', { from: '2026-12-01', to: '2026-12-31', boat_id: k.b2 }));
    expect((pay.rows as any[]).find((r) => r.expense_id === g)).toMatchObject({ account_id: c1 });
    // P2 Merkez'e çeviremez; yönetici çevirir; sonra ödenmedi
    expect(err(await kc(sql, k.p2, 'expense_payment_set', { expense_id: g, account_id: mzc, client_key: key() })).message).toBe('bad_account');
    const m = ok(await kc(sql, k.sa, 'expense_payment_set', { expense_id: g, account_id: mzc, allow_negative: true, client_key: key() }));
    expect(m.movements).toHaveLength(2);
    expect(live(g)).toEqual([{ a: mzc, amt: -4000 }]);
    ok(await kc(sql, k.sa, 'expense_payment_set', { expense_id: g, account_id: null, client_key: key() }));
    expect(live(g)).toEqual([]);
    expect(balanceOf(c1)).toBe(50000);
  });
});
