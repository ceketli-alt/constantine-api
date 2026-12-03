/**
 * SPEC-FIN §9, PARCA-F6 §3.1–3.3, §7.2 T-7 — 0037 migration'ı (gerçek PG, süper kullanıcı; canlıdaki `sudo -u postgres psql`).
 *   up×2 / down×2 ve pg_dump -s eşitliği (btree_gist dahil); 0029'suz ve 0029'lu kurulum; 0037 kuruluyken 0029 down durur;
 *   tohum (profiller varken / yokken); down korumaları; denetim kaydı (+2 tablo, undoable = true, 17 korunan nesne);
 *   public tablolarında yeni tetikleyici yok (yalnız partner_transactions.boat_id sütunu); crm_rest fin'e erişemez.
 * Dosya sonunda 0037 ve 0029 KALDIRILMIŞ bırakılır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MIG, openPg } from './docs-pg-helpers.js';
import { su, suJson, suDumpSchema, setOwner, clearOwner, commitAs } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, installPartnership, uninstallPartnership, ensureGoldenPartners, PSHIP_PARTNERS, loadFinFx,
} from './fin-pg-helpers.js';

const f = (n: string) => path.join(MIG, n);
const CONSTANTINE = '222a10f8-6d66-41ec-9162-198d26d84cde';

/** public tablolarındaki kullanıcı tetikleyicileri (RI iç tetikleyicileri hariç), ada göre sıralı.
 *  (Toplamada `order by 1` sabite göre sıralar; 0037'nin ALTER TABLE'ı katalog tarama sırasını değiştirir.) */
const publicTriggers = () => suJson<string[]>(`select coalesce(json_agg(c.relname || '.' || t.tgname order by c.relname, t.tgname), '[]') from pg_trigger t
  join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal`);
const hasBoatCol = () => suJson<boolean>(`select to_json(exists (select 1 from pg_attribute where attrelid = 'public.partner_transactions'::regclass
  and attname = 'boat_id' and not attisdropped))`);

