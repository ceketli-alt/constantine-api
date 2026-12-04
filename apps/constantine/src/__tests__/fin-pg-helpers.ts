/**
 * SPEC-FIN F1 gerçek PG testlerinin ortak yardımcıları. Test dosyası DEĞİL.
 *
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh; RLS_TESTDB_DIR / RLS_TESTDB_PORT). Uygulama bağlantıları süper kullanıcı
 * OLMAYAN constantine_user (openPg); migration'lar süper kullanıcıyla (canlıdaki `sudo -u postgres psql` gibi).
 * Kişiler betiğin sentetik fx-*@example.invalid kişileri; rezervasyonlar rastgele uuid ve "FX FIN" misafir adıyla.
 *
 * Durum sözleşmesi: her fin-*-pg dosyası beforeAll'da installFin() çağırır, afterAll'da uninstallFin() ile fin'i
 * KALDIRIR (owner-migration-pg 0025'i düşürüp kurduğu için fin kurulu kalırsa onun pg_dump eşitliği bozulur).
 * PG koşusu --no-file-parallelism.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG } from './docs-pg-helpers.js';
import { SU_ENABLED, su, suJson } from './owner-pg-helpers.js';

export const FIN_PG_ENABLED = SU_ENABLED;
const f = (n: string) => path.join(MIG, n);

/**
 * F5 (PARCA-F5 §8.2): FIN_PG_WITH_FX=1 iken installFin() 0036'yı da kurar ve uninstallFin() önce 0036'yı kaldırır — F1 PG
 * paketinin 0036 kuruluyken de geçtiğinin ek kanıtı (dosyalar değişmez). 0036 kuruluyken 0029 yeniden çalışmaz (0029 başı
 * durur): o durumda installFin yalnız 0030'u uygular.
 */
