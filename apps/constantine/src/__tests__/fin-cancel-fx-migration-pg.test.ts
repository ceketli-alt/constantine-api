/**
 * F4 (0034/0035) × F5 (0036) migration birleşimi — gerçek PG (atılabilir küme, süper kullanıcıyla).
 *   X-M  0034 ve 0036 iki sırada da (×2) kurulur / kaldırılır: tür listesi F1 ∪ F4 ∪ F5, movement_kind_rules açık biçim
 *        (ortak sözleşme, PARCA-F5 §3.4) + _cancel + _fx, _counted_kinds F1 ∪ {refund, change}; iki sıranın fin dökümü aynı;
 *        her adımda audit._guard_broken() boş; down'lar diğer dilimin türlerini korur.
 *   X-M2 0034 ya da 0036 kuruluyken 0029 yeniden çalışmaz / down olmaz.
 * Dosya sonunda 0029 / 0030 / 0034 / 0035 / 0036 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { MIG } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, installFin, uninstallFin, uninstallFx } from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const up34 = () => su(['-f', f('0034_fin_cancel.sql')]);
const up35 = () => su(['-f', f('0035_fin_cancel_on.sql')]);
const up36 = () => su(['-f', f('0036_fin_fx.sql')]);
const down35 = () => su(['-f', f('0035_fin_cancel_on.down.sql')]);
const down34 = () => su(['-v', 'fin_drop_ok=1', '-f', f('0034_fin_cancel.down.sql')]);
const down36 = () => su(['-v', 'fin_drop_ok=1', '-f', f('0036_fin_fx.down.sql')]);

const F1_KINDS = ['collection', 'legacy_deposit', 'legacy_paid', 'legacy_adjust', 'agency', 'discount', 'reversal'];
const F4_KINDS = ['refund', 'forfeit'];
const F5_KINDS = ['tip', 'tip_payout', 'change', 'card_fee'];
const F1_COUNTED = ['collection', 'legacy_deposit', 'legacy_paid', 'legacy_adjust', 'agency', 'discount'];

const conDef = (n: string) => suJson<string | null>(`select to_json(pg_get_constraintdef(oid)) from pg_constraint
  where conrelid = 'fin.movement'::regclass and conname = '${n}'`);
const kindList = () => [...(conDef('movement_kind_check') ?? '').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
const counted = () => suJson<string[]>('select to_json(fin._counted_kinds())');
const ruleNames = () => suJson<string[]>(`select coalesce(json_agg(conname order by conname), '[]') from pg_constraint
  where conrelid = 'fin.movement'::regclass and conname like 'movement_kind_rules%'`);
const broken = () => suJson<string | null>('select to_json(audit._guard_broken())');
const finDump = () => suDumpSchema().split('\n').filter((l) => !/^-- (Dumped|Name: .*; Owner)/.test(l)).join('\n');

/** temiz F1 tabanı (0029 + 0030; F4/F5 yok) */
function toF1Base(): void {
  if (suJson<boolean>(`select to_json(to_regclass('fin.cancel_request') is not null)`)) {
    down35();
    if (suJson<boolean>(`select to_json(to_regclass('fin.movement') is not null)`)) {
      su(['-c', `alter table fin.movement disable trigger user;
        delete from fin.movement where reverses_id is not null; delete from fin.movement;
        alter table fin.movement enable trigger user;`]);
    }
    down34();
  }
  if (suJson<boolean>(`select to_json(to_regclass('fin.currency') is not null)`)) uninstallFx();
  else uninstallFin();
  installFin(true);
}

