/**
 * PARCA-F8 §9.3 ortak fikstürü (test dosyası DEĞİL). F7 fikstürü (fin-kasa-fixture: SA = sahip, P, P2, A, K, C, ...) + F4 + F6 + 0040.
 * CONSTANTINE (sabit kimlik) ortakları: A = SA (sahip) %40, B = P (fx-partner; CONSTANTINE ataması + sva) %30, C = yeni ortak %30
 * (eski absorb kişisi). KC = CONSTANTINE kaptanı (ortak değil), TC = CONSTANTINE tayfası. Ortaklık 2026-01-01'den; geçiş kesiği
 * (2026-12-01) `cut: true` iken uygulanır.
 * Kurulum: setupKasa(cancel) → 0037 → 0040. Kaldırma ters sırayla; CONSTANTINE'e yazılan test rezervasyonları ve giderleri silinir
 * (altın testler o teknede başka satır görmesin; F4 05f9241 dersi).
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { su } from './owner-pg-helpers.js';
import {
  installPartnership, uninstallPartnership, installCutover, uninstallCutover, cutoverApply, finCall, newBooking, newExpense,
  type FinOut, type NewBooking, type NewExpense,
} from './fin-pg-helpers.js';
import { setupKasa, teardownKasa, type KasaFx } from './fin-kasa-fixture.js';

export const CONSTANTINE = '222a10f8-6d66-41ec-9162-198d26d84cde';
export const CUT = '2026-12-01';

export interface CutoverFx extends KasaFx {
  A: string; B: string; C: string; KC: string; TC: string;
  people: string[]; bookings: string[]; expenses: string[];
}

export const okR = (o: FinOut): any => {
  if (!o.ok) throw new Error(`beklenen başarı: ${String((o as any).error?.message)} ${String((o as any).error?.constraint_name ?? '')} ${String((o as any).error?.detail ?? '')}`);
  return (o as any).r;
};

export async function setupCutover(sql: postgres.Sql, o: { cut?: boolean } = {}): Promise<CutoverFx> {
  const k = await setupKasa(sql, { cancel: true });
  installPartnership();
  installCutover();
  const suffix = randomUUID().slice(0, 8);
  const C = randomUUID(), KC = randomUUID(), TC = randomUUID();
  await sql`insert into auth.users(id, email) values (${C}::uuid, ${`cut-c-${suffix}@test.invalid`}),
            (${KC}::uuid, ${`cut-kc-${suffix}@test.invalid`}), (${TC}::uuid, ${`cut-tc-${suffix}@test.invalid`})`;
  await sql`update public.profiles set role = 'partner', active = true, full_name = 'Cut Ortak C', settlement_view_access = true where id = ${C}::uuid`;
  await sql`update public.profiles set role = 'captain', active = true, full_name = 'Cut Kaptan' where id = ${KC}::uuid`;
  await sql`update public.profiles set role = 'crew', active = true, full_name = 'Cut Tayfa' where id = ${TC}::uuid`;
  await sql`insert into public.boat_assignments(user_id, boat_id, role) values (${C}::uuid, ${CONSTANTINE}::uuid, 'partner'),
            (${KC}::uuid, ${CONSTANTINE}::uuid, 'captain'), (${TC}::uuid, ${CONSTANTINE}::uuid, 'crew')`;
  const fx: CutoverFx = { ...k, A: k.sa, B: k.p, C, KC, TC, people: [C, KC, TC], bookings: [], expenses: [] };
  // CONSTANTINE ortaklığı (sahip): A 40 / B 30 / C 30, absorb C, 2026-01-01'den
  okR(await finCall(sql, fx.sa, 'partnership_set', {
    boat_id: CONSTANTINE, valid_from: '2026-01-01', absorb_to_profile_id: C,
    partners: [{ profile_id: fx.A, pct: '40' }, { profile_id: fx.B, pct: '30' }, { profile_id: C, pct: '30' }],
  }));
  if (o.cut !== false) okR(await cutoverApply(sql, fx.sa, { boat: CONSTANTINE }));
  return fx;
}

export async function cBooking(sql: postgres.Sql, fx: CutoverFx, o: Partial<NewBooking> & { boat?: string }): Promise<string> {
  const id = await newBooking(sql, { boat: CONSTANTINE, ...o, our_share: o.our_share ?? o.price } as NewBooking);
  fx.bookings.push(id);
  return id;
}
export async function cExpense(sql: postgres.Sql, fx: CutoverFx, o: Partial<NewExpense> & { amount: number }): Promise<string> {
  const id = await newExpense(sql, { boat: CONSTANTINE, description: 'FX F8', ...o } as NewExpense);
  fx.expenses.push(id);
  return id;
}

/** Ters sıra: 0040 → 0037 → F7/F4/F5/F1; test kişileri, rezervasyonları ve giderleri silinir. */
export function teardownCutover(fx: CutoverFx | undefined): void {
  uninstallCutover();
  uninstallPartnership();
  teardownKasa(fx);
  if (!fx) return;
  const list = (xs: string[]) => xs.map((x) => `'${x}'`).join(',') || `'00000000-0000-0000-0000-000000000000'`;
  su(['-c', `delete from public.expenses where id in (${list(fx.expenses)}) or description = 'FX F8';
             delete from public.bookings where id in (${list(fx.bookings)});
             delete from public.partner_transactions where payer_id in (${list(fx.people)}) or payee_id in (${list(fx.people)});
             delete from public.notifications where user_id in (${list(fx.people)});
             delete from public.boat_assignments where user_id in (${list(fx.people)});
             delete from auth.users where id in (${list(fx.people)})`], true);
}
