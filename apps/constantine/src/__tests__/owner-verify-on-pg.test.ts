/**
 * SPEC-OWNER bağımsız doğrulama (DOGRULA-RAPOR-v1) — gerçek server.ts + atılabilir PG, OWNER_LAYER=on ve canlıdaki gibi
 * RLS_MODE / RLS_RPC_CHECKS / RLS_FN_CHECKS = shadow. Uygulayıcı testlerinden bağımsız yazıldı; yalnız HTTP yolları:
 *   V-1 rezervasyon PATCH → geri al (+ owner_undo olayı, undo_of zinciri)
 *   V-2 gider DELETE → geri al (deleted_records ile tutarlılık; restore_deleted_record ikinci kez geri getiremez)
 *   V-3 ekleme → geri al (arşivli tabloda deleted_by = sahip)
 *   V-4 çakışma → 409 conflict → force
 *   V-5 txid grubu (tek istekte toplu PATCH) ve client_batch grubu (iki istek, X-Client-Batch)
 *   V-6 atlatma denemeleri HTTP üzerinden (shadow: 400 rest_error + Türkçe mesaj) + /owner/* 403 + ret kaydı
 * Kişiler sentetik (fx-*@example.invalid + @test.invalid).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, setOwner, clearOwner, suJson } from './owner-pg-helpers.js';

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
const TAG = `V${randomUUID().slice(0, 6)}`;

describe.skipIf(!OWNER_PG_ENABLED)('DOGRULA v1: OWNER_LAYER=on + shadow, HTTP uçtan uca', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  let alpha = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'v@test.invalid', role })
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
  /** Önizle + uygula; force/accept_loss isteğe bağlı. */
  const undo = async (target: Record<string, unknown>, opts: { force?: boolean } = {}) => {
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
    u.sa2 = randomUUID(); u.sa3 = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`v-sa2-${TAG}@test.invalid`}), (${u.sa3}::uuid, ${`v-sa3-${TAG}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', full_name = 'V Yonetici 2' where id = ${u.sa2}::uuid`;
    await db`update profiles set role = 'super_admin', full_name = 'V Yonetici 3' where id = ${u.sa3}::uuid`;
    clearOwner();
    setOwner(u.sa!);
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await db`delete from bookings where guest_name like ${TAG + '%'}`;
      await db`delete from expenses where description like ${TAG + '%'}`;
      await db`delete from auth.users where id in (${u.sa2}::uuid, ${u.sa3}::uuid)`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  const newBooking = async (suffix: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const r = await req('POST', '/rest/v1/bookings', u.sa2!, 'super_admin',
      { id, boat_id: alpha, date: '2027-03-0' + (1 + Math.floor(Math.random() * 8)), guest_name: `${TAG}-${suffix}`, total_price: 100, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return id;
  };

  it('V-1 rezervasyon güncelle → geri al; tek owner_undo olayı; yeniden yap', async () => {
    const id = await newBooking('v1');
    const p = await req('PATCH', `/rest/v1/bookings?id=eq.${id}`, u.sa2!, 'super_admin', { total_price: 999, guest_name: `${TAG}-v1-yanlis` });
    expect(p.status).toBe(200);
    const ch = lastChange('bookings', id, 'U');
    expect(ch).toMatchObject({ actor_id: u.sa2, actor_kind: 'user' });
    expect([...ch.changed_cols].sort()).toEqual(['guest_name', 'total_price']);
    const ev0 = (await db`select count(*)::int n from activity_events where event_type = 'owner_undo'`)[0].n;
    const { pv, ap } = await undo({ change_id: ch.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const row = (await db`select total_price::numeric as tp, guest_name from bookings where id = ${id}::uuid`)[0];
    expect(Number(row.tp)).toBe(100);
    expect(row.guest_name).toBe(`${TAG}-v1`);
    const undoCh = lastChange('bookings', id, 'U');
    expect(undoCh).toMatchObject({ undo_of: ch.id, actor_id: u.sa, origin: 'owner-undo' });
    expect(undoCh.undo_batch_id).toBe(ap.body.batch_id);
    expect((await db`select count(*)::int n from activity_events where event_type = 'owner_undo'`)[0].n).toBe(ev0 + 1);
    expect(ap.body.side_effects.calendar.upsert).toContain(id);
    // ikinci kez → already_undone; yeniden yap → yanlış değerler geri
    expect((await O('POST', 'undo/preview', { change_id: ch.id })).body).toMatchObject({ code: 'already_undone' });
    const redo = await undo({ change_id: undoCh.id });
    expect(redo.ap.status).toBe(200);
    expect(Number((await db`select total_price::numeric as tp from bookings where id = ${id}::uuid`)[0].tp)).toBe(999);
    // GUC sızıntısı yok: sıradan bir REST yazması undo_batch / undo_of taşımaz
    await req('PATCH', `/rest/v1/bookings?id=eq.${id}`, u.sa2!, 'super_admin', { total_price: 101 });
    expect(lastChange('bookings', id, 'U')).toMatchObject({ undo_of: null, undo_batch_id: null, actor_id: u.sa2 });
  });

  it('V-2 gider sil → geri al; deleted_records restored_at/by = sahip; restore_deleted_record ikinci kez getiremez', async () => {
    const e = randomUUID();
    const c = await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin', { id: e, boat_id: alpha, amount: 77.5, category: 'other', date: '2027-01-05', description: `${TAG}-v2` });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const before = (await db`select to_jsonb(x) - 'amount_try' as j from expenses x where id = ${e}::uuid`)[0].j;
    const d = await req('DELETE', `/rest/v1/expenses?id=eq.${e}`, u.sa2!, 'super_admin');
    expect([200, 204]).toContain(d.status);
    const arch = (await db`select id::text, deleted_by::text, restored_at from deleted_records where table_name = 'expenses' and record_id = ${e}::uuid`);
    expect(arch).toHaveLength(1);
    expect(arch[0]).toMatchObject({ deleted_by: u.sa2, restored_at: null });
    const ch = lastChange('expenses', e, 'D');
    expect(ch.actor_id).toBe(u.sa2);
    const { pv, ap } = await undo({ change_id: ch.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.plan[0]).toMatchObject({ action: 'insert', archive_record_id: Number(arch[0].id) });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const after = (await db`select to_jsonb(x) - 'amount_try' as j from expenses x where id = ${e}::uuid`)[0]?.j;
    expect(after).toEqual(before);
    const arch2 = (await db`select restored_at, restored_by::text from deleted_records where id = ${arch[0].id}::bigint`)[0];
    expect(arch2.restored_at).not.toBeNull();
    expect(arch2.restored_by).toBe(u.sa);
    // restore_deleted_record ile ikinci kez: sahip için de satır zaten geri yüklenmiş
    const rr = await req('POST', '/rest/v1/rpc/restore_deleted_record', u.sa!, 'super_admin', { p_id: Number(arch[0].id) });
    expect(rr.status).toBe(400);
    expect((await db`select count(*)::int n from expenses where id = ${e}::uuid`)[0].n).toBe(1);
    // durum listesinde D undone
    const lst = await O('GET', `changes?table=expenses&row_key=${e}&op=D`);
    expect(lst.body.items[0]).toMatchObject({ id: ch.id, status: 'undone' });
  });

  it('V-2b restore_deleted_record ile geri yüklenen silme → restored_elsewhere; sahip dışı SA restore edemez', async () => {
    const e = randomUUID();
    await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin', { id: e, boat_id: alpha, amount: 5, category: 'other', date: '2027-01-06', description: `${TAG}-v2b` });
    await req('DELETE', `/rest/v1/expenses?id=eq.${e}`, u.sa2!, 'super_admin');
    const arch = (await db`select id::int from deleted_records where table_name = 'expenses' and record_id = ${e}::uuid`)[0].id;
    const deny = await req('POST', '/rest/v1/rpc/restore_deleted_record', u.sa2!, 'super_admin', { p_id: arch });
    expect(deny.status).toBe(400);
    expect(JSON.stringify(deny.body)).toContain('Geri alma yalnız sahibe açık');
    const ok = await req('POST', '/rest/v1/rpc/restore_deleted_record', u.sa!, 'super_admin', { p_id: arch });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const ch = lastChange('expenses', e, 'D');
    // önizleme 200 + engel; uygulama 409 restored_elsewhere (satır ikinci kez eklenmez)
    const pv = await O('POST', 'undo/preview', { change_id: ch.id });
    expect(pv.status).toBe(200);
    expect(pv.body.blocking[0]).toMatchObject({ code: 'restored_elsewhere', change_id: ch.id });
    const ap = await O('POST', 'undo', { change_id: ch.id, preview_token: pv.body.preview_token, force: true });
    expect(ap).toMatchObject({ status: 409, body: { code: 'restored_elsewhere' } });
    expect((await db`select count(*)::int n from expenses where id = ${e}::uuid`)[0].n).toBe(1);
    const st = await O('GET', `changes?table=expenses&row_key=${e}&op=D`);
    expect(st.body.items[0]).toMatchObject({ id: ch.id, status: 'restored_elsewhere' });
  });

  it('V-3 ekleme → geri al: satır silinir, arşive deleted_by = sahip', async () => {
    const e = randomUUID();
    await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin', { id: e, boat_id: alpha, amount: 12, category: 'other', date: '2027-01-07', description: `${TAG}-v3` });
    const ch = lastChange('expenses', e, 'I');
    expect(ch).toMatchObject({ actor_id: u.sa2, op: 'I' });
    const { pv, ap } = await undo({ change_id: ch.id });
    expect(pv.body.plan[0]).toMatchObject({ action: 'delete' });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select count(*)::int n from expenses where id = ${e}::uuid`)[0].n).toBe(0);
    const arch = (await db`select deleted_by::text from deleted_records where table_name = 'expenses' and record_id = ${e}::uuid`);
    expect(arch.map((a: any) => a.deleted_by)).toEqual([u.sa]);
    expect(lastChange('expenses', e, 'D')).toMatchObject({ undo_of: ch.id });
  });

  it('V-4 çakışma: sonraki değişiklik varken 409 conflict + fark; force ile uygulanır', async () => {
    const id = await newBooking('v4');
    await req('PATCH', `/rest/v1/bookings?id=eq.${id}`, u.sa2!, 'super_admin', { total_price: 200 });
    const first = lastChange('bookings', id, 'U');
    await req('PATCH', `/rest/v1/bookings?id=eq.${id}`, u.sa3!, 'super_admin', { total_price: 300 });
    const pv = await O('POST', 'undo/preview', { change_id: first.id });
    expect(pv.status).toBe(200);
    expect(pv.body.conflicts_total).toBe(1);
    expect(pv.body.plan[0].conflicts[0]).toMatchObject({ col: 'total_price' });
    const noForce = await O('POST', 'undo', { change_id: first.id, preview_token: pv.body.preview_token });
    expect(noForce.status).toBe(409);
    expect(noForce.body).toMatchObject({ code: 'conflict' });
    expect(noForce.body.preview).toBeTruthy();
    expect(Number((await db`select total_price from bookings where id = ${id}::uuid`)[0].total_price)).toBe(300);
    // bayat token → state_changed
    await req('PATCH', `/rest/v1/bookings?id=eq.${id}`, u.sa3!, 'super_admin', { total_price: 301 });
    const stale = await O('POST', 'undo', { change_id: first.id, preview_token: pv.body.preview_token, force: true });
    expect(stale).toMatchObject({ status: 409, body: { code: 'state_changed' } });
    const pv2 = await O('POST', 'undo/preview', { change_id: first.id });
    const forced = await O('POST', 'undo', { change_id: first.id, preview_token: pv2.body.preview_token, force: true });
    expect(forced.status, JSON.stringify(forced.body)).toBe(200);
    expect(Number((await db`select total_price from bookings where id = ${id}::uuid`)[0].total_price)).toBe(100);
  });

  it('V-5a txid grubu: tek istekte iki rezervasyon PATCH → {txid} ile ikisi birden geri', async () => {
    const a = await newBooking('v5a1');
    const b = await newBooking('v5a2');
    const p = await req('PATCH', `/rest/v1/bookings?id=in.(${a},${b})`, u.sa2!, 'super_admin', { notes: `${TAG} toplu` });
    expect(p.status).toBe(200);
    const ca = lastChange('bookings', a, 'U'); const cb = lastChange('bookings', b, 'U');
    expect(ca.txid).toBe(cb.txid);
    const tx = await O('GET', `tx/${ca.txid}`);
    expect(tx.body.items).toHaveLength(2);
    const { pv, ap } = await undo({ txid: Number(ca.txid) });
    expect(pv.body.plan).toHaveLength(2);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const rows = await db`select notes from bookings where id in (${a}::uuid, ${b}::uuid)`;
    expect(rows.map((r: any) => r.notes)).toEqual([null, null]);
    expect(lastChange('bookings', a, 'U').undo_batch_id).toBe(lastChange('bookings', b, 'U').undo_batch_id);
  });

  it('V-5b client_batch grubu: iki ayrı istek aynı X-Client-Batch → {client_batch} ile ikisi birden geri; geçersiz başlık yok sayılır', async () => {
    const a = await newBooking('v5b1');
    const e = randomUUID();
    const cb = randomUUID();
    const h = { 'X-Client-Batch': cb };
    expect((await req('PATCH', `/rest/v1/bookings?id=eq.${a}`, u.sa2!, 'super_admin', { total_price: 555 }, h)).status).toBe(200);
    expect((await req('POST', '/rest/v1/expenses', u.sa2!, 'super_admin', { id: e, boat_id: alpha, amount: 1, category: 'other', date: '2027-01-08', description: `${TAG}-v5b` }, h)).status).toBe(201);
    expect(lastChange('bookings', a, 'U').client_batch).toBe(cb);
    expect(lastChange('expenses', e, 'I').client_batch).toBe(cb);
    expect(lastChange('bookings', a, 'U').txid).not.toBe(lastChange('expenses', e, 'I').txid);
    const { pv, ap } = await undo({ client_batch: cb });
    expect(pv.body.plan).toHaveLength(2);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(Number((await db`select total_price from bookings where id = ${a}::uuid`)[0].total_price)).toBe(100);
    expect((await db`select count(*)::int n from expenses where id = ${e}::uuid`)[0].n).toBe(0);
    // CORS: bayrak açıkken X-Client-Batch izinli başlıklarda (FE başlığı ancak yoklama geçerse gönderiyor)
    const pre = await fetchApp(new Request('http://api.test/rest/v1/bookings', { method: 'OPTIONS',
      headers: { Origin: 'http://fe.test', 'Access-Control-Request-Method': 'PATCH', 'Access-Control-Request-Headers': 'x-client-batch' } }));
    expect(String(pre.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain('x-client-batch');
    await req('PATCH', `/rest/v1/bookings?id=eq.${a}`, u.sa2!, 'super_admin', { total_price: 556 }, { 'X-Client-Batch': 'not-a-uuid' });
    expect(lastChange('bookings', a, 'U').client_batch).toBeNull();
  });

  it('V-6 atlatma denemeleri HTTP üzerinden (shadow → 400 + mesaj) ve ret kaydı', async () => {
    const d0 = suJson<number>('select coalesce(max(id), 0) from audit.denied_attempt');
    const rej = async (r: { status: number; body: any }, msg: RegExp) => {
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(String(r.body?.message)).toMatch(msg);
    };
    // rol yükseltme: tekil, toplu, kendi
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin', { role: 'super_admin' }), /yalnız sahip/);
    await rej(await req('PATCH', '/rest/v1/profiles?role=eq.crew', u.sa2!, 'super_admin', { role: 'partner' }), /yalnız sahip/);
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa2}`, u.sa2!, 'super_admin', { role: 'crew' }), /yalnız sahip/);
    // yönetici kendi adını değiştirebilir
    expect((await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa2}`, u.sa2!, 'super_admin', { full_name: 'V Yonetici 2b' })).status).toBe(200);
    // sahibin profiline dokunmak / başka SA'yı pasif yapmak
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa}`, u.sa2!, 'super_admin', { full_name: 'X' }), /Sahibin hesabına/);
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa3}`, u.sa2!, 'super_admin', { active: false }), /Yönetici hesabına/);
    // başka SA'nın yalnız "kendi alanları" (ad, özet) da sahibe özel (mutasyon kontrolünde kapsanmayan dal)
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa3}`, u.sa2!, 'super_admin', { full_name: 'Baskasi' }), /Yönetici hesabına/);
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa3}`, u.sa2!, 'super_admin', { daily_digest_enabled: false }), /Yönetici hesabına/);
    // merge-upsert ile sahibin satırını ezmek
    await rej(await req('POST', '/rest/v1/profiles', u.sa2!, 'super_admin', { id: u.sa, email: 'x@test.invalid', role: 'crew', full_name: 'X' },
      { Prefer: 'resolution=merge-duplicates,return=representation' }), /yalnız sahip|Sahibin hesabına|duplicate key/);
    // (REST bugün merge-duplicates'i düz INSERT olarak çalıştırıyor: PK çakışması; sahibin satırı değişmedi)
    expect((await db`select full_name, role::text from profiles where id = ${u.sa}::uuid`)[0].role).toBe('super_admin');
    // SA rolüyle yeni profil
    await rej(await req('POST', '/rest/v1/profiles', u.sa2!, 'super_admin', { id: randomUUID(), email: `n-${TAG}@test.invalid`, role: 'super_admin', full_name: 'N' }), /yalnız sahip/);
    // profil silme
    await rej(await req('DELETE', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin'), /yalnız sahip/);
    // ortak tekne ataması
    await rej(await req('POST', '/rest/v1/boat_assignments', u.sa2!, 'super_admin', { boat_id: alpha, user_id: u.sa2, role: 'partner' }), /yalnız sahip/);
    // tekne silme
    await rej(await req('DELETE', `/rest/v1/boats?id=eq.${alpha}`, u.sa2!, 'super_admin'), /Tekneyi yalnız sahip/);
    // sahte owner_undo olayı
    await rej(await req('POST', '/rest/v1/activity_events', u.sa2!, 'super_admin', { user_id: u.sa, event_type: 'owner_undo', category: 'critical', points: 0 }), /yalnız sahibin geri alması/);
    // ayar tabloları
    await rej(await req('POST', '/rest/v1/app_config', u.sa2!, 'super_admin', { key: `v.${TAG}`, value: '1' }), /Sistem ayarlarını/);
    // geçmiş ve sahip kaydı REST'ten görünmez
    expect((await req('GET', '/rest/v1/crm_owner', u.sa2!, 'super_admin')).status).toBe(400);
    expect((await req('GET', '/rest/v1/change', u.sa2!, 'super_admin')).status).not.toBe(200);
    // şifre sıfırlama: sahip, başka SA, ortak → 403 owner_only; kaptan → 200
    for (const t of [u.sa, u.sa3, u.partner, u.accountant]) {
      const r = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: t, new_password: 'yeni-sifre-12345' });
      expect(r, String(t)).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    }
    expect((await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.captain, new_password: 'yeni-sifre-12345' })).status).toBe(200);
    // kilit açma (Sürüm 3, OWN-R7): sahip / SA / ortak hedefi sahip dışı SA'ya 403; kaptan açık; sahip her hedefi açar
    for (const t of [u.sa, u.sa3, u.partner]) {
      expect(await req('POST', '/functions/v1/admin-unlock-login', u.sa2!, 'super_admin', { user_id: t }), `unlock ${t}`).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    }
    expect((await req('POST', '/functions/v1/admin-unlock-login', u.sa2!, 'super_admin', { user_id: u.captain })).status).toBe(200);
    expect((await req('POST', '/functions/v1/admin-unlock-login', u.sa!, 'super_admin', { user_id: u.sa3 })).status).toBe(200);
    // /owner/* sahip dışına kapalı (oku + geri al)
    for (const [m, p, b] of [['GET', 'changes'], ['GET', 'tables'], ['GET', 'denied'], ['POST', 'undo/preview', { change_id: 1 }],
      ['POST', 'undo', { change_id: 1, preview_token: '0'.repeat(64), force: true }]] as Array<[string, string, unknown?]>) {
      const r = await req(m, `/functions/v1/owner/${p}`, u.sa2!, 'super_admin', b);
      expect(r, p).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    }
    for (const r of [u.partner, u.captain, u.crew]) {
      expect((await req('GET', '/functions/v1/owner/changes', r!, 'partner')).status).toBe(403);
    }
    expect((await req('GET', '/functions/v1/owner/me', u.sa2!, 'super_admin')).body).toEqual({ owner_layer: 'on', configured: true, is_owner: false, owner_user_id: u.sa });
    expect((await req('GET', '/functions/v1/owner/me', u.crew!, 'crew')).body).toEqual({ owner_layer: 'on', configured: true, is_owner: false });
    // GET denied yanıt biçimi: actor bir NESNE ({id, role}). FE (OwnerHistory.tsx DeniedTab) actor'ı dize sanıp
    // d.actor.slice(0, 8) çağırıyor → bulgu B-3. Burada yalnız API biçimi sabitlenir.
    const dl = await O('GET', 'denied?limit=5');
    expect(dl.status).toBe(200);
    expect(dl.body.items[0].actor).toMatchObject({ id: expect.any(String) });
    expect(typeof dl.body.items[0].actor).toBe('object');
    // sahip kendini kilitleyemez
    await rej(await req('PATCH', `/rest/v1/profiles?id=eq.${u.sa}`, u.sa!, 'super_admin', { active: false }), /pasif, rolsüz/);
    // geçmiş: hiçbir başarısız deneme profiles/boats'ta satır bırakmadı, retler denied_attempt'te
    const den = suJson<any[]>(`select coalesce(json_agg(d order by d.id), '[]') from audit.denied_attempt d where d.id > ${d0}`);
    expect(den.length).toBeGreaterThanOrEqual(10);
    expect(den.every((d: any) => d.actor_id === u.sa2 || d.actor_id === u.sa || [u.partner, u.captain, u.crew].includes(d.actor_id))).toBe(true);
    expect(JSON.stringify(den)).not.toContain('yeni-sifre');
    expect(suJson<number>(`select count(*) from audit.change where row_key = '${u.crew}' and table_name = 'profiles' and tx_time > now() - interval '5 minutes' and op <> 'U'`)).toBe(0);
    // şifre değeri geçmişte yok
    expect(suJson<number>(`select count(*) from audit.change where (coalesce(old_values::text,'') || coalesce(new_values::text,'')) like '%argon2%'`)).toBe(0);
  });

  it('V-8 admin-set-password: hedef id BÜYÜK harfle → (Sürüm 3) kanonik id ile kapıda 403 owner_only; şifre değişmez', async () => {
    const before = (await db`select password_hash from auth.users where id = ${u.sa3}::uuid`)[0].password_hash;
    for (const t of [u.sa3!, u.partner!, u.sa!]) {
      const r = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: t.toUpperCase(), new_password: 'yeni-sifre-12345' });
      expect(r.status, t).toBe(403);
    }
    expect((await db`select password_hash from auth.users where id = ${u.sa3}::uuid`)[0].password_hash).toBe(before);
  });

  it('B-2 / OWN-R2: büyük harf 403 owner_only + ret kaydı; süslü / tiresiz biçim 400 (sahip hedefi dahil)', async () => {
    (await import('../owner/denied.js'))._resetDenied(); // süreç içi 60 sn tekilleştirmesi: önceki testlerin aynı (aktör|hedef) retleri sayılmasın
    const n0 = suJson<number>(`select count(*) from audit.denied_attempt where actor_id = '${u.sa2}' and target = 'fn:admin-set-password'`);
    const r = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.partner!.toUpperCase(), new_password: 'yeni-sifre-12345' });
    expect(r).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    expect(suJson<number>(`select count(*) from audit.denied_attempt where actor_id = '${u.sa2}' and target = 'fn:admin-set-password'`)).toBe(n0 + 1);
    const ownerHash = (await db`select password_hash from auth.users where id = ${u.sa}::uuid`)[0].password_hash;
    for (const bad of [`{${u.sa}}`, u.sa!.replace(/-/g, ''), `{${u.sa!.toUpperCase()}}`]) {
      const x = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: bad, new_password: 'yeni-sifre-12345' });
      expect(x.status, bad).toBe(400);
    }
    expect((await db`select password_hash from auth.users where id = ${u.sa}::uuid`)[0].password_hash).toBe(ownerHash);
  });

  it('V-7 sahip olumlu yolu HTTP: tayfayı ortak yapar ve geri alır (geçmişten)', async () => {
    const p = await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa!, 'super_admin', { role: 'partner' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const ch = lastChange('profiles', u.crew!, 'U');
    expect(ch).toMatchObject({ actor_id: u.sa, changed_cols: ['role'] });
    const { ap } = await undo({ change_id: ch.id });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select role::text from profiles where id = ${u.crew}::uuid`)[0].role).toBe('crew');
  });
});
