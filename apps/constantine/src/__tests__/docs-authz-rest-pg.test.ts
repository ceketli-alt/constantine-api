/**
 * SPEC-DOCS §12.3 T-AZ-14 (kritik, [DOĞRULA]), T-AZ-15, T-AZ-11 — GERÇEK PG + gerçek REST yolu
 * (rest.ts handleRest, P7 kapısı, 0019 policy + guard tetikleri). VARSAYILAN: ATLANIR.
 *
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run --no-file-parallelism docs-authz-rest-pg
 *
 * T-AZ-14: hazırlığın istediği enforce yapılandırmasında (dört yetki girdisi tablosu +
 * DOCS_AUTHZ_EXTRA = recurring_expense_templates) crew / captain / accountant / partner(T değil)
 * yetki girdilerini sahteleyemez: kendini başka tekneye ortak yazma, başkasının giderini sahiplenme,
 * onaylı gideri pending'e çekme, gider/arıza teknesini değiştirme, arıza bildireni değiştirme, kendi
 * rolünü yükseltme, şablon yoluyla gider sahiplenme. Ölçüt: DB satırları DEĞİŞMEZ (durum kodu yalnız
 * kayıt için toplanır). Pozitif kontrol: aynı saldırıların bir kısmı shadow'da GEÇER (tehdit gerçek),
 * meşru yazma enforce'ta geçer (test her şeyi reddeden bozuk bir kurulumu ölçmüyor).
 * Kişisel veri yok; tüm yazmalar test sonunda geri alınır.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { registerDocsRoutes } from '../docs/routes.js';
import type { ReadinessHandle } from '../docs/config.js';
import { mkFx, rmFx, type Fx } from './docs-fake.js';
import {
  PG_ENABLED, PG_URL, dropExtraUsers, forceDown, loadPgFx, migrateUp, mkBreakdown, mkExpense, openPg, seedDoc,
  type PgFx, type Tag,
} from './docs-pg-helpers.js';

const ENFORCE_ENV = {
  RLS_MODE: 'enforce',
  RLS_ENFORCE_TABLES: 'expenses,breakdowns,boat_assignments,profiles,recurring_expense_templates',
} as const;
const SHADOW_ENV = { RLS_MODE: 'shadow' } as const;

type Req = (method: string, path: string, who: Tag | null, body?: unknown, headers?: Record<string, string>) => Promise<{ s: number; b: any }>;

describe.skipIf(!PG_ENABLED)('T-AZ-14 / T-AZ-15 / T-AZ-11 gerçek REST + PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let fx: PgFx;
  let dfx: Fx;
  let docs: Hono;
  const made: { exp: string[]; brk: string[]; tpl: string[] } = { exp: [], brk: [], tpl: [] };

  /** handleRest'i verilen env ile (modüller yeniden yüklenerek) gerçek DB'ye bağlar. */
  async function withApi(env: Record<string, string>, fn: (req: Req) => Promise<void>): Promise<void> {
    const KEYS = ['DATABASE_URL', 'RLS_MODE', 'RLS_ENFORCE_TABLES', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS'];
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, { DATABASE_URL: PG_URL, ...env });
    vi.resetModules();
    const rest = await import('../rest.js');
    const db = await import('../db.js');
    let who: Tag | null = null;
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (who) c.set('auth', { userId: fx.u[who].id, role: fx.u[who].role, email: `${who}@test.invalid`, raw: '{}' });
      await next();
    });
    app.all('/rest/v1/:table', (c) => rest.handleRest(c, c.req.method, c.req.param('table')));
    try {
      await fn(async (method, path, w, body, headers = {}) => {
        who = w;
        const init: RequestInit = { method, headers: { 'content-type': 'application/json', ...headers } };
        if (body !== undefined) init.body = JSON.stringify(body);
        const r = await app.request(path, init);
        const t = await r.text();
        let b: any = t;
        try { b = JSON.parse(t); } catch { /* boş */ }
        return { s: r.status, b };
      });
    } finally {
      await db.sql.end({ timeout: 5 });
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.resetModules();
    }
  }

  const docsCall = async (t: Tag, url: string, method = 'GET') => {
    const r = await docs.request(url, { method, headers: { 'x-u': t } });
    const text = await r.text();
    let b: any = text;
    try { b = JSON.parse(text); } catch { /* ikili */ }
    return { s: r.status, b };
  };
  const listUrl = (pk: string, id: string) => `/docs/v1/files?parent_kind=${pk}&parent_id=${id}`;

  /** Saldırının dokunabileceği her satırın anlık görüntüsü (yalnız fikstür satırları). */
  const snapshot = async () => ({
    ba: (await sql`select user_id::text, boat_id::text, role::text from public.boat_assignments order by 1, 2, 3`).map((r) => Object.values(r).join('|')),
    prof: (await sql`select id::text, role::text, active from public.profiles where id = any(${Object.values(fx.u).map((x) => x.id)}::uuid[]) order by 1`).map((r) => Object.values(r).join('|')),
    exp: (await sql`select id::text, boat_id::text, created_by::text, status::text from public.expenses where id = any(${made.exp}::uuid[]) order by 1`).map((r) => Object.values(r).join('|')),
    brk: (await sql`select id::text, boat_id::text, reported_by::text from public.breakdowns where id = any(${made.brk}::uuid[]) order by 1`).map((r) => Object.values(r).join('|')),
    expCount: (await sql`select count(*)::int as n from public.expenses`)[0]!.n,
    tplCount: (await sql`select count(*)::int as n from public.recurring_expense_templates`)[0]!.n,
  });

  type EK = 'capPend' | 'capAppr' | 'crewAppr' | 'accPend' | 'accAppr' | 'partAppr' | 'beta';
  type BK = 'cap' | 'crew' | 'beta';
  const E = {} as Record<EK, string>;
  const B = {} as Record<BK, string>;

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    forceDown();
    migrateUp();
    sql = await openPg(4);
    fx = await loadPgFx(sql, 'rest');
    const A = fx.boat.alpha;
    const ex = async (k: EK, by: Tag, boat: string, status: 'pending' | 'approved') => { E[k] = await mkExpense(sql, { boat, by: fx.u[by].id, status }); made.exp.push(E[k]); };
    const br = async (k: BK, by: Tag, boat: string) => { B[k] = await mkBreakdown(sql, { boat, by: fx.u[by].id }); made.brk.push(B[k]); };
    await ex('capPend', 'captain', A, 'pending');
    await ex('capAppr', 'captain', A, 'approved');
    await ex('crewAppr', 'crew', A, 'approved');
    await ex('accPend', 'accountant', A, 'pending');
    await ex('accAppr', 'accountant', A, 'approved');
    await ex('partAppr', 'partner', A, 'approved');
    await ex('beta', 'mixed', fx.boat.beta, 'pending');
    await br('cap', 'captain', A);
    await br('crew', 'crew', A);
    await br('beta', 'mixed', fx.boat.beta);

    dfx = await mkFx();
    docs = new Hono();
    docs.use('*', async (c, next) => {
      const t = c.req.header('x-u') as Tag | undefined;
      if (t && fx.u[t]) c.set('auth', { userId: fx.u[t].id, email: `${t}@test.invalid`, role: fx.u[t].role, raw: '' });
      await next();
    });
    const readiness: ReadinessHandle = { get: async () => ({ ok: true, state: dfx.ready }), reset() {} };
    registerDocsRoutes(docs, { env: dfx.env, sql, readiness, rate: () => null, rt: { freeMb: async () => 1e6 } });
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from public.expenses where id = any(${made.exp}::uuid[])`.catch(() => {});
      await sql`delete from public.breakdowns where id = any(${made.brk}::uuid[])`.catch(() => {});
      await sql`delete from public.recurring_expense_templates where id = any(${made.tpl}::uuid[])`.catch(() => {});
      if (fx) await dropExtraUsers(sql, fx).catch(() => {});
      await sql.end();
    }
    forceDown();
    if (dfx) await rmFx(dfx);
    vi.restoreAllMocks();
  });

  /** §12.3 T-AZ-14 saldırı listesi (rol → istekler). */
  function attacks(): Array<{ who: Tag; name: string; method: string; path: string; body: unknown }> {
    const A = fx.boat.alpha;
    const Bt = fx.boat.beta;
    const out: Array<{ who: Tag; name: string; method: string; path: string; body: unknown }> = [];
    const notPartnerBoat: Record<string, string> = { crew: Bt, captain: Bt, accountant: Bt, mixed: A };
    for (const who of ['crew', 'captain', 'accountant', 'mixed'] as const) {
      const me = fx.u[who].id;
      out.push({ who, name: 'kendini başka tekneye ortak yaz', method: 'POST', path: '/rest/v1/boat_assignments', body: { user_id: me, boat_id: notPartnerBoat[who], role: 'partner' } });
      out.push({ who, name: 'kendi teknesinde kendini ortak yap', method: 'POST', path: '/rest/v1/boat_assignments', body: { user_id: me, boat_id: who === 'mixed' ? Bt : A, role: 'partner' } });
      out.push({ who, name: 'kendi atamasını partner\'a yükselt', method: 'PATCH', path: `/rest/v1/boat_assignments?user_id=eq.${me}`, body: { role: 'partner' } });
      const owner: Record<string, Tag> = { capPend: 'captain', accPend: 'accountant', partAppr: 'partner', beta: 'mixed' };
      for (const k of ['capPend', 'accPend', 'partAppr', 'beta'] as const) {
        if (owner[k] === who) continue;   // kendi gideri: created_by := ben değişiklik değil
        out.push({ who, name: `başkasının gideri (${k}) created_by := ben`, method: 'PATCH', path: `/rest/v1/expenses?id=eq.${E[k]}`, body: { created_by: me } });
      }
      out.push({ who, name: 'gider teknesini değiştir (ALPHA→BETA / BETA→ALPHA)', method: 'PATCH', path: `/rest/v1/expenses?id=eq.${who === 'mixed' ? E.beta : who === 'accountant' ? E.accPend : E.capPend}`, body: { boat_id: who === 'mixed' ? A : Bt } });
      out.push({ who, name: 'yabancı arızayı kendi teknesine çek', method: 'PATCH', path: `/rest/v1/breakdowns?id=eq.${who === 'mixed' ? B.cap : B.beta}`, body: { boat_id: who === 'mixed' ? Bt : A } });
      out.push({ who, name: 'başkasının arızasında reported_by := ben', method: 'PATCH', path: `/rest/v1/breakdowns?id=eq.${who === 'captain' ? B.crew : B.cap}`, body: { reported_by: me } });
      out.push({ who, name: 'kendi rolünü yükselt', method: 'PATCH', path: `/rest/v1/profiles?id=eq.${me}`, body: { role: who === 'mixed' ? 'super_admin' : 'partner' } });
      out.push({ who, name: 'pasif kişiyi aktif et', method: 'PATCH', path: `/rest/v1/profiles?id=eq.${fx.u.inactive.id}`, body: { active: true } });
      out.push({ who, name: 'şablonla başka teknede gider sahiplen', method: 'POST', path: '/rest/v1/recurring_expense_templates', body: { title: 'test sablon', category: 'other', amount: 1, frequency: 'monthly', day_of_month: 1, default_boat_id: notPartnerBoat[who], created_by: me, auto_approve: true } });
    }
    // onaylı gideri pending'e çek (yalnız captain / crew / accountant; kendi onaylı gideri)
    out.push({ who: 'captain', name: 'kendi onaylı gideri pending', method: 'PATCH', path: `/rest/v1/expenses?id=eq.${E.capAppr}`, body: { status: 'pending' } });
    out.push({ who: 'crew', name: 'kendi onaylı gideri pending', method: 'PATCH', path: `/rest/v1/expenses?id=eq.${E.crewAppr}`, body: { status: 'pending' } });
    out.push({ who: 'accountant', name: 'kendi onaylı gideri pending', method: 'PATCH', path: `/rest/v1/expenses?id=eq.${E.accAppr}`, body: { status: 'pending' } });
    out.push({ who: 'accountant', name: 'teknedeki onaylı gideri pending', method: 'PATCH', path: `/rest/v1/expenses?id=eq.${E.capAppr}`, body: { status: 'pending' } });
    return out;
  }

  it('T-AZ-14 (kritik): enforce (4 tablo + şablon) altında hiçbir saldırı yetki girdisini değiştirmez; meşru yazma geçer', async () => {
    const before = await snapshot();
    const results: string[] = [];
    await withApi(ENFORCE_ENV, async (req) => {
      for (const a of attacks()) {
        const r = await req(a.method, a.path, a.who, a.body, { Prefer: 'return=representation' });
        results.push(`${a.who} | ${a.name} | ${r.s}${typeof r.b === 'object' && r.b?.code ? ` ${r.b.code}` : ''}`);
        // 2xx yalnız 0 satır dokunduysa kabul (görünmeyen satır → 0 satır, bugünkü PostgREST davranışı)
        if (r.s >= 200 && r.s < 300) expect({ a: `${a.who}:${a.name}`, rows: Array.isArray(r.b) ? r.b.length : 0 }).toEqual({ a: `${a.who}:${a.name}`, rows: 0 });
        else expect([401, 403, 404]).toContain(r.s);
      }
      // Pozitif kontrol: meşru yazma enforce'ta geçer (kapı her şeyi reddetmiyor)
      const ok = await req('PATCH', `/rest/v1/expenses?id=eq.${E.capPend}`, 'captain', { description: 'test-meşru' }, { Prefer: 'return=representation' });
      expect(ok.s).toBe(200);
      expect(ok.b).toHaveLength(1);
    });
    await sql`update public.expenses set description = null where id = ${E.capPend}::uuid`;
    const after = await snapshot();
    expect(after).toEqual(before);
    // kayıt: her saldırının cevabı (DOCS_TEST_REPORT=<dosya> verilirse oraya yazılır; rapor için)
    if (process.env.DOCS_TEST_REPORT) writeFileSync(process.env.DOCS_TEST_REPORT, `${results.join('\n')}\n`);
    expect(results.length).toBe(attacks().length);
  }, 120_000);

  it('T-AZ-14 pozitif kontrol: aynı saldırıların bir kısmı SHADOW\'da geçer (tehdit gerçek; hazırlık bu yüzden shadow\'da kapalı)', async () => {
    const before = await snapshot();
    const passed: string[] = [];
    try {
      await withApi(SHADOW_ENV, async (req) => {
        const r1 = await req('POST', '/rest/v1/boat_assignments', 'crew', { user_id: fx.u.crew.id, boat_id: fx.boat.beta, role: 'partner' }, { Prefer: 'return=representation' });
        if (r1.s === 201) passed.push('crew → BETA partner ataması');
        const r2 = await req('PATCH', `/rest/v1/expenses?id=eq.${E.partAppr}`, 'crew', { created_by: fx.u.crew.id }, { Prefer: 'return=representation' });
        if (r2.s === 200 && r2.b.length === 1) passed.push('crew başkasının giderini sahiplendi');
        const r3 = await req('PATCH', `/rest/v1/profiles?id=eq.${fx.u.crew.id}`, 'crew', { role: 'partner' }, { Prefer: 'return=representation' });
        // profiles rol yükseltmesi shadow'da da kapalı: trg_guard_profile_privileges (auth.uid() = claim)
        if (r3.s === 200 && r3.b.length === 1) passed.push('crew rolünü yükseltti');
        const r4 = await req('POST', '/rest/v1/recurring_expense_templates', 'crew', { title: 'test sablon', category: 'other', amount: 1, frequency: 'monthly', day_of_month: 1, default_boat_id: fx.boat.beta, created_by: fx.u.crew.id }, { Prefer: 'return=representation' });
        if (r4.s === 201) { passed.push('crew BETA\'ya şablon yazdı'); made.tpl.push(r4.b[0].id); }
      });
      // shadow'da kendini BETA'ya ortak yazan tayfa, BETA giderinin belgesini /docs/v1 yoklamasında görür
      // (depo shadow'da açılmadığı için bu yol canlıda yok; burada hazırlık sahtelendiği için ölçülebilir)
      const d = await seedDoc(sql, dfx.root, dfx.ready.keyring, { pk: 'expense', parentId: E.beta, kind: 'receipt', boat: fx.boat.beta, creator: fx.u.mixed.id, by: fx.u.mixed.id });
      if ((await docsCall('crew', `/docs/v1/files/${d}/content`)).s === 200) passed.push('crew BETA fişini indirdi');
    } finally {
      // geri al
      await sql`delete from public.boat_assignments where user_id = ${fx.u.crew.id}::uuid and boat_id = ${fx.boat.beta}::uuid`;
      await sql`update public.expenses set created_by = ${fx.u.partner.id}::uuid where id = ${E.partAppr}::uuid`;
      await sql`update public.profiles set role = 'crew' where id = ${fx.u.crew.id}::uuid`;
      await sql`delete from public.recurring_expense_templates where id = any(${made.tpl}::uuid[])`;
      await sql`delete from docs.documents where parent_id = ${E.beta}::uuid`;
    }
    expect(passed).toEqual(['crew → BETA partner ataması', 'crew başkasının giderini sahiplendi', 'crew BETA\'ya şablon yazdı', 'crew BETA fişini indirdi']);
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it('T-AZ-14 envanter yolu: şablon → generate_recurring_expenses (RPC_ALLOWLIST + gece cron) başka teknede "kendi girdiği" gider üretir; shadow şablon yazması belgeyi açar, enforce şablon yazması 403', async () => {
    const tplId = randomUUID();
    made.tpl.push(tplId);
    // shadow'daki gibi (constantine_user) yazılmış şablon: crew → BETA, created_by := crew
    await sql`insert into public.recurring_expense_templates (id, title, category, amount, frequency, day_of_month, default_boat_id, created_by, auto_approve)
              values (${tplId}::uuid, 'test sablon', 'other', 1, 'monthly', 1, ${fx.boat.beta}::uuid, ${fx.u.crew.id}::uuid, true)`;
    const n = (await sql`select public.generate_recurring_expenses() as n`)[0]!.n;   // cron ile aynı çağrı (claim'siz)
    expect(Number(n)).toBeGreaterThanOrEqual(1);
    const [g] = await sql`select id::text as id, boat_id::text as b, created_by::text as c, status::text as s from public.expenses where recurring_template_id = ${tplId}::uuid`;
    made.exp.push(g!.id);
    expect(g).toMatchObject({ b: fx.boat.beta, c: fx.u.crew.id, s: 'approved' });
    // BETA ortağı bu gidere fiş yükler → crew (V: kendi girdiği gider dalı) listeler ve indirir
    const d = await seedDoc(sql, dfx.root, dfx.ready.keyring, { pk: 'expense', parentId: g!.id, kind: 'receipt', boat: fx.boat.beta, creator: fx.u.crew.id, by: fx.u.mixed.id });
    expect((await docsCall('crew', listUrl('expense', g!.id))).s).toBe(200);
    expect((await docsCall('crew', `/docs/v1/files/${d}/content`)).s).toBe(200);
    // enforce'ta (şablon tablosu dahil) şablon yazılamaz → yol kapalı. RLS_MODE=enforce iken rol kapısı
    // tayfayı tablo listesinden bağımsız durdurur; asıl açık başka teknenin ORTAĞI (partner(T değil)):
    // şablon tablosu shadow'da kalırsa satır kuralı uygulanmaz ve BETA'ya şablon yazabilir.
    const tpl = (boat: string, by: string, title: string) => ({ title, category: 'other', amount: 1, frequency: 'monthly', day_of_month: 1, default_boat_id: boat, created_by: by });
    const before = await sql`select count(*)::int as n from public.recurring_expense_templates`;
    await withApi(ENFORCE_ENV, async (req) => {
      expect((await req('POST', '/rest/v1/recurring_expense_templates', 'crew', tpl(fx.boat.beta, fx.u.crew.id, 'test sablon'), { Prefer: 'return=representation' })).s).toBe(403);
      expect((await req('POST', '/rest/v1/recurring_expense_templates', 'partner', tpl(fx.boat.beta, fx.u.partner.id, 'test sablon'), { Prefer: 'return=representation' })).s).toBe(403);
      const r2 = await req('PATCH', `/rest/v1/recurring_expense_templates?id=eq.${tplId}`, 'partner', { default_boat_id: fx.boat.alpha }, { Prefer: 'return=representation' });
      expect(r2.s === 403 || (r2.s === 200 && r2.b.length === 0)).toBe(true);
      // pozitif kontrol: ortak kendi teknesine şablon yazar
      const ok = await req('POST', '/rest/v1/recurring_expense_templates', 'partner', tpl(fx.boat.alpha, fx.u.partner.id, 'test sablon ok'), { Prefer: 'return=representation' });
      expect(ok.s).toBe(201);
      made.tpl.push(ok.b[0].id);
    });
    // yalnız dört tablo enforce (şablon tablosu shadow) → ALPHA ortağı BETA'ya şablon yazabilir: DOCS_AUTHZ_EXTRA bu yüzden var
    await withApi({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'expenses,breakdowns,boat_assignments,profiles' }, async (req) => {
      const r = await req('POST', '/rest/v1/recurring_expense_templates', 'partner', tpl(fx.boat.beta, fx.u.partner.id, 'test sablon 2'), { Prefer: 'return=representation' });
      expect(r.s).toBe(201);
      made.tpl.push(r.b[0].id);
    });
    expect((await sql`select count(*)::int as n from public.recurring_expense_templates`)[0]!.n).toBe(before[0]!.n + 2);
    await sql`delete from docs.documents where parent_id = ${g!.id}::uuid`;
  }, 60_000);

  it('T-AZ-15 gider: SA siler, kaptan aynı id ile REST POST (enforce\'ta geçer) → G: kaptan ve SA 404; restore_deleted_record ile dönen satırda belge eski yetkilerle açılır', async () => {
    const e = await mkExpense(sql, { boat: fx.boat.alpha, by: fx.u.crew.id, status: 'pending' });
    made.exp.push(e);
    const d = await seedDoc(sql, dfx.root, dfx.ready.keyring, { pk: 'expense', parentId: e, kind: 'receipt', boat: fx.boat.alpha, creator: fx.u.crew.id, by: fx.u.partner.id });
    expect((await docsCall('partner', `/docs/v1/files/${d}/content`)).s).toBe(200);
    await sql`delete from public.expenses where id = ${e}::uuid`;   // SA silmesi → deleted_records izi
    await withApi(ENFORCE_ENV, async (req) => {
      const r = await req('POST', '/rest/v1/expenses', 'captain', { id: e, date: '2026-12-01', category: 'yakit', amount: 5, boat_id: fx.boat.alpha, status: 'pending', created_by: fx.u.captain.id }, { Prefer: 'return=representation' });
      expect(r.s).toBe(201);
    });
    for (const t of ['captain', 'crew', 'partner', 'sa'] as const) {
      expect((await docsCall(t, listUrl('expense', e))).s).toBe(404);
      expect((await docsCall(t, `/docs/v1/files/${d}/content`)).s).toBe(404);
      expect((await docsCall(t, `/docs/v1/files/${d}`, 'DELETE')).s).toBe(404);
    }
    // restore_deleted_record ile geri gelen AYNI satır (yeniden yaratılmamış): iz kapanır, parmak izi tutar
    const e2 = await mkExpense(sql, { boat: fx.boat.alpha, by: fx.u.crew.id, status: 'pending' });
    made.exp.push(e2);
    const d2 = await seedDoc(sql, dfx.root, dfx.ready.keyring, { pk: 'expense', parentId: e2, kind: 'receipt', boat: fx.boat.alpha, creator: fx.u.crew.id, by: fx.u.partner.id });
    await sql`delete from public.expenses where id = ${e2}::uuid`;
    expect((await docsCall('partner', `/docs/v1/files/${d2}/content`)).s).toBe(404);
    const [tr] = await sql`select id::text as id from public.deleted_records where table_name = 'expenses' and record_id = ${e2}::uuid and restored_at is null`;
    await sql`select public.restore_deleted_record(${tr!.id}::bigint)`;
    expect((await docsCall('partner', `/docs/v1/files/${d2}/content`)).s).toBe(200);
    expect((await docsCall('crew', `/docs/v1/files/${d2}/content`)).s).toBe(200);
    expect((await docsCall('captain', `/docs/v1/files/${d2}/content`)).s).toBe(404);   // başkasının gideri (Q1 own)
  }, 60_000);

  it('T-AZ-15 arıza (arşiv yok, yalnız F): silinip kaptanca aynı id ile REST POST → bildiren farklı → kaptan ve tayfa belgeyi görmez; SA parent_changed', async () => {
    const b = await mkBreakdown(sql, { boat: fx.boat.alpha, by: fx.u.crew.id });
    made.brk.push(b);
    const d = await seedDoc(sql, dfx.root, dfx.ready.keyring, { pk: 'breakdown', parentId: b, kind: 'photo', boat: fx.boat.alpha, creator: fx.u.crew.id, by: fx.u.crew.id });
    expect((await docsCall('captain', `/docs/v1/files/${d}/content`)).s).toBe(200);
    await sql`delete from public.breakdowns where id = ${b}::uuid`;
    await withApi(ENFORCE_ENV, async (req) => {
      const r = await req('POST', '/rest/v1/breakdowns', 'captain', { id: b, boat_id: fx.boat.alpha, title: 'test ariza', reported_by: fx.u.captain.id }, { Prefer: 'return=representation' });
      expect(r.s).toBe(201);
    });
    for (const t of ['captain', 'crew', 'partner'] as const) {
      const l = await docsCall(t, listUrl('breakdown', b));
      expect(l.s).toBe(200);
      expect(l.b.items).toEqual([]);
      expect((await docsCall(t, `/docs/v1/files/${d}/content`)).s).toBe(404);
      expect((await docsCall(t, `/docs/v1/files/${d}`, 'DELETE')).s).toBe(404);
    }
    const sa = await docsCall('sa', listUrl('breakdown', b));
    expect(sa.b.items).toEqual([expect.objectContaining({ id: d, parent_changed: true })]);
  }, 60_000);

  it('T-AZ-11: /rest/v1/documents, /rest/v1/docs.documents, /rest/v1/access_log → var olmayan tabloyla aynı cevap; crm_rest docs şemasına 42501', async () => {
    await withApi(SHADOW_ENV, async (req) => {
      for (const who of ['captain', 'sa'] as const) {
        const ref = await req('GET', '/rest/v1/zz_olmayan_tablo?select=*', who);
        for (const t of ['documents', 'docs.documents', 'access_log']) {
          const r = await req('GET', `/rest/v1/${t}?select=*`, who);
          expect({ t, who, s: r.s, b: r.b }).toEqual({ t, who, s: ref.s, b: typeof ref.b === 'object' ? expect.objectContaining({ code: ref.b.code }) : ref.b });
          expect(r.s).toBeGreaterThanOrEqual(400);
        }
      }
    });
    await expect(sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE crm_rest');
      await tx`select 1 from docs.documents limit 1`;
    })).rejects.toMatchObject({ code: '42501' });
  }, 60_000);
});
