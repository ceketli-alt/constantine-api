/**
 * SPEC-FIN Sürüm 2 §5.3 (F2) — gerçek PG (atılabilir küme; rls-testdb-setup.sh). PG koşusu --no-file-parallelism.
 *   - 0031 up×2 / down×2: `pg_dump -s` eşitliği; yalnız üretici gövdesinde bir satır değişir; satır sonları (canlıda CRLF)
 *     korunur, down gövdeyi bayt bayt geri verir; beklenmeyen gövdede migration durur ve hiçbir şey değişmez.
 *   - Üretici (şablon → taslak): 0031 açıkken şablon türü Türkçe kanonik ad; diğer bütün sütunlar 0031 öncesiyle aynı.
 *   - Acente talebi onayı: 0031 gövdeye dokunmaz, total_price_try 0 kalır (onay penceresi tutarı € soruyor; RPC para
 *     birimi/kur almıyor → TRY×1 aynası €'yu ₺ sayardı). Önceki 0031 taslağının aynası kümede kalmışsa up onu kaldırır.
 *   - Günlük özet sorguları: aylık gider yalnız onaylı, kategoriler kanonik; geciken ödemede kur okunur.
 * Dosya sonunda 0031 UYGULANMAMIŞ bırakılır (diğer PG dosyaları kümenin döküm halini bekler).
 * Kişiler sentetik (fx-*@example.invalid), ad/telefon yok.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG, PG_URL, openPg } from './docs-pg-helpers.js';
import { SU_ENABLED, su, suJson, suDumpSchema, commitAs } from './owner-pg-helpers.js';

const UP = path.join(MIG, '0031_fin_categories.sql');
const DOWN = path.join(MIG, '0031_fin_categories.down.sql');
const GEN = 'public._rpc0020_generate_recurring_expenses()';
const APR = 'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)';
const TAG = `F2T${Date.now().toString(36).toUpperCase()}`;

const up = () => su(['-f', UP]);
const down = () => su(['-f', DOWN]);
const src = (sig: string) => suJson<string>(`select to_json(prosrc) from pg_proc where oid = to_regprocedure('${sig}')`);
/** Gövdeyi süper kullanıcıyla değiştirir (başlık 0020'deki gibi). */
function setBody(sig: string, header: string, expr: string): void {
  su(['-c', `do $$ declare s text := (select prosrc from pg_proc where oid = to_regprocedure('${sig}')); begin
    execute ${"'"}${header.replace(/'/g, "''")}${"'"} || ' as ' || quote_literal(${expr}); end $$;`]);
}
const GEN_H = `create or replace function public._rpc0020_generate_recurring_expenses() returns integer language plpgsql security definer set search_path to 'public'`;
const APR_H = `create or replace function public._rpc0020_approve_agency_request(p_request_id uuid, p_total_price numeric, p_channel_id uuid, p_user_id uuid) returns uuid language plpgsql security definer set search_path to 'public'`;

