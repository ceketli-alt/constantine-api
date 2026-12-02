/**
 * SPEC-DOCS §12.3 yetki — GERÇEK PG (0019 policy'leri + 0021). VARSAYILAN: ATLANIR.
 *
 *   src/__tests__/rls-testdb-setup.sh
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run --no-file-parallelism docs-authz-pg
 *   src/__tests__/rls-testdb-setup.sh stop
 *
 * Kapsam:
 *   T-AZ-01 tam matris: {SA, partner(T), partner(T değil)=mixed, accountant(T), captain, crew, pasif,
 *     member (bilinmeyen rol), atamasız kaptan, profilsiz} × {liste, indir, yükle, sil (kendi / başkasının
 *     belgesi)} × {gider pending/approved kendi/başkası, maaş, BETA gideri; arıza kendi/başkası/BETA}.
 *     Beklenen değer §6.4 tablolarının kodlanmış hali (`expect*`); her hücrede MAT-3 (liste can_delete =
 *     DELETE 204), can_upload = POST'un yetki adımını geçmesi, delete_hides ve delete_reason (MAT-1).
 *   T-AZ-02 maaş, T-AZ-03 pasifleştirme, T-AZ-04 a/b (MAT-4), T-AZ-05 404 bayt-eşit,
 *   T-AZ-07 (kritik) FOR KEY SHARE + RLS SQL düzeyinde, T-AZ-08 SA crm_rest'e geçer,
 *   T-AZ-09 Tx-1 geçer / Tx-2 reddeder, T-AZ-12 lock_timeout → 503 busy, T-AZ-13 hazırlık gerçek DB ile,
 *   T-AZ-16 SA tekne düzeltmesi + yeniden bağla.
 * T-AZ-14 / T-AZ-15 (REST enforce saldırıları) ve T-AZ-11: docs-authz-rest-pg.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerDocsRoutes } from '../docs/routes.js';
import { createReadiness, defaultDbProbe, type ReadinessHandle } from '../docs/config.js';
import { writeCanaryFile } from '../docs/blobstore.js';
import { sanitize } from '../docs/sanitize.js';
import type { DocsRuntime } from '../docs/routes-shared.js';
import { simplePdf } from './fixtures/docs/build.js';
import { form, mkFx, objectCount, rmFx, type Fx } from './docs-fake.js';
import {
  PG_ENABLED, dropExtraUsers, forceDown, loadPgFx, migrateUp, mkBreakdown, mkExpense, openPg, seedDoc,
  TAGS, type PgFx, type Tag,
} from './docs-pg-helpers.js';

type PK = 'expense' | 'breakdown';
interface Parent { name: string; pk: PK; id: string; boat: string; creator: Tag; status?: 'pending' | 'approved'; salary?: boolean }

// ─────────────────────────────────────────────────────────────────────────────
// §6.4 tablolarının kodlanmış hali (beklenen değer; 0019'dan bağımsız yazıldı)
// ─────────────────────────────────────────────────────────────────────────────
/** Atamalar (rls-testdb-setup.sh): tekne → rol. 'mixed' profil rolü captain, BETA'da partner. */
const ASSIGN: Record<Tag, Partial<Record<'alpha' | 'beta' | 'constantine', string>>> = {
  sa: {}, partner: { constantine: 'partner', alpha: 'partner' }, accountant: { alpha: 'accountant' },
  captain: { alpha: 'captain' }, crew: { alpha: 'crew' }, mixed: { beta: 'partner' },
  inactive: { alpha: 'crew' }, member: { alpha: 'crew' }, noassign: {}, noprofile: {},
};
/** app_role() null olanlar: pasif, bilinmeyen rol (member), profilsiz. */
const NO_ROLE: ReadonlySet<Tag> = new Set(['inactive', 'member', 'noprofile']);

