/**
 * SPEC-FIN F3 (PARCA-F3 §7.1) gerçek PG testlerinin ortak yardımcıları. Test dosyası DEĞİL.
 *
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh; RLS_TESTDB_DIR / RLS_TESTDB_PORT). Migration'lar süper kullanıcıyla.
 * Durum sözleşmesi: her fin-conflict-*-pg dosyası beforeAll'da installConflict() çağırır, afterAll'da uninstallConflict()
 * ile F3'ü KALDIRIR (diğer dosyalar F3'süz tabana göre yazılı). F1 ile birlikte test eden dosya F1'i de kurar/kaldırır.
 * Rezervasyonlar FX-ALPHA / FX-BETA teknelerinde, başka dosyaların kullanmadığı uzak tarihlerde (cfDay) açılır.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG } from './docs-pg-helpers.js';
import { su, suJson, commitAs, type Out } from './owner-pg-helpers.js';
import { istDay } from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);

export function installConflict(on = true): void {
  if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
  su(['-f', f('0032_fin_conflict.sql')]);
  if (on) su(['-f', f('0033_fin_conflict_on.sql')]);
}
export function conflictOn(): void { su(['-f', f('0033_fin_conflict_on.sql')]); }
export function conflictOff(): void { su(['-f', f('0033_fin_conflict_on.down.sql')]); }
export function uninstallConflict(): void {
  su(['-f', f('0033_fin_conflict_on.down.sql')]);
  su(['-v', 'fin_drop_ok=1', '-f', f('0032_fin_conflict.down.sql')]);
}

/** İstanbul günü ± n (bugün, dün ve geçmiş senaryoları için). */
export function cfDay(n: number): string { return istDay(n); }

/**
 * Koşu başına rastgele uzak gün tabanı: kümede önceki koşuların (ve başka dosyaların) rezervasyonları kalır; aynı sabit
 * günü kullanan ikinci koşu kendi eski satırlarıyla çakışırdı. Dosya başına ayrı modül örneği → ayrı taban.
 */
const FAR_BASE = 2000 + Math.floor(Math.random() * 30000);
export function farDay(n: number): string { return istDay(FAR_BASE + n); }

export interface Bk {
  boat: string; date: string; start?: string | null; dur?: number | null; product?: string | null; status?: string;
  approval?: string; google_event_id?: string | null; guest?: string; id?: string;
}

/** Claim'siz (sistem bağlamı) rezervasyon. 0033 kuruluysa "eşitleme" sayılır (çakışırsa işaretlenir). */
export async function newBk(sql: postgres.Sql, o: Bk): Promise<string> {
  const id = o.id ?? randomUUID();
  await sql`insert into public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status,
              product_id, google_event_id, google_calendar_id)
            values (${id}::uuid, ${o.boat}::uuid, ${o.date}::date, ${o.start === undefined ? '10:00' : o.start}::time,
              ${o.dur === undefined ? 2 : o.dur}, ${o.guest ?? 'FX CF'}, 100, ${o.status ?? 'confirmed'}::public.booking_status,
              ${o.approval ?? 'approved'}, ${o.product ?? null}::uuid, ${o.google_event_id ?? null},
              ${o.google_event_id ? 'fx-cf-cal' : null})`;
  return id;
}

/** Claim'li, commit'li rezervasyon INSERT'i (uid = istek kişisi). */
export async function insertAs(sql: postgres.Sql, uid: string, o: Bk, gucs: Record<string, string> = {}): Promise<Out & { id: string }> {
  const id = o.id ?? randomUUID();
  try {
    await commitAs(sql, uid, async (tx) => {
      for (const [k, v] of Object.entries(gucs)) await tx`select set_config(${k}, ${v}, true)`;
      await tx`insert into public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status,
                  product_id, created_by, requested_by)
                values (${id}::uuid, ${o.boat}::uuid, ${o.date}::date, ${o.start === undefined ? '10:00' : o.start}::time,
                  ${o.dur === undefined ? 2 : o.dur}, ${o.guest ?? 'FX CF'}, 100, ${o.status ?? 'confirmed'}::public.booking_status,
                  ${o.approval ?? 'approved'}, ${o.product ?? null}::uuid, ${uid}::uuid,
                  ${o.approval === 'pending' ? uid : null}::uuid)`;
      return [];
    });
    return { ok: true, rows: [], id };
  } catch (error) {
    return { ok: false, error, id };
  }
}

/** Claim'li, commit'li tek SQL (UPDATE vb.). */
export async function execAs(sql: postgres.Sql, uid: string | null, text: string, params: unknown[] = [], gucs: Record<string, string> = {}): Promise<Out> {
  try {
    const rows = await sql.begin(async (tx: any) => {
      if (uid) {
        await tx`select set_config('request.jwt.claim.sub', ${uid}, true)`;
        await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
      }
      for (const [k, v] of Object.entries(gucs)) await tx`select set_config(${k}, ${v}, true)`;
      return Array.from(await tx.unsafe(text, params as any[]));
    });
    return { ok: true, rows: rows as any[] };
  } catch (error) {
    return { ok: false, error };
  }
}

/** fin.conflict_* uç fonksiyonu (claim'li, commit'li). */
export async function cfCall(sql: postgres.Sql, uid: string | null, fn: string, arg?: unknown): Promise<Out & { r?: any }> {
  const o = await execAs(sql, uid, arg === undefined ? `select fin.${fn}() as r` : `select fin.${fn}($1::text::jsonb) as r`,
    arg === undefined ? [] : [JSON.stringify(arg)]);
  return o.ok ? { ...o, r: o.rows[0]?.r } : o;
}

export async function setBuffer(sql: postgres.Sql, saUid: string, boat: string | null, product: string | null, min: number | null): Promise<void> {
  const o = await cfCall(sql, saUid, 'conflict_set_setting', { boat_id: boat, product_id: product, buffer_min: min });
  if (!o.ok) throw (o as any).error;
}

/** Bütün tampon ayarlarını siler (süper kullanıcı; bekçi postgres'i geçirir). */
export function clearBuffers(): void { su(['-c', 'delete from fin.conflict_setting']); }

export async function newProduct(sql: postgres.Sql, name: string): Promise<string> {
  const id = randomUUID();
  await sql`insert into public.products(id, name) values (${id}::uuid, ${name})`;
  return id;
}

export function pgErr(o: Out): { code?: string; constraint?: string; message: string; detail?: any } {
  const e = (o as any).error ?? {};
  let detail: any;
  try { detail = typeof e.detail === 'string' ? JSON.parse(e.detail) : undefined; } catch { detail = undefined; }
  return { code: e.code, constraint: e.constraint_name, message: String(e.message ?? ''), detail };
}