describe.skipIf(!FIN_PG_ENABLED)('F6 migration 0037 (gerçek PG)', () => {
  let createdPeople: string[] = [];

  beforeAll(() => {
    if (suJson<number>('select public.app_guard_version()') < 3) su(['-f', f('0023_activity_events_sales_update.sql')]);
    uninstallPartnership();
    uninstallFin();
  });
  afterAll(async () => {
    if (!FIN_PG_ENABLED) return;
    uninstallPartnership();
    uninstallFin();
    if (createdPeople.length) {
      const sql = await openPg(1);
      try { await sql`delete from auth.users where id = any(${createdPeople}::uuid[])`; } finally { await sql.end({ timeout: 5 }); }
    }
  });

  it('0029\'suz: up×2 / down×2, pg_dump -s eşitliği; fin şemasını kurar ve down düşürür; btree_gist işaretli', () => {
    expect(suJson(`select to_json(to_regnamespace('fin')::text)`)).toBeNull();
    const all0 = suDumpSchema();
    const trig0 = publicTriggers();
    const tracked0 = suJson<number>('select count(*) from audit.tracked_table');
    const gist0 = suJson<number>(`select count(*) from pg_extension where extname = 'btree_gist'`);
    expect(gist0).toBe(0);
    installPartnership();
    expect(suJson<string>(`select to_json(obj_description(oid, 'pg_extension')) from pg_extension where extname = 'btree_gist'`)).toBe('fin 0037');
    expect(publicTriggers()).toEqual(trig0);
    expect(hasBoatCol()).toBe(true);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0 + 2);
    expect(suJson<any[]>(`select json_agg(json_build_object('t', table_name, 'u', undoable, 'e', enabled, 'ops', ops) order by table_name)
      from audit.tracked_table where table_schema = 'fin'`)).toEqual([
      { t: 'partnership', u: true, e: true, ops: 'IUD' }, { t: 'settlement_rule', u: true, e: true, ops: 'IUD' }]);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0037'`)).toBe(17);
    expect(suJson<any>(`select json_object_agg(kind, n) from (select kind, count(*) n from audit.guarded_object where added_by = '0037' group by kind) x`))
      .toEqual({ table: 2, trigger: 8, function: 7 });
    // yeni fonksiyonlar security definer + sabit search_path
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace
      and (not prosecdef or not (proconfig @> array['search_path=pg_catalog, pg_temp']))`)).toBe(0);
    expect(suJson<number>(`select count(*) from pg_proc where pronamespace = 'fin'::regnamespace`)).toBe(7);
    const a = suDumpSchema();
    installPartnership();
    expect(suDumpSchema()).toBe(a);
    uninstallPartnership();
    su(['-f', f('0037_fin_partnership.down.sql')]);   // ikinci down (fin_drop_ok'suz; zaten yok)
    expect(suDumpSchema()).toBe(all0);
    expect(suJson(`select to_json(to_regnamespace('fin')::text)`)).toBeNull();
    expect(suJson<number>(`select count(*) from pg_extension where extname = 'btree_gist'`)).toBe(gist0);
    expect(hasBoatCol()).toBe(false);
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(tracked0);
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0037'`)).toBe(0);
    installPartnership();
    expect(suDumpSchema()).toBe(a);
    uninstallPartnership();
  });

  it('0029\'lu: 0037 F1 nesnelerine dokunmaz; 0037 kuruluyken 0029 down durur; 0037 down fin şemasını bırakır', () => {
    installFin(false);
    const f1 = suDumpSchema();
    const g29 = suJson<number>(`select count(*) from audit.guarded_object where added_by = '0029'`);
    installPartnership();
    expect(suJson<number>(`select count(*) from audit.guarded_object where added_by = '0029'`)).toBe(g29);
    const r = su(['-v', 'fin_drop_ok=1', '-f', f('0029_fin_ledger.down.sql')], true);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('önce 0037 down');
    expect(suJson(`select to_json(to_regclass('fin.partnership')::text)`)).toBe('fin.partnership');
    uninstallPartnership();
    expect(suDumpSchema()).toBe(f1);
    expect(suJson(`select to_json(to_regclass('fin.movement')::text)`)).toBe('fin.movement');
    uninstallFin();
  });

  it('tohum: profiller yokken notice + 0 satır; profillerle 3 satır 40/30/30 2026-01-01 + 1 kural (absorb = üçüncü); ikinci çalıştırma eklemez', async () => {
    const present = suJson<number>(`select count(*) from profiles where id in (${PSHIP_PARTNERS.map((p) => `'${p.id}'`).join(',')})`);
    if (present === 0) {
      const r = su(['-c', 'set client_min_messages = notice', '-f', f('0037_fin_partnership.sql')]);
      expect(r.stderr).toContain('0037: ortak profilleri yok, tohum atlandı');
      expect(suJson<number>('select count(*) from fin.partnership')).toBe(0);
      expect(suJson<number>('select count(*) from fin.settlement_rule')).toBe(0);
    }
    const sql = await openPg(2);
    try {
      createdPeople = await ensureGoldenPartners(sql);
      installPartnership();
      const rows = suJson<any[]>(`select json_agg(json_build_object('b', boat_id, 'p', partner_profile_id, 'pct', pct::text, 'f', valid_from::text,
        't', valid_to, 's', sort_order, 'by', created_by) order by sort_order) from fin.partnership`);
      expect(rows).toEqual(PSHIP_PARTNERS.map((p, i) => ({ b: CONSTANTINE, p: p.id, pct: ['40.00', '30.00', '30.00'][i], f: '2026-01-01', t: null, s: i + 1, by: null })));
      expect(suJson<any[]>(`select json_agg(json_build_object('f', valid_from::text, 't', valid_to, 'a', absorb_to_profile_id)) from fin.settlement_rule`))
        .toEqual([{ f: '2026-01-01', t: null, a: PSHIP_PARTNERS[2]!.id }]);
      expect(suJson(`select to_json(fin._pship_violation('${CONSTANTINE}'))`)).toBeNull();
      // tohum hali → fin_drop_ok'suz down geçer (geçmiş satırı yalnız tohumdan önce olabilir)
      const d = su(['-f', f('0037_fin_partnership.down.sql')], true);
      expect(d.status, d.stderr).toBe(0);
    } finally { await sql.end({ timeout: 5 }); }
  });

  it('down korumaları: tohum dışı satır ya da boat_id dolu transfer varken fin_drop_ok ister; önceden var olan btree_gist\'e dokunmaz', async () => {
    const sql = await openPg(2);
    try {
      installPartnership();
      const fx = await loadFinFx(sql);
      setOwner(fx.u.sa);
      try {
        await commitAs(sql, fx.u.sa, (tx) => tx.unsafe('select fin.partnership_set($1::text::jsonb)', [JSON.stringify({
          boat_id: fx.alpha, valid_from: '2026-07-01', partners: [{ profile_id: fx.u.partner, pct: '100' }], absorb_to_profile_id: fx.u.partner })]));
      } finally { clearOwner(); }
      const r = su(['-f', f('0037_fin_partnership.down.sql')], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('fin_drop_ok=1');
      uninstallPartnership();

      // boat_id dolu transfer
      installPartnership();
      const t = randomUUID();
      await sql`insert into partner_transactions(id, payer_id, payee_id, amount_try, occurred_at, boat_id)
                values (${t}::uuid, ${fx.u.partner}::uuid, ${fx.u.sa}::uuid, 1, '2026-07-02', ${fx.alpha}::uuid)`;
      const r2 = su(['-f', f('0037_fin_partnership.down.sql')], true);
      expect(r2.status).not.toBe(0);
      expect(r2.stderr).toContain('fin_drop_ok=1');
      await sql`delete from partner_transactions where id = ${t}::uuid`;
      const r3 = su(['-f', f('0037_fin_partnership.down.sql')], true);
      expect(r3.status, r3.stderr).toBe(0);
    } finally { await sql.end({ timeout: 5 }); }

    // yorumsuz (başkasının kurduğu) btree_gist: 0037 down kaldırmaz
    su(['-c', 'create extension if not exists btree_gist with schema public']);
    try {
      installPartnership();
      expect(suJson(`select to_json(obj_description(oid, 'pg_extension')) from pg_extension where extname = 'btree_gist'`)).not.toBe('fin 0037');
      uninstallPartnership();
      expect(suJson<number>(`select count(*) from pg_extension where extname = 'btree_gist'`)).toBe(1);
    } finally {
      su(['-c', 'drop extension if exists btree_gist']);
    }
  });

  it('crm_rest fin\'e erişemez; 0037 kuruluyken bookings yazması etkilenmez', async () => {
    installPartnership();
    try {
      const r = su(['-c', 'begin; set local role crm_rest; select 1 from fin.partnership; rollback;'], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('permission denied for schema fin');
      const sql = await openPg(1);
      try {
        const fx = await loadFinFx(sql);
        const id = randomUUID();
        await sql`insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, total_price, status, approval_status)
                  values (${id}::uuid, ${fx.alpha}::uuid, '2026-12-20', '10:00', 2, 'FX F6', 10, 'confirmed', 'approved')`;
        await sql`update bookings set total_price = 20 where id = ${id}::uuid`;
        await sql`delete from bookings where id = ${id}::uuid`;
      } finally { await sql.end({ timeout: 5 }); }
    } finally { uninstallPartnership(); }
  });
});
