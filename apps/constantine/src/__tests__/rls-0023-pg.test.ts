/**
 * 0023 — activity_events partner (satış) UPDATE'i: policy + sütun guard'ı + guard v3, gerçek PG.
 * SPEC-P7 Sürüm 4 §2.3, §9 #2, §11, §13 soru 1 (Mert 1 Ara 2026 "ok").
 *
 * Yalnız ATILABİLİR küme (src/__tests__/rls-testdb-setup.sh). PG koşusu `--no-file-parallelism`.
 * Dosya sonunda 0023 UYGULANMIŞ bırakılır (rls-pg-integration de beforeAll'da uygular; idempotent).
 *
 * Frontend'in iki yazması (değiştirilmedi, yalnız okundu):
 *   sales/lib/activityLog.ts completeActivity → update({ metadata: { ...metadata, completed_at: ISO } }).eq('id')
 *   sales/lib/leads.ts mergeLeads → update({ target_id: primaryId }).eq('target_type','lead').in('target_id', secondaryIds)
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PG_ENABLED, PG_URL, openPg, psql, MIG } from './docs-pg-helpers.js';
import { runInRlsSavepoint } from '../rls.js';

const UP = path.join(MIG, '0023_activity_events_sales_update.sql');
const DOWN = path.join(MIG, '0023_activity_events_sales_update.down.sql');
const ROLLBACK = Symbol('rb');

type Tag = 'sa' | 'partner' | 'accountant' | 'captain' | 'crew' | 'mixed' | 'inactive' | 'member';

function dumpSchema(): string {
  // SPEC-OWNER 0024/0025: crm_owner ve audit.* tablolarında constantine_user'ın yetkisi yok (pg_dump LOCK alamaz);
  // ikisi de 0023'ün dokunmadığı nesneler → karşılaştırma dışı.
  const r = spawnSync('pg_dump', ['-s', '--exclude-schema=audit', '--exclude-table=public.crm_owner', '-d', PG_URL], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`pg_dump: ${r.stderr}`);
  return r.stdout.split('\n').filter((l) => !/^\\(un)?restrict /.test(l)).join('\n');
}

describe.skipIf(!PG_ENABLED)('0023 activity_events satış UPDATE (gerçek PG)', () => {
  let sql: postgres.Sql;
  const u = {} as Record<Tag, string>;
  let alpha = '';
  let bkAlpha = '';
  const L1 = randomUUID(), L2 = randomUUID(), L3 = randomUUID();
  const E = {
    call: randomUUID(),      // partner'ın açtığı takip (lead L2), tamamlanmamış
    meet: randomUUID(),      // SA'nın açtığı takip (lead L2)
    dealNote: randomUUID(),  // hedefi deal (rastgele id) olan satış olayı
    email: randomUUID(),     // teknesiz email_sent (hedefsiz)
    booking: randomUUID(),   // operasyon: booking_updated, teknede (*_created rozet tetiğine takılır: fikstürde rozet tanımı yok)
    expense: randomUUID(),   // operasyon: expense_updated, teknesiz, hedefsiz
    capOwn: randomUUID(),    // kaptanın kendi operasyon olayı
    partnerOp: randomUUID(), // partner'ın KENDİ operasyon olayı: SELECT'te görünür ("kendi satırı"), UPDATE'te olmamalı
  };
  const DUE = '2026-12-10T09:00:00.000Z';

  beforeAll(async () => {
    sql = await openPg(4);
    psql(['-f', UP]);
    for (const r of await sql`select p.id::text as id, split_part(split_part(p.email, '@', 1), '-', 2) as tag
                               from public.profiles p where p.email like 'fx-%@example.invalid'`) {
      (u as any)[r.tag] = r.id;
    }
    if (!u.partner || !u.sa || !u.captain) throw new Error('fikstür yok: rls-testdb-setup.sh reset');
    alpha = (await sql`select id::text as id from boats where name = 'FX-ALPHA'`)[0]!.id;
    bkAlpha = (await sql`select b.id::text as id from bookings b where b.boat_id = ${alpha}::uuid and b.status = 'confirmed' limit 1`)[0]!.id;
    await sql`insert into leads(id, type, segment, company_name, source) values
      (${L1}::uuid, 'agency', 'other', 'FX0023 Birincil', 'test'),
      (${L2}::uuid, 'agency', 'other', 'FX0023 Ikincil', 'test'),
      (${L3}::uuid, 'agency', 'other', 'FX0023 Ucuncu', 'test')`;
    await sql`insert into activity_events(id, user_id, boat_id, event_type, category, points, target_type, target_id, metadata) values
      (${E.call}::uuid,     ${u.partner}::uuid, null, 'manual_call', 'standard', 0, 'lead', ${L2}::uuid,
         ${JSON.stringify({ manual: true, due_at: DUE, note: 'ara', recurrence: { interval_days: 7 } })}::text::jsonb),
      (${E.meet}::uuid,     ${u.sa}::uuid, null, 'manual_meeting', 'standard', 0, 'lead', ${L2}::uuid, ${JSON.stringify({ manual: true, due_at: DUE })}::text::jsonb),
      (${E.dealNote}::uuid, ${u.partner}::uuid, null, 'manual_note', 'standard', 0, 'deal', ${randomUUID()}::uuid, ${JSON.stringify({ manual: true, due_at: DUE })}::text::jsonb),
      (${E.email}::uuid,    ${u.sa}::uuid, null, 'email_sent', 'standard', 0, null, null, ${JSON.stringify({})}::text::jsonb),
      (${E.booking}::uuid,  ${u.sa}::uuid, ${alpha}::uuid, 'booking_updated', 'standard', 0, 'booking', ${bkAlpha}::uuid, ${JSON.stringify({})}::text::jsonb),
      (${E.expense}::uuid,  ${u.sa}::uuid, null, 'expense_updated', 'standard', 0, null, null, ${JSON.stringify({ due_at: DUE })}::text::jsonb),
      (${E.partnerOp}::uuid, ${u.partner}::uuid, ${alpha}::uuid, 'booking_updated', 'standard', 0, 'booking', ${bkAlpha}::uuid, ${JSON.stringify({})}::text::jsonb),
      (${E.capOwn}::uuid,   ${u.captain}::uuid, ${alpha}::uuid, 'task_completed', 'standard', 0, 'task', ${randomUUID()}::uuid, ${JSON.stringify({})}::text::jsonb)`;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      psql(['-f', UP]); // dosya sonunda 0023 uygulanmış kalır
      await sql`delete from activity_events where id = any(${Object.values(E)}::uuid[]) or target_id = any(${[L1, L2, L3]}::uuid[])`;
      await sql`delete from leads where id = any(${[L1, L2, L3]}::uuid[])`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  /** fn'i tek transaction'da çalıştırır ve geri alır. */
  async function inTx(fn: (tx: any) => Promise<void>): Promise<void> {
    try {
      await sql.begin(async (tx: any) => { await fn(tx); throw ROLLBACK; });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
  }
  type Out = { ok: true; rows: any[] } | { ok: false; error: any };
  /** crm_rest + kimlik (savepoint; hata dış tx'i bozmaz, yazılan geri alınır). */
  async function asCrm(tx: any, uid: string, text: string, params: unknown[] = []): Promise<Out> {
    const r = await runInRlsSavepoint(tx, 3000, async (sp) => {
      await sp`select set_config('request.jwt.claim.sub', ${uid}, true)`;
      return Array.from(await sp.unsafe(text, params));
    });
    return r.ok ? { ok: true, rows: r.value as any[] } : { ok: false, error: r.error };
  }
  const guardErr = (o: Out, constraint: string, column?: string) => {
    expect(o.ok, JSON.stringify(o)).toBe(false);
    const e = (o as any).error;
    expect(e.code).toBe('42501');
    expect(e.constraint_name).toBe(constraint);
    if (column) expect(e.column_name).toBe(column);
  };
  const rows = (o: Out) => { expect(o.ok, o.ok ? '' : String((o as any).error?.message)).toBe(true); return (o as any).rows as any[]; };
  const completeSql = `update activity_events set metadata = metadata || jsonb_build_object('completed_at', $2::text) where id = $1::uuid returning id::text as id, metadata`;

  it('şema: policy satış koşuluyla, guard tetiği INSERT + UPDATE, aktarım tetiği, tekrar policy\'si, denetim tablosu, app_guard_version() = 3', async () => {
    const [v] = await sql`select public.app_guard_version() as g`;
    expect(v!.g).toBe(3);
    const pols = await sql`select policyname, cmd, qual, with_check from pg_policies where tablename = 'activity_events' and 'crm_rest' = any(roles) order by policyname`;
    const upd = pols.find((p: any) => p.cmd === 'UPDATE')!;
    const sel = pols.find((p: any) => p.cmd === 'SELECT')!;
    expect(upd.policyname).toBe('crm_activity_events_upd');
    expect(upd.qual).toBe(upd.with_check);
    // SELECT'teki satış dalı BİREBİR (SELECT'in "kendi satırı" dalı hariç)
    const salesBranch = (q: string) => q.slice(q.indexOf('(( SELECT app_is_sales()'));
    expect(salesBranch(upd.qual)).toBe(salesBranch(sel.qual));
    expect(upd.qual).not.toContain('app_active_uid');
    const tg = await sql`select tgname, tgtype from pg_trigger where tgrelid = 'public.activity_events'::regclass and tgname = 'crm_guard_rls'`;
    expect(tg).toHaveLength(1);
    // satır, BEFORE, INSERT + UPDATE (SEC-2), DELETE değil
    expect([(tg[0]!.tgtype & 1) !== 0, (tg[0]!.tgtype & 2) !== 0, (tg[0]!.tgtype & 4) !== 0, (tg[0]!.tgtype & 16) !== 0, (tg[0]!.tgtype & 8) !== 0])
      .toEqual([true, true, true, true, false]);
    // SEC-1: ifade düzeyi AFTER UPDATE aktarım guard'ı (geçiş tablolarıyla)
    const tt = await sql`select tgtype, tgoldtable, tgnewtable from pg_trigger where tgrelid = 'public.activity_events'::regclass and tgname = 'crm_guard_rls_transfer'`;
    expect(tt).toHaveLength(1);
    expect([(tt[0]!.tgtype & 1) !== 0, (tt[0]!.tgtype & 2) !== 0, (tt[0]!.tgtype & 16) !== 0]).toEqual([false, false, true]);
    expect([tt[0]!.tgoldtable, tt[0]!.tgnewtable]).toEqual(['crm_ae_old', 'crm_ae_new']);
    // REG-1: ek INSERT policy'si; 0019 INSERT policy'si değişmedi (user_id = ben)
    const ins = pols.filter((p: any) => p.cmd === 'INSERT').map((p: any) => p.policyname).sort();
    expect(ins).toEqual(['crm_activity_events_ins', 'crm_activity_events_ins_recur']);
    expect(pols.find((p: any) => p.policyname === 'crm_activity_events_ins')!.with_check).toContain('app_active_uid');
    // denetim tablosu: crm_rest'e hiçbir yetki yok, RLS açık
    const [au] = await sql`select has_table_privilege('crm_rest', 'public.activity_event_transfers', 'select') as s,
                                  has_table_privilege('crm_rest', 'public.activity_event_transfers', 'insert') as i,
                                  (select relrowsecurity from pg_class where oid = 'public.activity_event_transfers'::regclass) as r`;
    expect(au).toEqual({ s: false, i: false, r: true });
    const fn = await sql`select has_function_privilege('crm_rest', 'public.app_is_iso_timestamp(text)', 'execute') as x`;
    expect(fn[0]!.x).toBe(true);
  });

  it('(a) partner takip tamamlama: yalnız completed_at eklenir → 1 satır; diğer anahtarlar aynı kalır', async () => {
    await inTx(async (tx) => {
      const ts = new Date().toISOString();
      const r = rows(await asCrm(tx, u.partner, completeSql, [E.call, ts]));
      expect(r).toHaveLength(1);
      expect(r[0].metadata).toEqual({ manual: true, due_at: DUE, note: 'ara', recurrence: { interval_days: 7 }, completed_at: ts });
      // SA'nın açtığı takip (satış olayı) de tamamlanır; frontend biçimi: tam nesne yazılır
      const full = { manual: true, due_at: DUE, completed_at: ts };
      expect(rows(await asCrm(tx, u.partner, `update activity_events set metadata = $2::text::jsonb where id = $1::uuid returning id`, [E.meet, JSON.stringify(full)]))).toHaveLength(1);
      // deal hedefli satış olayı da
      expect(rows(await asCrm(tx, u.partner, completeSql, [E.dealNote, ts]))).toHaveLength(1);
      // yeniden tamamlama (iki sekme yarışı) geçer; değer yine zaman damgası. Önce dış tx'te tamamlanır
      // (asCrm her çağrıyı savepoint'te geri alır).
      await tx.unsafe(completeSql, [E.call, ts]);
      const again = rows(await asCrm(tx, u.partner, completeSql, [E.call, '2026-12-01T10:00:00+03:00']));
      expect(again).toHaveLength(1);
      expect(again[0].metadata.completed_at).toBe('2026-12-01T10:00:00+03:00');
      // değişiklik yok (aynı metadata) → geçer
      expect(rows(await asCrm(tx, u.partner, `update activity_events set metadata = metadata where id = $1::uuid returning id`, [E.call]))).toHaveLength(1);
    });
  });

  it('(a-) metadata\'da tamamlama dışı değişiklik reddedilir (yeni anahtar, anahtar değişimi, silme, geçersiz zaman)', async () => {
    await inTx(async (tx) => {
      const ts = new Date().toISOString();
      const C = 'crm_guard_activity_events_metadata';
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata || '{"x":1}'::jsonb || jsonb_build_object('completed_at', $2::text) where id = $1::uuid`, [E.call, ts]), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = jsonb_set(metadata, '{due_at}', '"2027-01-01T00:00:00Z"') where id = $1::uuid`, [E.call]), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata - 'note' where id = $1::uuid`, [E.call]), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, completeSql, [E.call, 'dün']), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, completeSql, [E.call, '']), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata || '{"completed_at": 1733000000}'::jsonb where id = $1::uuid`, [E.call]), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata || '{"completed_at": null}'::jsonb where id = $1::uuid`, [E.call]), C, 'metadata');
      // nesne olmayan eski metadata (canlıda 2 email_sent satırı jsonb dize): 22023 değil 42501
      await tx`update activity_events set metadata = '"eski"'::jsonb where id = ${E.email}::uuid`;
      guardErr(await asCrm(tx, u.partner, completeSql.replace('metadata || ', `'{}'::jsonb || `), [E.email, ts]), C, 'metadata');
      expect(rows(await asCrm(tx, u.partner, `update activity_events set metadata = metadata where id = $1::uuid returning id`, [E.email]))).toHaveLength(1);
      // tamamlanmış görevi geri alma (completed_at silme) reddedilir. asCrm her çağrıyı savepoint'te geri
      // aldığı için tamamlama dış tx'te (constantine_user) yapılır; dış tx de sonda geri alınır.
      await tx.unsafe(completeSql, [E.call, ts]);
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata || '{"x":1}'::jsonb where id = $1::uuid`, [E.call]), C, 'metadata');
      guardErr(await asCrm(tx, u.partner, `update activity_events set metadata = metadata - 'completed_at' where id = $1::uuid`, [E.call]), C, 'metadata');
    });
  });

  it('(b) lead birleştirme: target_type=lead + target_id in (ikincil) → birincil lead\'e aktarılır (frontend sorgusu)', async () => {
    await inTx(async (tx) => {
      const r = rows(await asCrm(tx, u.partner,
        `update activity_events set target_id = $1::uuid where target_type = 'lead' and target_id = any($2::uuid[]) returning id::text as id`,
        [L1, `{${L2},${L3}}`]));
      expect(r.map((x: any) => x.id).sort()).toEqual([E.call, E.meet].sort());
      // birleştirme + tamamlama aynı anda da geçer (iki kural da sağlanıyor). Dış tx'te önce taşınır
      // (asCrm her çağrıyı savepoint'te geri alır); L1'in iki olayı birlikte L3'e.
      await tx`update activity_events set target_id = ${L1}::uuid where id = any(${[E.call, E.meet]}::uuid[])`;
      expect(rows(await asCrm(tx, u.partner,
        `update activity_events set target_id = $2::uuid,
                metadata = case when id = $1::uuid then metadata || jsonb_build_object('completed_at', $3::text) else metadata end
          where target_type = 'lead' and target_id = $4::uuid returning id`,
        [E.call, L3, new Date().toISOString(), L1]))).toHaveLength(2);
    });
  });

  it('(c) operasyon olayları partner\'a 0 satır (booking_*, expense_*, kaptanın task_*)', async () => {
    await inTx(async (tx) => {
      const ts = new Date().toISOString();
      for (const id of [E.booking, E.expense, E.capOwn, E.partnerOp]) {
        expect(rows(await asCrm(tx, u.partner, completeSql, [id, ts])), id).toHaveLength(0);
      }
      // partner kendi operasyon olayını görür (SELECT "kendi satırı") ama UPDATE policy'si satış koşulunu ister
      expect(rows(await asCrm(tx, u.partner, `select id from activity_events where id = $1::uuid`, [E.partnerOp]))).toHaveLength(1);
      // filtresiz toplu UPDATE de yalnız satış satırlarına dokunur
      const all = rows(await asCrm(tx, u.partner, `update activity_events set metadata = metadata where id = any($1::uuid[]) returning id::text as id`, [`{${Object.values(E).join(',')}}`]));
      expect(all.map((x: any) => x.id).sort()).toEqual([E.call, E.meet, E.dealNote, E.email].sort());
      // satış satırını operasyon satırına çevirmek: target_type sütun guard'ında (WITH CHECK'e gelmeden)
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_type = 'booking' where id = $1::uuid`, [E.call]), 'crm_guard_activity_events_columns', 'target_type');
    });
  });

  it('(d) event_type / user_id / boat_id / points / category / target_type / created_at / id değişmez', async () => {
    await inTx(async (tx) => {
      const C = 'crm_guard_activity_events_columns';
      const cases: Array<[string, string, unknown[]]> = [
        ['event_type', `update activity_events set event_type = 'deal_won' where id = $1::uuid`, [E.call]],
        ['user_id', `update activity_events set user_id = $2::uuid where id = $1::uuid`, [E.call, u.sa]],
        ['boat_id', `update activity_events set boat_id = $2::uuid where id = $1::uuid`, [E.call, alpha]],
        ['points', `update activity_events set points = 500 where id = $1::uuid`, [E.call]],
        ['category', `update activity_events set category = 'bonus' where id = $1::uuid`, [E.call]],
        ['target_type', `update activity_events set target_type = 'deal' where id = $1::uuid`, [E.call]],
        ['created_at', `update activity_events set created_at = now() - interval '1 year' where id = $1::uuid`, [E.call]],
        ['id', `update activity_events set id = gen_random_uuid() where id = $1::uuid`, [E.call]],
      ];
      for (const [col, text, params] of cases) guardErr(await asCrm(tx, u.partner, text, params), C, col);
      // izinli sütunla birlikte de reddedilir
      guardErr(await asCrm(tx, u.partner, `update activity_events set points = 1, metadata = metadata || jsonb_build_object('completed_at', $2::text) where id = $1::uuid`, [E.call, new Date().toISOString()]), C, 'points');
    });
  });

  it('(e) target_id lead olmayana / var olmayana / boşa çevrilemez; deal hedefli satırda target_id değişmez', async () => {
    await inTx(async (tx) => {
      const C = 'crm_guard_activity_events_target';
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $2::uuid where id = $1::uuid`, [E.call, randomUUID()]), C, 'target_id');
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $2::uuid where id = $1::uuid`, [E.call, bkAlpha]), C, 'target_id');   // rezervasyon id'si
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $2::uuid where id = $1::uuid`, [E.call, u.partner]), C, 'target_id'); // kişi id'si
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = null where id = $1::uuid`, [E.call]), C, 'target_id');
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $2::uuid where id = $1::uuid`, [E.dealNote, L1]), C, 'target_id'); // hedef tipi deal
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $2::uuid where id = $1::uuid`, [E.email, L1]), C, 'target_id');    // hedefsiz satış olayı
    });
  });

  it('(f) muhasebeci / kaptan / tayfa / profili kaptan + partner ataması / pasif: UPDATE 0 satır (kendi satırı dahil)', async () => {
    await inTx(async (tx) => {
      const ts = new Date().toISOString();
      for (const t of ['accountant', 'captain', 'crew', 'mixed', 'inactive', 'member'] as const) {
        expect(rows(await asCrm(tx, u[t], completeSql, [E.call, ts])), t).toHaveLength(0);
        expect(rows(await asCrm(tx, u[t], `update activity_events set target_id = $1::uuid where target_type = 'lead' and target_id = $2::uuid returning id`, [L1, L2])), t).toHaveLength(0);
      }
      // kaptan kendi olayını görür ama güncelleyemez
      expect(rows(await asCrm(tx, u.captain, `select id from activity_events where id = $1::uuid`, [E.capOwn]))).toHaveLength(1);
      expect(rows(await asCrm(tx, u.captain, completeSql, [E.capOwn, ts]))).toHaveLength(0);
      // profilsiz kimlik
      expect(rows(await asCrm(tx, randomUUID(), completeSql, [E.call, ts]))).toHaveLength(0);
    });
  });

  it('(g) SA her şeyi değiştirir (crm_rest altında da); constantine_user yolu (off, cron) bugünkü gibi', async () => {
    await inTx(async (tx) => {
      const r = rows(await asCrm(tx, u.sa,
        `update activity_events set event_type = 'deal_won', points = 9, boat_id = $2::uuid, target_id = $3::uuid, metadata = '{"x":1}'::jsonb
          where id = any($1::uuid[]) returning id`, [`{${E.call},${E.booking},${E.expense}}`, alpha, randomUUID()]));
      expect(r).toHaveLength(3);
      // constantine_user (BYPASSRLS; tetik ilk satırda döner)
      const live = await tx`update activity_events set event_type = 'x_live', target_id = ${randomUUID()}::uuid, metadata = '{"y":2}'::jsonb
                              where id = any(${[E.dealNote, E.capOwn]}::uuid[]) returning id`;
      expect(live).toHaveLength(2);
    });
  });

  // ── 2 Ara inceleme bulguları (SEC-1, SEC-2, REG-1) ─────────────────────────────
  /** Kaynak lead A (SA'nın 3 olayı) + boş lead B; dış tx'te (constantine_user) kurulur. */
  async function transferFixture(tx: any) {
    const A = randomUUID(), B = randomUUID();
    const ev = { unsub: randomUUID(), won: randomUUID(), note: randomUUID() };
    await tx`insert into leads(id, type, segment, company_name, source) values
      (${A}::uuid, 'agency', 'other', 'FX0023 A', 'test'), (${B}::uuid, 'agency', 'other', 'FX0023 B', 'test')`;
    await tx`insert into activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata) values
      (${ev.unsub}::uuid, ${u.sa}::uuid, 'lead_unsubscribed', 'standard', 0, 'lead', ${A}::uuid, '{}'::jsonb),
      (${ev.won}::uuid,   ${u.sa}::uuid, 'deal_won',          'standard', 0, 'lead', ${A}::uuid, '{}'::jsonb),
      (${ev.note}::uuid,  ${u.partner}::uuid, 'manual_note',  'standard', 0, 'lead', ${A}::uuid, '{"manual":true}'::jsonb)`;
    return { A, B, ev };
  }

  it('SEC-1: partner tek tek olay seçip başka lead\'e taşıyamaz (crm_guard_activity_events_transfer); birleştirme biçimi (hepsi, tek hedef) geçer ve denetim kaydı yazılır', async () => {
    await inTx(async (tx) => {
      const { A, B, ev } = await transferFixture(tx);
      const T = 'crm_guard_activity_events_transfer';
      // bulgu senaryosu: SA'nın lead_unsubscribed olayı tek başına boş lead'e
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $1::uuid where id = $2::uuid`, [B, ev.unsub]), T, 'target_id');
      // iki olay (biri kalıyor)
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $1::uuid where id = any($2::uuid[])`, [B, `{${ev.unsub},${ev.won}}`]), T, 'target_id');
      // hepsi ama iki ayrı hedefe
      guardErr(await asCrm(tx, u.partner,
        `update activity_events set target_id = case when id = $3::uuid then $2::uuid else $1::uuid end where target_type = 'lead' and target_id = $4::uuid`,
        [B, L1, ev.won, A]), T, 'target_id');
      // tek satır, id filtresi + başka lead'in olaylarıyla birlikte: yine kaynakta olay kalıyor
      guardErr(await asCrm(tx, u.partner, `update activity_events set target_id = $1::uuid where id = any($2::uuid[])`, [B, `{${ev.note},${E.meet}}`]), T, 'target_id');
      // reddedilen denemeler hiçbir şey taşımadı, denetime de yazmadı
      expect((await tx`select count(*)::int as n from activity_events where target_id = ${A}::uuid`)[0]!.n).toBe(3);
      expect((await tx`select count(*)::int as n from activity_event_transfers where from_target = ${A}::uuid`)[0]!.n).toBe(0);

      // birleştirme biçimi (leads.ts:611): kaynağın hepsi tek hedefe → geçer; her olay denetime
      const moved = rows(await asCrm(tx, u.partner,
        `update activity_events set target_id = $1::uuid where target_type = 'lead' and target_id = any($2::uuid[]) returning id::text as id`, [B, `{${A}}`]));
      expect(moved.map((x: any) => x.id).sort()).toEqual(Object.values(ev).sort());
      // asCrm savepoint'i geri aldı → denetimi görmek için aynı ifade savepoint'te, sonra say
      const audit = await runInRlsSavepoint(tx, 3000, async (sp) => {
        await sp`select set_config('request.jwt.claim.sub', ${u.partner}, true)`;
        await sp`select set_config('request.jwt.claim.role', 'authenticated', true)`;
        await sp.unsafe(`update activity_events set target_id = $1::uuid where target_type = 'lead' and target_id = $2::uuid`, [B, A]);
        await sp`reset role`;
        return Array.from(await sp`select event_id::text as e, from_target::text as f, to_target::text as t, moved_by::text as by, moved_role as r
                                     from activity_event_transfers where from_target = ${A}::uuid order by event_id`);
      });
      expect(audit.ok, JSON.stringify(audit)).toBe(true);
      const arows = (audit as any).value as any[];
      expect(arows.map((x) => x.e).sort()).toEqual(Object.values(ev).sort());
      expect(new Set(arows.map((x) => `${x.f}>${x.t}|${x.by}|${x.r}`))).toEqual(new Set([`${A}>${B}|${u.partner}|authenticated`]));
      // crm_rest denetim tablosunu okuyamaz / yazamaz; yazıcı sahte taşımayı yazmaz
      const rd = await asCrm(tx, u.partner, `select * from activity_event_transfers`);
      expect(rd.ok).toBe(false);
      expect((rd as any).error.code).toBe('42501');
      expect((await asCrm(tx, u.partner, `insert into activity_event_transfers(event_id, to_target) values ($1::uuid, $2::uuid)`, [ev.unsub, B])).ok).toBe(false);
      expect(rows(await asCrm(tx, u.partner, `select public.app_log_activity_transfers($1::text::jsonb) as x`,
        [JSON.stringify([{ id: E.meet, from: L2, to: B }])]))).toHaveLength(1);
      expect((await tx`select count(*)::int as n from activity_event_transfers where event_id = ${E.meet}::uuid`)[0]!.n).toBe(0);
    });
  });

  it('SEC-1: SA (crm_rest) ve constantine_user (off, cron) tek olay taşıyabilir; denetim yalnız partner aktarımında', async () => {
    await inTx(async (tx) => {
      const { A, B, ev } = await transferFixture(tx);
      expect(rows(await asCrm(tx, u.sa, `update activity_events set target_id = $1::uuid where id = $2::uuid returning id`, [B, ev.unsub]))).toHaveLength(1);
      expect(await tx`update activity_events set target_id = ${B}::uuid where id = ${ev.won}::uuid returning id`).toHaveLength(1);
      expect((await tx`select count(*)::int as n from activity_event_transfers where from_target = ${A}::uuid`)[0]!.n).toBe(0);
    });
  });

  it('SEC-2: partner INSERT\'te tip/puan/kategori/tekne/created_at uyduramaz (crm_guard_activity_events_insert); frontend biçimleri geçer', async () => {
    await inTx(async (tx) => {
      const C = 'crm_guard_activity_events_insert';
      const ins = `insert into activity_events(user_id, event_type, category, points, target_type, target_id, boat_id, created_at, metadata)
                   values ($1::uuid, $2, $3, $4, $5, $6::uuid, $7::uuid, coalesce($8::timestamptz, now()), $9::text::jsonb) returning id`;
      const P = u.partner;
      // bulgu senaryosu: booking_created / critical / 5000 / 3 gün önce
      guardErr(await asCrm(tx, P, `insert into activity_events(user_id, event_type, category, points, target_type, target_id, created_at)
                                   values ($1::uuid, 'booking_created', 'critical', 5000, 'lead', $2::uuid, now() - interval '3 days')`, [P, L1]), C, 'event_type');
      guardErr(await asCrm(tx, P, ins, [P, 'manual_call', 'standard', 5000, 'lead', L1, null, null, '{}']), C, 'points');
      guardErr(await asCrm(tx, P, ins, [P, 'manual_call', 'critical', 0, 'lead', L1, null, null, '{}']), C, 'category');
      guardErr(await asCrm(tx, P, ins, [P, 'manual_call', 'standard', 0, 'lead', L1, null, new Date(Date.now() - 3 * 86400_000).toISOString(), '{}']), C, 'created_at');
      guardErr(await asCrm(tx, P, ins, [P, 'manual_call', 'standard', 0, 'lead', L1, alpha, null, '{}']), C, 'boat_id');
      guardErr(await asCrm(tx, P, ins, [P, 'expense_created', 'standard', 0, 'deal', randomUUID(), null, null, '{}']), C, 'event_type');
      guardErr(await asCrm(tx, P, ins, [P, 'login', 'standard', 0, 'campaign', randomUUID(), null, null, '{}']), C, 'event_type');
      guardErr(await asCrm(tx, P, ins, [P, 'task_created', 'standard', -10, 'lead', L1, null, null, '{}']), C, 'event_type');
      // başkası adına yine RLS (değişmedi)
      const other = await asCrm(tx, P, ins, [u.sa, 'manual_call', 'standard', 0, 'lead', L1, null, null, '{}']);
      expect(other.ok).toBe(false);
      expect((other as any).error.code).toBe('42501');
      // frontend biçimleri: logSalesEvent, logManualActivity, warmup/abTest (points/category yok), email_* hedefsiz
      expect(rows(await asCrm(tx, P, ins, [P, 'lead_added', 'standard', 0, 'lead', L1, null, null, '{}']))).toHaveLength(1);
      expect(rows(await asCrm(tx, P, ins, [P, 'manual_meeting', 'standard', 0, 'deal', randomUUID(), null, null, JSON.stringify({ note: 'x', manual: true, due_at: DUE })]))).toHaveLength(1);
      // (warmup.ts / abTest.ts user_id, category, points göndermiyor: NOT NULL sütunlarda bugün de düşüyor; ayrı iş)
      expect(rows(await asCrm(tx, P, `insert into activity_events(user_id, event_type, category, points, target_type, target_id, metadata) values ($1::uuid, 'warmup_paused', 'standard', 0, 'campaign', $2::uuid, '{"manual":true}') returning id`, [P, randomUUID()]))).toHaveLength(1);
      expect(rows(await asCrm(tx, P, `insert into activity_events(user_id, event_type, category, points, metadata) values ($1::uuid, 'email_sent', 'standard', 0, '{}') returning id`, [P]))).toHaveLength(1);
      // SA crm_rest altında serbest; constantine_user (sunucu, cron, rozet) serbest
      // (rozet tetiği AFTER INSERT çalışır; fikstürde rozet tanımı yok → rozet kazandırmayan tip/puan)
      expect(rows(await asCrm(tx, u.sa, ins, [u.sa, 'booking_updated', 'critical', 50, 'lead', L1, alpha, '2026-01-01T00:00:00Z', '{}']))).toHaveLength(1);
      expect(await tx`insert into activity_events(user_id, event_type, category, points, boat_id, created_at) values (${P}::uuid, 'expense_updated', 'bonus', 5, ${alpha}::uuid, now() - interval '2 days') returning id`).toHaveLength(1);
    });
  });

  /** frontend activityFormatting.ts computeNextOccurrenceDueAt ile aynı */
  function nextDue(cur: string, days: number, now = Date.now()): string {
    const step = days * 86400_000;
    let n = new Date(cur).getTime() + step;
    while (n <= now) n += step;
    return new Date(n).toISOString();
  }

  it('REG-1: partner SA\'nın yinelenen takibini tamamlayınca sıradaki tekrar (user_id = SA) INSERT\'i geçer; uydurma tekrar geçmez', async () => {
    await inTx(async (tx) => {
      const R = randomUUID(), R2 = randomUUID();
      const due0 = new Date(Date.now() - 2 * 86400_000).toISOString();
      const meta0 = { note: 'haftalık ara', manual: true, due_at: due0, recurrence: { interval_days: 7 } };
      await tx`insert into activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata) values
        (${R}::uuid,  ${u.sa}::uuid, 'manual_call', 'standard', 0, 'lead', ${L3}::uuid, ${JSON.stringify(meta0)}::text::jsonb),
        (${R2}::uuid, ${u.sa}::uuid, 'manual_meeting', 'standard', 0, 'lead', ${L3}::uuid, ${JSON.stringify({ manual: true, due_at: due0, recurrence: { interval_days: 3 } })}::text::jsonb)`;
      // completeActivity adım 3 (PATCH) partner olarak; savepoint geri aldığı için dış tx'te de uygulanır
      const ts = new Date().toISOString();
      expect(rows(await asCrm(tx, u.partner, completeSql, [R, ts]))).toHaveLength(1);
      await tx.unsafe(completeSql, [R, ts]);
      const next = { manual: true, due_at: nextDue(due0, 7), recurrence: { interval_days: 7 }, note: 'haftalık ara' };
      const insOcc = `insert into activity_events(user_id, event_type, category, points, target_type, target_id, metadata)
                      values ($1::uuid, $2, 'standard', 0, $3, $4::uuid, $5::text::jsonb) returning id`;
      // adım 4 (INSERT, user_id = asıl sahip): eskiden 42501 RLS
      expect(rows(await asCrm(tx, u.partner, insOcc, [u.sa, 'manual_call', 'lead', L3, JSON.stringify(next)]))).toHaveLength(1);
      // olumsuzlar (hepsi user_id = SA)
      const bad = (m: Record<string, unknown>, et = 'manual_call', tt = 'lead', tid = L3, who = u.sa) => asCrm(tx, u.partner, insOcc, [who, et, tt, tid, JSON.stringify(m)]);
      const denied = async (o: Promise<Out>, why: string) => { const r = await o; expect(r.ok, why).toBe(false); expect((r as any).error.code, why).toBe('42501'); };
      await denied(bad({ ...next, due_at: new Date(new Date(next.due_at).getTime() + 1).toISOString() }), 'adım ızgarası dışı');
      await denied(bad({ ...next, due_at: new Date(new Date(next.due_at).getTime() + 7 * 86400_000).toISOString() }), 'bir adım fazla');
      await denied(bad({ ...next, due_at: due0 }), 'önceki due_at');
      await denied(bad({ ...next, x: 1 }), 'fazla anahtar');
      await denied(bad({ ...next, completed_at: ts }), 'tamamlanmış doğar');
      await denied(bad({ ...next, note: 'başka not' }), 'not farklı');
      await denied(bad({ ...next, recurrence: { interval_days: 14 } }), 'aralık farklı');
      await denied(bad(next, 'manual_note'), 'tip farklı');
      await denied(bad(next, 'manual_call', 'deal'), 'hedef tipi farklı');
      await denied(bad(next, 'manual_call', 'lead', L2), 'hedef farklı');
      await denied(bad(next, 'manual_call', 'lead', L3, u.captain), 'sahip farklı');
      // tamamlanmamış öncül (R2) → sıradaki tekrar başkası adına yazılamaz
      await denied(bad({ manual: true, due_at: nextDue(due0, 3), recurrence: { interval_days: 3 } }, 'manual_meeting'), 'öncül tamamlanmamış');
      // operasyon rolleri (satış değil) tekrar policy'sinden yararlanamaz (aynı geçerli satır)
      for (const t of ['captain', 'accountant', 'crew'] as const) {
        const r = await asCrm(tx, u[t], insOcc, [u.sa, 'manual_call', 'lead', L3, JSON.stringify(next)]);
        expect(r.ok, t).toBe(false);
      }
      // kopya: aynı tekrar dış tx'te yazılmışsa ikincisi reddedilir
      await tx.unsafe(insOcc, [u.sa, 'manual_call', 'lead', L3, JSON.stringify(next)]);
      await denied(bad(next), 'kopya');
      // sütun guard'ı tekrar satırında da: puan uydurma
      const pts = await asCrm(tx, u.partner, `insert into activity_events(user_id, event_type, category, points, target_type, target_id, metadata)
                                              values ($1::uuid, 'manual_call', 'standard', 9, 'lead', $2::uuid, $3::text::jsonb)`,
        [u.sa, L3, JSON.stringify({ ...next, due_at: nextDue(due0, 7, Date.now() + 7 * 86400_000) })]);
      expect(pts.ok).toBe(false);
    });
  });

  // ── REST uçtan uca: kapı + DB kararı shadow ve enforce'ta ─────────────────────
  async function withApi(env: Record<string, string>, fn: (req: (method: string, p: string, who: { uid: string; role: string } | null, body?: unknown, headers?: Record<string, string>) => Promise<Response>) => Promise<void>): Promise<void> {
    const KEYS = ['DATABASE_URL', 'RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS'];
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { DATABASE_URL: PG_URL, ...env });
    vi.resetModules();
    const { Hono } = await import('hono');
    const rest = await import('../rest.js');
    const db = await import('../db.js');
    let who: { uid: string; role: string } | null = null;
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (who) c.set('auth', { userId: who.uid, role: who.role, email: 'x', raw: '{}' });
      await next();
    });
    app.all('/rest/v1/:table', (c) => rest.handleRest(c, c.req.method, c.req.param('table')));
    try {
      await fn(async (method, p, w, body, headers = {}) => {
        who = w;
        const init: RequestInit = { method, headers: { 'content-type': 'application/json', ...headers } };
        if (body !== undefined) init.body = JSON.stringify(body);
        return app.request(p, init);
      });
    } finally {
      await db.sql.end({ timeout: 5 });
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.resetModules();
    }
  }
  const META0 = { manual: true, due_at: DUE, note: 'ara', recurrence: { interval_days: 7 } };
  async function resetRows(): Promise<void> {
    await sql`update activity_events set metadata = ${JSON.stringify(META0)}::text::jsonb, target_id = ${L2}::uuid, event_type = 'manual_call', points = 0 where id = ${E.call}::uuid`;
    await sql`update activity_events set metadata = ${JSON.stringify({ manual: true, due_at: DUE })}::text::jsonb, target_id = ${L2}::uuid where id = ${E.meet}::uuid`;
    await sql`update activity_events set metadata = ${JSON.stringify({})}::text::jsonb where id = ${E.booking}::uuid`;
  }
  function captureLogs() {
    const logs: string[] = [];
    const spies = [
      vi.spyOn(console, 'log').mockImplementation((x: unknown) => { logs.push(String(x)); }),
      vi.spyOn(console, 'warn').mockImplementation((x: unknown) => { logs.push(String(x)); }),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];
    const shadow = () => logs.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));
    return { logs, shadow, restore: () => spies.forEach((s) => s.mockRestore()) };
  }
  const P = () => ({ uid: u.partner, role: 'partner' });

  it('enforce (RLS_ENFORCE_TABLES=activity_events): partner tamamlama 204 + yazılır, birleştirme 200, sütun 403, operasyon satırı forbidden_row, kaptan kapıda 403', async () => {
    await resetRows();
    const L = captureLogs();
    try {
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'activity_events' }, async (req) => {
        const ts = new Date().toISOString();
        const r1 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { metadata: { ...META0, completed_at: ts } });
        expect(r1.status).toBe(204);
        const r2 = await req('PATCH', `/rest/v1/activity_events?target_type=eq.lead&target_id=in.(${L2},${L3})&select=id`, P(), { target_id: L1 }, { Prefer: 'return=representation' });
        expect(r2.status).toBe(200);
        expect(((await r2.json()) as any[]).map((x) => x.id).sort()).toEqual([E.call, E.meet].sort());
        const r3 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { event_type: 'deal_won' });
        expect(r3.status).toBe(403);
        expect(((await r3.json()) as any).code).toBe('forbidden');
        const r4 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { target_id: randomUUID() });
        expect(r4.status).toBe(403);
        const r5 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.booking}`, P(), { metadata: { completed_at: ts } });
        expect(r5.status).toBe(403);
        expect(((await r5.json()) as any).code).toBe('forbidden_row');
        const r6 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.capOwn}`, { uid: u.captain, role: 'captain' }, { metadata: { completed_at: ts } });
        expect(r6.status).toBe(403);
        expect(((await r6.json()) as any).constraint).toBe('crm_gate_update');
        // SA crm_rest'e düşmez: her sütun
        const r7 = await req('PATCH', `/rest/v1/activity_events?id=eq.${E.booking}`, { uid: u.sa, role: 'super_admin' }, { metadata: { by: 'sa' } });
        expect(r7.status).toBe(204);
      });
    } finally {
      L.restore();
    }
    const [c] = await sql`select metadata, target_id::text as t, event_type from activity_events where id = ${E.call}::uuid`;
    expect(c!.t).toBe(L1);
    expect(c!.event_type).toBe('manual_call');
    expect(typeof c!.metadata.completed_at).toBe('string');
    expect((await sql`select metadata from activity_events where id = ${E.booking}::uuid`)[0]!.metadata).toEqual({ by: 'sa' });
    // geçiş satırı yok (activity_events artık geçiş değil)
    expect(L.shadow().some((o: any) => o.transition === true)).toBe(false);
    expect(L.logs.join('\n')).not.toMatch(/FX0023|ara"/);
    await resetRows();
  });

  it('enforce uçtan uca (SEC-1, SEC-2, REG-1): SA\'nın yinelenen görevini partner tamamlar (PATCH 204 + POST 201); tek olay aktarımı 403; uydurma INSERT 403; birleştirme 200 + denetim', async () => {
    const A = randomUUID(), B = randomUUID(), R = randomUUID(), U1 = randomUUID(), U2 = randomUUID();
    const due0 = new Date(Date.now() - 86400_000).toISOString();
    const meta0 = { manual: true, due_at: due0, recurrence: { interval_days: 2 } };
    await sql`insert into leads(id, type, segment, company_name, source) values
      (${A}::uuid, 'agency', 'other', 'FX0023 RA', 'test'), (${B}::uuid, 'agency', 'other', 'FX0023 RB', 'test')`;
    await sql`insert into activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata) values
      (${R}::uuid,  ${u.sa}::uuid, 'manual_call', 'standard', 0, 'lead', ${A}::uuid, ${JSON.stringify(meta0)}::text::jsonb),
      (${U1}::uuid, ${u.sa}::uuid, 'lead_unsubscribed', 'standard', 0, 'lead', ${A}::uuid, '{}'::jsonb),
      (${U2}::uuid, ${u.sa}::uuid, 'reply_classified', 'standard', 0, 'lead', ${A}::uuid, '{}'::jsonb)`;
    const L = captureLogs();
    try {
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'activity_events' }, async (req) => {
        const ts = new Date().toISOString();
        // completeActivity: 3. PATCH, 4. INSERT (user_id = asıl sahip; frontend buildCompletionPayloads)
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${R}`, P(), { metadata: { ...meta0, completed_at: ts } })).status).toBe(204);
        const occ = { user_id: u.sa, event_type: 'manual_call', category: 'standard', points: 0, target_type: 'lead', target_id: A,
          metadata: { manual: true, due_at: nextDue(due0, 2), recurrence: { interval_days: 2 } } };
        const r2 = await req('POST', `/rest/v1/activity_events`, P(), occ);
        expect(r2.status, await r2.clone().text()).toBe(201);
        // aynı tekrar ikinci kez (yeniden deneme) → 403
        expect((await req('POST', `/rest/v1/activity_events`, P(), occ)).status).toBe(403);
        // SEC-2: puan / tip uydurma
        const f1 = await req('POST', `/rest/v1/activity_events`, P(), { user_id: u.partner, event_type: 'booking_created', category: 'critical', points: 5000, target_type: 'lead', target_id: A });
        expect(f1.status).toBe(403);
        expect(await f1.json()).toMatchObject({ code: 'forbidden', constraint: 'crm_guard_activity_events_insert', column: 'event_type' });
        const f2 = await req('POST', `/rest/v1/activity_events`, P(), { user_id: u.partner, event_type: 'manual_note', category: 'standard', points: 0, target_type: 'lead', target_id: A, created_at: '2026-11-01T00:00:00Z' });
        expect(await f2.json()).toMatchObject({ constraint: 'crm_guard_activity_events_insert', column: 'created_at' });
        // SEC-1: tek olay (lead_unsubscribed) başka lead'e → 403; satır yerinde
        const m1 = await req('PATCH', `/rest/v1/activity_events?id=eq.${U1}`, P(), { target_id: B });
        expect(m1.status).toBe(403);
        expect(await m1.json()).toMatchObject({ code: 'forbidden', constraint: 'crm_guard_activity_events_transfer', column: 'target_id' });
        const m2 = await req('PATCH', `/rest/v1/activity_events?target_type=eq.lead&target_id=eq.${A}&event_type=eq.lead_unsubscribed`, P(), { target_id: B });
        expect(m2.status).toBe(403);
        // birleştirme biçimi (leads.ts:611) → 200, hepsi
        const m3 = await req('PATCH', `/rest/v1/activity_events?target_type=eq.lead&target_id=in.(${A})&select=id`, P(), { target_id: B }, { Prefer: 'return=representation' });
        expect(m3.status).toBe(200);
        expect(((await m3.json()) as any[]).length).toBe(4);
      });
    } finally {
      L.restore();
    }
    expect((await sql`select count(*)::int as n from activity_events where target_id = ${A}::uuid`)[0]!.n).toBe(0);
    const au = await sql`select from_target::text as f, to_target::text as t, moved_by::text as by from activity_event_transfers where from_target = ${A}::uuid`;
    expect(au).toHaveLength(4);
    expect(new Set(au.map((x: any) => `${x.f}>${x.t}|${x.by}`))).toEqual(new Set([`${A}>${B}|${u.partner}`]));
    expect(L.logs.join('\n')).not.toMatch(/FX0023/);
    await sql`delete from activity_event_transfers where from_target = ${A}::uuid`;
    await sql`delete from activity_events where target_id = any(${[A, B]}::uuid[])`;
    await sql`delete from leads where id = any(${[A, B]}::uuid[])`;
  });

  it('shadow: partner tamamlama/birleştirmede fark yok; sütun ihlali guard adıyla loglanır (istek bugünkü gibi geçer); kaptan kapı reddi yalnız log', async () => {
    await resetRows();
    const L = captureLogs();
    try {
      await withApi({ RLS_MODE: 'shadow' }, async (req) => {
        const ts = new Date().toISOString();
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { metadata: { ...META0, completed_at: ts } })).status).toBe(204);
        expect((await req('PATCH', `/rest/v1/activity_events?target_type=eq.lead&target_id=in.(${L2})`, P(), { target_id: L1 })).status).toBe(204);
        expect(L.shadow().filter((o: any) => o.table === 'activity_events')).toEqual([]);
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { points: 7 })).status).toBe(204);
        // SEC-1: tek olay aktarımı shadow'da bugünkü gibi yazılır, guard adıyla loglanır
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${E.meet}`, P(), { target_id: L3 })).status).toBe(204);
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${randomUUID()}`, { uid: u.captain, role: 'captain' }, { metadata: {} })).status).toBe(204);
      });
    } finally {
      L.restore();
    }
    const sh = L.shadow().filter((o: any) => o.table === 'activity_events');
    expect(sh.some((o: any) => o.user === u.partner && o.error?.kind === 'guard' && o.error?.constraint === 'crm_guard_activity_events_columns' && o.error?.column === 'points')).toBe(true);
    expect(sh.some((o: any) => o.user === u.captain && o.error?.kind === 'gate' && o.error?.constraint === 'crm_gate_update')).toBe(true);
    expect(sh.some((o: any) => o.user === u.partner && o.error?.kind === 'guard' && o.error?.constraint === 'crm_guard_activity_events_transfer')).toBe(true);
    expect(sh.some((o: any) => o.transition === true)).toBe(false);
    // shadow isteği bugünkü gibi yazar (constantine_user)
    const [c] = await sql`select target_id::text as t, points from activity_events where id = ${E.call}::uuid`;
    expect(c).toEqual({ t: L1, points: 7 });
    await resetRows();
  });

  it('0023 yokken (guard 2) activity_events enforce listesinde olsa da shadow\'a düşer: partner yazması sessizce 0 satır OLMAZ', async () => {
    await resetRows();
    psql(['-f', DOWN]);
    const L = captureLogs();
    try {
      expect(Number((await sql`select public.app_guard_version() as g`)[0]!.g)).toBe(2);
      await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'activity_events,bookings' }, async (req) => {
        const ts = new Date().toISOString();
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${E.call}`, P(), { metadata: { ...META0, completed_at: ts } })).status).toBe(204);
        // diğer guard'lı tablo (temel sürüm 2) enforce'ta kalır
        expect((await req('GET', `/rest/v1/bookings?select=id&limit=1`, { uid: u.captain, role: 'captain' })).status).toBe(200);
      });
    } finally {
      L.restore();
      psql(['-f', UP]);
    }
    expect(typeof (await sql`select metadata from activity_events where id = ${E.call}::uuid`)[0]!.metadata.completed_at).toBe('string');
    expect(L.logs.some((l) => /\[rls\] guard durumu: hazır; activity_events HAZIR DEĞİL \(app_guard_version < 3\)/.test(l))).toBe(true);
    await resetRows();
  });

  it('migration: up iki kez, down iki kez → şema 0020 sonrasıyla birebir; önkoşul yoksa up durur', async () => {
    psql(['-f', DOWN]);
    const base = dumpSchema();
    psql(['-f', UP]);
    psql(['-f', UP]);
    const up = dumpSchema();
    expect(up).not.toEqual(base);
    psql(['-f', DOWN]);
    psql(['-f', DOWN]);
    expect(dumpSchema()).toEqual(base);
    // önkoşul: guard sürümü 1 (0020 yok gibi) → up reddeder, hiçbir şey değişmez
    await sql.begin(async (tx: any) => {
      await tx.unsafe(`create or replace function public.app_guard_version() returns integer language sql immutable set search_path = public, pg_temp as $$ select 1 $$`);
    });
    try {
      expect(() => psql(['-f', UP])).toThrow(/0023: önkoşul yok/);
    } finally {
      psql(['-f', DOWN]); // guard 1 → down sürüme dokunmaz
      await sql.begin(async (tx: any) => {
        await tx.unsafe(`create or replace function public.app_guard_version() returns integer language sql immutable set search_path = public, pg_temp as $$\n  select 2\n$$`);
        await tx.unsafe('revoke all on function public.app_guard_version() from public');
      });
    }
    expect(dumpSchema()).toEqual(base);
    psql(['-f', UP]);
    expect(Number((await sql`select public.app_guard_version() as g`)[0]!.g)).toBe(3);
  }, 120_000);
});
