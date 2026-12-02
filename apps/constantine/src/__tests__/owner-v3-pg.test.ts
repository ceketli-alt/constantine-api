/**
 * SPEC-OWNER Sürüm 3 — inceleme bulgularının (OWN-R1…R7, F1…F13) gerçek PG + gerçek server.ts testleri.
 * OWNER_LAYER=on ve canlıdaki gibi RLS_MODE / RLS_RPC_CHECKS / RLS_FN_CHECKS = shadow. Yalnız ATILABİLİR küme
 * (rls-testdb-setup.sh; RLS_TESTDB_DIR=/root/owner-work/pg RLS_TESTDB_PORT=55492). Kişiler sentetik
 * (fx-*@example.invalid + @test.invalid). PG koşusu --no-file-parallelism.
 *
 *   R1  yalnız tekne atamasıyla ortak olan kişi (profil rolü kaptan, FX-BETA'da partner): aktiflik / e-posta / şifre /
 *       kilit açma sahibe özel (REST, auth.users tetikleyicisi, API kapısı)
 *   R3  activity_events UPDATE ile owner_undo / admin_* üretilemez; bu satırlar sahip dışında değiştirilemez / silinemez
 *   R4/F6  admin_* olayı olan SA profilinin silinmesi ve silinmiş admin_* olayı sahip tarafından geri alınır
 *   R5  crm_owner boşken SA olmayanın app_config yazması (return=representation) 403 secret_table, sır dönmez
 *   F1/F7  tekne silmesinin geri alınması: fixup plan satırı tam biçimli; sır satırı "active" kalır
 *   F3  sahip satırı varken claim'siz şifre yazması sahip / SA hedefinde yalnız postgres
 *   F5  geri al → yeniden yap → ilk silme yeniden geri alınabilir (restored_elsewhere değil)
 *   F11 silmeden sonra varsayılansız NOT NULL sütun → 422 schema_changed
 *   F12 aynı txid iki farklı işlem zamanında → ambiguous_tx
 *   F13 durum süzgeci sınırlı tarar; origin_actor indeksi var
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, setOwner, clearOwner, su, suJson } from './owner-pg-helpers.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};
const TAG = `S3${randomUUID().slice(0, 6)}`;
const RB = Symbol('rb');

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 3: inceleme bulguları (gerçek PG + server.ts)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  let alpha = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 's3@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const req = async (method: string, path: string, sub: string, role: string, body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${await tok(sub, role)}`, ...extra };
    let b: string | undefined;
    if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; headers.Prefer ??= 'return=representation'; }
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers, body: b }));
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed };
  };
  const O = (m: string, p: string, body?: unknown) => req(m, `/functions/v1/owner/${p}`, u.sa!, 'super_admin', body);
  const lastChange = (table: string, key: string, op?: string) =>
    suJson<any>(`select to_json(c) from audit.change c where table_name = '${table}' and row_key = '${key}'${op ? ` and op = '${op}'` : ''} order by id desc limit 1`);
  const undo = async (target: Record<string, unknown>, opts: { force?: boolean; accept_loss?: boolean } = {}) => {
    const pv = await O('POST', 'undo/preview', target);
    if (pv.status !== 200) return { pv, ap: null as any };
    const ap = await O('POST', 'undo', { ...target, preview_token: pv.body.preview_token, ...opts });
    return { pv, ap };
  };
  /** Claim'li ya da claim'siz tek işlem, her durumda geri alınır; hata nesnesi ya da null döner. */
  const tryTx = async (sub: string | null, text: string, params: unknown[] = []): Promise<any> => {
    let err: any = null;
    try {
      await db.begin(async (tx: any) => {
        if (sub) {
          await tx`select set_config('request.jwt.claim.sub', ${sub}, true)`;
          await tx`select set_config('request.jwt.claim.role', 'authenticated', true)`;
        }
        await tx.unsafe(text, params);
        throw RB;
      });
    } catch (e) { if (e !== RB) err = e; }
    return err;
  };

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.OWNER_LAYER = 'on';
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '1';
    process.env.RLS_RPC_CHECKS = 'shadow';
    process.env.RLS_FN_CHECKS = 'shadow';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    for (const r of await db`select id::text as id, split_part(split_part(email, '@', 1), '-', 2) as tag from profiles where email like 'fx-%@example.invalid'`) u[r.tag] = r.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    u.sa2 = randomUUID(); u.sa4 = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`s3-sa2-${TAG}@test.invalid`}), (${u.sa4}::uuid, ${`s3-sa4-${TAG}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', full_name = 'S3 Yonetici 2' where id = ${u.sa2}::uuid`;
    await db`update profiles set role = 'super_admin', full_name = 'S3 Yonetici 4' where id = ${u.sa4}::uuid`;
    // fikstür: 'mixed' = profil rolü kaptan + FX-BETA'da partner ataması (canlıdaki "tayfa + tekne ortağı" ile aynı sınıf)
    expect((await db`select role::text from profiles where id = ${u.mixed}::uuid`)[0].role).toBe('captain');
    expect((await db`select count(*)::int as n from boat_assignments where user_id = ${u.mixed}::uuid and role = 'partner'`)[0].n).toBe(1);
    clearOwner();
    setOwner(u.sa!);
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await db`update profiles set active = true where id = ${u.mixed}::uuid`;
      await db`delete from expenses where description like ${TAG + '%'}`;
      await db`delete from activity_events where metadata->>'tag' = ${TAG}`;
      await db`delete from auth.users where id in (${u.sa2}::uuid, ${u.sa4}::uuid)`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  it('R1 tekne ortağı (profil rolü kaptan): sahip pasife alır; sahip dışı SA yeniden açamaz, e-postasını, şifresini, kilidini değiştiremez', async () => {
    expect(suJson<boolean>(`select to_json(audit.is_privileged_person('${u.mixed}'::uuid))`)).toBe(true);
    expect(suJson<boolean>(`select to_json(audit.is_privileged_person('${u.captain}'::uuid))`)).toBe(false);
    const off = await req('PATCH', `/rest/v1/profiles?id=eq.${u.mixed}`, u.sa!, 'super_admin', { active: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    // Senaryo 1: yeniden açma
    const on = await req('PATCH', `/rest/v1/profiles?id=eq.${u.mixed}`, u.sa2!, 'super_admin', { active: true });
    expect(on.status).toBe(400);
    expect(String(on.body?.message)).toMatch(/yalnız sahip/);
    const em = await req('PATCH', `/rest/v1/profiles?id=eq.${u.mixed}`, u.sa2!, 'super_admin', { email: `x-${TAG}@test.invalid` });
    expect(em.status).toBe(400);
    expect((await db`select active from profiles where id = ${u.mixed}::uuid`)[0].active).toBe(false);
    // Senaryo 2: şifre (API kapısı) ve kilit açma
    const hash0 = (await db`select password_hash from auth.users where id = ${u.mixed}::uuid`)[0].password_hash;
    const pw = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.mixed, new_password: 'yeni-sifre-12345' });
    expect(pw).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    const ul = await req('POST', '/functions/v1/admin-unlock-login', u.sa2!, 'super_admin', { user_id: u.mixed });
    expect(ul).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    expect((await db`select password_hash from auth.users where id = ${u.mixed}::uuid`)[0].password_hash).toBe(hash0);
    // DB katmanı (API'den bağımsız): claim'li sahip dışı SA'nın auth.users yazması reddedilir
    const e = await tryTx(u.sa2!, `update auth.users set password_hash = 'x' where id = $1::uuid`, [u.mixed]);
    expect(e?.code).toBe('42501');
    expect(e?.constraint_name).toBe('crm_guard_owner_auth');
    // kaptan (tekne ortağı değil) hedefi bugünkü gibi açık
    expect(await tryTx(u.sa2!, `update auth.users set password_hash = 'x' where id = $1::uuid`, [u.captain])).toBeNull();
    // sahip açar
    expect((await req('PATCH', `/rest/v1/profiles?id=eq.${u.mixed}`, u.sa!, 'super_admin', { active: true })).status).toBe(200);
    expect(await tryTx(u.sa!, `update auth.users set password_hash = 'x' where id = $1::uuid`, [u.mixed])).toBeNull();
  });

  it('F3 sahip satırı varken claim\'siz şifre yazması: sahip ve SA hedefinde yalnız postgres; kaptan hedefinde açık', async () => {
    for (const t of [u.sa!, u.sa2!]) {
      const e = await tryTx(null, `update auth.users set password_hash = 'x' where id = $1::uuid`, [t]);
      expect(e?.code, t).toBe('42501');
      expect(e?.constraint_name).toBe('crm_guard_owner_auth');
    }
    // e-posta gibi şifre dışı sistem yazmaları etkilenmez
    expect(await tryTx(null, `update auth.users set updated_at = now() where id = $1::uuid`, [u.sa2])).toBeNull();
    expect(await tryTx(null, `update auth.users set password_hash = 'x' where id = $1::uuid`, [u.captain])).toBeNull();
    // psql bakımı (postgres) geçer
    expect(su(['-c', `begin; update auth.users set password_hash = 'x' where id = '${u.sa}'; rollback;`], true).status).toBe(0);
    // sahip satırı yokken bugünkü davranış
    clearOwner();
    try {
      expect(await tryTx(null, `update auth.users set password_hash = 'x' where id = $1::uuid`, [u.sa2])).toBeNull();
    } finally {
      setOwner(u.sa!);
    }
  });

  it('R3 activity_events UPDATE ile owner_undo / admin_* taklidi ve bu satırlara dokunma reddedilir', async () => {
    const [{ id: own }] = await db`insert into activity_events(user_id, event_type, category, points, metadata)
      values (${u.crew}::uuid, 'booking_created', 'standard', 0, ${db.json({ tag: TAG })}) returning id::text as id`;
    const [{ id: adm }] = await db`insert into activity_events(user_id, event_type, category, points, target_type, target_id, metadata)
      values (${u.sa2}::uuid, 'admin_password_reset', 'critical', 0, 'profile', ${u.captain}::uuid, ${db.json({ tag: TAG })}) returning id::text as id`;
    // tayfa kendi olayını sahibin geri alması / yönetim olayı gibi gösteremez (shadow: 400 + mesaj)
    for (const body of [{ event_type: 'owner_undo', user_id: u.sa, category: 'critical' }, { event_type: 'admin_password_reset' }]) {
      const r = await req('PATCH', `/rest/v1/activity_events?id=eq.${own}`, u.crew!, 'crew', body);
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(String(r.body?.message)).toMatch(/yalnız (sahibin geri alması|sunucu)/);
    }
    // DB katmanı, iki DB rolünden bağımsız: claim'li sahip dışı (SA dahil) UPDATE / DELETE
    for (const sub of [u.crew!, u.sa2!]) {
      expect((await tryTx(sub, `update activity_events set event_type = 'owner_undo' where id = $1::uuid`, [own]))?.constraint_name).toBe('crm_guard_owner_event');
      expect((await tryTx(sub, `update activity_events set user_id = $2::uuid where id = $1::uuid`, [adm, u.sa]))?.constraint_name).toBe('crm_guard_owner_event');
      expect((await tryTx(sub, `update activity_events set metadata = '{}' where id = $1::uuid`, [adm]))?.constraint_name).toBe('crm_guard_owner_event');
      expect((await tryTx(sub, `delete from activity_events where id = $1::uuid`, [adm]))?.constraint_name).toBe('crm_guard_owner_event');
    }
    // sahip dahil, geri alma dışında admin_* / owner_undo yazılamaz; sahip silebilir; sıradan olay etkilenmez
    expect((await tryTx(u.sa!, `update activity_events set event_type = 'owner_undo' where id = $1::uuid`, [own]))?.constraint_name).toBe('crm_guard_owner_event');
    expect(await tryTx(u.sa!, `delete from activity_events where id = $1::uuid`, [adm])).toBeNull();
    expect(await tryTx(u.sa2!, `update activity_events set metadata = '{"tag":"x"}' where id = $1::uuid`, [own])).toBeNull();
    // olay tetikleyicisi korunan nesne
    expect(suJson<number>(`select count(*) from audit.guarded_object where kind = 'trigger' and name = 'activity_events.crm_owner_guard_events'`)).toBe(1);
    expect(suJson<string>(`select to_json(pg_get_triggerdef(oid)) from pg_trigger where tgname = 'crm_owner_guard_events'`)).toMatch(/BEFORE INSERT OR DELETE OR UPDATE/);
  });

  it('R4/F6 sahip, admin_* olayı olan SA profilini siler ve geri alır; silinmiş admin_* olayını geri koyar', async () => {
    await db`insert into activity_events(user_id, event_type, category, points, target_type, target_id, metadata)
      values (${u.sa4}::uuid, 'admin_password_reset', 'critical', 0, 'profile', ${u.captain}::uuid, ${db.json({ tag: TAG })})`;
    const d = await req('DELETE', `/rest/v1/profiles?id=eq.${u.sa4}`, u.sa!, 'super_admin');
    expect([200, 204], JSON.stringify(d.body)).toContain(d.status);
    expect((await db`select count(*)::int as n from activity_events where user_id = ${u.sa4}::uuid`)[0].n).toBe(0);
    const ch = lastChange('profiles', u.sa4!, 'D');
    const { pv, ap } = await undo({ change_id: ch.id }, { force: true, accept_loss: true });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.plan.some((p: any) => p.table === 'activity_events' && p.action === 'insert')).toBe(true);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select role::text from profiles where id = ${u.sa4}::uuid`)[0].role).toBe('super_admin');
    expect((await db`select count(*)::int as n from activity_events where user_id = ${u.sa4}::uuid and event_type = 'admin_password_reset'`)[0].n).toBe(1);
    // tek admin_* olayının silinmesi (sahip) → geri al
    const [{ id: ev }] = await db`select id::text as id from activity_events where user_id = ${u.sa4}::uuid and event_type = 'admin_password_reset'`;
    expect([200, 204]).toContain((await req('DELETE', `/rest/v1/activity_events?id=eq.${ev}`, u.sa!, 'super_admin')).status);
    const evd = lastChange('activity_events', ev, 'D');
    const r2 = await undo({ change_id: evd.id });
    expect(r2.ap?.status, JSON.stringify(r2.pv.body)).toBe(200);
    expect((await db`select event_type from activity_events where id = ${ev}::uuid`)[0].event_type).toBe('admin_password_reset');
  });

  it('R5 crm_owner boşken (bayrak açık) SA olmayanın app_config yazması 403 secret_table; sır yanıtta yok, satır duruyor', async () => {
    await db`insert into app_config(key, value) values (${'s3_secret_' + TAG}, 'gizli-deger-123') on conflict (key) do update set value = excluded.value`;
    clearOwner();
    try {
      for (const [m, body] of [['PATCH', { key: 's3_secret_' + TAG }], ['DELETE', undefined]] as Array<[string, unknown]>) {
        const r = await req(m, `/rest/v1/app_config?key=eq.s3_secret_${TAG}`, u.captain!, 'captain', body, { Prefer: 'return=representation' });
        expect(r, m).toMatchObject({ status: 403, body: { code: 'secret_table' } });
        expect(JSON.stringify(r.body)).not.toContain('gizli-deger');
      }
      // Sürüm 4 (OWN-P1): yazılabilir açık anahtar (sales.cron_enabled) dışı her anahtar kapalı (owner-v4-pg OWN-P1)
      const p = await req('POST', '/rest/v1/app_config', u.crew!, 'crew', { key: 'sales.campaign_defaults', value: 'false' }, { Prefer: 'resolution=merge-duplicates,return=representation' });
      expect(p.status).toBe(403);
      expect((await db`select value from app_config where key = ${'s3_secret_' + TAG}`)[0]?.value).toBe('gizli-deger-123');
      // SA bugünkü gibi (crm_owner boş: DB ayar tetikleyicisi devrede değil)
      expect((await req('PATCH', `/rest/v1/app_config?key=eq.s3_secret_${TAG}`, u.sa2!, 'super_admin', { value: 'gizli-deger-123' })).status).toBe(200);
    } finally {
      setOwner(u.sa!);
      await db`delete from app_config where key = ${'s3_secret_' + TAG}`;
    }
  });

  it('F1/F7 Google takvimi bağlı tekne silmesinin geri alınması: fixup satırı tam biçimli, sır satırı "active" kalır', async () => {
    const b = randomUUID();
    await db`insert into boats(id, name, google_calendar_connected) values (${b}::uuid, ${'S3-' + TAG}, true)`;
    await db`insert into boat_google_credentials(boat_id, refresh_token, access_token) values (${b}::uuid, 'rt-s3', 'at-s3')`;
    const d = await req('DELETE', `/rest/v1/boats?id=eq.${b}`, u.sa!, 'super_admin');
    expect([200, 204], JSON.stringify(d.body)).toContain(d.status);
    const bd = lastChange('boats', b, 'D');
    const cd = lastChange('boat_google_credentials', b, 'D');
    expect(cd.txid).toBe(bd.txid);
    const pv = await O('POST', 'undo/preview', { change_id: bd.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const fix = pv.body.plan.find((p: any) => p.action === 'fixup');
    expect(fix).toMatchObject({ table: 'boats', schema: 'public', conflicts: [], cascades: [], skipped_cols: [] });
    for (const it of pv.body.plan) {
      expect(Array.isArray(it.conflicts) && Array.isArray(it.cascades) && Array.isArray(it.skipped_cols), JSON.stringify(it)).toBe(true);
    }
    expect(pv.body.skipped_rows).toEqual([expect.objectContaining({ table: 'boat_google_credentials', reason: 'secret_required', fixup: 'google_calendar_disconnected' })]);
    const ap = await O('POST', 'undo', { change_id: bd.id, preview_token: pv.body.preview_token });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select google_calendar_connected from boats where id = ${b}::uuid`)[0].google_calendar_connected).toBe(false);
    expect((await db`select count(*)::int as n from boat_google_credentials where boat_id = ${b}::uuid`)[0].n).toBe(0);
    // F7: sır satırının silmesi geri alınmadı → durumu active; düzeltme yazmasının undo_of'u boş
    const st = await O('GET', `changes/${cd.id}`);
    expect(st.body.change.status).toBe('active');
    const fixRow = suJson<any>(`select to_json(c) from audit.change c where table_name = 'boats' and row_key = '${b}' and op = 'U' order by id desc limit 1`);
    expect(fixRow).toMatchObject({ undo_of: null, origin: 'owner-undo' });
    expect(fixRow.undo_batch_id).toBe(ap.body.batch_id);
    expect(suJson<number>(`select count(*) from audit.change where undo_of = ${cd.id}`)).toBe(0);
    const ev = suJson<any>(`select to_json(metadata) from activity_events where event_type = 'owner_undo' and (metadata->>'batch_id')::bigint = ${ap.body.batch_id} and metadata->'tables' ? 'boats' order by created_at desc limit 1`);
    expect(ev.change_ids).toEqual([bd.id]);
    await db`delete from boats where id = ${b}::uuid`;
  });

  it('F5 geri al → yeniden yap → ilk silme "active" ve yeniden geri alınabilir; açık arşiv işaretlenir', async () => {
    const id = randomUUID();
    expect((await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin',
      { id, boat_id: alpha, amount: 42, category: 'other', date: '2027-01-05', description: `${TAG}-f5` })).status).toBe(201);
    expect([200, 204]).toContain((await req('DELETE', `/rest/v1/expenses?id=eq.${id}`, u.sa2!, 'super_admin')).status);
    const d1 = lastChange('expenses', id, 'D');
    expect((await undo({ change_id: d1.id })).ap.status).toBe(200);         // I2 (arşiv#1 açıldı)
    const i2 = lastChange('expenses', id, 'I');
    expect(i2.undo_of).toBe(d1.id);
    expect((await undo({ change_id: i2.id })).ap.status).toBe(200);         // yeniden yap: D3 (arşiv#2)
    const d3 = lastChange('expenses', id, 'D');
    expect(d3.undo_of).toBe(i2.id);
    expect((await db`select count(*)::int as n from expenses where id = ${id}::uuid`)[0].n).toBe(0);
    const s1 = await O('GET', `changes/${d1.id}`);
    expect(s1.body.change.status).toBe('active');                           // eskiden restored_elsewhere
    const { pv, ap } = await undo({ change_id: d1.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.blocking).toEqual([]);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select amount::int from expenses where id = ${id}::uuid`)[0].amount).toBe(42);
    const arch = await db`select id, restored_at from deleted_records where table_name = 'expenses' and record_id = ${id}::uuid order by id`;
    expect(arch.length).toBe(2);
    expect(arch.every((a: any) => a.restored_at !== null)).toBe(true);
    // ikinci arşiv restore_deleted_record ile tekrar getirilemez (satır tek)
    const rr = await req('POST', '/rest/v1/rpc/restore_deleted_record', u.sa!, 'super_admin', { p_id: Number(arch[1].id) });
    expect(rr.status).not.toBe(200);
    expect((await db`select count(*)::int as n from expenses where id = ${id}::uuid`)[0].n).toBe(1);
  });

  it('F11 silmeden sonra varsayılansız NOT NULL sütun → 422 not_undoable / schema_changed (503 değil)', async () => {
    const id = randomUUID();
    expect((await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin',
      { id, boat_id: alpha, amount: 7, category: 'other', date: '2027-01-06', description: `${TAG}-f11` })).status).toBe(201);
    expect([200, 204]).toContain((await req('DELETE', `/rest/v1/expenses?id=eq.${id}`, u.sa2!, 'super_admin')).status);
    const d = lastChange('expenses', id, 'D');
    su(['-c', `alter table public.expenses add column zz_s3 int; update public.expenses set zz_s3 = 0; alter table public.expenses alter column zz_s3 set not null;`]);
    try {
      const pv = await O('POST', 'undo/preview', { change_id: d.id });
      expect(pv).toMatchObject({ status: 422, body: { code: 'not_undoable', reason: 'schema_changed' } });
    } finally {
      su(['-c', 'alter table public.expenses drop column zz_s3']);
    }
    expect((await O('POST', 'undo/preview', { change_id: d.id })).status).toBe(200);
  });

  it('F12 aynı txid iki farklı işlem zamanında → ambiguous_tx (txid / txids hedefinde); change_id hedefi etkilenmez', () => {
    const out = su(['-At', '-c', `begin;
      insert into audit.change(txid, tx_time, stmt_time, table_schema, table_name, op, row_key, pk, new_values, actor_kind, db_user)
      values (987654321012, '2001-01-01', '2001-01-01', 'public', 'tasks', 'I', 'x1', '{}', '{}', 'system', 'postgres'),
             (987654321012, '2002-02-02', '2002-02-02', 'public', 'tasks', 'I', 'x2', '{}', '{}', 'system', 'postgres');
      select audit.undo_preview('{"txid": 987654321012}')::text;
      select audit.undo_preview('{"txids": [987654321012]}')::text;
      rollback;`]).stdout.trim().split('\n');
    expect(JSON.parse(out[0]!)).toEqual({ ok: false, code: 'ambiguous_tx' });
    expect(JSON.parse(out[1]!)).toEqual({ ok: false, code: 'ambiguous_tx' });
  });

  it('F13 durum süzgeci en fazla 2 000 aday tarar; sayfa eksik dolarsa imleç döner; origin_actor indeksi var', async () => {
    const total = suJson<number>('select count(*) from audit.change');
    const r = await O('GET', 'changes?status=restored_elsewhere&limit=200');
    expect(r.status).toBe(200);
    if (total > 2000) {
      expect(r.body.next_cursor).not.toBeNull();
      const maxId = suJson<number>('select max(id) from audit.change');
      expect(Number(r.body.next_cursor)).toBeLessThanOrEqual(maxId - 1999);
      const r2 = await O('GET', `changes?status=restored_elsewhere&limit=200&cursor=${r.body.next_cursor}`);
      expect(r2.status).toBe(200);
    }
    // durumsuz sorgu bugünkü gibi: tam sayfa → imleç = son öğe
    const p = await O('GET', 'changes?limit=3');
    expect(p.body.items.length).toBe(3);
    expect(Number(p.body.next_cursor)).toBe(p.body.items[2].id);
    expect(suJson<number>(`select count(*) from pg_indexes where schemaname = 'audit' and indexname = 'change_origin_actor'`)).toBe(1);
  });
});
