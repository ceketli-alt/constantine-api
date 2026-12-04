/**
 * PARCA-F7 §8.3 T-KF (fin-kasa-kf-pg) — spec KF2–KF6 (KF1 fin-kasa-backfill-pg'de, T-BF durumunun devamı) (gerçek PG).
 *   KF2 gider onayı/ret tekrarı (client_key, F4 iptal ve "Geri al", 0035'siz REST reddi, iki paralel onay);
 *   KF3 transferin iki tarafı ve rol yolları; KF4 tekrar düzeltme farkı (A1/A2); KF5 kategori eş anlamlısı;
 *   KF6 rapor toplamları tutarlılığı (ödeme ↔ gider, bakiye ↔ satır, aylık özet Merkez'siz, hesaplaşma girdisi Merkez'siz).
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg, PG_URL } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newExpense, balanceOf, accountOf, key, installPartnership, uninstallPartnership, type FinOut } from './fin-pg-helpers.js';
import { openCancel, decide, revert, cancelOff, cancelOn, execAs, errOf } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 KF2–KF6 (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const err = (o: FinOut) => ({ code: (o as any).error?.code, message: (o as any).error?.message, constraint: (o as any).error?.constraint_name });
  /** Hesabı hedef bakiyeye düzeltme ile getirir (SA açar, SA onaylar: yönetici kendi talebini onaylayabilir). */
  const setBal = async (acc: string, tl: number) => {
    const a = ok(await kc(sql, k.sa, 'kasa_adjust_open', { account_id: acc, target: String(tl), reason: 'test bakiyesi', client_key: key() }));
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: a.adjust.id, action: 'approve', allow_negative: true }));
    expect(balanceOf(acc)).toBe(Math.round(tl * 100));
  };
  const livePays = (exp: string) => suJson<any[]>(`select coalesce(json_agg(m.amount_minor), '[]') from fin.movement m where m.expense_id = '${exp}'
     and m.kind = 'expense_payment' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)`);

  beforeAll(async () => {
    sql = await openPg(6);
    k = await setupKasa(sql, { cancel: true });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownKasa(k);
  }, 180_000);

  it('KF2: onay → −400; aynı anahtar replay; farklı anahtar not_pending; F4 iptal → ters; Geri al → yeniden; ikinci iptal → geri', async () => {
    const cash = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    await setBal(cash, 5000);
    const g = await newExpense(sql, { boat: k.b1, amount: 400, created_by: k.c, date: '2026-12-02' });
    const ck = key();
    const a1 = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: ck }));
    expect(a1.kasa).toBe('paid');
    expect(balanceOf(cash)).toBe(460000);
    const rep = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: ck }));
    expect(rep.replay).toBe(true);
    expect(err(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() })).message).toBe('not_pending');
    expect(livePays(g)).toEqual([-40000]);
    // F4 iptal: SA açar, P onaylar → ödeme ters kaydı
    const cx = await openCancel(sql, k.sa, g, { target_kind: 'expense', reason_code: 'duplicate', approve_now: false });
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    const reqId = (cx as any).r.request.id as string;
    const d = await decide(sql, k.p, reqId, 'approve');
    expect(d.ok, String((d as any).error?.message)).toBe(true);
    expect(balanceOf(cash)).toBe(500000);
    expect(livePays(g)).toEqual([]);
    // Geri al → aynı hesaptan yeni −400
    const rv = await revert(sql, k.p, reqId);
    expect(rv.ok, String((rv as any).error?.message)).toBe(true);
    expect(balanceOf(cash)).toBe(460000);
    expect(livePays(g)).toEqual([-40000]);
    // ikinci iptal (SA anında) → yine geri
    const cx2 = await openCancel(sql, k.sa, g, { target_kind: 'expense', reason_code: 'duplicate', approve_now: true });
    expect(cx2.ok, String((cx2 as any).error?.message)).toBe(true);
    expect(balanceOf(cash)).toBe(500000);
    expect(livePays(g)).toEqual([]);
  });

  it('KF2: 0035 kurulu DEĞİLKEN REST approved → rejected (ortak JWT) → eşitleme ters kaydı; iki paralel onay → tek hareket', async () => {
    const cash = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    await setBal(cash, 3000);
    const g = await newExpense(sql, { boat: k.b1, amount: 400, created_by: k.c, date: '2026-12-02' });
    ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    expect(balanceOf(cash)).toBe(260000);
    cancelOff();
    try {
      const u = await execAs(sql, k.p, `update public.expenses set status = 'rejected' where id = $1::uuid`, [g]);
      expect(u.ok, errOf(u).message).toBe(true);
      expect(balanceOf(cash)).toBe(300000);
      expect(livePays(g)).toEqual([]);
    } finally {
      cancelOn();
    }
    // iki paralel onay (iki işlem, farklı anahtar) → biri not_pending
    const g2 = await newExpense(sql, { boat: k.b1, amount: 100, created_by: k.c, date: '2026-12-02' });
    const [x, y] = await Promise.all([
      kc(sql, k.p, 'expense_approve', { expense_id: g2, account_id: cash, client_key: key() }),
      kc(sql, k.sa, 'expense_approve', { expense_id: g2, account_id: cash, client_key: key() }),
    ]);
    expect([x.ok, y.ok].filter(Boolean)).toHaveLength(1);
    expect([err(x).message, err(y).message].filter(Boolean)).toEqual(['not_pending']);
    expect(livePays(g2)).toEqual([-10000]);
  });

  it('KF3: transferin iki tarafı (aynı pair_id, Σ = 0, TL zıt eşit); B1 → B2 iki tarafta görünür; rol yolları', async () => {
    const c1 = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'cash' })!;
    const c2 = accountOf({ owner_kind: 'boat', boat: k.b2, kind: 'cash' })!;
    const bank1 = accountOf({ owner_kind: 'boat', boat: k.b1, kind: 'bank' })!;
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    await setBal(c1, 5000);
    const m0 = balanceOf(mz);
    const t = ok(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: c1, to_account_id: mz, amount: '1000', client_key: key() }));
    expect(t.movements).toHaveLength(2);
    expect(t.movements[0].pair_id).toBe(t.movements[1].pair_id);
    expect(t.movements[0].amount_minor + t.movements[1].amount_minor).toBe(0);
    expect(t.movements[0].amount_try_minor + t.movements[1].amount_try_minor).toBe(0);
    expect(t.movements.find((m: any) => m.account_id === mz)).toMatchObject({ boat_id: null, booking_id: null, kind: 'transfer' });
    expect(balanceOf(c1)).toBe(400000);
    expect(balanceOf(mz)).toBe(m0 + 100000);
    // B1 → B2 (SA): P2 B2'de +, P B1'de − görür (A5)
    const b2before = balanceOf(c2);
    ok(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: c1, to_account_id: c2, amount: '500', client_key: key() }));
    const seen = async (uid: string, boat: string, acc: string) => (ok(await kc(sql, uid, 'kasa_balances', { boat_id: boat })).accounts as any[]).find((a) => a.id === acc)?.balance_minor;
    expect(await seen(k.p2, k.b2, c2)).toBe(b2before + 50000);
    expect(await seen(k.p, k.b1, c1)).toBe(350000);
    // rol yolları
    expect(err(await kc(sql, k.p, 'kasa_transfer', { from_account_id: c1, to_account_id: mz, amount: '10', client_key: key() })).constraint).toBe('crm_guard_fin_role');
    expect(err(await kc(sql, k.p2, 'kasa_transfer', { from_account_id: c1, to_account_id: c2, amount: '10', client_key: key() })).constraint).toBe('crm_guard_fin_role');
    expect(err(await kc(sql, k.k, 'kasa_transfer', { from_account_id: c1, to_account_id: bank1, amount: '10', client_key: key() })).constraint).toBe('crm_guard_fin_role');
    // "Avans ver" ilk kez: hedef kişi (hesap sunucuda açılır), kaptan
    const t0 = ok(await kc(sql, k.k, 'kasa_transfer', { from_account_id: c1, to_advance_holder_id: k.c, amount: '50', client_key: key() }));
    const adv = suJson<string>(`select to_json(id) from fin.account where owner_kind = 'advance' and holder_profile_id = '${k.c}' and boat_id = '${k.b1}' and currency = 'TRY'`);
    expect(t0.movements[1].account_id).toBe(adv);
    expect(balanceOf(adv)).toBe(5000);
    expect(err(await kc(sql, k.c, 'kasa_transfer', { from_account_id: c1, to_advance_holder_id: k.c, amount: '1', client_key: key() })).constraint).toBe('crm_guard_fin_role');
    // emanet kaynak olamaz (A4); avans kaynak yalnız teslimle
    const esc = suJson<string>(`select to_json(fin._kasa_account('escrow', '${k.b1}', '${k.c}', 'TRY', 'cash'))`);
    expect(err(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: esc, to_account_id: c1, amount: '1', client_key: key() })).message).toBe('escrow_not_spendable');
    expect(err(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: adv, to_account_id: c1, amount: '1', client_key: key() })).message).toBe('route_not_allowed');
    // kasa ters kaydı: grubun iki bacağı; ikinci kez already_reversed
    const rv = ok(await kc(sql, k.sa, 'kasa_reverse', { movement_id: t.movements[0].id, reason: 'yanlış transfer', client_key: key() }));
    expect(rv.movements).toHaveLength(2);
    expect(balanceOf(mz)).toBe(m0);
    expect(err(await kc(sql, k.sa, 'kasa_reverse', { movement_id: t.movements[0].id, reason: 'tekrar', client_key: key() })).message).toBe('already_reversed');
  });

  it('KF4: A1 (1.000 → 800 → 700 = 9.300) ve A2 (ikinci sayım eski talebi geçersiz kılar, birikmez = 9.200); ikinci bekleyen düzeltme 409', async () => {
    const h = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    await setBal(h, 10000);
    const g = await newExpense(sql, { boat: null, amount: 1000, created_by: k.sa, date: '2026-12-02', category: 'Muhasebe' });
    ok(await kc(sql, k.sa, 'expense_approve', { expense_id: g, account_id: h, client_key: key() }));
    expect(balanceOf(h)).toBe(900000);
    ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, amount: '800', reason: 'fatura düzeltildi', client_key: key() }));
    expect(balanceOf(h)).toBe(920000);
    ok(await kc(sql, k.sa, 'expense_amend', { expense_id: g, amount: '700', reason: 'fatura yine düzeltildi', client_key: key() }));
    expect(balanceOf(h)).toBe(930000);
    expect(suJson<number>(`select to_json(amount_try) from public.expenses where id = '${g}'`)).toBe(700);
    // sayım 9.000 (beklenen 9.300) → Δ −300 bekliyor
    const c1 = ok(await kc(sql, k.sa2, 'kasa_count_open', { owner_kind: 'merkez', kind: 'cash', lines: [{ currency: 'TRY', counted: '9000' }], client_key: key() }));
    expect(c1.count.lines.TRY).toMatchObject({ expected: 930000, counted: 900000 });
    const d1 = ok(await kc(sql, k.sa, 'kasa_count_decide', { id: c1.count.id, action: 'confirm' }));
    expect(d1.adjusts).toHaveLength(1);
    expect(d1.adjusts[0]).toMatchObject({ delta_minor: -30000, status: 'pending', source: 'count' });
    // onaylanmadan ikinci sayım 9.200 → eski talep superseded, yeni Δ −100
    const c2 = ok(await kc(sql, k.sa2, 'kasa_count_open', { owner_kind: 'merkez', kind: 'cash', lines: [{ currency: 'TRY', counted: '9200' }], client_key: key() }));
    const d2 = ok(await kc(sql, k.sa, 'kasa_count_decide', { id: c2.count.id, action: 'confirm' }));
    expect(d2.adjusts[0]).toMatchObject({ delta_minor: -10000, base_balance_minor: 930000, target_minor: 920000 });
    expect(suJson<string>(`select to_json(status) from fin.adjust_request where id = '${d1.adjusts[0].id}'`)).toBe('superseded');
    ok(await kc(sql, k.sa, 'kasa_adjust_decide', { id: d2.adjusts[0].id, action: 'approve' }));
    expect(balanceOf(h)).toBe(920000);
    // aynı hesaba elle ikinci bekleyen düzeltme
    ok(await kc(sql, k.sa, 'kasa_adjust_open', { account_id: h, target: '9100', reason: 'elle', client_key: key() }));
    expect(err(await kc(sql, k.sa2, 'kasa_adjust_open', { account_id: h, target: '9000', reason: 'elle 2', client_key: key() })).message).toBe('adjust_pending');
  });

  it('KF5: "salary" ve "Personel" aynı hesaptan; döküm ham kategoriyi döner; transfer satırının kategorisi yok; toplam kategoriden bağımsız', async () => {
    const cash = accountOf({ owner_kind: 'boat', boat: k.b2, kind: 'cash' })!;
    await setBal(cash, 2000);
    const g1 = await newExpense(sql, { boat: k.b2, amount: 100, created_by: k.p2, category: 'salary', date: '2026-12-02' });
    const g2 = await newExpense(sql, { boat: k.b2, amount: 150, created_by: k.p2, category: 'Personel', date: '2026-12-02' });
    for (const g of [g1, g2]) ok(await kc(sql, k.p2, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    const mz = accountOf({ owner_kind: 'merkez', kind: 'cash' })!;
    ok(await kc(sql, k.sa, 'kasa_transfer', { from_account_id: cash, to_account_id: mz, amount: '10', client_key: key() }));
    const r = ok(await kc(sql, k.p2, 'kasa_account_movements', { account_id: cash }));
    const cats = (r.rows as any[]).filter((m) => m.kind === 'expense_payment').map((m) => m.expense_category).sort();
    expect(cats).toEqual(['Personel', 'salary']);
    const tr = (r.rows as any[]).find((m) => m.kind === 'transfer' && m.amount_minor === -1000);
    expect(tr.expense_category).toBeNull();
    expect(tr.counterpart_label).toContain('Merkez');
    expect((r.rows as any[]).at(-1).running_minor).toBe(r.balance_minor);
    expect(r.balance_minor).toBe(200000 - 10000 - 15000 - 1000);
  });

  it('KF6: ödeme ↔ gider; Σ bakiye = Σ damgalı satır; aylık özet Merkez gideri (kasa açık: yok, kapalı: var); hesaplaşma girdisinde Merkez yok', async () => {
    // (a) B1 hesaplarından canlı ödemeler = − B1'in onaylı, ödemesi B1 hesabında olan giderleri
    const a = suJson<any>(`select json_build_object('pay', coalesce(sum(m.amount_minor), 0), 'exp', coalesce((select sum(round(e.amount * 100))
        from public.expenses e where e.status = 'approved' and exists (select 1 from fin.movement x join fin.account xa on xa.id = x.account_id
         where x.expense_id = e.id and x.kind = 'expense_payment' and xa.boat_id = '${k.b1}'
           and not exists (select 1 from fin.movement r where r.reverses_id = x.id))), 0))
      from fin.movement m join fin.account ac on ac.id = m.account_id
     where m.kind = 'expense_payment' and ac.boat_id = '${k.b1}' and not exists (select 1 from fin.movement r where r.reverses_id = m.id)`);
    expect(Number(a.pay)).toBe(-Number(a.exp));
    // (b) para birimi başına Σ bakiye = Σ damgalı nakit etkili satırların kasa tutarı (transfer/teslim bacakları birbirini götürür)
    const b = suJson<any[]>(`select json_agg(x) from (select a.currency, sum(b.balance_minor) as bal,
        (select coalesce(sum(fin._kasa_amount(m, o)), 0) from fin.movement m left join fin.movement o on o.id = m.reverses_id
          join fin.account aa on aa.id = m.account_id where aa.currency = a.currency and m.cash_effect and m.business_date >= date '2026-12-01') as rows
        from fin.balance b join fin.account a on a.id = b.account_id group by a.currency) x`);
    for (const r of b) expect(Number(r.bal), r.currency).toBe(Number(r.rows));
    // (c) aylık özet (ortak/muhasebeci): Merkez gideri kasa açıkken yok, kapalıyken var (bugünkü)
    const keys = ['DATABASE_URL', 'FIN_LEDGER', 'FIN_FX', 'FIN_KASA'] as const;
    const saved = Object.fromEntries(keys.map((x) => [x, process.env[x]]));
    process.env.DATABASE_URL = PG_URL;
    try {
      const dd = await import('../daily-digest.js');
      process.env.FIN_LEDGER = 'on'; process.env.FIN_FX = 'on'; process.env.FIN_KASA = 'on';
      const on = await dd.fetchMonthlyFinancials([k.b1], '2026-12-31');
      delete process.env.FIN_KASA;
      const off = await dd.fetchMonthlyFinancials([k.b1], '2026-12-31');
      const merkezTry = Number(suJson<number>(`select to_json(coalesce(sum(amount_try), 0)) from public.expenses
         where boat_id is null and status = 'approved' and date between '2026-12-01' and '2026-12-31'`));
      expect(merkezTry).toBeGreaterThan(0);
      expect(off!.expenseTryMTD - on!.expenseTryMTD).toBeCloseTo(merkezTry, 2);
      // (d) hesaplaşma girdisi (B1, Aralık) Merkez giderini içermez
      const st = await import('../settlement.js');
      installPartnership();
      let inp: any;
      try { inp = await st.loadSettlementInput(k.b1, '2026-12-01', '2026-12-31'); } finally { uninstallPartnership(); }
      const ids = new Set((inp.expenses as any[]).map((e) => e.id));
      const merkezIds = suJson<string[]>(`select coalesce(json_agg(id), '[]') from public.expenses where boat_id is null`);
      for (const id of merkezIds) expect(ids.has(id)).toBe(false);
      const db = await import('../db.js');
      await (db as any).sql?.end?.({ timeout: 5 });
    } finally {
      for (const x of keys) { if (saved[x] === undefined) delete process.env[x]; else process.env[x] = saved[x]!; }
    }
  });
});
