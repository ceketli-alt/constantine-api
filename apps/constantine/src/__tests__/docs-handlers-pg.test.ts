/**
 * /docs/v1 uçları GERÇEK PG'de (SPEC-DOCS §12.3 alt kümesi; uçların SQL'i + 0019 policy'leri). VARSAYILAN: ATLANIR.
 *
 * Kullanım (ATILABİLİR küme; canlı DB asla):
 *   src/__tests__/rls-testdb-setup.sh
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run docs-handlers-pg
 *   src/__tests__/rls-testdb-setup.sh stop
 *
 * Kapsam: sabit SQL'lerin gerçek PG'de çalışması; §6.3 SET LOCAL ROLE / RESET ROLE iddiaları gerçek
 * rollerle; T-AZ-07 (kritik): accountant + onaylı gider → V=1, W=0 ve FOR KEY SHARE HATA DEĞİL 0 satır
 * (yükleme 403, liste can_upload=false); kaptan/tayfa/pasif/SA/ortak için özet §6.4 hücreleri; F/G;
 * çöp/restore/purge/stats. Tam T-AZ-01 matrisi ve T-AZ-14 ayrı PG işidir.
 * Fikstür: rls-testdb-setup.sh'in sentetik kişileri (fx-*@example.invalid); 0021 test başında
 * force_down + up ile kurulur, sonda force_down ile kaldırılır. Disk geçici dizinde; temizleyici sahte.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import postgres from 'postgres';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Hono } from 'hono';
import { registerDocsRoutes } from '../docs/routes.js';
import type { ReadinessHandle } from '../docs/config.js';
import { fakeSanitize, form, mkFx, rmFx, type Fx } from './docs-fake.js';

const URL_ = process.env.RLS_TEST_DATABASE_URL ?? '';
function looksLive(u: string): boolean {
  try {
    const p = new URL(u.replace(/^postgres(ql)?:/, 'http:'));
    return ['localhost', '127.0.0.1', '::1', ''].includes(p.hostname) && (p.port || '5432') === '5432'
      && decodeURIComponent(p.pathname.slice(1)) === 'constantine';
  } catch { return true; }
}
const hasPsql = spawnSync('psql', ['--version'], { encoding: 'utf8' }).status === 0;
const enabled = !!URL_ && !looksLive(URL_) && hasPsql;

const MIG = path.resolve(__dirname, '../../../../migrations/constantine');
function psql(args: string[]) {
  const r = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', URL_, ...args], {
    encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' }, timeout: 30_000,
  });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
}
const forceDown = () => psql(['-c', "set docs.force_down = 'yes'", '-f', path.join(MIG, '0021_docs_store.down.sql')]);

describe.skipIf(!enabled)('/docs/v1 uçları gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let fx: Fx;
  let app: Hono;
  const U: Record<string, { id: string; role: string }> = {};
  let alpha = '';
  let beta = '';
  const ids: { ePend: string; eAppr: string; eAccPend: string; bCap: string } = { ePend: '', eAppr: '', eAccPend: '', bCap: '' };

  const call = async (who: string, url: string, method = 'GET', body?: FormData) => {
    const r = await app.request(url, { method, headers: { 'x-u': who }, body });
    const text = await r.text();
    let b: any = text;
    try { b = JSON.parse(text); } catch { /* ikili */ }
    return { s: r.status, b };
  };
  const up = (who: string, pk: string, pid: string, kind: string) =>
    call(who, `/docs/v1/files?parent_kind=${pk}&parent_id=${pid}&kind=${kind}`, 'POST', form(Buffer.from(`%PDF-1.7 ${who}`), 'fis.pdf'));
  const list = (who: string, pk: string, pid: string) => call(who, `/docs/v1/files?parent_kind=${pk}&parent_id=${pid}`);

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    forceDown();
    psql(['-f', path.join(MIG, '0021_docs_store.sql')]);
    sql = postgres(URL_, { max: 4, prepare: false, onnotice: () => {} });
    for (const r of await sql`select p.id::text as id, p.role::text as role, split_part(split_part(p.email, '@', 1), '-', 2) as tag
                              from public.profiles p where p.email like 'fx-%@example.invalid'`) U[r.tag] = { id: r.id, role: r.role };
    alpha = (await sql`select id::text as id from public.boats where name = 'FX-ALPHA'`)[0]!.id;
    beta = (await sql`select id::text as id from public.boats where name = 'FX-BETA'`)[0]!.id;
    // Üst kayıtlar constantine_user (BYPASSRLS) ile; guard tetikleri crm_rest dışında devre dışı.
    const exp = async (by: string, status: string) => (await sql`
      insert into public.expenses (date, category, amount, boat_id, status, created_by)
      values (current_date, 'yakit', 10, ${alpha}::uuid, ${status}::public.expense_status, ${by}::uuid) returning id::text as id`)[0]!.id;
    ids.ePend = await exp(U.captain!.id, 'pending');
    ids.eAppr = await exp(U.captain!.id, 'approved');
    ids.eAccPend = await exp(U.accountant!.id, 'pending');
    ids.bCap = (await sql`insert into public.breakdowns (boat_id, title, reported_by) values (${alpha}::uuid, 'fx ariza', ${U.captain!.id}::uuid) returning id::text as id`)[0]!.id;

    fx = await mkFx();
    app = new Hono();
    app.use('*', async (c, next) => {
      const tag = c.req.header('x-u');
      const u = tag ? U[tag] : undefined;
      if (u) c.set('auth', { userId: u.id, email: `fx-${tag}@example.invalid`, role: u.role, raw: '' });
      await next();
    });
    const readiness: ReadinessHandle = { get: async () => ({ ok: true, state: fx.ready }), reset() {} };
    registerDocsRoutes(app, { env: fx.env, sql, readiness, rt: { sanitize: (b) => fakeSanitize(b), freeMb: async () => 1e6 } });
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from public.expenses where id = any(${[ids.ePend, ids.eAppr, ids.eAccPend].filter(Boolean)}::uuid[])`.catch(() => {});
      await sql`delete from public.breakdowns where id = ${ids.bCap || null}::uuid`.catch(() => {});
      await sql.end();
    }
    forceDown();
    if (fx) await rmFx(fx);
    vi.restoreAllMocks();
  });

  it('kaptan: kendi pending gideri yükle 201 → liste can_delete → indir → sil 204 (user); SA çöp → restore → sil (admin) → purge', async () => {
    const u = await up('captain', 'expense', ids.ePend, 'receipt');
    expect(u.s).toBe(201);
    expect((await sql`select boat_id::text b, parent_creator::text c from docs.documents where id = ${u.b.id}::uuid`)[0]).toEqual({ b: alpha, c: U.captain!.id });
    const l = await list('captain', 'expense', ids.ePend);
    expect(l).toMatchObject({ s: 200, b: { can_upload: true, delete_hides: true, items: [{ id: u.b.id, can_delete: true }] } });
    expect((await call('captain', `/docs/v1/files/${u.b.id}/content`)).b).toBe('%PDF-1.7 captain');
    expect((await call('partner', `/docs/v1/files/${u.b.id}/content`)).s).toBe(200);
    expect((await call('crew', `/docs/v1/files/${u.b.id}/content`)).s).toBe(404);       // başkasının gideri (Q1 own)
    expect((await call('inactive', `/docs/v1/files/${u.b.id}/content`)).s).toBe(404);
    expect((await call('mixed', `/docs/v1/files/${u.b.id}/content`)).s).toBe(404);      // başka teknenin ortağı
    expect((await call('captain', `/docs/v1/files/${u.b.id}`, 'DELETE')).s).toBe(204);
    expect((await sql`select delete_reason r from docs.documents where id = ${u.b.id}::uuid`)[0]!.r).toBe('user');
    const tr = await call('sa', `/docs/v1/files?parent_kind=expense&parent_id=${ids.ePend}&deleted=1`);
    expect(tr.b.items.map((i: any) => i.id)).toEqual([u.b.id]);
    expect((await call('captain', `/docs/v1/files?parent_kind=expense&parent_id=${ids.ePend}&deleted=1`)).s).toBe(403);
    expect((await call('sa', `/docs/v1/files/${u.b.id}/restore`, 'POST')).s).toBe(200);
    expect((await call('sa', `/docs/v1/files/${u.b.id}`, 'DELETE')).s).toBe(204);
    expect((await sql`select delete_reason r from docs.documents where id = ${u.b.id}::uuid`)[0]!.r).toBe('admin');
    expect((await call('sa', `/docs/v1/files/${u.b.id}/purge`, 'POST')).s).toBe(204);
    expect((await sql`select wrapped_dek is null as p, purged_at is not null as q from docs.documents where id = ${u.b.id}::uuid`)[0]).toEqual({ p: true, q: true });
    const acts = (await sql`select action from docs.access_log where document_id = ${u.b.id}::uuid order by at, action`).map((r) => r.action);
    expect(acts).toEqual(expect.arrayContaining(['upload', 'download', 'delete', 'restore', 'purge', 'deny']));
  });

  it('T-AZ-07 (kritik): accountant + onaylı gider → V=1, W=0, HATA DEĞİL: liste 200 can_upload=false, yükleme 403', async () => {
    const l = await list('accountant', 'expense', ids.eAppr);
    expect(l).toMatchObject({ s: 200, b: { can_upload: false } });
    expect((await up('accountant', 'expense', ids.eAppr, 'receipt')).s).toBe(403);
    expect((await up('accountant', 'expense', ids.eAccPend, 'receipt')).s).toBe(201);
    expect((await up('captain', 'expense', ids.eAppr, 'receipt')).s).toBe(403);
    expect((await up('partner', 'expense', ids.eAppr, 'receipt')).s).toBe(201);
    expect((await up('crew', 'expense', ids.eAppr, 'receipt')).s).toBe(404);
  });

  it('arıza: kaptan (bildiren) 201, tayfa/muhasebe 403, ortak 201; tayfa listeler', async () => {
    expect((await up('captain', 'breakdown', ids.bCap, 'photo')).s).toBe(201);
    expect((await up('crew', 'breakdown', ids.bCap, 'photo')).s).toBe(403);
    expect((await up('accountant', 'breakdown', ids.bCap, 'photo')).s).toBe(403);
    expect((await up('partner', 'breakdown', ids.bCap, 'photo')).s).toBe(201);
    const l = await list('crew', 'breakdown', ids.bCap);
    expect(l.b.items).toHaveLength(2);
    expect(l.b.items.every((i: any) => i.can_delete === false)).toBe(true);
    expect(l.b.delete_hides).toBe(false);
  });

  it('F: SA gideri FX-BETA\'ya taşır → ortak (ALPHA) 404, SA parent_changed; rebind; G: silinme izi → SA dahil 404', async () => {
    const u = await up('partner', 'expense', ids.eAccPend, 'document');
    expect(u.s).toBe(201);
    await sql`update public.expenses set boat_id = ${beta}::uuid where id = ${ids.eAccPend}::uuid`;
    expect((await list('partner', 'expense', ids.eAccPend)).s).toBe(404);                 // partner ALPHA + CONSTANTINE ortağı, BETA değil
    expect((await call('partner', `/docs/v1/files/${u.b.id}/content`)).s).toBe(404);
    expect((await list('mixed', 'expense', ids.eAccPend)).b.items.map((i: any) => i.id)).not.toContain(u.b.id);   // BETA ortağı: F tutmuyor
    const sa = await list('sa', 'expense', ids.eAccPend);
    expect(sa.b.items.find((i: any) => i.id === u.b.id).parent_changed).toBe(true);
    const st = await call('sa', '/docs/v1/stats');
    expect(st.s).toBe(200);
    expect(st.b.parent_changed).toBeGreaterThanOrEqual(1);
    expect((await call('sa', `/docs/v1/files/${u.b.id}/restore`, 'POST')).b.parent_changed).toBeUndefined();
    expect((await call('mixed', `/docs/v1/files/${u.b.id}/content`)).s).toBe(200);         // BETA ortağı
    await sql`update public.expenses set boat_id = ${alpha}::uuid where id = ${ids.eAccPend}::uuid`;

  });

  it('G (SEC-2): gider silinip aynı id ile yeniden yaratılır → silinme izi; SA dahil 404, yükleme 404', async () => {
    await sql`delete from public.expenses where id = ${ids.ePend}::uuid`;
    await sql`insert into public.expenses (id, date, category, amount, boat_id, status, created_by)
              values (${ids.ePend}::uuid, current_date, 'yakit', 10, ${alpha}::uuid, 'pending', ${U.captain!.id}::uuid)`;
    const n = (await sql`select count(*)::int as n from public.deleted_records
                         where table_name = 'expenses' and record_id = ${ids.ePend}::uuid and restored_at is null`)[0]!.n;
    expect(n).toBe(1);
    expect((await list('sa', 'expense', ids.ePend)).s).toBe(404);
    expect((await list('captain', 'expense', ids.ePend)).s).toBe(404);
    expect((await up('captain', 'expense', ids.ePend, 'receipt')).s).toBe(404);
  });

  it('tx sonrası bağlantı rolü sızmaz (SET LOCAL); docs şemasına crm_rest erişimi yok', async () => {
    for (let i = 0; i < 8; i++) expect((await sql`select current_user::text as u`)[0]!.u).toBe('constantine_user');
    await expect(sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE crm_rest');
      await tx`select 1 from docs.documents limit 1`;
    })).rejects.toMatchObject({ code: '42501' });
  });
});
