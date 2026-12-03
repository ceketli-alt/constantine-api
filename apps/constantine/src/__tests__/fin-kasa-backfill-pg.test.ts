/**
 * PARCA-F7 §8.3 T-BF (fin-kasa-backfill-pg) — canlı biçimli 1 Ara–bugün satırları kasaya doğru cebe yerleşir (gerçek PG).
 *   Faz A: 0038 kurulu, 0039 YOK; F1/F4/F5 uçlarıyla canlıdaki biçimde satırlar yazılır (tahsilat nakit/havale/kart, döviz,
 *   para üstü, kart farkı, bahşiş, "bahşiş" sınıflı fazla, ters kayıt, kısmi iptal iadesi, acente, indirim, eski kapora/ödeme
 *   tembel taşıması, Kasım tarihli satırlar). Faz B: 0039 kurulur → tek seferlik damga; bakiyeler §8.3 tablosu. Faz C: aynı
 *   satırlar 0039 kuruluyken (ayrı rezervasyonlarla) → damga AYNI cebi verir (parite; #16 belgelenen fark).
 *   Ardından KF1 (spec): teslim, kendi teslimini onaylama, bakiye üstü teslim, gider ödemesi, Kasım gideri.
 * Dosya sonunda F7, F4, F5 ve F1 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import type postgres from 'postgres';
import { openPg, MIG } from './docs-pg-helpers.js';
import { su, suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, newBooking, newExpense, balanceOf, accountOf, key, type FinOut } from './fin-pg-helpers.js';
import { openCancel } from './fin-cancel-helpers.js';
import { setupKasa, teardownKasa, kc, type KasaFx } from './fin-kasa-fixture.js';

describe.skipIf(!FIN_PG_ENABLED)('F7 tek seferlik damga ve canlı biçimli satırlar (gerçek PG)', () => {
  let sql: postgres.Sql;
  let k: KasaFx;
  const ok = (o: FinOut) => { expect(o.ok, String((o as any).error?.message) + ' ' + String((o as any).error?.detail ?? '')).toBe(true); return (o as any).r; };
  const legs = (r: any): any[] => (r?.legs ?? (r?.movement ? [r.movement] : r?.movements ?? []));
  const pocket = (id: string) => suJson<any>(`select to_json(x) from (select a.owner_kind, a.boat_id, a.holder_profile_id, a.currency, a.kind
      from fin.movement m left join fin.account a on a.id = m.account_id where m.id = '${id}') x`);

  /** Senaryo satırları; dönüş etiket → hareket kimlikleri. */
  async function scenario(): Promise<{ ids: Record<string, string[]>; r9: string }> {
    const ids: Record<string, string[]> = {};
    const put = (tag: string, r: any, kinds?: string[]) => {
      ids[tag] = [...(ids[tag] ?? []), ...legs(r).filter((m: any) => !kinds || kinds.includes(m.kind)).map((m: any) => m.id as string)];
    };
    const r1 = await newBooking(sql, { boat: k.b1, price: 3000 });
    // #2 önce (iade dağıtımı sondan başa: kısmi iade nakit satırından düşsün)
    put('2', ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r1, amount: '500', method: 'transfer', holder_id: k.c, business_date: '2026-12-02', client_key: key() })));
    put('1', ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r1, amount: '1000', method: 'cash', holder_id: k.c, business_date: '2026-12-02', client_key: key() })));
    const r2 = await newBooking(sql, { boat: k.b1, price: 500, currency: 'EUR', rate: 35 });
    put('3', ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r2, amount: '100', currency: 'EUR', method: 'cash', holder_id: k.k, business_date: '2026-12-02', client_key: key() })));
    put('4', ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r2, amount: '50', currency: 'EUR', method: 'cash', holder_id: k.k, business_date: '2026-11-28', client_key: key() })));
    // #5 eski sütunlu "ödendi" (Kasım) → Aralık'ta bahşiş sınıflı tahsilat tembel taşımayı tetikler
    const r3 = await newBooking(sql, { boat: k.b1, price: 800, payment_status: 'paid', payment_method: 'cash', payment_collector_id: k.c, payment_date: '2026-11-20' });
    ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r3, amount: '50', method: 'cash', holder_id: k.c, overpay_class: 'tip', client_key: key() }));
    const lp = suJson<string>(`select to_json(id) from fin.movement where booking_id = '${r3}' and kind = 'legacy_paid'`);
    ids['5'] = [lp];
    put('6', ok(await kc(sql, k.sa, 'reverse_fx', { movement_id: lp, reason: 'Eski kayıt düzeltmesi', client_key: key() })));
    // #7 + #8: EUR rezervasyona TL nakit (TCMB) + bahşiş bacağı
    const r7 = ok(await kc(sql, k.c, 'collect_fx', { booking_id: r2, amount: '3500', currency: 'TRY', method: 'cash', client_key: key(), tip: { amount: '200', currency: 'TRY' } }));
    put('7', r7, ['collection']); put('8', r7, ['tip']);
    // #9: 100 EUR, para üstü 300 TL
    const r4 = await newBooking(sql, { boat: k.b1, price: 500, currency: 'EUR', rate: 35 });
    const r9x = ok(await kc(sql, k.k, 'collect_fx', { booking_id: r4, amount: '100', currency: 'EUR', method: 'cash', client_key: key(), change: { amount: '300', currency: 'TRY' } }));
    put('9c', r9x, ['collection']); put('9ch', r9x, ['change']);
    // #10: kart + kart farkı
    const r5 = await newBooking(sql, { boat: k.b1, price: 2000 });
    const r10 = ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r5, amount: '1000', method: 'card', client_key: key(), card_fee: { apply: true, segment: 'individual' } }));
    put('10', r10);
    // #11: F1 yolu, fazla 100 "bahşiş"
    const r6 = await newBooking(sql, { boat: k.b1, price: 1000 });
    put('11', ok(await kc(sql, k.sa, 'collect', { booking_id: r6, amount: '1100', method: 'cash', holder_id: k.c, overpay_class: 'tip', client_key: key() })));
    // #12: tahsilat + ters kayıt
    const r7b = await newBooking(sql, { boat: k.b1, price: 1000 });
    const m12 = ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r7b, amount: '400', method: 'cash', holder_id: k.c, business_date: '2026-12-02', client_key: key() }));
    put('12', m12);
    put('12r', ok(await kc(sql, k.sa, 'reverse_fx', { movement_id: legs(m12)[0].id, reason: 'Yanlış giriş düzeltme', client_key: key() })));
    // #13: r1 kısmi iptal, iade 300 TL (aslı tahsil eden C, nakit)
    const cx = await openCancel(sql, k.sa, r1, { refund_type: 'partial', refund_amount: '300', approve_now: true });
    expect(cx.ok, String((cx as any).error?.message)).toBe(true);
    ids['13'] = suJson<string[]>(`select coalesce(json_agg(id), '[]') from fin.movement where booking_id = '${r1}' and kind = 'refund'`);
    ids['13f'] = suJson<string[]>(`select coalesce(json_agg(id), '[]') from fin.movement where booking_id = '${r1}' and kind = 'forfeit'`);
    // #14: indirim (r5 kalan) + #15 eski kapora (acente işaretiyle tembel taşıma)
    put('14d', ok(await kc(sql, k.sa, 'close_remaining', { booking_id: r5, reason: 'Pazarlık indirimi', client_key: key() })));
    const r8 = await newBooking(sql, { boat: k.b1, price: 1000, payment_status: 'deposit', deposit_amount: 250, deposit_method: 'cash', deposit_date: '2026-12-01' });
    ok(await kc(sql, k.sa, 'mark_agency', { booking_id: r8, note: 'acente aldı', client_key: key() }));
    ids['15'] = [suJson<string>(`select to_json(id) from fin.movement where booking_id = '${r8}' and kind = 'legacy_deposit'`)];
    ids['14a'] = [suJson<string>(`select to_json(id) from fin.movement where booking_id = '${r8}' and kind = 'agency'`)];
    // #16: r9 (B1) C nakit 600, sonra r9 B2'ye alınır
    const r9 = await newBooking(sql, { boat: k.b1, price: 1000 });
    put('16', ok(await kc(sql, k.sa, 'collect_fx', { booking_id: r9, amount: '600', method: 'cash', holder_id: k.c, client_key: key() })));
    await sql`update public.bookings set boat_id = ${k.b2}::uuid where id = ${r9}::uuid`;
    return { ids, r9 };
  }

  let A: Record<string, string[]>;
  const acc = {
    escC: () => accountOf({ owner_kind: 'escrow', boat: k.b1, holder: k.c, currency: 'TRY' })!,
    escCB2: () => accountOf({ owner_kind: 'escrow', boat: k.b2, holder: k.c, currency: 'TRY' })!,
    bankTRY: () => accountOf({ owner_kind: 'boat', boat: k.b1, currency: 'TRY', kind: 'bank' })!,
    cashTRY: () => accountOf({ owner_kind: 'boat', boat: k.b1, currency: 'TRY', kind: 'cash' })!,
    escKEUR: () => accountOf({ owner_kind: 'escrow', boat: k.b1, holder: k.k, currency: 'EUR' })!,
    escKTRY: () => accountOf({ owner_kind: 'escrow', boat: k.b1, holder: k.k, currency: 'TRY' })!,
  };

  beforeAll(async () => {
    sql = await openPg(4);
    k = await setupKasa(sql, { cancel: true, on: false });
  }, 180_000);
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    await sql?.end({ timeout: 5 });
    teardownKasa(k);
  }, 180_000);

  it('Faz A: 0039 yokken satırlar hesapsız yazılır; fin/status kasa koşulu (damga tetikleyicisi) yok', async () => {
    const s = await scenario();
    A = s.ids;
    expect(suJson<number>(`select count(*) from fin.movement where account_id is not null`)).toBe(0);
    expect(suJson<boolean>(`select to_json(exists (select 1 from pg_trigger where tgname = 'fin_movement_kasa_stamp'))`)).toBe(false);
  });

  it('Faz B: 0039 → tek seferlik damga; bakiyeler (§8.3 tablosu); Kasım satırları hesapsız; reconcile (3) = 0; ikinci çalıştırma 0', () => {
    const out = su(['-c', 'set client_min_messages = notice', '-f', path.join(MIG, '0039_fin_kasa_on.sql')]);
    expect(out.stderr).toMatch(/0039: damgalanan satır \d+/);
    expect(balanceOf(acc.escC())).toBe(520000);
    expect(balanceOf(acc.bankTRY())).toBe(160000);
    expect(balanceOf(acc.escKEUR())).toBe(20000);
    expect(balanceOf(acc.escKTRY())).toBe(-30000);
    expect(balanceOf(acc.cashTRY())).toBe(25000);
    // #16 (a): 0039'dan önce yazılıp sonra damgalanan satır damga anındaki rezervasyon teknesinde (S-4, belgelenen sınır)
    expect(balanceOf(acc.escCB2())).toBe(60000);
    // Kasım satırları (#4, #5, #6) hesapsız; Aralık nakit satırları hesaplı; bahşiş bacağı ve nakitsiz satırlar hesapsız
    const nulls = ['4', '5', '6'].flatMap((t) => A[t]!);
    expect(suJson<number>(`select count(*) from fin.movement where id in (${nulls.map((x) => `'${x}'`).join(',')}) and account_id is null`)).toBe(3);
    for (const t of ['8', '13f', '14d', '14a']) {
      for (const id of A[t]!) expect(pocket(id).owner_kind, t).toBeNull();
    }
    expect(pocket(A['8']![0]!).owner_kind).toBeNull();
    expect(suJson<number>(`select count(*) from fin._kasa_drift_rows() where item = 'unstamped'`)).toBe(0);
    // F5 bahşiş emaneti ayrı: C'nin B1 TRY bahşişi = 200 (#8) + 100 (#11 fazlası) + 50 (#5 tetik tahsilatı)
    expect(suJson<number>(`select fin._escrow_balance('${k.c}', '${k.b1}', 'TRY')`)).toBe(35000);
    const again = su(['-c', 'set client_min_messages = notice', '-f', path.join(MIG, '0039_fin_kasa_on.sql')]);
    expect(again.stderr).toMatch(/0039: damgalanan satır 0 /);
  });

  it('Faz C: 0039 kuruluyken aynı satırlar → damga aynı cebi verir (parite); #16 (b) yazıldığı teknede kalır', async () => {
    const C = (await scenario()).ids;
    const norm = (p: any) => p && { ...p, boat_id: p.boat_id };
    for (const t of Object.keys(A)) {
      if (t === '16') continue;
      expect(A[t]!.length, t).toBe(C[t]!.length);
      for (let i = 0; i < A[t]!.length; i++) {
        expect(norm(pocket(C[t]![i]!)), `#${t}[${i}]`).toEqual(norm(pocket(A[t]![i]!)));
      }
    }
    expect(pocket(A['16']![0]!)).toMatchObject({ owner_kind: 'escrow', boat_id: k.b2, holder_profile_id: k.c });
    expect(pocket(C['16']![0]!)).toMatchObject({ owner_kind: 'escrow', boat_id: k.b1, holder_profile_id: k.c });
    // ikinci tur: C'nin B1 emaneti 5200 + 5200 + 600 (#16 b)
    expect(balanceOf(acc.escC())).toBe(520000 * 2 + 60000);
  });

  it('KF1: teslim (C açar, K onaylar), kendi teslimini onaylayamaz, bakiye üstü teslim; gider ödemesi; Kasım gideri kasaya girmez', async () => {
    const esc = acc.escC(), cash = acc.cashTRY();
    const e0 = balanceOf(esc), c0 = balanceOf(cash);
    const h = ok(await kc(sql, k.c, 'kasa_handover_open', { boat_id: k.b1, holder_id: k.c, source_kind: 'escrow',
      lines: [{ currency: 'TRY', amount: String((e0 - 20000) / 100) }], client_key: key() }));
    const self = await kc(sql, k.c, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' });
    expect((self as any).error?.constraint_name).toBe('crm_guard_fin_self_confirm');
    const conf = ok(await kc(sql, k.k, 'kasa_handover_decide', { id: h.handover.id, action: 'confirm' }));
    expect(conf.movements).toHaveLength(2);
    expect(new Set(conf.movements.map((m: any) => m.pair_id))).toEqual(new Set([h.handover.id]));
    expect(balanceOf(esc)).toBe(20000);
    expect(balanceOf(cash)).toBe(c0 + e0 - 20000);
    // C'nin emaneti 200 iken 300'lük teslim (K açar)
    const over = await kc(sql, k.k, 'kasa_handover_open', { boat_id: k.b1, holder_id: k.c, source_kind: 'escrow',
      lines: [{ currency: 'TRY', amount: '300' }], client_key: key() });
    expect((over as any).error?.message).toBe('escrow_insufficient');
    // P 750 TL gideri B1 nakitten onaylar
    const c1 = balanceOf(cash);
    const g = await newExpense(sql, { boat: k.b1, amount: 750, created_by: k.c, date: '2026-12-03' });
    const ap = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g, account_id: cash, client_key: key() }));
    expect(ap.kasa).toBe('paid');
    expect(balanceOf(cash)).toBe(c1 - 75000);
    // 2026-11-25 tarihli gider: onaylanır, hareket yok
    const g2 = await newExpense(sql, { boat: k.b1, amount: 500, created_by: k.c, date: '2026-11-25' });
    const ap2 = ok(await kc(sql, k.p, 'expense_approve', { expense_id: g2, account_id: cash, client_key: key() }));
    expect(ap2).toMatchObject({ status: 'approved', kasa: 'before_milat', movement: null });
    expect(balanceOf(cash)).toBe(c1 - 75000);
    expect(suJson<string>(`select to_json(status) from public.expenses where id = '${g2}'`)).toBe('approved');
  });
});
