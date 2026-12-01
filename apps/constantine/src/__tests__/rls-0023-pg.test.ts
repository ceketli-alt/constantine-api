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
  const r = spawnSync('pg_dump', ['-s', '-d', PG_URL], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 << 20 });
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

  it('şema: policy satış koşuluyla, guard tetiği yalnız UPDATE, app_guard_version() = 3', async () => {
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
    expect((tg[0]!.tgtype & 16) !== 0 && (tg[0]!.tgtype & 4) === 0).toBe(true); // UPDATE, INSERT değil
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
      // birleştirme + tamamlama aynı anda da geçer (iki kural da sağlanıyor)
      expect(rows(await asCrm(tx, u.partner,
        `update activity_events set target_id = $2::uuid, metadata = metadata || jsonb_build_object('completed_at', $3::text) where id = $1::uuid returning id`,
        [E.call, L3, new Date().toISOString()]))).toHaveLength(1);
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
        expect((await req('PATCH', `/rest/v1/activity_events?id=eq.${randomUUID()}`, { uid: u.captain, role: 'captain' }, { metadata: {} })).status).toBe(204);
      });
    } finally {
      L.restore();
    }
    const sh = L.shadow().filter((o: any) => o.table === 'activity_events');
    expect(sh.some((o: any) => o.user === u.partner && o.error?.kind === 'guard' && o.error?.constraint === 'crm_guard_activity_events_columns' && o.error?.column === 'points')).toBe(true);
    expect(sh.some((o: any) => o.user === u.captain && o.error?.kind === 'gate' && o.error?.constraint === 'crm_gate_update')).toBe(true);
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
