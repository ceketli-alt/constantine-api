/**
 * SPEC-OWNER Sürüm 2 §12 E-1 + O-5 (kısmi) — uçtan uca: gerçek server.ts + atılabilir PG kümesi, OWNER_LAYER=on.
 * Sahip akışı (liste → detay → önizleme → uygula → takvim → yeniden yap), sahip dışı SA'nın 403'leri ve denied_attempt
 * satırları, REST retlerinin kodları (off 400 / enforce 403 + mesaj), rıza reddi (422 + reason), admin-set-password ve
 * settlement-transfer'in geçmişteki aktör / köken etiketi. Uygulama bağlantısı constantine_user (süper kullanıcı değil).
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

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER E-1 uçtan uca (gerçek server.ts + PG)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const req = async (method: string, path: string, sub: string, role: string, body?: unknown) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${await tok(sub, role)}` };
    let b: string | undefined;
    if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; headers.Prefer = 'return=representation'; }
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers, body: b }));
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.OWNER_LAYER = 'on';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    for (const r of await db`select id::text as id, split_part(split_part(email, '@', 1), '-', 2) as tag from profiles where email like 'fx-%@example.invalid'`) u[r.tag] = r.id;
    u.sa2 = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`own-e2e-${u.sa2.slice(0, 8)}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', full_name = 'E2E Yonetici' where id = ${u.sa2}::uuid`;
    clearOwner();
    setOwner(u.sa!);
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await db`delete from tasks where title like 'E2E%'`;
      await db`delete from partner_transactions where note = 'E2E'`;
      await db`delete from auth.users where id = ${u.sa2}::uuid`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  it('sahip akışı: liste → detay → önizleme → uygula → takvim → yeniden yap', async () => {
    const id = randomUUID();
    const p = await req('POST', '/rest/v1/tasks', u.sa2!, 'super_admin', { id, title: 'E2E-1', boat_id: (await db`select id from boats where name = 'FX-ALPHA'`)[0].id });
    expect(p.status).toBe(201);
    expect((await req('PATCH', `/rest/v1/tasks?id=eq.${id}`, u.sa2!, 'super_admin', { title: 'E2E-yanlis' })).status).toBe(200);
    const me = await req('GET', '/functions/v1/owner/me', u.sa!, 'super_admin');
    expect(me.body).toEqual({ owner_layer: 'on', configured: true, is_owner: true, owner_user_id: u.sa });
    const list = await req('GET', `/functions/v1/owner/changes?table=tasks&row_key=${id}`, u.sa!, 'super_admin');
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: any) => i.op)).toEqual(['U', 'I']);
    const ch = list.body.items[0];
    expect(ch.actor).toMatchObject({ id: u.sa2, kind: 'user' });
    const det = await req('GET', `/functions/v1/owner/changes/${ch.id}`, u.sa!, 'super_admin');
    expect(det.body.change.new_values).toEqual({ title: 'E2E-yanlis' });
    expect(det.body.current).toEqual({ title: 'E2E-yanlis' });
    const tx = await req('GET', `/functions/v1/owner/tx/${ch.txid}`, u.sa!, 'super_admin');
    expect(tx.body.items).toHaveLength(1);
    const tables = await req('GET', '/functions/v1/owner/tables', u.sa!, 'super_admin');
    expect(tables.body.items.find((t: any) => t.table === 'leads').system_noise_cols).toContain('score');
    const pv = await req('POST', '/functions/v1/owner/undo/preview', u.sa!, 'super_admin', { change_id: ch.id });
    expect(pv.status).toBe(200);
    expect(pv.body.plan[0]).toMatchObject({ action: 'update', set: { title: { from: 'E2E-yanlis', to: 'E2E-1' } } });
    expect(pv.body.plan[0]._x).toBeUndefined();
    const un = await req('POST', '/functions/v1/owner/undo', u.sa!, 'super_admin', { change_id: ch.id, preview_token: pv.body.preview_token, reason: 'yanlış başlık' });
    expect(un.status, JSON.stringify(un.body)).toBe(200);
    expect((await db`select title from tasks where id = ${id}::uuid`)[0].title).toBe('E2E-1');
    const cal = await req('POST', `/functions/v1/owner/undo/${un.body.batch_id}/calendar`, u.sa!, 'super_admin');
    expect(cal).toEqual({ status: 200, body: { results: [] } });
    expect(suJson(`select count(*) from audit.undo_calendar where batch_id = ${un.body.batch_id}`)).toBe(1);
    const again = await req('POST', '/functions/v1/owner/undo/preview', u.sa!, 'super_admin', { change_id: ch.id });
    expect(again).toEqual({ status: 409, body: { error: 'conflict', code: 'already_undone' } });
    // yeniden yap = geri almanın geri alınması
    const newId = un.body.applied[0].new_change_ids[0];
    const pv2 = await req('POST', '/functions/v1/owner/undo/preview', u.sa!, 'super_admin', { change_id: newId });
    const redo = await req('POST', '/functions/v1/owner/undo', u.sa!, 'super_admin', { change_id: newId, preview_token: pv2.body.preview_token });
    expect(redo.status).toBe(200);
    expect((await db`select title from tasks where id = ${id}::uuid`)[0].title).toBe('E2E-yanlis');
    const st = await req('GET', `/functions/v1/owner/changes?table=tasks&row_key=${id}&status=active&op=U`, u.sa!, 'super_admin');
    expect(st.body.items.map((i: any) => i.id)).toContain(ch.id);
  });

  it('sahip dışı SA: 403 owner_only ve denied_attempt satırı; REST reddi off 400 / enforce 403 + mesaj + ret kaydı', async () => {
    const before = suJson<number>('select coalesce(max(id), 0) from audit.denied_attempt');
    expect((await req('GET', '/functions/v1/owner/changes', u.sa2!, 'super_admin')).body).toMatchObject({ code: 'owner_only' });
    const off = await req('PATCH', `/rest/v1/profiles?id=eq.${u.crew}`, u.sa2!, 'super_admin', { role: 'super_admin' });
    expect(off).toEqual({ status: 400, body: { code: 'rest_error', message: 'Yönetici, ortak ve muhasebeci rolünü yalnız sahip verebilir ya da alabilir.' } });
    process.env.RLS_MODE = 'enforce';
    process.env.RLS_ENFORCE_TABLES = 'profiles';
    try {
      const enf = await req('PATCH', `/rest/v1/profiles?id=eq.${u.partner}`, u.sa2!, 'super_admin', { active: false });
      expect(enf.status).toBe(403);
      expect(enf.body).toMatchObject({ code: 'forbidden', constraint: 'crm_guard_owner_priv_profile', message: 'Ortak ve muhasebeci hesabını yalnız sahip açıp kapatabilir.' });
    } finally {
      delete process.env.RLS_MODE; delete process.env.RLS_ENFORCE_TABLES;
    }
    const rows = suJson<any[]>(`select json_agg(d order by d.id) from audit.denied_attempt d where d.id > ${before}`);
    expect(rows.map((r) => [r.kind, r.target, r.constraint_name, r.actor_id])).toEqual([
      ['fn', 'fn:owner/changes', 'owner_only', u.sa2],
      ['rest', 'profiles', 'crm_guard_owner_role', u.sa2],
      ['rest', 'profiles', 'crm_guard_owner_priv_profile', u.sa2],
    ]);
    expect((await req('GET', '/functions/v1/owner/denied', u.sa!, 'super_admin')).body.items[0]).toMatchObject({ constraint: 'crm_guard_owner_priv_profile' });
  });

  it('rıza reddi API\'de 422 + reason', async () => {
    const lead = randomUUID();
    await db`insert into leads(id, type, segment, company_name, source) values (${lead}::uuid, 'agency', 'other', 'E2E', 'test')`;
    try {
      await req('PATCH', `/rest/v1/leads?id=eq.${lead}`, u.partner!, 'partner', { status: 'opted_out' });
      const c = suJson<any>(`select to_json(c) from audit.change c where table_name = 'leads' and row_key = '${lead}' and op = 'U' order by id desc limit 1`);
      const r = await req('POST', '/functions/v1/owner/undo/preview', u.sa!, 'super_admin', { change_id: c.id });
      expect(r).toEqual({ status: 422, body: { error: 'unprocessable', code: 'not_undoable', reason: 'consent', change_id: c.id, table: 'leads' } });
    } finally {
      await db`delete from leads where id = ${lead}::uuid`;
    }
  });

  it('O-5: admin-set-password ve settlement-transfer geçmişte kullanıcı + fn: kökeniyle; ortak hedefi sahip dışına 403', async () => {
    const m0 = suJson<number>('select coalesce(max(id), 0) from audit.change');
    const deny = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.partner, new_password: 'yeni-sifre-123' });
    expect(deny).toMatchObject({ status: 403, body: { code: 'owner_only' } });
    const ok = await req('POST', '/functions/v1/admin-set-password', u.sa2!, 'super_admin', { user_id: u.captain, new_password: 'yeni-sifre-123' });
    expect(ok.status).toBe(200);
    const pw = suJson<any>(`select to_json(c) from audit.change c where c.id > ${m0} and table_name = 'users' and row_key = '${u.captain}'`);
    expect(pw).toMatchObject({ actor_id: u.sa2, actor_kind: 'user', origin: 'fn:admin-set-password', redacted_cols: ['password_hash'] });
    const tr = await req('POST', '/functions/v1/settlement-transfer', u.partner!, 'partner', { payer_id: u.partner, payee_id: u.sa, amount_try: 10, note: 'E2E' });
    expect(tr.status, JSON.stringify(tr.body)).toBe(200);
    const pt = suJson<any>(`select to_json(c) from audit.change c where c.id > ${m0} and table_name = 'partner_transactions' and op = 'I'`);
    expect(pt).toMatchObject({ actor_id: u.partner, actor_kind: 'user', origin: 'fn:settlement-transfer' });
  });

  it('crm_owner REST\'ten okunamaz/yazılamaz (SA dahil)', async () => {
    expect((await req('GET', '/rest/v1/crm_owner', u.sa!, 'super_admin')).status).toBe(400);
    expect((await req('POST', '/rest/v1/crm_owner', u.sa!, 'super_admin', { user_id: u.sa2 })).status).toBe(400);
  });
});
