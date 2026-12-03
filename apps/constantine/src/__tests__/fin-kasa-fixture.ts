/**
 * PARCA-F7 §8.3 ortak fikstürü (test dosyası DEĞİL). Kişiler: betiğin sentetik fx-* kişileri + bu dosyanın eklediği
 * @test.invalid kişiler (ikinci/üçüncü yönetici, B2 tayfası). Rol eşlemesi:
 *   SA = fx-sa (sahip olarak crm_owner'a yazılır), SA2 / SA3 = ek yöneticiler, P = fx-partner (B1 + CONSTANTINE ortağı),
 *   P2 = fx-mixed (yalnız B2 ortağı), A = fx-accountant (B1), K = fx-captain (B1), C = fx-crew (B1), C2 = B2 tayfası,
 *   pasif = fx-inactive. B1 = FX-ALPHA, B2 = FX-BETA.
 * Kurulum: installFx (0029 + 0036 + 0030), istenirse F4 (0034 + 0035), 0038 + 0039. Kaldırma ters sırayla (F7 → F4 → F5/F1).
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type postgres from 'postgres';
import { MIG } from './docs-pg-helpers.js';
import { su, suJson, setOwner, clearOwner } from './owner-pg-helpers.js';
import {
  installKasa, uninstallKasa, uninstallFx, loadFinFx, finCall, ingestBulletin, istDay, key, type FinOut,
} from './fin-pg-helpers.js';
import { uninstallCancel } from './fin-cancel-helpers.js';

export interface KasaFx {
  sa: string; sa2: string; sa3: string; p: string; p2: string; a: string; k: string; c: string; c2: string; inactive: string;
  b1: string; b2: string; constantine: string; extra: string[];
}

const cancelInstalled = () => suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`) === true;

/** F1 + F5 (+ F4) + F7 kurar, kişileri hazırlar, sahibi SA yapar, dünün bültenini yazar. */
export async function setupKasa(sql: postgres.Sql, o: { cancel?: boolean; on?: boolean } = {}): Promise<KasaFx> {
  installKasa(false);
  if (o.cancel) {
    su(['-f', path.join(MIG, '0034_fin_cancel.sql')]);
    su(['-f', path.join(MIG, '0035_fin_cancel_on.sql')]);
  }
  if (o.on !== false) su(['-f', path.join(MIG, '0039_fin_kasa_on.sql')]);
  const fx = await loadFinFx(sql);
  const suffix = randomUUID().slice(0, 8);
  const sa2 = randomUUID(), sa3 = randomUUID(), c2 = randomUUID();
  await sql`insert into auth.users(id, email) values (${sa2}::uuid, ${`kasa-sa2-${suffix}@test.invalid`}),
            (${sa3}::uuid, ${`kasa-sa3-${suffix}@test.invalid`}), (${c2}::uuid, ${`kasa-c2-${suffix}@test.invalid`})`;
  await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Kasa Yonetici 2' where id = ${sa2}::uuid`;
  await sql`update public.profiles set role = 'super_admin', active = true, full_name = 'Kasa Yonetici 3' where id = ${sa3}::uuid`;
  await sql`update public.profiles set role = 'crew', active = true, full_name = 'Kasa Tayfa 2' where id = ${c2}::uuid`;
  await sql`insert into public.boat_assignments(user_id, boat_id, role) values (${c2}::uuid, ${fx.beta}::uuid, 'crew')`;
  setOwner(fx.u.sa);
  await ingestBulletin(sql, { date: istDay(-1) });
  return {
    sa: fx.u.sa, sa2, sa3, p: fx.u.partner, p2: fx.u.mixed, a: fx.u.accountant, k: fx.u.captain, c: fx.u.crew, c2,
    inactive: fx.u.inactive, b1: fx.alpha, b2: fx.beta, constantine: fx.constantine, extra: [sa2, sa3, c2],
  };
}

/** Ters sırayla kaldırır: F7 → F4 → F5/F1; sahip satırı ve ek kişiler silinir. Test giderleri (FX F7 açıklamalı) silinir. */
export function teardownKasa(k: KasaFx | undefined): void {
  uninstallKasa();
  su(['-c', `delete from public.expenses where description like 'FX F7%'`]);
  if (cancelInstalled()) uninstallCancel(false);
  uninstallFx();
  clearOwner();
  if (k) {
    su(['-c', `delete from public.boat_assignments where user_id in (${k.extra.map((x) => `'${x}'`).join(',')});
               delete from auth.users where id in (${k.extra.map((x) => `'${x}'`).join(',')})`], true);
  }
}

/** fin.<fn>(jsonb) kısayolu (claim'li, commit'li). */
export const kc = (sql: postgres.Sql, uid: string, fn: string, arg: Record<string, unknown> = {}): Promise<FinOut> => finCall(sql, uid, fn, arg);
export { key };
