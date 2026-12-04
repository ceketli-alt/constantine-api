/**
 * SPEC-FIN F3 uçtan uca (PARCA-F3 §7.3): gerçek server.ts (FIN_CONFLICT=on, OWNER_LAYER=on, RLS_MODE=shadow) + atılabilir PG
 * (0032 + 0033). fin/conflict uçları; REST PATCH ve RPC approve_booking çakışmada 400 + Türkçe mesaj (500 DEĞİL, yetki
 * hatası değil); acente onayı API'nin talep GUC'uyla geçer; Google içe aktarma çakışanı kaydedip işaretler; fin/status.
 * Dosya sonunda F3 kaldırılır.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL, openPg } from './docs-pg-helpers.js';
import { suJson } from './owner-pg-helpers.js';
import { FIN_PG_ENABLED, loadFinFx, type FinFx } from './fin-pg-helpers.js';
import { installConflict, uninstallConflict, farDay, newBk, clearBuffers } from './fin-conflict-helpers.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL',
  'FIN_LEDGER', 'FIN_CONFLICT', 'RLS_SHADOW_SAMPLE', 'FIN_CANCEL'] as const;
const saved: Record<string, string | undefined> = {};

describe.skipIf(!FIN_PG_ENABLED)('F3 uçtan uca (server.ts + PG, FIN_CONFLICT=on, RLS_MODE=shadow)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sql: Awaited<ReturnType<typeof openPg>>;
  let appSqlEnd: () => Promise<void>;
  let fx: FinFx;
  const logs: string[] = [];
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const call = async (method: string, path: string, uid: string | null, role: string, body?: unknown) => {
    const h: Record<string, string> = {};
    if (uid) h.Authorization = `Bearer ${await tok(uid, role)}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }));
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, body: ct.includes('json') ? await r.json() as any : await r.text() };
  };

  beforeAll(async () => {
    uninstallConflict();
    installConflict(true);
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.FIN_CONFLICT = 'on';
    process.env.OWNER_LAYER = 'on';
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '1';
    const cap = (...a: unknown[]) => { logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    vi.spyOn(console, 'error').mockImplementation(cap);
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    appSqlEnd = () => dbm.sql.end({ timeout: 5 });
    sql = await openPg(2);
    fx = await loadFinFx(sql);
    clearBuffers();
  });

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 5 });
      await appSqlEnd?.();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
      if (FIN_PG_ENABLED) uninstallConflict();
    }
  });

  it('status conflict=true; check 200; override kaptan 403 + Türkçe mesaj + ret kaydı; ayarlar ortak 403, SA 200', async () => {
    const s = await call('GET', '/functions/v1/fin/status', fx.u.crew, 'crew');
    expect([s.status, s.body.conflict, s.body.ledger]).toEqual([200, true, false]);
    const D = farDay(801);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2, guest: 'FX CF API GİZLİ' });
    const c = await call('POST', '/functions/v1/fin/conflict/check', fx.u.captain, 'captain',
      { boat_id: fx.alpha, date: D, start_time: '11:00', duration_hours: 1 });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ would_block: true, can_override: false, buffer_min: 15, nearest: `${D}T12:15`, past: false });
    expect(c.body.hits[0]).toMatchObject({ source: 'booking', label: 'tur', guest_name: 'FX CF API GİZLİ' });
    expect(c.body.calendar).toHaveProperty('stale');
    const before = suJson<number>(`select count(*) from audit.denied_attempt where constraint_name = 'crm_guard_fin_role'`) ?? 0;
    const o = await call('POST', '/functions/v1/fin/conflict/override', fx.u.captain, 'captain',
      { boat_id: fx.alpha, date: D, start_time: '11:00', duration_hours: 1, reason: 'müşteri istedi' });
    expect(o.status).toBe(403);
    expect(o.body).toEqual({ error: 'forbidden', code: 'forbidden', message: 'Çakışmayı yalnız yönetici ya da teknenin ortağı aşabilir.' });
    expect(suJson<number>(`select count(*) from audit.denied_attempt where constraint_name = 'crm_guard_fin_role'`)).toBeGreaterThan(before);
    expect((await call('GET', '/functions/v1/fin/conflict/settings', fx.u.partner, 'partner')).status).toBe(403);
    const st = await call('GET', '/functions/v1/fin/conflict/settings', fx.u.sa, 'super_admin');
    expect([st.status, st.body.default]).toEqual([200, 15]);
    expect(logs.join('\n')).not.toContain('GİZLİ');
  });

  it('REST PATCH çakışan saat → 400 rest_error + Türkçe mesaj (500 değil); yetki hatası değil', async () => {
    const D = farDay(802);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const x = await newBk(sql, { boat: fx.alpha, date: D, start: '14:00', dur: 2 });
    const n = logs.length;
    const p = await call('PATCH', `/rest/v1/bookings?id=eq.${x}`, fx.u.partner, 'partner', { start_time: '11:00' });
    expect(p.status).toBe(400);
    expect(p.body.code).toBe('rest_error');
    expect(p.body.message).toMatch(/^Çakışma: bu teknede .* 10:00–12:00 dolu \(tur\)\. Tur arası tampon 15 dk\. En yakın boş saat: 12:15\./);
    expect((await sql`select to_char(start_time, 'HH24:MI') as t from bookings where id = ${x}::uuid`)[0]!.t).toBe('14:00');
    expect(logs.slice(n).some((l) => l.startsWith('[rls-shadow]'))).toBe(false);
    // kaptan da (gölge oynatma crm_rest altında) aynı iş kuralı hatasını alır, izin hatası değil
    const k = await call('PATCH', `/rest/v1/bookings?id=eq.${x}`, fx.u.captain, 'captain', { start_time: '11:30' });
    expect([k.status, k.body.code]).toEqual([400, 'rest_error']);
    expect(k.body.message).toMatch(/^Çakışma: /);
    // not düzenlemesi geçer
    const ok = await call('PATCH', `/rest/v1/bookings?id=eq.${x}`, fx.u.captain, 'captain', { notes: 'F3 not' });
    expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
  });

  it('RPC approve_booking çakışan → 400 rpc_error + aynı mesaj; ortağın izniyle 200', async () => {
    const D = farDay(803);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const req = await newBk(sql, { boat: fx.alpha, date: D, start: '11:00', dur: 1, approval: 'pending', status: 'draft' });
    const r = await call('POST', '/rest/v1/rpc/approve_booking', fx.u.partner, 'partner', { p_id: req });
    expect([r.status, r.body.code]).toEqual([400, 'rpc_error']);
    expect(r.body.message).toMatch(/^Çakışma: /);
    const o = await call('POST', '/functions/v1/fin/conflict/override', fx.u.partner, 'partner',
      { boat_id: fx.alpha, date: D, start_time: '11:00', duration_hours: 1, reason: 'müşteri iki tur istedi' });
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    const r2 = await call('POST', '/rest/v1/rpc/approve_booking', fx.u.partner, 'partner', { p_id: req });
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect((await sql`select approval_status from bookings where id = ${req}::uuid`)[0]!.approval_status).toBe('approved');
  });

  it('RPC approve_agency_request (başka çakışma yok) → 200: API talep GUC\'unu kurdu (GUC\'suz DB\'de reddedilirdi)', async () => {
    const D = farDay(804);
    const [ag] = await sql`select id::text from agencies limit 1`;
    let agency = ag?.id as string | undefined;
    if (!agency) { agency = randomUUID(); await sql`insert into agencies(id, name) values (${agency}::uuid, 'FX CF Acente')`; }
    const rq = randomUUID();
    await sql`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count)
              values (${rq}::uuid, ${agency}::uuid, ${fx.alpha}::uuid, ${D}::date, '18:00', 2, 4)`;
    const r = await call('POST', '/rest/v1/rpc/approve_agency_request', fx.u.partner, 'partner',
      { p_request_id: rq, p_total_price: 700, p_channel_id: null, p_user_id: fx.u.partner });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await sql`select status from agency_requests where id = ${rq}::uuid`)[0]!.status).toBe('converted');
  });

  it('Google içe aktarma: çakışan satır kaydedilir ve işaretlenir (source import)', async () => {
    const D = farDay(805);
    await newBk(sql, { boat: fx.alpha, date: D, start: '10:00', dur: 2 });
    const ev = `fx-cf-${randomUUID()}`;
    const r = await call('POST', '/functions/v1/google-calendar-import', fx.u.partner, 'partner', { imports: [{
      boat_id: fx.alpha, date: D, start_time: '10:30', duration_hours: 2, guest_name: 'FX CF içe', google_event_id: ev,
      google_calendar_id: 'fx-cf-cal', contact: null, product_id: null, channel_id: null, package_id: null, our_share: 0,
      total_price: 0, adult: 1, child: 0, infant: 0, notes: null }] });
    expect(r.status).toBe(200);
    expect(r.body.failed).toEqual([]);
    expect(r.body.created).toHaveLength(1);
    expect(suJson<string[]>(`select json_agg(source) from fin.booking_conflict where booking_id = '${r.body.created[0]}'`)).toEqual(['import']);
  });

  it('0032 kaldırılınca status conflict=false (FE eski ekranlarda kalır)', async () => {
    uninstallConflict();
    const s = await call('GET', '/functions/v1/fin/status', fx.u.crew, 'crew');
    expect([s.status, s.body.conflict]).toEqual([200, false]);
    installConflict(true);
  });
});
