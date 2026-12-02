/**
 * SPEC-OWNER Sürüm 5 — sahip kararları (2 Ara) S2, S3, S5: gerçek PG + gerçek server.ts. OWNER_LAYER=on ve canlıdaki
 * gibi RLS_MODE / RLS_RPC_CHECKS / RLS_FN_CHECKS = shadow; enforce davranışı crm_rest savepoint'iyle (asClaim crmRest).
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh). Kişiler sentetik (fx-*@example.invalid + @test.invalid). PG koşusu
 * --no-file-parallelism.
 *
 *   S2  sales.cron_enabled: DURDURMA ('false') sahip dışı aktif SA ve ortağa açık; BAŞLATMA, silme, anahtar değiştirme,
 *       başka anahtar yalnız sahip; biçim varyasyonları ('False', '0', ' false') durdurma sayılmaz; crm_owner boşken bugünkü gibi
 *   S3  sahibin geri alması (owner_undo, category critical) sahip dışı SA'ya Audit Log sorgusuyla (shadow REST + enforce
 *       crm_rest) görünür; ortağa görünmez
 *   S5  KVKK: kuru çalıştırma hiçbir şey yazmaz; uygulama "[silindi]" + pii_redacted_cols + kayıt; bağlı kayıtlar; arşiv
 *       seçeneği; diğer kayıtlara dokunulmaz; API / crm_rest / constantine_user çağıramaz; değişmezlik deliği yalnız
 *       postgres + yalnız "[silindi]"; redakte değer geri alınamaz (U: şimdiki değer kalır, D: NULL / pii_redacted)
 *   Sürüm 6 (inceleme bulguları):
 *   S5-1           0025 öncesi oluşmuş bağlı kayıtlar (I satırı yok; U satırında bağ sütunu yok) canlı tablodan bulunur;
 *                  kök yerinde boşaltılsa da (cascade D yok) fırsat / ekstra / acente talebi / olay düzenlemeleri redakte
 *   S5-UNDO-CONF-1 yeni tarafı redakte sütun "bilinmiyor": U'da şimdiki ≠ eski → çakışma (force); I'da şimdiki dolu → çakışma
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, OPS, setOwner, clearOwner, su, suJson, asClaim, inTx, expectGuard } from './owner-pg-helpers.js';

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
const TAG = `S5${randomUUID().slice(0, 6)}`;
const CRON = '/rest/v1/app_config?key=eq.sales.cron_enabled';
const KVKK = path.join(OPS, 'kvkk-redact.sql');

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 5: sahip kararları S2 / S3 / S5 (gerçek PG + server.ts)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  let alpha = '';
  let stage = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 's5@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const req = async (method: string, p: string, sub: string, role: string, body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${await tok(sub, role)}`, ...extra };
    let b: string | undefined;
    if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; headers.Prefer ??= 'return=representation'; }
    const r = await fetchApp(new Request(`http://api.test${p}`, { method, headers, body: b }));
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed };
  };
  const O = (m: string, p: string, body?: unknown) => req(m, `/functions/v1/owner/${p}`, u.sa!, 'super_admin', body);
  const SA2 = (m: string, p: string, body?: unknown) => req(m, `/rest/v1/${p}`, u.sa2!, 'super_admin', body);
  const cronValue = async () => (await db`select value from app_config where key = 'sales.cron_enabled'`)[0]?.value ?? null;
  const setCronSys = async (v: string) => {
    await db`insert into app_config(key, value) values ('sales.cron_enabled', ${v}) on conflict (key) do update set value = excluded.value`;
  };
  const kvkk = (table: string, id: string, extra: string[] = []) =>
    su(['-At', '-v', `tablo=${table}`, '-v', `id=${id}`, ...extra, '-f', KVKK]);
  const kvkkJson = (table: string, id: string, extra: string[] = []) => JSON.parse(kvkk(table, id, extra).stdout.trim());
  const changesOf = (table: string, key: string) =>
    suJson<any[]>(`select coalesce(json_agg(c order by id), '[]') from audit.change c where table_name = '${table}' and row_key = '${key}'`);
  const fingerprint = () => suJson<string>(`select to_json(md5(coalesce((select string_agg(c::text, '|' order by id) from audit.change c), '')
      || coalesce((select string_agg(d::text, '|' order by id) from public.deleted_records d), '')))`);
  const undo = async (target: Record<string, unknown>, opts: { force?: boolean; accept_loss?: boolean } = {}) => {
    const pv = await O('POST', 'undo/preview', target);
    if (pv.status !== 200) return { pv, ap: null as any };
    const ap = await O('POST', 'undo', { ...target, preview_token: pv.body.preview_token, ...opts });
    return { pv, ap };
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
    stage = randomUUID();
    await db`insert into deal_stages(id, slug, name_tr, display_order, color_hex) values (${stage}::uuid, ${'s5-' + TAG.toLowerCase()}, 'S5', 98, '#000000')`;
    u.sa2 = randomUUID();
    u.saPasif = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`s5-sa2-${TAG}@test.invalid`}),
             (${u.saPasif}::uuid, ${`s5-sap-${TAG}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', active = true, full_name = 'S5 Yonetici 2' where id = ${u.sa2}::uuid`;
    await db`update profiles set role = 'super_admin', active = false, full_name = 'S5 Pasif Yonetici' where id = ${u.saPasif}::uuid`;
    clearOwner();
    setOwner(u.sa!);
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await setCronSys('true');
      await db`delete from leads where source = ${TAG}`;
      await db`delete from agency_requests where agency_id in (select id from agencies where name = ${TAG})`;
      await db`delete from agencies where name = ${TAG}`;
      if (u.sa2) await db`delete from auth.users where id in (${u.sa2}::uuid, ${u.saPasif}::uuid)`;
      await db`delete from deals where stage_id = ${stage}::uuid`;
      await db`delete from deal_stages where id = ${stage}::uuid`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════ S2
  it('S2 API: sahip dışı SA ve ortak KAPATIR; başlatamaz, silemez, başka anahtara yazamaz; sahip ikisini de yapar', async () => {
    await setCronSys('true');
    for (const [sub, role] of [[u.partner!, 'partner'], [u.sa2!, 'super_admin']] as const) {
      await setCronSys('true');
      const stop = await req('PATCH', CRON, sub, role, { value: 'false' });
      expect(stop.status, `${role} stop ${JSON.stringify(stop.body)}`).toBe(200);
      expect(stop.body).toEqual([expect.objectContaining({ key: 'sales.cron_enabled', value: 'false' })]);
      expect(await cronValue()).toBe('false');
      // idempotent kapatma
      expect((await req('PATCH', CRON, sub, role, { value: 'false' })).status, role).toBe(200);
      // başlatma: ortak kapıda 403 owner_only (SA olmayan), SA DB'de 400 + Türkçe mesaj
      const start = await req('PATCH', CRON, sub, role, { value: 'true' });
      if (role === 'partner') {
        expect(start.status).toBe(403);
        expect(start.body).toMatchObject({ code: 'owner_only' });
      } else {
        expect(start.status).toBe(400);
      }
      expect(String(start.body?.message)).toMatch(/yalnız sahip başlatabilir/);
      expect(await cronValue()).toBe('false');
      // silme ve başka anahtar
      const del = await req('DELETE', CRON, sub, role);
      expect(del.status, `${role} delete`).toBe(role === 'partner' ? 403 : 400);
      expect(await cronValue()).toBe('false');
      await db`insert into app_config(key, value) values ('sales.campaign_defaults', '{}') on conflict (key) do nothing`;
      const other = await req('PATCH', '/rest/v1/app_config?key=eq.sales.campaign_defaults', sub, role, { value: 'false' });
      expect(other.status, `${role} other key`).toBe(role === 'partner' ? 403 : 400);
    }
    // POST (satır yokken) ile durdurma: ortak 'false' ekler; 'true' ekleyemez
    await db`delete from app_config where key = 'sales.cron_enabled'`;
    expect((await req('POST', '/rest/v1/app_config', u.partner!, 'partner', { key: 'sales.cron_enabled', value: 'true' })).status).toBe(403);
    const ins = await req('POST', '/rest/v1/app_config', u.partner!, 'partner', { key: 'sales.cron_enabled', value: 'false' });
    expect(ins.status, JSON.stringify(ins.body)).toBe(201);
    expect(await cronValue()).toBe('false');
    // sahip: başlatır, siler, yeniden ekler
    expect((await req('PATCH', CRON, u.sa!, 'super_admin', { value: 'true' })).status).toBe(200);
    expect(await cronValue()).toBe('true');
    expect((await req('DELETE', CRON, u.sa!, 'super_admin')).status).toBe(204);
    expect(await cronValue()).toBeNull();
    expect((await req('POST', '/rest/v1/app_config', u.sa!, 'super_admin', { key: 'sales.cron_enabled', value: 'true' })).status).toBe(201);
    expect(await cronValue()).toBe('true');
    // ret kayıtları: ortak başlatma (kapı) ve SA başlatma (DB)
    const denied = suJson<any[]>(`select coalesce(json_agg(d), '[]') from audit.denied_attempt d where d.target = 'app_config'
                                   and d.actor_id in ('${u.partner}', '${u.sa2}') and d.constraint_name = 'crm_guard_owner_settings'`);
    expect(new Set(denied.map((d) => d.actor_id))).toEqual(new Set([u.partner, u.sa2]));
  });

  it('S2 DB (shadow = constantine_user, enforce = crm_rest): yön, biçim, rol, anahtar ve sistem', async () => {
    const asIs = (tx: any, uid: string | null, q: string, params: unknown[] = [], crmRest = false) => asClaim(tx, uid, q, params, { crmRest });
    const UPD = `update public.app_config set value = $1 where key = 'sales.cron_enabled' returning value`;
    for (const crmRest of [false, true]) {
      await inTx(db, async (tx) => {
        await tx`insert into app_config(key, value) values ('sales.cron_enabled', 'true') on conflict (key) do update set value = 'true'`;
        // durdurma: sahip dışı SA + ortak
        for (const who of [u.sa2!, u.partner!]) {
          const o = await asIs(tx, who, UPD, ['false'], crmRest);
          expect(o.ok, `${crmRest} ${who} ${(o as any).error?.message}`).toBe(true);
        }
        // biçim varyasyonları durdurma sayılmaz (başlatma gibi reddedilir)
        for (const v of ['False', 'FALSE', '0', ' false', 'false ', '"false"', 'off', 'true', '1']) {
          expectGuard(await asIs(tx, u.sa2!, UPD, [v], crmRest), 'crm_guard_owner_settings', expect);
        }
        // anahtar değiştirme, silme, başka anahtar
        expectGuard(await asIs(tx, u.sa2!, `update public.app_config set key = 'sales.cron_x', value = 'false' where key = 'sales.cron_enabled'`, [], crmRest), 'crm_guard_owner_settings', expect);
        expectGuard(await asIs(tx, u.sa2!, `delete from public.app_config where key = 'sales.cron_enabled'`, [], crmRest), 'crm_guard_owner_settings', expect);
        if (!crmRest) expectGuard(await asIs(tx, u.partner!, `delete from public.app_config where key = 'sales.cron_enabled'`, []), 'crm_guard_owner_settings', expect);
        expectGuard(await asIs(tx, u.sa2!, `insert into public.app_config(key, value) values ('sales.cron_enabled2', 'false')`, [], crmRest), 'crm_guard_owner_settings', expect);
        // diğer ayar tabloları değişmedi
        expectGuard(await asIs(tx, u.sa2!, `insert into public.activity_weights(event_type, category, points, label_tr) values ('s5_x', 'standard', 0, 'x')`, [], crmRest), 'crm_guard_owner_settings', expect);
      });
      // rol: kaptan, tayfa, muhasebeci, pasif SA, geçersiz claim durduramaz (DB; crm_rest'te P7 policy de durdurabilir)
      for (const who of [u.captain!, u.crew!, u.accountant!, u.saPasif!, 'not-a-uuid']) {
        await inTx(db, async (tx) => {
          await tx`insert into app_config(key, value) values ('sales.cron_enabled', 'true') on conflict (key) do update set value = 'true'`;
          const o = await asIs(tx, who, UPD, ['false'], crmRest);
          if (o.ok) expect(o.rows, `${crmRest} ${who}`).toHaveLength(0);  // enforce: policy satırı gizler (0 satır)
          else if (who !== 'not-a-uuid') expect((o as any).error?.code, `${crmRest} ${who}`).toBe('42501');
          expect((await tx`select value from app_config where key = 'sales.cron_enabled'`)[0].value).toBe('true');
        });
      }
      // satır yokken INSERT 'false' (durdurma) ortak ve SA; 'true' değil
      await inTx(db, async (tx) => {
        await tx`delete from app_config where key = 'sales.cron_enabled'`;
        expectGuard(await asIs(tx, u.partner!, `insert into public.app_config(key, value) values ('sales.cron_enabled', 'true')`, [], crmRest), 'crm_guard_owner_settings', expect);
        const o = await asIs(tx, u.partner!, `insert into public.app_config(key, value) values ('sales.cron_enabled', 'false') returning value`, [], crmRest);
        expect(o.ok, String((o as any).error?.message)).toBe(true);
      });
      // sahip ikisini de yapar; sistem (claim yok) geçer
      await inTx(db, async (tx) => {
        await tx`insert into app_config(key, value) values ('sales.cron_enabled', 'false') on conflict (key) do update set value = 'false'`;
        expect((await asIs(tx, u.sa!, UPD, ['true'], crmRest)).ok).toBe(true);
        expect((await asIs(tx, u.sa!, `delete from public.app_config where key = 'sales.cron_enabled'`, [], crmRest)).ok).toBe(true);
        expect((await asIs(tx, null, `insert into public.app_config(key, value) values ('sales.cron_enabled', 'true') on conflict (key) do update set value = 'true'`, [])).ok).toBe(true);
      });
    }
  });

  it('S2 crm_owner boşken bugünkü davranış: ortak ve SA başlatır / durdurur (API ve DB)', async () => {
    clearOwner();
    try {
      await setCronSys('false');
      for (const [sub, role] of [[u.partner!, 'partner'], [u.sa2!, 'super_admin']] as const) {
        expect((await req('PATCH', CRON, sub, role, { value: 'true' })).status, role).toBe(200);
        expect(await cronValue()).toBe('true');
        expect((await req('PATCH', CRON, sub, role, { value: 'false' })).status, role).toBe(200);
        expect(await cronValue()).toBe('false');
      }
      await inTx(db, async (tx) => {
        expect((await asClaim(tx, u.crew!, `update public.app_config set value = 'true' where key = 'sales.cron_enabled'`)).ok).toBe(true);
        expect((await asClaim(tx, u.sa2!, `insert into public.activity_weights(event_type, category, points, label_tr) values ('s5_x', 'standard', 0, 'x')`)).ok).toBe(true);
      });
      // sır kapısı aynen (SA olmayan başka anahtara yazamaz)
      expect((await req('PATCH', '/rest/v1/app_config?key=eq.onesignal_api_key', u.partner!, 'partner', { value: 'x' })).status).toBe(403);
    } finally {
      setOwner(u.sa!);
      await setCronSys('true');
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════ S3
  it('S3 sahibin geri alması diğer yöneticilere Audit Log\'da kritik olay olarak görünür (shadow REST + enforce); ortağa görünmez', async () => {
    const L = randomUUID();
    expect((await SA2('POST', 'leads', { id: L, type: 'other', segment: 'other', company_name: `${TAG}-S3`, source: TAG, city: 'Izmir' })).status).toBe(201);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { city: 'Bursa' })).status).toBe(200);
    const ch = changesOf('leads', L).find((c) => c.op === 'U')!;
    const { ap } = await undo({ change_id: ch.id });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const batch = ap.body.batch_id;
    // Audit Log sorgusu (FE AuditLog.tsx ile aynı biçim): kritik süzgeci + olay tipi süzgeci
    const r = await SA2('GET', `activity_events?select=*&category=eq.critical&event_type=eq.owner_undo&order=created_at.desc&limit=100`);
    expect(r.status).toBe(200);
    const ev = (r.body as any[]).find((e) => Number(e.metadata?.batch_id) === Number(batch));
    expect(ev, 'owner_undo görünmeli').toBeTruthy();
    expect(ev).toMatchObject({ user_id: u.sa, category: 'critical', points: 0, event_type: 'owner_undo', target_type: 'audit' });
    expect(ev.metadata.tables).toEqual(['leads']);
    expect(ev.metadata.change_ids).toEqual([ch.id]);
    // enforce (crm_rest + policy): sahip dışı SA görür, ortak görmez (sahibin satırı, satış olayı değil)
    await inTx(db, async (tx) => {
      // Sürüm 6: olay id'siyle (batch_id, migration testinin down/up döngüsünde audit.undo_batch kimliği sıfırlandığı için
      // eski olaylarla çakışabilir; tam koşuda 3 satır döndü)
      const q = `select id from public.activity_events where event_type = 'owner_undo' and id = $1::uuid and (metadata->>'batch_id')::bigint = $2`;
      const sa2 = await asClaim(tx, u.sa2!, q, [ev.id, batch], { crmRest: true });
      expect(sa2.ok && sa2.rows.length).toBe(1);
      const p = await asClaim(tx, u.partner!, q, [ev.id, batch], { crmRest: true });
      expect(p.ok && p.rows.length).toBe(0);
    });
    // kategori süzgeci yalnız "critical" ile de bulur; olay sahte yazılamaz (madde 19 aynen)
    expect((await SA2('POST', 'activity_events', { user_id: u.sa, event_type: 'owner_undo', category: 'critical', points: 0 })).status).toBe(400);
  });

  // ═══════════════════════════════════════════════════════════════════════════ S5
  it('S5 lead: kuru çalıştırma sayar ve hiçbir şey yazmaz; uygulama geçmişi + bağlı kayıtları "[silindi]" yapar, diğer kayda dokunmaz', async () => {
    const L = randomUUID(); const other = randomUUID();
    const mk = async (id: string, mail: string) => {
      const r = await SA2('POST', 'leads', { id, type: 'other', segment: 'other', company_name: `${TAG}-Firma ${mail}`, source: TAG,
        primary_contact_name: `Kisi ${mail}`, primary_contact_email: `${mail}@example.invalid`, primary_contact_phone: '+900000000000', notes: `not ${mail}`, city: 'Izmir' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((await SA2('PATCH', `leads?id=eq.${id}`, { notes: `yeni not ${mail}`, city: 'Bursa' })).status).toBe(200);
      const th = randomUUID(); const ms = randomUUID(); const dl = randomUUID();
      await db`insert into email_threads(id, lead_id, subject) values (${th}::uuid, ${id}::uuid, ${'Konu ' + mail})`;
      await db`insert into email_messages(id, thread_id, direction, from_email, to_email, subject, body_text)
               values (${ms}::uuid, ${th}::uuid, 'inbound', ${mail + '@example.invalid'}, 'ofis@example.invalid', ${'Konu ' + mail}, ${'Merhaba ben ' + mail})`;
      await db`insert into deals(id, lead_id, title, stage_id, notes) values (${dl}::uuid, ${id}::uuid, ${'Firsat ' + mail}, ${stage}::uuid, ${'deal not ' + mail})`;
      return { th, ms, dl };
    };
    const a = await mk(L, `kvkk-a-${TAG}`);
    const b = await mk(other, `kvkk-b-${TAG}`);
    expect((await SA2('DELETE', `leads?id=eq.${L}`)).status).toBe(204);   // basamak: deals, email_threads → email_messages
    expect((await SA2('DELETE', `leads?id=eq.${other}`)).status).toBe(204);
    const otherBefore = suJson<string>(`select to_json(md5(string_agg(c::text, '|' order by id))) from audit.change c
      where row_key in ('${other}', '${b.th}', '${b.ms}', '${b.dl}')`);

    // kuru çalıştırma (varsayılan): sayım, hiçbir şey değişmez, kayıt yok
    const fp0 = fingerprint();
    const nLog0 = suJson<number>(`select count(*) from audit.kvkk_redaction`);
    const dry = kvkkJson('leads', L);
    expect(dry.mode).toBe('dry_run');
    expect(dry.tables.leads).toMatchObject({ keys: 1, rows: 3 });              // I, U, D
    expect(dry.tables.deals).toMatchObject({ keys: 1, rows: 2 });              // I, D
    expect(dry.tables.email_threads).toMatchObject({ keys: 1, rows: 1 });      // D (yalnız-silme izleme)
    expect(dry.tables.email_messages).toMatchObject({ keys: 1, rows: 1 });
    expect(dry.change_values).toBeGreaterThan(10);
    expect(fingerprint()).toBe(fp0);
    expect(suJson<number>(`select count(*) from audit.kvkk_redaction`)).toBe(nLog0);

    // uygula (ref ile)
    const ap = kvkkJson('leads', L, ['-v', 'uygula=1', '-v', 'ref=TALEP-T1']);
    expect(ap.mode).toBe('applied');
    expect({ rows: ap.change_rows, values: ap.change_values }).toEqual({ rows: dry.change_rows, values: dry.change_values });
    const all = [...changesOf('leads', L), ...changesOf('deals', a.dl), ...changesOf('email_threads', a.th), ...changesOf('email_messages', a.ms)];
    expect(all.length).toBe(dry.change_rows);                               // satırlar kalır
    const text = JSON.stringify(all);
    for (const s of [`kvkk-a-${TAG}`, 'Merhaba ben', '+900000000000', `not kvkk-a`]) expect(text.includes(s), s).toBe(false);
    const ins = changesOf('leads', L).find((c) => c.op === 'I')!;
    expect(ins.new_values).toMatchObject({ company_name: '[silindi]', primary_contact_name: '[silindi]', primary_contact_email: '[silindi]',
      primary_contact_phone: '[silindi]', notes: '[silindi]', city: 'Izmir', source: TAG });
    expect(ins.pii_redacted_cols).toEqual(expect.arrayContaining(['company_name', 'notes', 'primary_contact_email']));
    const upd = changesOf('leads', L).find((c) => c.op === 'U')!;
    expect(upd.old_values).toMatchObject({ notes: '[silindi]', city: 'Izmir' });
    expect(upd.new_values).toMatchObject({ notes: '[silindi]', city: 'Bursa' });
    expect(changesOf('email_messages', a.ms)[0].old_values).toMatchObject({ body_text: '[silindi]', from_email: '[silindi]', direction: 'inbound' });
    // kayıt: kişi değil "server", sayılar
    const log = suJson<any>(`select to_json(k) from audit.kvkk_redaction k order by id desc limit 1`);
    expect(log).toMatchObject({ actor: 'server', table_name: 'leads', record_id: L, ref: 'TALEP-T1', change_rows: ap.change_rows,
      change_values: ap.change_values, archive_included: true, archive_rows: 0 });
    // diğer kayıt aynen
    expect(suJson<string>(`select to_json(md5(string_agg(c::text, '|' order by id))) from audit.change c
      where row_key in ('${other}', '${b.th}', '${b.ms}', '${b.dl}')`)).toBe(otherBefore);
    // ikinci çalıştırma: yapacak iş yok
    const again = kvkkJson('leads', L, ['-v', 'uygula=1']);
    expect({ rows: again.change_rows, values: again.change_values }).toEqual({ rows: 0, values: 0 });
    // redakte silme geri alınamaz (company_name NOT NULL, varsayılansız)
    const d = changesOf('leads', L).find((c) => c.op === 'D')!;
    const pv = await O('POST', 'undo/preview', { change_id: d.id });
    expect(pv.status).toBe(422);
    expect(pv.body).toMatchObject({ code: 'not_undoable', reason: 'pii_redacted' });
    // sahibin geçmiş okuması işareti taşır
    const det = await O('GET', `changes/${ins.id}`);
    expect(det.status).toBe(200);
    expect(det.body.change.pii_redacted_cols).toEqual(expect.arrayContaining(['notes']));
  });

  it('S5 rezervasyon: ekstra + acente talebi bağı, arşiv seçeneği (arsiv=0 dokunmaz, varsayılan redakte eder), D geri alınamaz', async () => {
    // Sürüm 9 (S9-3): acente talebinden dönüşen rezervasyonun contact'ı acentenin telefonudur (onay yolu öyle yazar)
    const mkBooking = async (guest: string, contact = `${guest}@example.invalid`) => {
      const id = randomUUID(); const ex = randomUUID(); const be = randomUUID();
      const r = await SA2('POST', 'bookings', { id, boat_id: alpha, date: '2030-01-05', start_time: '10:00', duration_hours: 2,
        guest_name: guest, contact, notes: `${TAG} not ${guest}`, total_price: 100, status: 'confirmed', approval_status: 'approved' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      await db`insert into extras(id, boat_id, name) values (${ex}::uuid, ${alpha}::uuid, ${TAG + '-EX'})`;
      expect((await SA2('POST', 'booking_extras', { id: be, booking_id: id, extra_id: ex, qty: 1, note: `ekstra ${guest}` })).status).toBe(201);
      expect((await SA2('PATCH', `bookings?id=eq.${id}`, { guest_name: `${guest} Soyad`, adult: 3 })).status).toBe(200);
      return { id, ex, be };
    };
    const g1 = `Misafir1${TAG}`; const g2 = `Misafir2${TAG}`;
    const b1 = await mkBooking(g1, `+90 212 000 ${TAG}`); const b2 = await mkBooking(g2);
    // b1'den dönüşmüş acente talebi
    const ag = randomUUID(); const ar = randomUUID();
    await db`insert into agencies(id, name) values (${ag}::uuid, ${TAG})`;
    expect((await SA2('POST', 'agency_requests', { id: ar, agency_id: ag, boat_id: alpha, date: '2030-01-05', start_time: '10:00',
      // Sürüm 8 (S8-3): contact_info acentenin iletişimidir (FE "Acente İletişim"); rezervasyon kökü onu silmez
      duration_hours: 2, guest_count: 2, guest_name: g1, contact_info: `acente-${TAG}@example.invalid`, notes: `${TAG} talep`, converted_booking_id: b1.id })).status).toBe(201);
    for (const b of [b1, b2]) expect((await SA2('DELETE', `bookings?id=eq.${b.id}`)).status).toBe(204);
    const arch = (id: string) => suJson<any[]>(`select coalesce(json_agg(d order by id), '[]') from public.deleted_records d
       where (table_name = 'bookings' and record_id = '${id}') or (table_name = 'booking_extras' and row_data->>'booking_id' = '${id}')`);
    expect(arch(b1.id).length).toBe(2);
    const arch2Before = JSON.stringify(arch(b2.id));

    // arsiv=0: geçmiş redakte, arşiv aynen
    const r0 = kvkkJson('bookings', b1.id, ['-v', 'uygula=1', '-v', 'arsiv=0']);
    expect(r0.archive).toMatchObject({ included: false, rows: 0 });
    expect(r0.tables.booking_extras.rows).toBeGreaterThan(0);
    expect(r0.tables.agency_requests).toMatchObject({ keys: 1, rows: 1 });
    expect(JSON.stringify(arch(b1.id))).toContain(g1);
    expect(JSON.stringify([...changesOf('bookings', b1.id), ...changesOf('booking_extras', b1.be), ...changesOf('agency_requests', ar)])).not.toContain(g1);
    expect(JSON.stringify(changesOf('agency_requests', ar))).toContain(`acente-${TAG}@example.invalid`);   // S8-3
    // varsayılan (arşiv dahil): kuru çalıştırma yalnız arşivi sayar; uygulama arşivi de redakte eder
    const fp = fingerprint();
    const dry = kvkkJson('bookings', b1.id);
    expect(dry).toMatchObject({ mode: 'dry_run', change_rows: 0, archive: { included: true, rows: 2 } });
    expect(fingerprint()).toBe(fp);
    const r1 = kvkkJson('bookings', b1.id, ['-v', 'uygula=1']);
    expect(r1.archive).toMatchObject({ included: true, rows: 2 });
    const a1 = arch(b1.id);
    expect(JSON.stringify(a1)).not.toContain(g1);
    const bArch = a1.find((d) => d.table_name === 'bookings');
    // Sürüm 9 (S9-3): acentenin telefonu (contact) belirsiz, arşivde kalır
    expect(bArch.row_data).toMatchObject({ guest_name: '[silindi]', contact: `+90 212 000 ${TAG}`, notes: '[silindi]', total_price: 100, boat_id: alpha });
    expect(bArch.restored_at).toBeNull();
    // diğer rezervasyonun geçmişi ve arşivi aynen
    expect(JSON.stringify(arch(b2.id))).toBe(arch2Before);
    expect(JSON.stringify(changesOf('bookings', b2.id))).toContain(g2);
    // silme geri alınamaz (guest_name NOT NULL); U geri alması da (yalnız guest_name + adult → adult geri alınır, guest_name kayıp)
    const d = changesOf('bookings', b1.id).find((c) => c.op === 'D')!;
    const pv = await O('POST', 'undo/preview', { change_id: d.id });
    expect(pv.status).toBe(422);
    expect(pv.body).toMatchObject({ reason: 'pii_redacted' });
  });

  it('S5 geri alma redakte değeri geri yazmaz: U → şimdiki değer kalır + redacted_values + accept_loss; D → NULL; tek sütunsa pii_redacted', async () => {
    // canlı lead (silinmemiş): notes + city aynı güncellemede
    const L = randomUUID();
    expect((await SA2('POST', 'leads', { id: L, type: 'other', segment: 'other', company_name: `${TAG}-U`, source: TAG, notes: 'eski gizli not', city: 'Izmir',
      primary_contact_email: `u0-${TAG}@example.invalid` })).status).toBe(201);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'yeni gizli not', city: 'Bursa' })).status).toBe(200);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { primary_contact_email: `u-${TAG}@example.invalid` })).status).toBe(200);
    kvkkJson('leads', L, ['-v', 'uygula=1']);
    const [, u1, u2] = changesOf('leads', L);
    expect(u1.old_values).toMatchObject({ notes: '[silindi]', city: 'Izmir' });
    const t = { change_id: u1.id };
    const pv = await O('POST', 'undo/preview', t);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.redacted_values).toEqual([expect.objectContaining({ change_id: u1.id, col: 'notes', fallback: 'current' })]);
    expect(Object.keys(pv.body.plan[0].set)).toEqual(['city']);
    expect(pv.body.conflicts_total).toBe(0);                                // yeni taraf redakte: karşılaştırılmaz
    const no = await O('POST', 'undo', { ...t, preview_token: pv.body.preview_token });
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('loss_not_accepted');
    const ok = await O('POST', 'undo', { ...t, preview_token: pv.body.preview_token, accept_loss: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const row = (await db`select notes, city from leads where id = ${L}::uuid`)[0];
    expect(row).toEqual({ notes: 'yeni gizli not', city: 'Izmir' });          // "[silindi]" ya da eski değer yazılmadı
    // tek sütunu PII olan güncelleme (eski değer doluydu, redakte) → not_undoable/pii_redacted
    const p2 = await O('POST', 'undo/preview', { change_id: u2.id });
    expect(p2.status).toBe(422);
    expect(p2.body).toMatchObject({ code: 'not_undoable', reason: 'pii_redacted' });

    // D, boş bırakılabilir kişisel sütunlar (agency_requests): satır geri gelir, kişisel alanlar NULL
    const ag = randomUUID(); const ar = randomUUID();
    await db`insert into agencies(id, name) values (${ag}::uuid, ${TAG})`;
    expect((await SA2('POST', 'agency_requests', { id: ar, agency_id: ag, boat_id: alpha, date: '2030-02-01', start_time: '11:00',
      duration_hours: 3, guest_count: 4, guest_name: `Talep ${TAG}`, contact_name: 'Ilgili Kisi', contact_info: `t-${TAG}@example.invalid`, notes: `${TAG} x` })).status).toBe(201);
    expect((await SA2('DELETE', `agency_requests?id=eq.${ar}`)).status).toBe(204);
    kvkkJson('agency_requests', ar, ['-v', 'uygula=1']);
    const d = changesOf('agency_requests', ar).find((c) => c.op === 'D')!;
    const { pv: dpv, ap: dap } = await undo({ change_id: d.id }, { accept_loss: true });
    expect(dpv.body.redacted_values.map((x: any) => [x.col, x.fallback]).sort()).toEqual(
      [['contact_info', 'null'], ['contact_name', 'null'], ['guest_name', 'null'], ['notes', 'null']]);
    expect(dap.status, JSON.stringify(dap.body)).toBe(200);
    const back = (await db`select guest_name, contact_name, contact_info, notes, guest_count from agency_requests where id = ${ar}::uuid`)[0];
    expect(back).toEqual({ guest_name: null, contact_name: null, contact_info: null, notes: null, guest_count: 4 });
    // _last_known_value redakte değeri aday göstermez (geçmişte tam değer yok)
    expect(suJson<any>(`select audit._last_known_value('public', 'agency_requests', '${ar}', 'guest_name', ${d.id})`)).toBeNull();
  });

  it('S5 çağrılamazlık: constantine_user, crm_rest, API (RPC) çağıramaz; değişmezlik deliği yalnız postgres + yalnız "[silindi]"', async () => {
    const L = randomUUID();
    expect((await SA2('POST', 'leads', { id: L, type: 'other', segment: 'other', company_name: `${TAG}-N`, source: TAG, notes: 'dokunulmaz' })).status).toBe(201);
    const fp = fingerprint();
    // constantine_user (API'nin DB kullanıcısı) ve crm_rest: EXECUTE yok
    for (const crmRest of [false, true]) {
      await inTx(db, async (tx) => {
        const o = await asClaim(tx, u.sa!, `select audit.kvkk_redact('leads', $1::uuid, true, true, null)`, [L], { crmRest });
        expect(o.ok).toBe(false);
        expect((o as any).error?.code, String((o as any).error?.message)).toBe('42501');
        const o2 = await asClaim(tx, null, `select audit.kvkk_redact('leads', $1::uuid, false, true, null)`, [L], { crmRest });
        expect(o2.ok).toBe(false);
      });
    }
    // API: RPC yolu (allowlist dışı + audit şeması REST'e çözülmez); sahip claim'iyle de
    for (const p of ['rpc/kvkk_redact', 'rpc/audit.kvkk_redact']) {
      const r = await req('POST', `/rest/v1/${p}`, u.sa!, 'super_admin', { p_table: 'leads', p_id: L, p_apply: true, p_archive: true, p_ref: null });
      expect(r.status, p).not.toBe(200);
    }
    expect((await O('POST', 'kvkk', { table: 'leads', id: L })).status).toBeGreaterThanOrEqual(400);
    // constantine_user GUC'u kurup doğrudan yazamaz: audit.change grant'i yok; deleted_records koruması current_user'a bakar
    await inTx(db, async (tx) => {
      await tx`select set_config('audit.kvkk_redacting', '1', true)`;
      const o = await asClaim(tx, null, `update audit.change set old_values = old_values where id = (select max(id) from audit.change)`);
      expect(o.ok).toBe(false);
      expect((o as any).error?.code).toBe('42501');
      const o2 = await asClaim(tx, null,
        `update public.deleted_records set row_data = row_data || '{"guest_name":"[silindi]"}' where id = (select max(id) from public.deleted_records)`);
      expect(o2.ok).toBe(false);
      expect(String((o2 as any).error?.message)).toMatch(/değiştirilemez/);
    });
    // postgres: GUC'suz UPDATE düşer; GUC'lu ama "[silindi]" dışı değer, başka sütun ya da anahtar silme düşer
    const id = changesOf('leads', L)[0].id;
    const tryPg = (body: string) => su(['-c', `begin; ${body}; rollback;`], true);
    expect(tryPg(`update audit.change set old_values = '{}' where id = ${id}`).status).not.toBe(0);
    expect(tryPg(`select set_config('audit.kvkk_redacting', '1', true); update audit.change set new_values = new_values || '{"notes":"baska"}' where id = ${id}`).status).not.toBe(0);
    expect(tryPg(`select set_config('audit.kvkk_redacting', '1', true); update audit.change set actor_id = null where id = ${id}`).status).not.toBe(0);
    expect(tryPg(`select set_config('audit.kvkk_redacting', '1', true); update audit.change set new_values = new_values - 'notes' where id = ${id}`).status).not.toBe(0);
    expect(tryPg(`select set_config('audit.kvkk_redacting', '1', true); delete from audit.change where id = ${id}`).status).not.toBe(0);
    expect(tryPg(`select set_config('audit.kvkk_redacting', '1', true); update audit.kvkk_redaction set ref = 'x'`).status).not.toBe(0);
    const okHole = tryPg(`select set_config('audit.kvkk_redacting', '1', true); update audit.change set new_values = new_values || '{"notes":"[silindi]"}', pii_redacted_cols = '{notes}' where id = ${id}`);
    expect(okHole.status, okHole.stderr).toBe(0);
    expect(fingerprint()).toBe(fp);
    // ops komutu argümansız / desteklenmeyen tablo / kişisel veri içeren ref → durur
    expect(su(['-f', KVKK], true).status).not.toBe(0);
    expect(su(['-v', 'tablo=profiles', '-v', `id=${L}`, '-f', KVKK], true).status).not.toBe(0);
    expect(su(['-v', 'tablo=leads', '-v', `id=${L}`, '-v', 'uygula=1', '-v', 'ref=Ad Soyad', '-f', KVKK], true).status).not.toBe(0);
    expect(fingerprint()).toBe(fp);
    // fonksiyon, koruma gövdesi ve tetikleyici DDL bekçisinin listesinde
    expect(suJson<number>(`select count(*) from audit.guarded_object where name in ('audit.kvkk_redact(text,uuid,boolean,boolean,text)',
      'audit.kvkk_pii_cols()', 'public.trg_deleted_records_guard()', 'deleted_records.deleted_records_guard', 'audit.forbid_mutation()')`)).toBe(5);
    expect(suJson<number>(`select count(*) from pg_proc p where p.oid = 'audit.kvkk_redact(text,uuid,boolean,boolean,text)'::regprocedure
      and (has_function_privilege('constantine_user', p.oid, 'execute') or has_function_privilege('crm_rest', p.oid, 'execute'))`)).toBe(0);
  });
  // ═══════════════════════════════════════════════════════════════════════════ Sürüm 6
  it('S5-1: 0025 öncesi bağlı kayıtlar canlı tablodan bulunur; kök yerinde boşaltıldığında da sonraki düzenlemeler redakte', async () => {
    const L = randomUUID(); const dl = randomUUID(); const evL = randomUUID();
    const B = randomUUID(); const ex = randomUUID(); const be = randomUUID(); const ag = randomUUID(); const ar = randomUUID(); const evB = randomUUID();
    const P = `PreAudit${TAG}`;
    // 0025 öncesini taklit: tetikleyiciler kapalı (replica) → audit.change'de I satırı yok
    const seed = su(['-c', `begin; set local session_replication_role = replica;
      insert into public.leads(id, type, segment, company_name, source, primary_contact_name, notes)
        values ('${L}', 'other', 'other', '${TAG}-pre', '${TAG}', 'Kisi ${P}', 'not ${P}');
      insert into public.deals(id, lead_id, title, stage_id, notes) values ('${dl}', '${L}', 'Firsat ${P}', '${stage}', 'deal ${P}');
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata)
        values ('${evL}', '${u.sa}', 'note_added', 'sales', 0, 'deal', '${dl}', '{"note":"olay ${P}"}');
      insert into public.bookings(id, boat_id, date, start_time, duration_hours, guest_name, contact, notes, total_price, status, approval_status)
        values ('${B}', '${alpha}', '2030-03-07', '10:00', 2, 'Misafir ${P}', '+90 212 000 0000', 'rez ${P}', 100, 'confirmed', 'approved');  -- S9-3: acente telefonu
      insert into public.extras(id, boat_id, name) values ('${ex}', '${alpha}', '${TAG}-EXP');
      insert into public.booking_extras(id, booking_id, extra_id, qty, note) values ('${be}', '${B}', '${ex}', 1, 'ekstra ${P}');
      insert into public.agencies(id, name) values ('${ag}', '${TAG}');
      insert into public.agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, contact_name, converted_booking_id)
        values ('${ar}', '${ag}', '${alpha}', '2030-03-07', '10:00', 2, 2, 'Misafir ${P}', 'Ilgili ${P}', '${B}');
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata)
        values ('${evB}', '${u.sa}', 'note_added', 'sales', 0, 'booking', '${B}', '{"note":"olay ${P}"}');
      commit;`], true);
    expect(seed.status, seed.stderr).toBe(0);
    for (const k of [L, dl, evL, B, be, ar, evB]) expect(suJson<number>(`select count(*) from audit.change where row_key = '${k}'`), k).toBe(0);

    // 0025 sonrası: bağlı kayıtlara kişisel veri yazan düzenlemeler (U satırı bağ sütununu taşımaz)
    const upd = su(['-c', `begin;
      update public.deals set notes = 'Fake Person phone +90 555 000 0000 ${P}' where id = '${dl}';
      update public.booking_extras set note = 'ekstra 2 ${P}' where id = '${be}';
      update public.agency_requests set guest_name = 'Misafir 2 ${P}' where id = '${ar}';  -- Sürüm 8 (S8-3): misafir alanı
      update public.activity_events set metadata = '{"note":"olay 2 ${P}"}' where id in ('${evL}', '${evB}');
      commit;`], true);
    expect(upd.status, upd.stderr).toBe(0);
    for (const [t, k] of [['deals', dl], ['booking_extras', be], ['agency_requests', ar], ['activity_events', evL], ['activity_events', evB]] as const) {
      const ch = changesOf(t, k);
      expect(ch.map((c) => c.op), `${t} ${k}`).toEqual(['U']);
      expect(JSON.stringify(ch[0].new_values)).not.toMatch(/"(lead_id|booking_id|converted_booking_id|target_id)"/);
    }
    // kök yerinde boşaltılır (silinmez → cascade D satırı yok)
    expect(su(['-c', `update public.leads set primary_contact_name = null, notes = null where id = '${L}'`], true).status).toBe(0);
    expect(su(['-c', `update public.bookings set contact = '', notes = null where id = '${B}'`], true).status).toBe(0);

    const dryL = kvkkJson('leads', L);
    expect(dryL.tables.deals).toMatchObject({ keys: 1, rows: 1, values: 2 });   // eski + yeni not
    expect(dryL.tables.activity_events).toMatchObject({ rows: 1 });
    const apL = kvkkJson('leads', L, ['-v', 'uygula=1', '-v', 'ref=T-1']);
    expect(apL.tables.deals).toMatchObject({ keys: 1, rows: 1, values: 2 });   // eski + yeni not
    const dch = changesOf('deals', dl)[0];
    expect(dch.new_values.notes).toBe('[silindi]');
    expect(dch.pii_redacted_cols).toEqual(['notes']);
    expect(JSON.stringify(changesOf('activity_events', evL))).not.toContain(P);

    const dryB = kvkkJson('bookings', B);
    expect(dryB.tables.booking_extras).toMatchObject({ keys: 1, rows: 1 });
    expect(dryB.tables.agency_requests).toMatchObject({ keys: 1, rows: 1 });
    kvkkJson('bookings', B, ['-v', 'uygula=1']);
    const all = JSON.stringify([...changesOf('booking_extras', be), ...changesOf('agency_requests', ar), ...changesOf('activity_events', evB),
      ...changesOf('bookings', B), ...changesOf('leads', L)]);
    expect(all).not.toContain(P);
    // runbook §6 adım 4: ikinci kuru çalıştırma 0
    for (const [t, k] of [['leads', L], ['bookings', B]] as const) expect(kvkkJson(t, k).change_values, t).toBe(0);
    // yalnız id + bağ sütunu: crm_audit kişisel sütun okuyamaz
    expect(suJson<boolean>(`select to_json(has_column_privilege('crm_audit', 'public.deals', 'notes', 'select'))`)).toBe(false);
    expect(suJson<boolean>(`select to_json(has_column_privilege('crm_audit', 'public.deals', 'lead_id', 'select'))`)).toBe(true);
    su(['-c', `begin; set local session_replication_role = replica; delete from public.agency_requests where id = '${ar}';
      delete from public.booking_extras where id = '${be}'; delete from public.bookings where id = '${B}'; delete from public.extras where id = '${ex}';
      delete from public.activity_events where id in ('${evL}', '${evB}'); commit;`], true);
  });

  it('S5-UNDO-CONF-1: yeni tarafı redakte sütun "bilinmiyor": NULL→A→B + KVKK, #1 geri alması force ister; I geri alması da', async () => {
    const L = randomUUID();
    expect((await SA2('POST', 'leads', { id: L, type: 'other', segment: 'other', company_name: `${TAG}-CONF`, source: TAG, city: 'Izmir' })).status).toBe(201);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'A' })).status).toBe(200);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'B' })).status).toBe(200);
    const [, c1] = changesOf('leads', L);
    const before = await O('POST', 'undo/preview', { change_id: c1.id });
    expect(before.body.conflicts_total).toBe(1);
    kvkkJson('leads', L, ['-v', 'uygula=1']);
    expect(changesOf('leads', L)[1].new_values.notes).toBe('[silindi]');
    const pv = await O('POST', 'undo/preview', { change_id: c1.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.conflicts_total).toBe(1);
    expect(pv.body.plan[0].conflicts).toEqual([expect.objectContaining({ col: 'notes', expected: '[silindi]', current: 'B', unknown: true })]);
    expect(pv.body.plan[0].conflicts[0].later_changes.length).toBeGreaterThan(0);
    const no = await O('POST', 'undo', { change_id: c1.id, preview_token: pv.body.preview_token, accept_loss: true });
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('conflict');
    expect((await db`select notes from leads where id = ${L}::uuid`)[0].notes).toBe('B');
    // şimdiki değer yazılacak değere eşitse çakışma yok (yerinde boşaltılmış)
    await db`update leads set notes = null where id = ${L}::uuid`;
    const pv2 = await O('POST', 'undo/preview', { change_id: c1.id });
    expect(pv2.body.conflicts_total).toBe(0);
    await db`update leads set notes = 'B' where id = ${L}::uuid`;
    const pv3 = await O('POST', 'undo/preview', { change_id: c1.id });
    const ok = await O('POST', 'undo', { change_id: c1.id, preview_token: pv3.body.preview_token, force: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await db`select notes from leads where id = ${L}::uuid`)[0].notes).toBeNull();

    // I: eklemenin geri alması (satır silinir) redakte sütunda şimdiki değer doluysa force ister
    const L2 = randomUUID();
    expect((await SA2('POST', 'leads', { id: L2, type: 'other', segment: 'other', company_name: `${TAG}-CONF2`, source: TAG, notes: 'ilk' })).status).toBe(201);
    expect((await SA2('PATCH', `leads?id=eq.${L2}`, { notes: 'sonra' })).status).toBe(200);
    kvkkJson('leads', L2, ['-v', 'uygula=1']);
    const i = changesOf('leads', L2).find((c) => c.op === 'I')!;
    const ipv = await O('POST', 'undo/preview', { change_id: i.id });
    expect(ipv.status, JSON.stringify(ipv.body)).toBe(200);
    expect(ipv.body.plan[0].action).toBe('delete');
    const cols = ipv.body.plan[0].conflicts.map((x: any) => [x.col, x.unknown]).sort();
    expect(cols).toEqual(expect.arrayContaining([['company_name', true], ['notes', true]]));
    const ino = await O('POST', 'undo', { change_id: i.id, preview_token: ipv.body.preview_token });
    expect(ino.status).toBe(409);
    expect(ino.body.code).toBe('conflict');
    expect((await db`select count(*)::int as n from leads where id = ${L2}::uuid`)[0].n).toBe(1);
  });
});