describe.skipIf(!FIN_PG_ENABLED)('F4 × F5 migration sırası (gerçek PG)', () => {
  beforeAll(() => { toF1Base(); }, 180_000);
  afterAll(() => { if (FIN_PG_ENABLED) toF1Base(); uninstallFin(); }, 180_000);

  it('X-M: 0036 → 0034 ve 0034 → 0036 (×2): tür listesi, kurallar, sayılan türler, döküm eşit, down diğer dilimi korur', () => {
    const d0 = finDump();
    const check0 = conDef('movement_kind_check');
    const rules0 = conDef('movement_kind_rules');
    expect(kindList()).toEqual(F1_KINDS);
    expect(counted()).toEqual(F1_COUNTED);
    const ALL = [...F1_KINDS, ...F4_KINDS, ...F5_KINDS];
    const COUNTED = [...F1_COUNTED, 'refund', 'change'];

    // Sıra A: 0036 → 0034 → 0035 (her biri ×2)
    up36(); up36();
    const openRules = conDef('movement_kind_rules');
    expect(openRules).not.toBe(rules0);
    expect(broken()).toBeNull();
    up34(); expect(broken()).toBeNull();
    up34(); expect(broken()).toBeNull();
    up35(); up35(); expect(broken()).toBeNull();
    expect(kindList()).toEqual(ALL);
    expect(counted()).toEqual(COUNTED);
    expect(ruleNames()).toEqual(['movement_kind_rules', 'movement_kind_rules_cancel', 'movement_kind_rules_fx']);
    expect(conDef('movement_kind_rules')).toBe(openRules);
    const dA = finDump();
    // down 0035 / 0034: F5 türleri ve açık biçim kalır
    down35(); down34(); down34();
    expect(broken()).toBeNull();
    expect(kindList()).toEqual([...F1_KINDS, ...F5_KINDS]);
    expect(counted()).toEqual([...F1_COUNTED, 'change']);
    expect(ruleNames()).toEqual(['movement_kind_rules', 'movement_kind_rules_fx']);
    expect(conDef('movement_kind_rules')).toBe(openRules);
    down36(); down36();
    expect(broken()).toBeNull();
    expect(conDef('movement_kind_check')).toBe(check0);
    expect(conDef('movement_kind_rules')).toBe(rules0);
    expect(counted()).toEqual(F1_COUNTED);
    expect(finDump()).toBe(d0);

    // Sıra B (canlıya alma sırası): 0034 → 0036 → 0035 (her biri ×2)
    up34(); up34(); expect(broken()).toBeNull();
    expect(kindList()).toEqual([...F1_KINDS, ...F4_KINDS]);
    expect(counted()).toEqual([...F1_COUNTED, 'refund']);
    up36(); expect(broken()).toBeNull();
    up36(); expect(broken()).toBeNull();
    up35(); up35(); expect(broken()).toBeNull();
    expect(kindList()).toEqual(ALL);
    expect(counted()).toEqual(COUNTED);
    expect(ruleNames()).toEqual(['movement_kind_rules', 'movement_kind_rules_cancel', 'movement_kind_rules_fx']);
    expect(finDump()).toBe(dA);
    // down 0036 önce: F4 türleri ve açık biçim kalır
    down36(); down36();
    expect(broken()).toBeNull();
    expect(kindList()).toEqual([...F1_KINDS, ...F4_KINDS]);
    expect(counted()).toEqual([...F1_COUNTED, 'refund']);
    expect(ruleNames()).toEqual(['movement_kind_rules', 'movement_kind_rules_cancel']);
    expect(conDef('movement_kind_rules')).toBe(openRules);
    down35(); down34();
    expect(broken()).toBeNull();
    expect(finDump()).toBe(d0);
  }, 600_000);

  it('X-M2: 0029 yeniden çalışmaz / down olmaz (0034 ya da 0036 kuruluyken); F1 tabanında 0029 up×1 geçer', () => {
    su(['-f', f('0030_fin_ledger_on.down.sql')]);     // 0029 down önce 0030'u arar
    up34();
    expect(su(['-f', f('0029_fin_ledger.sql')], true).stderr).toContain('0029: F4 (0034) kurulu');
    expect(su(['-f', f('0029_fin_ledger.down.sql')], true).stderr).toContain('önce 0035 / 0034 down');
    down34();
    up36();
    expect(su(['-f', f('0029_fin_ledger.sql')], true).stderr).toContain('0029: 0036 kurulu');
    expect(su(['-f', f('0029_fin_ledger.down.sql')], true).stderr).toContain('önce 0036 down');
    down36();
    expect(su(['-f', f('0029_fin_ledger.sql')]).status).toBe(0);
    su(['-f', f('0030_fin_ledger_on.sql')]);
    expect(broken()).toBeNull();
  }, 300_000);
  it('X-M3: acente onayı gövdesi (S4-1): F3/F4 dokunmaz; 0036 iki satırı takar (iki sırada aynı metin); 0036 down bayt bayt geri', () => {
    const fn = `'public._rpc0020_approve_agency_request(uuid, numeric, uuid, uuid)'::regprocedure`;
    const body = () => suJson<string>(`select to_json(pg_get_functiondef(${fn}))`);
    const b0 = body();
    // 0036'nın takas ettiği iki satır (0036_fin_fx.sql §9): sütun listesi ve değer listesi
    const COLS_OLD = 'payment_status, status, approval_status, notes, channel_id, created_by';
    const VALS_OLD = "'pending', 'confirmed', 'approved', v_notes, p_channel_id, p_user_id";
    expect(b0.split(COLS_OLD).length - 1).toBe(1);
    expect(b0.split(VALS_OLD).length - 1).toBe(1);
    up34(); up35();
    expect(body()).toBe(b0);                                  // F4 gövdeye dokunmaz
    up36();
    const b1 = body();
    expect(b1).not.toBe(b0);
    // fark yalnız iki satırın sonu: eski satırlar yeni satırların öneki
    const strip = (t: string) => t
      .replace(`${COLS_OLD}, currency, exchange_rate, total_price_try`, COLS_OLD)
      .replace(new RegExp(`${VALS_OLD.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, case when [^\n]*total_try'\\)::numeric end`), VALS_OLD);
    expect(strip(b1)).toBe(b0);
    expect(b1).toContain("current_setting('cy.fin_fx_agency', true)");
    up36();
    expect(body()).toBe(b1);                                  // ikinci kez: "zaten uygulanmış"
    down36();
    expect(body()).toBe(b0);
    down35(); down34();
    up36(); up34(); up35();                                   // ters sıra: aynı gövde
    expect(body()).toBe(b1);
    down35(); down34(); down36();
    expect(body()).toBe(b0);
    expect(broken()).toBeNull();
  }, 300_000);
});