describe.skipIf(!SU_ENABLED)('SPEC-FIN F2 (0031 + özet sorguları, gerçek PG)', () => {
  let db: postgres.Sql;
  let sa: string;
  let boat: string;
  let boat2: string;
  let base: string;

  beforeAll(async () => {
    db = await openPg(3);
    down();                                            // önceki yarım koşudan kalmışsa
    base = suDumpSchema();
    sa = (await db`select id::text as id from profiles where email = 'fx-sa@example.invalid'`)[0]!.id;
    boat = randomUUID(); boat2 = randomUUID();
    await db`insert into boats(id, name) values (${boat}::uuid, ${'FX-F2-' + TAG}), (${boat2}::uuid, ${'FX-F2B-' + TAG})`;
  }, 120_000);

  afterAll(async () => {
    if (!SU_ENABLED) return;
    try {
      down();
      await db`delete from expenses where boat_id in (${boat}::uuid, ${boat2}::uuid)`;
      await db`delete from recurring_expense_templates where default_boat_id in (${boat}::uuid, ${boat2}::uuid)`;
      await db`delete from agency_requests where boat_id in (${boat}::uuid, ${boat2}::uuid)`;
      await db`delete from bookings where boat_id in (${boat}::uuid, ${boat2}::uuid)`;
      await db`delete from agencies where name like ${TAG + '%'}`;
      await db`delete from boats where id in (${boat}::uuid, ${boat2}::uuid)`;
    } finally {
      await db.end({ timeout: 5 });
    }
  }, 120_000);

  it('M: up×2 / down×2 → pg_dump eşitliği; yalnız üretici satırı değişir; korunan nesne bozulmaz', () => {
    const meta = () => suJson(`select json_agg(json_build_object('o', proowner::regrole::text, 'd', prosecdef, 'c', proconfig, 'v', provolatile,
                                 'a', proacl::text, 'r', prorettype::regtype::text, 'n', obj_description(oid, 'pg_proc')) order by proname)
                                 from pg_proc where oid in (to_regprocedure('${GEN}'), to_regprocedure('${APR}'))`);
    const m0 = meta();
    up(); up();
    const a = suDumpSchema();
    expect(a).not.toBe(base);
    const removed = base.split('\n').filter((l) => !a.split('\n').includes(l));
    const added = a.split('\n').filter((l) => !base.split('\n').includes(l));
    expect(removed.map((l) => l.trim())).toEqual([
      'tpl.default_boat_id, target_date, tpl.category, insert_amount, tpl.currency, rate, amount_try_val,',
    ]);
    expect(added.map((l) => l.trim())).toEqual([
      "tpl.default_boat_id, target_date, case tpl.category when 'salary' then 'Personel' when 'accounting' then 'Muhasebe' when 'insurance' then 'Sigorta' when 'rent' then 'Kira' when 'utility' then 'Faturalar' when 'tax' then 'Vergi & Resmi' when 'other' then 'Diğer' else tpl.category end, insert_amount, tpl.currency, rate, amount_try_val,",
    ]);
    // sahip, yetki, güvenlik tanımı, search_path, oynaklık, açıklama değişmedi
    expect(meta()).toEqual(m0);
    expect(suJson(`select to_json(proowner::regrole::text) from pg_proc where oid = to_regprocedure('${GEN}')`)).toBe('constantine_user');
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    down(); down();
    expect(suDumpSchema()).toBe(base);
    up();
    expect(suDumpSchema()).toBe(a);
    down();
    expect(suDumpSchema()).toBe(base);
  }, 120_000);

  it('M: satır sonları korunur (döküm/canlı CRLF ve LF gövde); down bayt bayt eski gövde', () => {
    const g0 = src(GEN); const a0 = src(APR);
    // Döküm canlıdan geldi: gövdeler CRLF (canlıda 2 Ara salt okuma ile doğrulandı); her \n'nin önünde \r var.
    expect(g0.includes('\r\n')).toBe(true);
    expect(g0.replace(/\r\n/g, '').includes('\n')).toBe(false);
    const check = (orig: { g: string; a: string }, eol: string) => {
      up();
      const g = src(GEN); const a = src(APR);
      expect(g.split(eol).length).toBe(orig.g.split(eol).length);
      expect(a.split(eol).length).toBe(orig.a.split(eol).length);
      if (eol === '\n') { expect(g.includes('\r')).toBe(false); expect(a.includes('\r')).toBe(false); }
      else { expect(g.replace(/\r\n/g, '').includes('\n')).toBe(false); expect(a.replace(/\r\n/g, '').includes('\n')).toBe(false); }
      expect(g).toContain("when 'salary' then 'Personel'");
      expect(a).toBe(orig.a);                          // acente onayı gövdesi 0031'de değişmez
      expect(a).not.toContain('total_price_try');
      down();
      expect(src(GEN)).toBe(orig.g);
      expect(src(APR)).toBe(orig.a);
    };
    check({ g: g0, a: a0 }, '\r\n');
    // LF gövde (elle yeniden yazılmış olsa)
    setBody(GEN, GEN_H, `replace(s, E'\\r\\n', E'\\n')`);
    setBody(APR, APR_H, `replace(s, E'\\r\\n', E'\\n')`);
    try {
      check({ g: src(GEN), a: src(APR) }, '\n');
    } finally {
      setBody(GEN, GEN_H, `replace(s, E'\\n', E'\\r\\n')`);
      setBody(APR, APR_H, `replace(s, E'\\n', E'\\r\\n')`);
    }
    expect(src(GEN)).toBe(g0);
    expect(src(APR)).toBe(a0);
    expect(suDumpSchema()).toBe(base);
  }, 120_000);

  it('M: beklenmeyen gövde → 0031 durur, hiçbir gövde değişmez', () => {
    const lfGen = src(GEN); const lfApr = src(APR);   // (adlar tarihsel: döküm gövdesi CRLF)
    setBody(APR, APR_H, `replace(s, 'p_channel_id, p_user_id', 'p_channel_id,  p_user_id')`);
    try {
      const r = su(['-f', UP], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('gövdesi beklenen değil');
      expect(src(GEN)).toBe(lfGen);                    // tek transaction: ilk değişim de geri alındı
    } finally {
      setBody(APR, APR_H, `replace(s, 'p_channel_id,  p_user_id', 'p_channel_id, p_user_id')`);
    }
    expect(src(APR)).toBe(lfApr);
    expect(suDumpSchema()).toBe(base);
  }, 120_000);

  it('Üretici: 0031 açıkken şablon türü Türkçe kanonik ad; diğer sütunlar 0031 öncesiyle aynı', async () => {
    const KEYS = ['salary', 'accounting', 'insurance', 'rent', 'utility', 'tax', 'other'] as const;
    const WANT: Record<string, string> = { salary: 'Personel', accounting: 'Muhasebe', insurance: 'Sigorta', rent: 'Kira', utility: 'Faturalar', tax: 'Vergi & Resmi', other: 'Diğer' };
    const mk = async (b: string, k: string, amount: number | null) => {
      const id = randomUUID();
      await db`insert into recurring_expense_templates(id, title, category, amount, currency, frequency, day_of_month, default_boat_id, auto_approve, created_by)
               values (${id}::uuid, ${`${TAG} ${k}`}, ${k}, ${amount}, 'TRY', 'monthly', 1, ${b}::uuid, ${amount !== null}, ${sa}::uuid)`;
      return id;
    };
    // Başka şablonlar (kümede varsa) iki koşuda da aynı şekilde çalışır; yalnız bu testin teknelerine bakılır.
    const run = async () => { await db`select public._rpc0020_generate_recurring_expenses()`; };
    const rows = async (b: string) => db`
      select r.category as tpl, e.category, e.amount::text, e.currency, e.exchange_rate::text, e.amount_try::text, e.status::text,
             e.date::text, e.description, e.created_by::text, e.recurring_period, e.purchase_kind, e.approved_by, e.approved_at
        from expenses e join recurring_expense_templates r on r.id = e.recurring_template_id
       where e.boat_id = ${b}::uuid order by r.category, e.amount`;

    // 0031 kapalı (eski): tekne 1
    for (const k of KEYS) { await mk(boat, k, null); }
    await mk(boat, 'salary', 1500);
    await run();
    const before = await rows(boat);
    expect(before.map((r: any) => r.category)).toEqual(before.map((r: any) => r.tpl));   // eski: şablon türü aynen

    // 0031 açık: tekne 2, aynı şablonlar
    up();
    for (const k of KEYS) { await mk(boat2, k, null); }
    await mk(boat2, 'salary', 1500);
    await run();
    const after = await rows(boat2);
    down();

    expect(after.length).toBe(KEYS.length + 1);
    for (const r of after as any[]) expect(r.category).toBe(WANT[r.tpl]);
    const strip = (x: any) => ({ ...x, category: undefined, description: x.description.replace(TAG, '') });
    expect(after.map(strip)).toEqual(before.map(strip));
    // 0 TL taslaklar bekleyen; tutarlı şablon otomatik onaylı (değişmedi)
    expect((after as any[]).filter((r) => r.amount === '0.00').every((r) => r.status === 'pending')).toBe(true);
    expect((after as any[]).find((r) => r.amount === '1500.00')!.status).toBe('approved');
  }, 120_000);

  it('Acente onayı: 0031 açıkken de total_price_try 0 kalır (€ tutar ₺ sayılmaz); bütün sütunlar 0031 öncesiyle aynı', async () => {
    const approve = async (price: number) => {
      const ag = randomUUID(); const ar = randomUUID();
      await db`insert into agencies(id, name, phone) values (${ag}::uuid, ${TAG + ' acente ' + ar.slice(0, 4)}, '+90 000 000 00 00')`;
      await db`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, notes)
               values (${ar}::uuid, ${ag}::uuid, ${boat}::uuid, '2031-06-02', '10:00', 2, 3, ${'Misafir ' + TAG}, ${'not ' + TAG})`;
      const r = await commitAs(db, sa, (tx: any) => tx`select public._rpc0020_approve_agency_request(${ar}::uuid, ${price}, null, ${sa}::uuid)::text as id`);
      const [b] = await db`select * from bookings where id = ${(r as any[])[0].id}::uuid`;
      return b as any;
    };
    const a0 = src(APR);
    // Onay penceresi "Toplam Tutar (€)" → 700 = €700. Para birimi sütun varsayılanı (TRY, kur 1) kalır; TL aynası yazılırsa ₺700 olurdu.
    const old = await approve(700);
    up();
    const a1 = src(APR);
    const neu = await approve(700);
    down();
    expect(Number(old.total_price_try)).toBe(0);
    expect(Number(neu.total_price)).toBe(700);
    expect(Number(neu.total_price_try)).toBe(0);                          // önceki taslak: 700 (€700 → ₺700)
    expect(Number(neu.our_share_try)).toBe(0);
    // Mutabakat oranı our_share_try / total_price_try, payda 0'da 1 (settlement.ts) — 0 olmaz.
    const IGN = new Set(['id', 'created_at', 'notes', 'contact', 'guest_name']);
    const pick = (b: any) => Object.fromEntries(Object.entries(b).filter(([k]) => !IGN.has(k)));
    expect(pick(neu)).toEqual(pick(old));
    expect(a1).toBe(a0);                                                   // gövde 0031'de değişmez
  }, 120_000);

  it('Acente onayı: önceki 0031 taslağının TL aynası kümede kalmışsa up kaldırır (gövde bayt bayt 0020 hali); down da', () => {
    const a0 = src(APR);
    const draft = () => setBody(APR, APR_H, `replace(replace(s,
      'approval_status, notes, channel_id, created_by', 'approval_status, notes, channel_id, created_by, total_price_try'),
      'v_notes, p_channel_id, p_user_id', 'v_notes, p_channel_id, p_user_id, round(p_total_price * 1, 2)')`);
    try {
      draft();
      expect(src(APR)).toContain('total_price_try');
      up();
      expect(src(APR)).toBe(a0);
      up();
      expect(src(APR)).toBe(a0);
      down();
      draft();
      down();
      expect(src(APR)).toBe(a0);
    } finally {
      if (src(APR) !== a0) down();
    }
    expect(src(APR)).toBe(a0);
    expect(suDumpSchema()).toBe(base);
  }, 120_000);

  it('Özet: aylık gider yalnız onaylı, kategoriler kanonik; geciken ödeme kurla', async () => {
    const add = (cat: string, amt: number, status: string, date = '2031-03-10') =>
      db`insert into expenses(boat_id, date, category, amount, currency, exchange_rate, amount_try, status, created_by)
         values (${boat}::uuid, ${date}, ${cat}, ${amt}, 'TRY', 1, ${amt}, ${status}::expense_status, ${sa}::uuid)`;
    await db`delete from expenses where boat_id = ${boat}::uuid`;
    await add('Yakıt', 120, 'approved');
    await add('salary', 50, 'approved');
    await add('Personel', 100, 'approved');
    await add('utility', 30, 'approved');
    await add('Pazarlama', 10, 'approved');
    await add('Yakıt', 999, 'pending');
    await add('Yakıt', 500, 'rejected');
    await add('Yakıt', 7777, 'approved', '2031-02-28');                  // önceki ay
    await db`insert into bookings(boat_id, date, guest_name, total_price, total_price_try, currency, exchange_rate, payment_status, deposit_amount, status, approval_status)
             values (${boat}::uuid, '2031-03-01', ${'Misafir ' + TAG}, 500, 20000, 'EUR', 40, 'deposit', 100, 'confirmed', 'approved'),
                    (${boat}::uuid, '2031-03-02', ${'Misafir ' + TAG}, 3000, 3000, 'TRY', 1, 'deposit', 1000, 'confirmed', 'approved')`;

    // daily-digest db.ts'i bu kümeye bağlayarak yükle (import anında DATABASE_URL okunur).
    process.env.DATABASE_URL = PG_URL;
    const dd = await import('../daily-digest.js');
    const dbm = await import('../db.js');
    const { overdueUnpaidTotalTry } = await import('../digest-render.js');
    try {
      const f = await dd.fetchMonthlyFinancials([boat], '2031-03-15');
      expect(f!.expenseTryMTD).toBe(310);                                  // eski: 310 + 999 + 500 = 1809
      expect(f!.topExpenseCategories).toEqual([
        { category: 'Personel', amount_try: 150 }, { category: 'Yakıt', amount_try: 120 }, { category: 'Faturalar', amount_try: 30 },
      ]);
      const [old] = await db`select coalesce(sum(amount_try), 0)::float8 as t from expenses where boat_id = ${boat}::uuid and date between '2031-03-01' and '2031-03-15'`;
      expect(old!.t).toBe(1809);
      expect(f!.revenueTryMTD).toBe(23000);
      expect(f!.grossProfitTryMTD).toBe(23000 - 310);

      const od = await dd.fetchOverdueUnpaid([boat], '2031-03-15');
      expect(od.map((b) => [b.currency, b.exchange_rate])).toEqual([['TRY', 1], ['EUR', 40]]);
      expect(overdueUnpaidTotalTry(od)).toBe(20000 - 100 * 40 + 3000 - 1000);
    } finally {
      await dbm.sql.end({ timeout: 5 });
    }
  }, 120_000);
});