export const FIN_PG_WITH_FX = process.env.FIN_PG_WITH_FX === '1';
const fxInstalled = () => suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`) === true;

export function installFin(on = true): void {
  if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
  if (FIN_PG_WITH_FX && fxInstalled()) {
    if (on) su(['-f', f('0030_fin_ledger_on.sql')]);
    return;
  }
  su(['-f', f('0029_fin_ledger.sql')]);
  if (FIN_PG_WITH_FX) su(['-f', f('0036_fin_fx.sql')]);
  if (on) su(['-f', f('0030_fin_ledger_on.sql')]);
}
export function ledgerOn(): void { su(['-f', f('0030_fin_ledger_on.sql')]); }
export function ledgerOff(): void { su(['-f', f('0030_fin_ledger_on.down.sql')]); }
export function uninstallFin(): void {
  su(['-f', f('0030_fin_ledger_on.down.sql')]);
  if (FIN_PG_WITH_FX && fxInstalled()) su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);
  su(['-v', 'fin_drop_ok=1', '-f', f('0029_fin_ledger.down.sql')]);
}

/**
 * F5 (0036) durum sözleşmesi: her F5 PG dosyası beforeAll'da installFx(), afterAll'da uninstallFx() — 0036'yı ve 0029'u
 * KALDIRIR (F1 dosyaları 0036'sız tabanda koşar). 0036 down F5 hareketi varken durur: uninstallFx önce süper kullanıcıyla
 * bu dosyanın F5 hareketlerini siler (yalnız atılabilir küme; canlıda hareket silinmez), sonra 0036 down (fin_drop_ok=1).
 */
export function installFx(on = true): void {
  if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
  if (!fxInstalled()) {
    if (suJson<boolean>(`select to_json(to_regclass('fin.movement') is not null)`) !== true) su(['-f', f('0029_fin_ledger.sql')]);
    su(['-f', f('0036_fin_fx.sql')]);
  }
  if (on) su(['-f', f('0030_fin_ledger_on.sql')]);
}
export function uninstallFx(): void {
  if (fxInstalled()) {
    // atılabilir kümede: F5 satırları ve GBP/eklenen para birimli kayıtlar (yalnız bu kümenin test satırları)
    su(['-c', `alter table fin.movement disable trigger user;
      delete from fin.movement where reverses_id is not null;
      delete from fin.movement;
      alter table fin.movement enable trigger user;
      delete from public.channel_settlements where currency not in ('TRY','EUR','USD');
      delete from public.expenses where currency not in ('TRY','EUR','USD');
      update public.bookings set currency = 'EUR' where currency not in ('TRY','EUR','USD');`]);
    su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);
  }
  su(['-f', f('0030_fin_ledger_on.down.sql')]);
  su(['-v', 'fin_drop_ok=1', '-f', f('0029_fin_ledger.down.sql')]);
}

/** Örnek TCMB dosyası (3 Ara 01:32'de bir kez çekilen 2 Ara bülteni; testler ağa çıkmaz). */
export const TCMB_FIXTURE = path.join(__dirname, 'fixtures', 'tcmb', 'today-2026-12-02.xml');

/**
 * Bülteni claim'siz (cron gibi) fin.fx_ingest ile yazar. `rows` verilmezse örnek dosyanın satırları; `date` bülten tarihi.
 * `override`: kod → alan değerleri (ör. ertesi günün farklı kuru).
 */
export async function ingestBulletin(sql: postgres.Sql, o: { date: string; no?: string; override?: Record<string, Partial<Record<string, string | null>>>; only?: string[] }): Promise<any> {
  const { parseTcmbXml } = await import('../fin/fx-parse.js');
  const fs = await import('node:fs');
  const p = parseTcmbXml(fs.readFileSync(TCMB_FIXTURE, 'utf8'), '2999-12-31');
  if (!p.ok) throw new Error('örnek dosya ayrıştırılamadı');
  const rows = p.rows.filter((r) => !o.only || o.only.includes(r.code)).map((r) => ({ ...r, ...(o.override?.[r.code] ?? {}) }));
  const [x] = await sql`select fin.fx_ingest(${JSON.stringify({ ok: true, trigger: 'cron', http_status: 200, bulletin_date: o.date,
    bulletin_no: o.no ?? p.bulletinNo, rows })}::text::jsonb) as r`;
  return x!.r;
}

/** fx_fetch_log satırı (süper kullanıcıyla; bayatlık testleri için belirli zamanda deneme). */
export function logFetch(o: { at: string; ok: boolean; bulletin_date?: string | null; error_code?: string | null }): void {
  su(['-c', `insert into fin.fx_fetch_log(attempted_at, trigger, ok, error_code, bulletin_date)
    values ('${o.at}'::timestamptz, 'cron', ${o.ok}, ${o.ok ? 'null' : `'${o.error_code ?? 'timeout'}'`},
            ${o.bulletin_date ? `'${o.bulletin_date}'::date` : 'null'})`]);
}

/**
 * Koşu başına rastgele uzak yıl (F3 farDay deseni): bülten/çekim kayıtları başka testlerle karışmasın. Plan "uzak gelecek"
 * diyordu; fin.fx_ingest bugünden ileri bülteni reddettiği için (savunma) uzak GEÇMİŞ (1990–2014) kullanılır — fx_bulletin_for
 * "tarihi D'den önce olan en yeni bülten" olduğundan o haftanın sonuçları bugünkü bültenlerden etkilenmez.
 */
const FAR_YEAR = 1990 + Math.floor(Math.random() * 25);
export function farYear(): number { return FAR_YEAR; }

/**
 * F6 (0037) durum sözleşmesi: her F6 PG dosyası beforeAll'da installPartnership(), afterAll'da uninstallPartnership()
 * (fin_drop_ok=1). Böylece değişmeyen dosyalar (owner-migration-pg, fin-migration-pg, settlement-golden-pg) 0037'siz
 * tabanda koşar. 0037 F1'den bağımsızdır (fin şemasını kendisi kurar).
 */
export function installPartnership(): void {
  if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
  su(['-f', f('0037_fin_partnership.sql')]);
}
export function uninstallPartnership(): void { su(['-v', 'fin_drop_ok=1', '-f', f('0037_fin_partnership.down.sql')]); }

/** settlement.ts sabitlerindeki üç ortak (tohum kimlikleri); kümede sentetik adla açılır. */
export const PSHIP_PARTNERS = [
  { id: '07fb3763-e2ce-4fde-ae29-398b586cdd6f', name: 'Golden Ortak M' },
  { id: '910ef3f9-c2e2-458f-a9b6-640191e599c8', name: 'Golden Ortak H' },
  { id: 'da35626e-4fb6-4515-81be-777e2ea66b49', name: 'Golden Ortak C' },
] as const;

/**
 * Tohum için üç ortak profilini (auth.users → profiles tetiği; @test.invalid, sentetik ad) açar ve 0037'yi yeniden
 * uygular (tohum bloğu profiller varken satırları yazar). Dönüş: bu çağrının açtığı kimlikler (temizlik için).
 */
export async function ensureGoldenPartners(sql: postgres.Sql): Promise<string[]> {
  const created: string[] = [];
  for (const p of PSHIP_PARTNERS) {
    const [have] = await sql`select 1 as x from public.profiles where id = ${p.id}::uuid`;
    if (!have) {
      await sql`insert into auth.users(id, email) values (${p.id}::uuid, ${`fin-golden-${p.id}@test.invalid`})`;
      created.push(p.id);
    }
    await sql`update public.profiles set full_name = ${p.name}, active = true where id = ${p.id}::uuid`;
  }
  su(['-f', f('0037_fin_partnership.sql')]);
  return created;
}

export type FxTag ='sa' | 'partner' | 'accountant' | 'captain' | 'crew' | 'mixed' | 'inactive' | 'member';
export interface FinFx { u: Record<FxTag, string>; alpha: string; beta: string; constantine: string }

export async function loadFinFx(sql: postgres.Sql): Promise<FinFx> {
  const u = {} as Record<FxTag, string>;
  for (const r of await sql`select p.id::text as id, split_part(split_part(p.email, '@', 1), '-', 2) as tag
                             from public.profiles p where p.email like 'fx-%@example.invalid'`) {
    (u as any)[r.tag] = r.id;
  }
  if (!u.sa || !u.crew) throw new Error('fikstür yok: rls-testdb-setup.sh reset');
  const boats = await sql`select id::text as id, name from boats where name in ('FX-ALPHA','FX-BETA','FX-CONSTANTINE')`;
  const b = (n: string) => boats.find((x: any) => x.name === n)!.id as string;
  return { u, alpha: b('FX-ALPHA'), beta: b('FX-BETA'), constantine: b('FX-CONSTANTINE') };
}

export interface NewBooking {
  boat: string; price?: number; currency?: 'TRY' | 'EUR' | 'USD'; rate?: number; status?: string; approval?: string;
  payment_status?: 'pending' | 'deposit' | 'paid'; deposit_amount?: number; deposit_method?: string | null;
  deposit_collector_id?: string | null; deposit_date?: string | null; payment_method?: string | null;
  payment_collector_id?: string | null; payment_date?: string | null; remaining_method?: string | null;
  remaining_collector?: string | null; our_share?: number; collection_skip_reason?: string | null; date?: string;
}

/** Sistem bağlamında (claim'siz → 0030 bekçisi geçirir) rezervasyon açar. */
export async function newBooking(sql: postgres.Sql, o: NewBooking): Promise<string> {
  const id = randomUUID();
  const rate = o.rate ?? 1;
  const price = o.price ?? 0;
  await sql`insert into public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, total_price_try,
              our_share, our_share_try, currency, exchange_rate, status, approval_status, payment_status, deposit_amount, deposit_method,
              deposit_collector_id, deposit_date, payment_method, payment_collector_id, payment_date, remaining_method,
              remaining_collector, collection_skip_reason)
            values (${id}::uuid, ${o.boat}::uuid, ${o.date ?? '2026-12-10'}::date, '10:00', 2, 'FX FIN', ${price}, ${Math.round(price * rate * 100) / 100},
              ${o.our_share ?? 0}, ${Math.round((o.our_share ?? 0) * rate * 100) / 100}, ${o.currency ?? 'TRY'}, ${rate},
              ${o.status ?? 'confirmed'}::public.booking_status, ${o.approval ?? 'approved'}, ${o.payment_status ?? 'pending'}::public.payment_status,
              ${o.deposit_amount ?? 0}, ${o.deposit_method ?? null}, ${o.deposit_collector_id ?? null}::uuid, ${o.deposit_date ?? null}::date,
              ${o.payment_method ?? null}, ${o.payment_collector_id ?? null}::uuid, ${o.payment_date ?? null}::date,
              ${o.remaining_method ?? null}, ${o.remaining_collector ?? null}::uuid, ${o.collection_skip_reason ?? null})`;
  return id;
}

export type FinOut = { ok: true; r: any } | { ok: false; error: any };

/** Kalıcı (commit'li) claim'li çağrı: `select fin.<fn>($1::jsonb)` (ya da ledger/movements). */
export async function finCall(sql: postgres.Sql, uid: string | null, fn: string, arg: unknown): Promise<FinOut> {
  try {
    const r = await sql.begin(async (tx: any) => {
      if (uid) {
        await tx`select set_config('request.jwt.claim.sub', ${uid}, true)`;
        await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
      }
      const rows = fn === 'ledger'
        ? await tx.unsafe('select fin.ledger($1::uuid) as r', [arg])
        : fn === 'reconcile'
          ? await tx.unsafe('select fin.reconcile() as r')
          : await tx.unsafe(`select fin.${fn}($1::text::jsonb) as r`, [JSON.stringify(arg)]);
      return rows[0]?.r;
    });
    return { ok: true, r };
  } catch (e) {
    return { ok: false, error: e };
  }
}

export const key = (): string => randomUUID();

/** collect kısayolu */
export function collect(sql: postgres.Sql, uid: string, booking: string, amount: string | number, extra: Record<string, unknown> = {}): Promise<FinOut> {
  return finCall(sql, uid, 'collect', { booking_id: booking, amount: String(amount), method: 'cash', client_key: key(), ...extra });
}

/** İstanbul günü ± n gün (YYYY-MM-DD) */
export function istDay(offset = 0): string {
  return suJson<string>(`select to_json(((now() at time zone 'Europe/Istanbul')::date + ${Math.trunc(offset)})::text)`);
}

export interface Cols {
  payment_status: string; deposit_amount: number; deposit_method: string | null; deposit_collector_id: string | null;
  deposit_date: string | null; payment_method: string | null; payment_collector_id: string | null; payment_date: string | null;
  remaining_method: string | null; remaining_collector: string | null; total_price: number; our_share: number; status: string;
  total_price_try: number; collection_skip_reason: string | null; collection_skipped_by: string | null;
}

export async function cols(sql: postgres.Sql, id: string): Promise<Cols> {
  const [r] = await sql`select payment_status::text, deposit_amount::float8 as deposit_amount, deposit_method, deposit_collector_id::text,
      deposit_date::text, payment_method, payment_collector_id::text, payment_date::text, remaining_method, remaining_collector::text,
      total_price::float8 as total_price, our_share::float8 as our_share, status::text, total_price_try::float8 as total_price_try,
      collection_skip_reason, collection_skipped_by::text
    from public.bookings where id = ${id}::uuid`;
  return r as unknown as Cols;
}

export async function movements(sql: postgres.Sql, booking: string): Promise<any[]> {
  return Array.from(await sql`select * from fin.movement where booking_id = ${booking}::uuid order by business_date, created_at, id`);
}

export async function driftOf(sql: postgres.Sql, booking: string): Promise<string[] | null> {
  const r = await sql`select cols from fin.drift(${booking}::uuid)`;
  return r.length ? (r[0]!.cols as string[]) : null;
}

/** Ödeme sütunlarının 10'u (karşılaştırma için) */
export function ledgerCols(c: Cols): Record<string, unknown> {
  return {
    payment_status: c.payment_status, deposit_amount: c.deposit_amount, deposit_method: c.deposit_method,
    deposit_collector_id: c.deposit_collector_id, deposit_date: c.deposit_date, payment_method: c.payment_method,
    payment_collector_id: c.payment_collector_id, payment_date: c.payment_date, remaining_method: c.remaining_method,
    remaining_collector: c.remaining_collector,
  };
}

export function expectErr(o: FinOut, code: string, constraintOrMessage: string, expectFn: (v: unknown, m?: string) => any): void {
  expectFn(o.ok, `beklenen ret ${constraintOrMessage}, gelen başarı`).toBe(false);
  const e = (o as any).error;
  expectFn(e?.code, String(e?.message)).toBe(code);
  if (code === '42501') expectFn(e?.constraint_name, String(e?.message)).toBe(constraintOrMessage);
  else if (code === 'P0001') expectFn(e?.message, String(e?.message)).toBe(constraintOrMessage);
}

/**
 * F7 (0038 / 0039) durum sözleşmesi (PARCA-F7 §8.5): her F7 PG dosyası beforeAll'da installKasa(), afterAll'da uninstallKasa()
 * — kasa hareketlerini ve Merkez giderlerini süper kullanıcıyla siler (yalnız atılabilir küme; canlıda hareket silinmez),
 * 0039 down, 0038 down (fin_drop_ok=1). F5 (0036) ve F1 sonra uninstallFx() ile kalkar.
 */
const f7 = (n: string) => path.join(MIG, n);
export const kasaInstalled = (): boolean => suJson<boolean>(`select to_json(to_regclass('fin.account') is not null)`) === true;
export function installKasa(on = true): void {
  installFx(true);
  su(['-f', f7('0038_fin_kasa.sql')]);
  if (on) su(['-f', f7('0039_fin_kasa_on.sql')]);
}
export function kasaOn(): void { su(['-f', f7('0039_fin_kasa_on.sql')]); }
export function kasaOff(): void { su(['-f', f7('0039_fin_kasa_on.down.sql')]); }
export function uninstallKasa(): void {
  if (!kasaInstalled()) return;
  su(['-c', `alter table fin.movement disable trigger user;
    delete from fin.movement where account_id is not null or expense_id is not null
       or reverses_id in (select id from fin.movement where account_id is not null or expense_id is not null);
    alter table fin.movement enable trigger user;
    delete from public.expenses where boat_id is null;`]);
  su(['-f', f7('0039_fin_kasa_on.down.sql')]);
  su(['-v', 'fin_drop_ok=1', '-f', f7('0038_fin_kasa.down.sql')]);
}

export interface NewExpense {
  boat: string | null; amount: number; currency?: string; rate?: number; date?: string; status?: 'pending' | 'approved' | 'rejected';
  created_by?: string | null; category?: string; description?: string;
}
/** Sistem bağlamında (claim'siz → bekçiler geçirir) gider açar. */
export async function newExpense(sql: postgres.Sql, o: NewExpense): Promise<string> {
  const id = randomUUID();
  const rate = o.rate ?? 1;
  await sql`insert into public.expenses(id, date, category, amount, currency, exchange_rate, amount_try, status, created_by, boat_id, description)
    values (${id}::uuid, ${o.date ?? '2026-12-02'}::date, ${o.category ?? 'Yakıt'}, ${o.amount}, ${o.currency ?? 'TRY'}, ${rate},
            ${Math.round(o.amount * rate * 100) / 100}, ${o.status ?? 'pending'}::public.expense_status, ${o.created_by ?? null}::uuid,
            ${o.boat}::uuid, ${o.description ?? 'FX F7'})`;
  return id;
}

/** Hesabın bakiyesi (fin.balance; süper kullanıcıyla). */
export function balanceOf(accountId: string): number {
  return Number(suJson<number>(`select to_json(coalesce((select balance_minor from fin.balance where account_id = '${accountId}'), 0))`));
}

/** Hesap kimliği (yoksa null). Merkez'de varsayılan hesap. */
export function accountOf(o: { owner_kind: 'boat' | 'merkez' | 'escrow' | 'advance'; boat?: string | null; holder?: string | null;
  currency?: string; kind?: 'cash' | 'bank' }): string | null {
  const cond = [`owner_kind = '${o.owner_kind}'`, `currency = '${o.currency ?? 'TRY'}'`, `kind = '${o.kind ?? 'cash'}'`,
    o.boat ? `boat_id = '${o.boat}'` : 'boat_id is null', o.holder ? `holder_profile_id = '${o.holder}'` : 'holder_profile_id is null'];
  if (o.owner_kind === 'merkez') cond.push('is_default');
  return suJson<string | null>(`select to_json((select id from fin.account where ${cond.join(' and ')} limit 1))`);
}

/**
 * F8 (0040) durum sözleşmesi (PARCA-F8 §9.5): F8 PG dosyaları installFin/Fx/Cancel/Partnership/Kasa'dan sonra installCutover(),
 * sonda uninstallCutover() (boş-absorb satırı varsa önce postgres ile fin._cutover_unsplit her tekne; sonra 0040 down) ve ters
 * sırayla diğerleri. Böylece F7 ve öncesi dosyalar 0040'sız tabanda koşar.
 */
export const cutoverInstalled = (): boolean =>
  suJson<boolean>(`select to_json(to_regprocedure('fin._settlement_lines(uuid,date,date)') is not null)`) === true;
export function installCutover(): void { su(['-f', f7('0040_fin_cutover.sql')]); }
export function uninstallCutover(): void {
  if (!cutoverInstalled()) return;
  su(['-c', `select fin._cutover_unsplit(b.id) from public.boats b
               where exists (select 1 from fin.settlement_rule r where r.boat_id = b.id and r.absorb_to_profile_id is null)`]);
  su(['-f', f7('0040_fin_cutover.down.sql')]);
}
/** Sahip claim'iyle geçiş kuralı (fin.settlement_cutover_set). */
export function cutoverApply(sql: postgres.Sql, ownerUid: string, o: { boat?: string; cutover?: string; action?: 'apply' | 'revert'; dry_run?: boolean } = {}): Promise<FinOut> {
  return finCall(sql, ownerUid, 'settlement_cutover_set', {
    cutover: o.cutover ?? '2026-12-01', action: o.action ?? 'apply', ...(o.boat ? { boat_id: o.boat } : {}),
    ...(o.dry_run !== undefined ? { dry_run: o.dry_run } : {}),
  });
}
/** fin._settlement_lines (süper kullanıcısız; constantine_user bağlantısıyla). */
export async function settlementLines(sql: postgres.Sql, boat: string, from: string, to: string): Promise<any[]> {
  return Array.from(await sql`select kind, ref_id::text as ref_id, booking_id::text as booking_id, line_date::text as line_date,
      holder_id::text as holder_id, pool, amount_minor::bigint as amount_minor, base_minor::bigint as base_minor, meta
    from fin._settlement_lines(${boat}::uuid, ${from}::date, ${to}::date) order by kind, line_date, amount_minor`);
}