function model(fx: PgFx) {
  const boatKey = (id: string) => (id === fx.boat.alpha ? 'alpha' : id === fx.boat.beta ? 'beta' : 'constantine') as 'alpha' | 'beta' | 'constantine';
  const roleOn = (t: Tag, boat: string) => ASSIGN[t][boatKey(boat)];
  const V = (t: Tag, p: Parent): boolean => {
    if (NO_ROLE.has(t)) return false;
    if (t === 'sa') return true;
    const r = roleOn(t, p.boat);
    if (p.pk === 'expense') return r === 'partner' || r === 'accountant' || p.creator === t;   // Q1=own: kendi girdiği (maaş dahil)
    return r !== undefined;                                                                    // arıza: atandığı tekne
  };
  const W = (t: Tag, p: Parent): boolean => {
    if (NO_ROLE.has(t)) return false;
    if (t === 'sa') return true;
    const r = roleOn(t, p.boat);
    if (r === 'partner') return true;
    if (p.pk === 'expense') {
      if (r === 'accountant') return p.status === 'pending';
      if (r === 'captain' || r === 'crew') return p.status === 'pending' && p.creator === t;
      return false;
    }
    return (r === 'captain' || r === 'crew') && p.creator === t;
  };
  const C = (t: Tag, p: Parent) => p.pk === 'breakdown' && !NO_ROLE.has(t) && p.creator === t;
  const P = (t: Tag, p: Parent) => !NO_ROLE.has(t) && (t === 'sa' || roleOn(t, p.boat) === 'partner');
  return {
    list: V,
    upload: (t: Tag, p: Parent) => V(t, p) && (W(t, p) || C(t, p)),
    del: (t: Tag, p: Parent, ownDoc: boolean) => V(t, p) && (W(t, p) || C(t, p)) && (ownDoc || P(t, p)),
  };
}

