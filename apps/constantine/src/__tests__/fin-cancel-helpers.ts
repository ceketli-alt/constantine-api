/**
 * SPEC-FIN F4 (PARCA-F4 §7.1) gerçek PG testlerinin ortak yardımcıları. Test dosyası DEĞİL.
 *
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh; RLS_TESTDB_DIR / RLS_TESTDB_PORT). Migration'lar süper kullanıcıyla.
 * Durum sözleşmesi: her fin-cancel-*-pg dosyası beforeAll'da installCancel() çağırır, afterAll'da uninstallCancel() ile F4'ü
 * ve (kurduysa) F1'i KALDIRIR (diğer dosyalar fin'siz tabana göre yazılı). İade/iadesiz satırı olan kümede 0034 down
 * bilerek durur: uninstallCancel önce bu satırları süper kullanıcıyla siler (bekçi postgres'i geçirir).
 * Rezervasyonlar koşu başına rastgele uzak günde (farDay; F3 5a5e6e1 kalıbı).
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { MIG } from './docs-pg-helpers.js';
import { su, suJson, type Out } from './owner-pg-helpers.js';
import { installFin, uninstallFin, istDay } from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);

/** F1 (0029 + 0030) ve F4 tabanı (0034); on ise 0035. */
export function installCancel(on = true): void {
  if (suJson<boolean>(`select to_json(to_regclass('fin.movement') is null)`)) installFin(true);
  else su(['-f', f('0030_fin_ledger_on.sql')]);
  su(['-f', f('0034_fin_cancel.sql')]);
  if (on) su(['-f', f('0035_fin_cancel_on.sql')]);
}
export function cancelOn(): void { su(['-f', f('0035_fin_cancel_on.sql')]); }
export function cancelOff(): void { su(['-f', f('0035_fin_cancel_on.down.sql')]); }

/** 0035 down + iade/iadesiz satırlarını sil + 0034 down (fin_drop_ok). F1'i de kaldırmak için withFin. */
export function uninstallCancel(withFin = true): void {
  su(['-f', f('0035_fin_cancel_on.down.sql')]);
  if (suJson<boolean>(`select to_json(to_regclass('fin.movement') is not null)`)) {
    // ters kayıtlar önce (reverses_id FK), sonra iade/iadesiz satırlar
    su(['-c', `delete from fin.movement where reverses_id in (select id from fin.movement where kind in ('refund','forfeit'));
               delete from fin.movement where kind in ('refund','forfeit')`]);
  }
  su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')]);
  if (withFin) uninstallFin();
}

/** Koşu başına rastgele uzak gün tabanı (milat sonrası). */
const FAR_BASE = 2000 + Math.floor(Math.random() * 30000);
export function farDay(n: number): string { return istDay(FAR_BASE + n); }

/** Claim'li, commit'li tek SQL (UPDATE / DELETE vb.); gucs isteğe bağlı. */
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

/** fin.<fn>(jsonb) çağrısı (claim'li, commit'li). */
export async function cxCall(sql: postgres.Sql, uid: string | null, fn: string, arg: unknown): Promise<Out & { r?: any }> {
  const o = await execAs(sql, uid, `select fin.${fn}($1::text::jsonb) as r`, [JSON.stringify(arg)]);
  return o.ok ? { ...o, r: o.rows[0]?.r } : o;
}

export interface CancelOpts { refund_type?: string; refund_amount?: string; reason_code?: string; note?: string; approve_now?: boolean; client_key?: string; target_kind?: string }

export function openCancel(sql: postgres.Sql, uid: string, target: string, o: CancelOpts = {}): Promise<Out & { r?: any }> {
  const arg: Record<string, unknown> = {
    target_kind: o.target_kind ?? 'booking', target_id: target, reason_code: o.reason_code ?? 'guest',
    client_key: o.client_key ?? randomUUID(),
  };
  if (o.refund_type !== undefined) arg.refund_type = o.refund_type;
  if (o.refund_amount !== undefined) arg.refund_amount = o.refund_amount;
  if (o.note !== undefined) arg.note = o.note;
  if (o.approve_now !== undefined) arg.approve_now = o.approve_now;
  return cxCall(sql, uid, 'cancel_open', arg);
}

export function decide(sql: postgres.Sql, uid: string, id: string, action: 'approve' | 'reject' | 'withdraw', note?: string): Promise<Out & { r?: any }> {
  return cxCall(sql, uid, 'request_decide', { id, action, ...(note !== undefined ? { note } : {}) });
}

export function revert(sql: postgres.Sql, uid: string, id: string, reason = 'yanlışlıkla iptal'): Promise<Out & { r?: any }> {
  return cxCall(sql, uid, 'cancel_revert', { id, reason, client_key: randomUUID() });
}

export function changeReq(sql: postgres.Sql, uid: string, booking: string, changes: Record<string, string>, note?: string): Promise<Out & { r?: any }> {
  return cxCall(sql, uid, 'change_open', { booking_id: booking, changes, client_key: randomUUID(), ...(note ? { note } : {}) });
}

export function okR(o: Out & { r?: any }): any {
  if (!o.ok) throw new Error(`beklenen başarı: ${String((o as any).error?.message)} ${String((o as any).error?.constraint_name ?? '')} ${String((o as any).error?.detail ?? '')}`);
  return o.r;
}

export function errOf(o: Out): { code?: string; constraint?: string; message: string; detail?: any } {
  const e = (o as any).error ?? {};
  let detail: any;
  try { detail = typeof e.detail === 'string' ? JSON.parse(e.detail) : undefined; } catch { detail = undefined; }
  return { code: e.code, constraint: e.constraint_name, message: String(e.message ?? ''), detail };
}

/** İstanbul günü ± n (YYYY-MM-DD). */
export const day = istDay;
