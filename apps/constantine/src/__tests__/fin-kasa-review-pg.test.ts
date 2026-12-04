/**
 * PARCA-F7 inceleme düzeltmeleri (3 Ara 2026, gerçek PG):
 *   R1 sayım açıkken onaylanan düzeltme, sayım onayında yeniden açılmaz (A2 "birikmez"; sayım tabanı = beklenen + sayım açıldıktan
 *      sonra yazılan 'adjust' hareketleri);
 *   R2 Merkez dağıtımı gider düzeltilince / tekneye atanınca / para birimi değişince / geri almayla tutar düşünce temizlenir;
 *      okuma uçları yalnız onaylı + teknesiz gideri sayar (F4 iptali satırları "Geri al" için tutar ama listelemez);
 *   R3 planlanan kaynak (fin.expense_source) sahip geri almasıyla geri alınır; merkez_allocation geri alınamaz (bileşik anahtar);
 *   R4 hesap dökümünde gider kategorisi / açıklaması yalnız gideri görebilene (P7 crm_expenses_sel ile aynı koşul);
 *   R5 fin/balances 'staff': avans verilebilecek tekne personeli (hesabı olmasa da).
 *   R6 (FE'nin artık kullandığı sunucu yolları, kapsam) avans iadesi teslimi (source_kind 'advance'); ikinci Merkez banka
 *      hesabının account_id ile sayımı.
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { su, suJson, commitAs } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newExpense, balanceOf, accountOf, key, type FinOut } from './fin-pg-helpers.js';
import { openCancel, decide, execAs, errOf } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 inceleme düzeltmeleri (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const setBal = async (acc: string, tl: number) => {
    // önceki testten kalan bekleyen talep bu testi etkilemesin (yalnız atılabilir küme; süper kullanıcı)
    su(['-c', `update fin.adjust_request set status = 'withdrawn' where account_id = '${acc}' and status = 'pending'`]);
    if (balanceOf(acc) === Math.round(tl * 100)) return;
    const a = ok(await kc(sql, k.sa, 'kasa_adjust_open', { account_id: acc, target: String(tl), reason: 'test bakiyesi', client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve', allow_negative: true }));
    expect(balanceOf(acc)).toBe(Math.round(tl * 100));
  };
  const cashOf = (boat: string, cur = 'TRY') => accountOf({ owner_kind: 'boat', boat, currency: cur, kind: 'cash' })!;
  const allocRows = (exp: string) => suJson<number>(`select count(*) from fin.merkez_allocation where expense_id = '${exp}'`);
  const countOpen = (uid: string, boat: string, counted: string) => kc(sql, uid, 'kasa_count_open', {
    owner_kind: 'boat', boat_id: boat, kind: 'cash', lines: [{ currency: 'TRY', counted }], client_key: key() });

  beforeAll(async () => {
    sql = await openPg(6);
    k = await setupKasa(sql, { cancel: true });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownKasa(k);
  }, 180_000);

  it('R1: sayım B bekliyorken eski sayımın düzeltmesi onaylanır → B onayında yeni düzeltme YOK (900 kalır, 800 olmaz)', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 1000);
    // sayım A: kaptan 900 sayar, ortak onaylar → R1 (taban 1.000, Δ −100) bekliyor
    const cA = ok(await countOpen(k.k, k.b1, '900'));
    const dA = ok(await kc(sql, k.p, 'kasa_count_decide', { id: cA.count.id, action: 'confirm' }));
    expect(dA.adjusts).toHaveLength(1);
    const r1 = dA.adjusts[0];
    expect(r1).toMatchObject({ base_balance_minor: 100000, delta_minor: -10000, status: 'pending' });
    // sayım B açılır (R1 henüz yazılmadı → beklenen 1.000), sonra R1 onaylanır → bakiye 900
    const cB = ok(await countOpen(k.k, k.b1, '900'));
    expect(cB.count.lines.TRY).toMatchObject({ expected: 100000, counted: 90000 });
    ok(await kc(sql, k.p, 'kasa_adjust_decide', { id: r1.id, action: 'approve' }));
    expect(balanceOf(cash)).toBe(90000);
    // B onayı: sayım anındaki fiziksel 900 ile kitap (1.000 − 100) aynı → düzeltme talebi açılmaz
    const dB = ok(await kc(sql, k.p, 'kasa_count_decide', { id: cB.count.id, action: 'confirm' }));
    expect(dB.adjusts).toEqual([]);
    expect(suJson<number>(`select count(*) from fin.adjust_request where account_id = '${cash}' and status = 'pending'`)).toBe(0);
    expect(balanceOf(cash)).toBe(90000);
  });

  it('R1: sayım açıkken elle düzeltme (−20) onaylanır → sayım farkı kalan −30 (850), gerçek hareket (gider) etkilenmez', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 900);
    const c = ok(await countOpen(k.k, k.b1, '850'));
    // aynı hesapta elle düzeltme 900 → 880, onaylanır (sayım beklerken)
    const m = ok(await kc(sql, k.p, 'kasa_adjust_open', { account_id: cash, target: '880', reason: 'bilinen fark', client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: m.adjust.id, action: 'approve' }));
    // sayımdan sonra gerçek bir gider (−100) de yazılır; bu sayım farkına girmez, korunur
    const g = await newExpense(sql, { boat: k.b1, amount: 100, created_by: k.p });
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    expect(balanceOf(cash)).toBe(78000);
    const d = ok(await kc(sql, k.p, 'kasa_count_decide', { id: c.count.id, action: 'confirm' }));
    expect(d.adjusts).toHaveLength(1);
    expect(d.adjusts[0]).toMatchObject({ base_balance_minor: 88000, target_minor: 85000, delta_minor: -3000 });
    ok(await kc(sql, k.p, 'kasa_adjust_decide', { id: d.adjusts[0].id, action: 'approve' }));
    expect(balanceOf(cash)).toBe(75000);   // fiziksel 850 − sonradan ödenen 100
  });

  it('R2: Merkez dağıtımı — tutar Σ\'nin altına inince, para birimi ya da tekne değişince temizlenir; Σ ≤ yeni tutar kalır', async () => {
    const g = await newExpense(sql, { boat: null, amount: 1000, created_by: k.sa, category: 'Muhasebe' });
    ok(await kc(sql, k.sa, 'expense_approve', { expense_id: g, client_key: key() }));
    const alloc = (lines: [string, string][]) => kc(sql, k.sa, 'merkez_allocate', { expense_id: g,
      lines: lines.map(([b, amount]) => ({ boat_id: b, amount })), client_key: key() });
    ok(await alloc([[k.b1, '600'], [k.b2, '400']]));
    // tutar artar (Σ 1.000 ≤ 1.200) → dağıtım kalır
    const a1 = ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, amount: '1200', reason: 'fatura', client_key: key() }));
    expect(a1.allocations_cleared ?? 0).toBe(0);
    expect(allocRows(g)).toBe(2);
    // tutar 500'e iner (Σ 1.000 > 500) → dağıtım silinir, yanıt söyler
    const a2 = ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, amount: '500', reason: 'fatura yarı', client_key: key() }));
    expect(a2.allocations_cleared).toBe(2);
    expect(allocRows(g)).toBe(0);
    // para birimi değişir (EUR) → silinir
    ok(await alloc([[k.b1, '300']]));
    const a3 = ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, currency: 'EUR', exchange_rate: '36.5', reason: 'para birimi', client_key: key() }));
    expect(a3.allocations_cleared).toBe(1);
    expect(allocRows(g)).toBe(0);
    // tekneye atanır → silinir (artık tekne gideri)
    ok(await alloc([[k.b2, '100']]));
    const a4 = ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, boat_id: k.b1, reason: 'tekne gideri', client_key: key() }));
    expect(a4.allocations_cleared).toBe(1);
    expect(allocRows(g)).toBe(0);
  });

  it('R2: sahip geri alması tutarı Σ altına indirir → dağıtım silinir; F4 iptali satırları tutar ama okuma uçları listelemez', async () => {
    const g = await newExpense(sql, { boat: null, amount: 800, created_by: k.sa, category: 'Muhasebe' });
    ok(await kc(sql, k.sa, 'expense_approve', { expense_id: g, client_key: key() }));
    ok(await kc(sql, k.sa, 'merkez_allocate', { expense_id: g, lines: [{ boat_id: k.b1, amount: '500' }], client_key: key() }));
    const u = await execAs(sql, k.sa, `update public.expenses set amount = 300, amount_try = 300 where id = $1::uuid`, [g], { 'cy.undoing': '1' });
    expect(u.ok, errOf(u).message).toBe(true);
    expect(allocRows(g)).toBe(0);
    // F4 iptali: satırlar kalır (Geri al), ama listelenmez ve allocated_minor sayılmaz
    const g2 = await newExpense(sql, { boat: null, amount: 400, created_by: k.sa, category: 'Muhasebe' });
    ok(await kc(sql, k.sa, 'expense_approve', { expense_id: g2, client_key: key() }));
    ok(await kc(sql, k.sa, 'merkez_allocate', { expense_id: g2, lines: [{ boat_id: k.b2, amount: '150' }], client_key: key() }));
    const listed = async () => (ok(await kc(sql, k.sa, 'merkez_allocations', { from: '2026-12-01', to: '2026-12-31' })).rows as any[])
      .filter((r) => r.expense_id === g2).length;
    const allocated = async () => (ok(await kc(sql, k.sa, 'expense_payments', { from: '2026-12-01', to: '2026-12-31' })).rows as any[])
      .find((r) => r.expense_id === g2)?.allocated_minor ?? null;
    expect(await listed()).toBe(1);
    expect(await allocated()).toBe(15000);
    const cx = await openCancel(sql, k.sa2, g2, { target_kind: 'expense', reason_code: 'wrong_entry', approve_now: false });
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    const d = await decide(sql, k.sa, (cx as any).r.request.id, 'approve');
    expect(d.ok, errOf(d).message).toBe(true);
    expect(suJson<string>(`select to_json(status) from public.expenses where id = '${g2}'`)).toBe('rejected');
    expect(allocRows(g2)).toBe(1);
    expect(await listed()).toBe(0);
    expect(await allocated()).toBeNull();
  });

  it('R3: planlanan kaynağın değişikliği sahip geri almasıyla geri alınır; merkez_allocation geri alınamaz kaydı', async () => {
    const cash = cashOf(k.b1), bank = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'bank' })!;
    const g = await newExpense(sql, { boat: k.b1, amount: 25, created_by: k.c });
    ok(await kc(sql, k.sa, 'expense_payment_set', { expense_id: g, account_id: cash, client_key: key() }));
    ok(await kc(sql, k.sa, 'expense_payment_set', { expense_id: g, account_id: bank, client_key: key() }));
    const planned = () => suJson<string>(`select to_json(account_id) from fin.expense_source where expense_id = '${g}'`);
    expect(planned()).toBe(bank);
    const chg = suJson<number>(`select max(id) from audit.change where table_schema = 'fin' and table_name = 'expense_source' and row_key = '${g}'`);
    const as = (q: string, params: unknown[]) => commitAs(sql, k.sa, (tx) => tx.unsafe(q, params) as Promise<any[]>);
    const p = (await as(`select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify({ change_id: Number(chg) })]))[0].r;
    expect(p.ok, JSON.stringify(p)).toBe(true);
    let applied: any = null; let failure = '';
    try {
      applied = (await as(`select audit.undo_apply($1::text::jsonb, $2, false, false, 'test') as r`, [JSON.stringify({ change_id: Number(chg) }), p.preview_token]))[0].r;
    } catch (e) { failure = String((e as Error).message); }
    expect(failure).toBe('');
    expect(applied?.ok, JSON.stringify(applied)).toBe(true);
    expect(planned()).toBe(cash);
    expect(suJson<boolean>(`select to_json(undoable) from audit.tracked_table where table_schema = 'fin' and table_name = 'merkez_allocation'`)).toBe(false);
    expect(suJson<boolean>(`select to_json(undoable) from audit.tracked_table where table_schema = 'fin' and table_name = 'expense_source'`)).toBe(true);
  });

  it('R4: kaptanın tekne nakdi dökümünde maaş (Personel) gideri ve başkasının gideri kategori / açıklamasız; kendi gideri ve ortakta tam', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 1000);
    const gS = await newExpense(sql, { boat: k.b1, amount: 10, created_by: k.p, category: 'Personel', description: 'FX F7 maaş elden' });
    const gO = await newExpense(sql, { boat: k.b1, amount: 20, created_by: k.p, category: 'Yakıt', description: 'FX F7 ortak yakıt' });
    const gK = await newExpense(sql, { boat: k.b1, amount: 30, created_by: k.k, category: 'Yakıt', description: 'FX F7 kaptan yakıt' });
    for (const g of [gS, gO, gK]) ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const rowsOf = async (uid: string) => {
      const r = ok(await kc(sql, uid, 'kasa_account_movements', { account_id: cash }));
      return Object.fromEntries((r.rows as any[]).filter((m) => m.expense_id).map((m) => [m.expense_id, [m.expense_category, m.expense_description]]));
    };
    const cap = await rowsOf(k.k);
    expect(cap[gS]).toEqual([null, null]);
    expect(cap[gO]).toEqual([null, null]);
    expect(cap[gK]).toEqual(['Yakıt', 'FX F7 kaptan yakıt']);
    const par = await rowsOf(k.p);
    expect(par[gS]).toEqual(['Personel', 'FX F7 maaş elden']);
    expect(par[gO]).toEqual(['Yakıt', 'FX F7 ortak yakıt']);
    // tutar herkese görünür (kaptan o nakdi tutar ve sayar)
    const capAll = ok(await kc(sql, k.k, 'kasa_account_movements', { account_id: cash }));
    expect((capAll.rows as any[]).find((m) => m.expense_id === gS).amount_minor).toBe(-1000);
  });

  it('R5: fin/balances staff — ortak ve kaptan teknenin kaptan/tayfasını görür (hesabı olmasa da); tayfa ve muhasebeci boş liste', async () => {
    const staff = async (uid: string) => ((ok(await kc(sql, uid, 'kasa_balances', { boat_id: k.b1 })).staff ?? []) as any[])
      .map((s) => s.holder_id).sort();
    // B1 kaptan/tayfa atamaları: fx-captain, fx-crew; fx-inactive (pasif) ve fx-member (CRM rolü yok, oturum açamaz) → yok
    const expected = [k.k, k.c].sort();
    expect(await staff(k.p)).toEqual(expected);
    expect(await staff(k.k)).toEqual(expected);
    expect(await staff(k.sa)).toEqual(expected);
    expect(await staff(k.c)).toEqual([]);
    expect(await staff(k.a)).toEqual([]);
  });

  it('R6: ilk avans (hesapsız kişi) → kısmi gider → kullanılmayan avans teslimle (source_kind advance) tekne nakdine döner', async () => {
    const cash = cashOf(k.b1);
    await setBal(cash, 2000);
    const member = k.c;   // B1 tayfası; bu dosyada avans hesabı yok
    expect(accountOf({ owner_kind: 'advance', boat: k.b1, holder: member })).toBeNull();
    ok(await kc(sql, k.k, 'kasa_transfer', { from_account_id: cash, to_advance_holder_id: member, amount: '1000', client_key: key() }));
    const adv = accountOf({ owner_kind: 'advance', boat: k.b1, holder: member })!;
    expect(balanceOf(adv)).toBe(100000);
    const g = await newExpense(sql, { boat: k.b1, amount: 600, created_by: member });
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: adv, client_key: key() }));
    const h = ok(await kc(sql, member, 'kasa_handover_open', { boat_id: k.b1, holder_id: member, source_kind: 'advance',
      lines: [{ currency: 'TRY', amount: '400' }], client_key: key() }));
    ok(await kc(sql, k.k, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    expect(balanceOf(adv)).toBe(0);
    expect(balanceOf(cash)).toBe(200000 - 100000 + 40000);
  });

  it('R6: ikinci Merkez banka hesabı account_id ile sayılır (varsayılan hesap değil)', async () => {
    const add = ok(await kc(sql, k.sa, 'kasa_account_set', { owner_kind: 'merkez', kind: 'bank', currency: 'TRY', label: 'FX Ziraat' }));
    const second = add.account.id as string;
    const c = ok(await kc(sql, k.sa2, 'kasa_count_open', { owner_kind: 'merkez', kind: 'bank', account_id: second,
      lines: [{ currency: 'TRY', counted: '0' }], client_key: key() }));
    expect(c.count.lines.TRY.account_id).toBe(second);
    // varsayılan Merkez banka hesabının sayımı ayrı kapsam değil (count_one_pending kapsam başına) → açık madde; burada geri çekilir
    ok(await kc(sql, k.sa2, 'kasa_count_decide', { id: c.count.id, action: 'withdraw' }));
  });
});