describe.skipIf(!PG_ENABLED)('§12.3 yetki matrisi gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let fx: PgFx;
  let dfx: Fx;
  let app: Hono;
  const parents: Parent[] = [];
  const hooks: { freeMb?: () => Promise<void> } = {};

  const call = async (t: Tag, url: string, method = 'GET', body?: FormData) => {
    const r = await app.request(url, { method, headers: { 'x-u': t }, body });
    const text = await r.text();
    let b: any = text;
    try { b = JSON.parse(text); } catch { /* ikili */ }
    return { s: r.status, b, text };
  };
  const listUrl = (p: { pk: string; id: string }) => `/docs/v1/files?parent_kind=${p.pk}&parent_id=${p.id}`;
  const up = (t: Tag, p: { pk: string; id: string }) =>
    call(t, `${listUrl(p)}&kind=${p.pk === 'expense' ? 'receipt' : 'photo'}`, 'POST', form(simplePdf(), 'fis.pdf'));
  const seed = (p: Parent, by: string) => seedDoc(sql, dfx.root, dfx.ready.keyring, {
    pk: p.pk, parentId: p.id, kind: p.pk === 'expense' ? 'receipt' : 'photo', boat: p.boat, creator: fx.u[p.creator].id, by,
  });
  const wipeDocs = (pid: string) => sql`delete from docs.documents where parent_id = ${pid}::uuid`;

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    forceDown();
    migrateUp();
    sql = await openPg(6);
    fx = await loadPgFx(sql, 'authz');
    const A = fx.boat.alpha;
    const B = fx.boat.beta;
    const add = async (name: string, pk: PK, creator: Tag, boat: string, status?: 'pending' | 'approved', salary?: boolean) => {
      const id = pk === 'expense'
        ? await mkExpense(sql, { boat, by: fx.u[creator].id, status: status!, category: salary ? 'maas' : 'yakit' })
        : await mkBreakdown(sql, { boat, by: fx.u[creator].id });
      parents.push({ name, pk, id, boat, creator, status, salary });
    };
    await add('gider kaptan pending', 'expense', 'captain', A, 'pending');
    await add('gider kaptan approved', 'expense', 'captain', A, 'approved');
    await add('gider kaptan maaş pending', 'expense', 'captain', A, 'pending', true);
    await add('gider tayfa pending', 'expense', 'crew', A, 'pending');
    await add('gider tayfa approved', 'expense', 'crew', A, 'approved');
    await add('gider muhasebe pending', 'expense', 'accountant', A, 'pending');
    await add('gider muhasebe approved', 'expense', 'accountant', A, 'approved');
    await add('gider ortak maaş approved', 'expense', 'partner', A, 'approved', true);
    await add('gider BETA (mixed) pending', 'expense', 'mixed', B, 'pending');
    await add('arıza kaptan', 'breakdown', 'captain', A);
    await add('arıza tayfa', 'breakdown', 'crew', A);
    await add('arıza muhasebe', 'breakdown', 'accountant', A);
    await add('arıza BETA (mixed)', 'breakdown', 'mixed', B);

    dfx = await mkFx({ DOCS_MAX_BYTES: String(1024 * 1024) });
    app = new Hono();
    app.use('*', async (c, next) => {
      const t = c.req.header('x-u') as Tag | undefined;
      if (t && fx.u[t]) c.set('auth', { userId: fx.u[t].id, email: `${t}@test.invalid`, role: fx.u[t].role, raw: '' });
      await next();
    });
    const readiness: ReadinessHandle = { get: async () => ({ ok: true, state: dfx.ready }), reset() {} };
    const rt: Partial<DocsRuntime> = {
      sanitize,
      freeMb: async () => { await hooks.freeMb?.(); return 1e6; },
      readLastMaint: async () => null,
    };
    registerDocsRoutes(app, { env: dfx.env, sql, readiness, rate: () => null, rt });
  });

  afterAll(async () => {
    if (sql) {
      const ids = parents.map((p) => p.id);
      await sql`delete from public.expenses where id = any(${ids}::uuid[])`.catch(() => {});
      await sql`delete from public.breakdowns where id = any(${ids}::uuid[])`.catch(() => {});
      if (fx) await dropExtraUsers(sql, fx).catch(() => {});
      await sql.end();
    }
    forceDown();
    if (dfx) await rmFx(dfx);
    vi.restoreAllMocks();
  });

  it('T-AZ-01 / T-AZ-02 / MAT-1 / MAT-3: 10 kişi × 13 üst kayıt × {liste, indir, yükle, sil kendi/başkası} §6.4 ile birebir', async () => {
    const m = model(fx);
    const mismatches: string[] = [];
    const cells = { list: 0, upload: 0, del: 0 };
    const chk = (cond: boolean, msg: string) => { if (!cond) mismatches.push(msg); };
    for (const p of parents) {
      for (const t of TAGS) {
        const cell = `${t} × ${p.name}`;
        const own = await seed(p, fx.u[t].id);
        const other = await seed(p, fx.u.sa.id);
        const expList = m.list(t, p);
        const l = await call(t, listUrl(p));
        chk(l.s === (expList ? 200 : 404), `${cell}: liste ${l.s}`);
        cells.list++;
        if (l.s === 200) {
          const byId = new Map<string, any>(l.b.items.map((i: any) => [i.id, i]));
          chk(byId.has(own) && byId.has(other), `${cell}: liste iki belgeyi içermeli`);
          chk(l.b.can_upload === m.upload(t, p), `${cell}: can_upload ${l.b.can_upload}`);
          chk(l.b.delete_hides === (p.pk === 'expense' && t !== 'sa'), `${cell}: delete_hides ${l.b.delete_hides}`);
          chk(byId.get(own)?.can_delete === m.del(t, p, true), `${cell}: can_delete(kendi) ${byId.get(own)?.can_delete}`);
          chk(byId.get(other)?.can_delete === m.del(t, p, t === 'sa'), `${cell}: can_delete(başkası) ${byId.get(other)?.can_delete}`);
          chk(l.b.items.every((i: any) => !('parent_changed' in i)), `${cell}: parent_changed olmamalı`);
        }
        // indir (başkasının belgesi): görünürse 200, değilse 404 (403 yok)
        const dl = await call(t, `/docs/v1/files/${other}/content`);
        chk(dl.s === (expList ? 200 : 404), `${cell}: indir ${dl.s}`);
        // yükle
        const u = await up(t, p);
        const expUp = expList ? (m.upload(t, p) ? 201 : 403) : 404;
        chk(u.s === expUp, `${cell}: yükle ${u.s} (beklenen ${expUp})`);
        cells.upload++;
        // sil: başkasının, sonra kendi belgesi; MAT-3: listedeki can_delete = DELETE 204
        for (const [docId, ownDoc] of [[other, t === 'sa'], [own, true]] as const) {
          const d = await call(t, `/docs/v1/files/${docId}`, 'DELETE');
          const exp = !expList ? 404 : m.del(t, p, ownDoc) ? 204 : 403;
          chk(d.s === exp, `${cell}: sil(${ownDoc ? 'kendi' : 'başkası'}) ${d.s} (beklenen ${exp})`);
          if (d.s === 204) {
            const [r] = await sql`select delete_reason as r, deleted_by::text as b from docs.documents where id = ${docId}::uuid`;
            chk(r!.r === (t === 'sa' ? 'admin' : 'user') && r!.b === fx.u[t].id, `${cell}: delete_reason ${r!.r}`);
          }
          cells.del++;
        }
        await wipeDocs(p.id);
      }
    }
    expect(mismatches).toEqual([]);
    expect(cells).toEqual({ list: 130, upload: 130, del: 260 });
    // Matris anlamlı: her sonuç türü gerçekten görüldü
    const flat = parents.flatMap((p) => TAGS.map((t) => [m.list(t, p), m.upload(t, p), m.del(t, p, true), m.del(t, p, false)]));
    expect(flat.some((x) => x[0] && !x[1])).toBe(true);       // görür ama yükleyemez (T-AZ-07 tipi)
    expect(flat.some((x) => x[1] && x[2] && !x[3])).toBe(true); // yalnız kendi belgesini siler
  }, 180_000);

  it('T-AZ-02 maaş: muhasebe(T) ve ortak görür; başkasının maaş giderini kaptan/tayfa göremez (404); kaptan kendi maaş giderini görür', async () => {
    const sal = parents.find((p) => p.salary && p.creator === 'captain')!;
    const sal2 = parents.find((p) => p.salary && p.creator === 'partner')!;
    expect((await call('accountant', listUrl(sal))).s).toBe(200);
    expect((await call('partner', listUrl(sal))).s).toBe(200);
    expect((await call('captain', listUrl(sal))).s).toBe(200);
    expect((await call('crew', listUrl(sal))).s).toBe(404);
    expect((await call('captain', listUrl(sal2))).s).toBe(404);
    expect((await call('accountant', listUrl(sal2))).s).toBe(200);
  });

  it('T-AZ-07 (kritik) SQL düzeyinde: crm_rest + FOR KEY SHARE, UPDATE USING\'i geçmeyen satırda HATA DEĞİL 0 satır; SELECT 1 satır', async () => {
    const appr = parents.find((p) => p.name === 'gider muhasebe approved')!;
    const brkCrew = parents.find((p) => p.name === 'arıza tayfa')!;
    const pend = parents.find((p) => p.name === 'gider muhasebe pending')!;
    const probe = async (t: Tag, table: string, id: string) => sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claim.sub', ${fx.u[t].id}, true)`;
      await tx.unsafe('SET LOCAL ROLE crm_rest');
      const v = await tx.unsafe(`select 1 from public.${table} where id = $1::uuid`, [id]);
      const w = await tx.unsafe(`select 1 from public.${table} where id = $1::uuid for key share`, [id]);
      return { v: v.length, w: w.length };
    });
    expect(await probe('accountant', 'expenses', appr.id)).toEqual({ v: 1, w: 0 });   // V=1, W=0
    expect(await probe('accountant', 'expenses', pend.id)).toEqual({ v: 1, w: 1 });
    expect(await probe('captain', 'breakdowns', brkCrew.id)).toEqual({ v: 1, w: 0 });  // başkasının arızası
    expect(await probe('crew', 'breakdowns', brkCrew.id)).toEqual({ v: 1, w: 1 });
    expect(await probe('partner', 'expenses', appr.id)).toEqual({ v: 1, w: 1 });
    expect(await probe('crew', 'expenses', appr.id)).toEqual({ v: 0, w: 0 });
    expect(await probe('sa', 'expenses', appr.id)).toEqual({ v: 1, w: 1 });           // T-AZ-08: SA da crm_rest altında
    // aynı durum uçta: liste 200 + can_upload=false, yükleme 403 (hata→403 eşlemesi gerekmedi)
    expect((await call('accountant', listUrl(appr))).b.can_upload).toBe(false);
    expect((await up('accountant', appr)).s).toBe(403);
  });

  it('T-AZ-03 pasifleştirme bir sonraki istekte etkili (önbellek yok)', async () => {
    const p = parents.find((x) => x.name === 'gider kaptan pending')!;
    expect((await call('captain', listUrl(p))).s).toBe(200);
    await sql`update public.profiles set active = false where id = ${fx.u.captain.id}::uuid`;
    try {
      expect((await call('captain', listUrl(p))).s).toBe(404);
      expect((await up('captain', p)).s).toBe(404);
    } finally {
      await sql`update public.profiles set active = true where id = ${fx.u.captain.id}::uuid`;
    }
    expect((await call('captain', listUrl(p))).s).toBe(200);
  });

  it('T-AZ-04a: arıza ve başkasının gideri — tekne ataması silinince sonraki istek 404', async () => {
    const brk = parents.find((x) => x.name === 'arıza kaptan')!;
    const exp = parents.find((x) => x.name === 'gider kaptan pending')!;
    const [a] = await sql`select id::text as id, role::text as role from public.boat_assignments where user_id = ${fx.u.accountant.id}::uuid and boat_id = ${fx.boat.alpha}::uuid`;
    expect((await call('accountant', listUrl(brk))).s).toBe(200);
    expect((await call('accountant', listUrl(exp))).s).toBe(200);
    await sql`delete from public.boat_assignments where id = ${a!.id}::uuid`;
    try {
      expect((await call('accountant', listUrl(brk))).s).toBe(404);
      expect((await call('accountant', listUrl(exp))).s).toBe(404);
    } finally {
      await sql`insert into public.boat_assignments (id, user_id, boat_id, role) values (${a!.id}::uuid, ${fx.u.accountant.id}::uuid, ${fx.boat.alpha}::uuid, ${a!.role}::public.boat_role)`;
    }
  });

  it('T-AZ-04b (MAT-4): kaptanın KENDİ gideri — atama silinince liste/indir 200, yükleme/silme 403; pasifleştirince 404', async () => {
    const p = parents.find((x) => x.name === 'gider kaptan pending')!;
    const own = await seed(p, fx.u.captain.id);
    const [a] = await sql`select id::text as id from public.boat_assignments where user_id = ${fx.u.captain.id}::uuid and boat_id = ${fx.boat.alpha}::uuid`;
    await sql`delete from public.boat_assignments where id = ${a!.id}::uuid`;
    try {
      const l = await call('captain', listUrl(p));
      expect(l).toMatchObject({ s: 200, b: { can_upload: false, items: [{ id: own, can_delete: false }] } });
      expect((await call('captain', `/docs/v1/files/${own}/content`)).s).toBe(200);
      expect((await up('captain', p)).s).toBe(403);
      expect((await call('captain', `/docs/v1/files/${own}`, 'DELETE')).s).toBe(403);
      await sql`update public.profiles set active = false where id = ${fx.u.captain.id}::uuid`;
      expect((await call('captain', listUrl(p))).s).toBe(404);
      expect((await call('captain', `/docs/v1/files/${own}/content`)).s).toBe(404);
    } finally {
      await sql`update public.profiles set active = true where id = ${fx.u.captain.id}::uuid`;
      await sql`insert into public.boat_assignments (id, user_id, boat_id, role) values (${a!.id}::uuid, ${fx.u.captain.id}::uuid, ${fx.boat.alpha}::uuid, 'captain')`;
      await wipeDocs(p.id);
    }
  });

  it('T-AZ-05: görünmeyen, silinmiş ve hiç olmayan belgenin 404 gövdeleri bayt-eşit', async () => {
    const pb = parents.find((x) => x.name === 'gider BETA (mixed) pending')!;
    const pa = parents.find((x) => x.name === 'gider kaptan pending')!;
    const invisible = await seed(pb, fx.u.mixed.id);
    const deleted = await seed(pa, fx.u.captain.id);
    await sql`update docs.documents set deleted_at = now(), deleted_by = ${fx.u.captain.id}::uuid, delete_reason = 'user' where id = ${deleted}::uuid`;
    try {
      const bodies = [];
      for (const id of [invisible, deleted, '00000000-0000-4000-8000-00000000dead']) {
        for (const [u, m] of [['content', 'GET'], ['', 'DELETE']] as const) {
          const r = await call('captain', `/docs/v1/files/${id}${u ? `/${u}` : ''}`, m);
          expect(r.s).toBe(404);
          bodies.push(r.text);
        }
      }
      expect(new Set(bodies).size).toBe(1);
    } finally {
      await wipeDocs(pb.id);
      await wipeDocs(pa.id);
    }
  });

  it('T-AZ-09: Tx-1 geçer, gövde alınırken yetki düşer → Tx-2 reddeder, dosya silinir, satır yok', async () => {
    const p = parents.find((x) => x.name === 'arıza kaptan')!;
    const before = await objectCount(dfx.root);
    hooks.freeMb = async () => { await sql`update public.profiles set active = false where id = ${fx.u.captain.id}::uuid`; };
    try {
      const r = await up('captain', p);
      expect(r.s).toBe(404);
    } finally {
      hooks.freeMb = undefined;
      await sql`update public.profiles set active = true where id = ${fx.u.captain.id}::uuid`;
    }
    expect((await sql`select count(*)::int as n from docs.documents where parent_id = ${p.id}::uuid`)[0]!.n).toBe(0);
    expect(await objectCount(dfx.root)).toBe(before);
    // tekne ataması Tx-1 ile Tx-2 arasında kalkarsa: W düşer → 403, yine dosya yok
    const [a] = await sql`select id::text as id from public.boat_assignments where user_id = ${fx.u.captain.id}::uuid and boat_id = ${fx.boat.alpha}::uuid`;
    hooks.freeMb = async () => { await sql`delete from public.boat_assignments where id = ${a!.id}::uuid`; };
    try {
      expect((await up('captain', p)).s).toBe(404);   // arıza: V atamaya bağlı → görünmez
    } finally {
      hooks.freeMb = undefined;
      await sql`insert into public.boat_assignments (id, user_id, boat_id, role) values (${a!.id}::uuid, ${fx.u.captain.id}::uuid, ${fx.boat.alpha}::uuid, 'captain')`;
    }
    expect(await objectCount(dfx.root)).toBe(before);
    const acts = (await sql`select action, reason from docs.access_log where parent_id = ${p.id}::uuid order by at`).map((r) => `${r.action}:${r.reason}`);
    expect(acts.filter((x) => x === 'deny:not_found').length).toBeGreaterThanOrEqual(2);
  });

  it('T-AZ-12: üst kaydı kilitleyen eşzamanlı DELETE varken FOR KEY SHARE bekler → lock_timeout (3 sn) → 503 busy; kilit bırakılınca 200', async () => {
    const p = parents.find((x) => x.name === 'gider tayfa pending')!;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const tx = sql.begin(async (t) => {
      await t`delete from public.expenses where id = ${p.id}::uuid`;   // satırda FOR UPDATE kilidi (COMMIT edilmez)
      locked();
      await held;
      throw new Error('rollback');
    }).catch(() => {});
    await isLocked;
    try {
      const r = await call('crew', listUrl(p));
      expect(r.s).toBe(503);
      expect(r.b).toMatchObject({ code: 'busy', retry_after: 5 });
    } finally {
      release();
      await tx;
    }
    expect((await call('crew', listUrl(p))).s).toBe(200);
    expect((await sql`select count(*)::int as n from public.expenses where id = ${p.id}::uuid`)[0]!.n).toBe(1);
  });

  it('T-AZ-16: SA giderin teknesini A→B düzeltir → A ortağı ve B ortağı 404; SA parent_changed; rebind sonrası B ortağı görür, A ortağı görmez', async () => {
    const p = parents.find((x) => x.name === 'gider muhasebe pending')!;
    const d = await seed(p, fx.u.partner.id);
    await sql`update public.expenses set boat_id = ${fx.boat.beta}::uuid where id = ${p.id}::uuid`;
    try {
      expect((await call('partner', listUrl(p))).s).toBe(404);                       // A ortağı: üst kayıt artık görünmez
      const mx = await call('mixed', listUrl(p));                                      // B ortağı: üst kayıt görünür, belge F yüzünden düşer
      expect(mx.s).toBe(200);
      expect(mx.b.items).toEqual([]);
      expect((await call('mixed', `/docs/v1/files/${d}/content`)).s).toBe(404);
      expect((await call('mixed', `/docs/v1/files/${d}`, 'DELETE')).s).toBe(404);
      const sa = await call('sa', listUrl(p));
      expect(sa.b.items).toEqual([expect.objectContaining({ id: d, parent_changed: true })]);
      const rb = await call('sa', `/docs/v1/files/${d}/restore`, 'POST');
      expect(rb.s).toBe(200);
      expect(rb.b.parent_changed).toBeUndefined();
      const [log] = await sql`select reason from docs.access_log where document_id = ${d}::uuid and action = 'restore'`;
      expect(log!.reason).toBe('rebind');
      expect((await call('mixed', `/docs/v1/files/${d}/content`)).s).toBe(200);
      expect((await call('partner', `/docs/v1/files/${d}/content`)).s).toBe(404);
    } finally {
      await sql`update public.expenses set boat_id = ${fx.boat.alpha}::uuid where id = ${p.id}::uuid`;
      await wipeDocs(p.id);
    }
  });

  it('T-AZ-13: hazırlık gerçek DB yoklamasıyla — RLS_MODE=shadow tüm uçlar 503; enforce + dört tablo + şablon tablosu 200', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'docs-az13-'));
    const keyDir = await mkdtemp(path.join(tmpdir(), 'docs-az13k-'));
    try {
      await chmod(root, 0o700);
      for (const d of ['objects', 'tmp']) await mkdir(path.join(root, d), { mode: 0o700 });
      const k = randomBytes(32);
      await writeFile(path.join(keyDir, 'keyring'), `1:${k.toString('base64')}\n`, { mode: 0o600 });
      await writeCanaryFile(root, 1, k);
      const base = { DOCS_STORE: 'on', DOCS_DIR: root, DOCS_KEYRING_FILE: path.join(keyDir, 'keyring'), DOCS_KEK_ID: '1' };
      const mk = (env: Record<string, string>) => {
        const a = new Hono();
        a.use('*', async (c, next) => { c.set('auth', { userId: fx.u.sa.id, email: 'sa@test.invalid', role: 'super_admin', raw: '' }); await next(); });
        const readiness = createReadiness({ env, dbProbe: defaultDbProbe(sql), expectedUid: process.getuid?.() ?? 0 });
        registerDocsRoutes(a, { env, sql, readiness });
        return a;
      };
      const shadow = mk({ ...base, RLS_MODE: 'shadow', RLS_RPC_CHECKS: 'shadow', RLS_FN_CHECKS: 'shadow' });
      const p = parents[0]!;
      for (const u of ['/docs/v1/status', listUrl(p), '/docs/v1/stats']) {
        const r = await shadow.request(u);
        expect(r.status).toBe(503);
        expect(((await r.json()) as any).code).toBe('docs_unavailable');
      }
      const enf = mk({ ...base, RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'expenses,breakdowns,boat_assignments,profiles,recurring_expense_templates' });
      expect((await enf.request('/docs/v1/status')).status).toBe(200);
      expect((await enf.request(listUrl(p))).status).toBe(200);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(keyDir, { recursive: true, force: true });
    }
  });
});
