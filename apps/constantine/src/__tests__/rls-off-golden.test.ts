/**
 * SPEC-P7 §11 — "off" golden snapshot (Vayo bit-aynılığı).
 *
 * RLS_MODE, RLS_FN_CHECKS, RLS_RPC_CHECKS, RLS_GATE_TRANSITION ve RPC_ALLOWLIST TANIMSIZKEN
 * gerçek server.ts uygulamasının (Hono app; serve() sahte, port açılmaz) şu yüzeylerdeki
 * davranışı kilitlenir: /rest/v1/:table, /rest/v1/rpc/:fn ve bir grup /functions/v1 rotası.
 * Kilitlenen: status, gövde (ham metin), header'lar, withRequestContext'e giden ctx/opts,
 * transaction içinde çalışan SQL metni + parametreleri (applyRequestContext'in set_config'leri dahil),
 * global `sql` çağrıları ve logger dışındaki console satırları.
 *
 * Snapshot P7 kodu gelmeden ÖNCE, P7 öncesi kodla üretildi. P7 sonrası bu dosya ve snapshot
 * DEĞİŞMEDEN geçmeli: off'ta yeni kod yolu (kimlik sorgusu, gövde okuma, log) çalışmaz.
 * Snapshot güncellemek (`vitest -u`) off davranışını değiştirmek demektir; yapılmaz.
 *
 * Test yalnız public yüzeye bağlı: HTTP istekleri server.ts'in app.fetch'ine gider. İşleyici
 * modülleri (google-calendar, settlement, ...) yerine gövdeyi okuyup aynen yansıtan sahteler
 * konur (gerçek modül export'ları korunur, yalnız handler'lar değişir). Gerçek DB yok.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { SignJWT } from 'jose';

// ── Paylaşılan sahte durum (vi.mock fabrikaları hoist edildiği için vi.hoisted içinde) ──
const H = vi.hoisted(() => {
  type Rec = Record<string, unknown>;
  const state = {
    fetch: null as null | ((req: Request) => Promise<Response>),
    /** global `sql` çağrıları (P7 kimlik sorgusu buraya düşerdi; off'ta REST/RPC'de 0 olmalı). */
    globalSql: [] as Rec[],
    /** withRequestContext çağrıları. */
    wrc: [] as Array<{ ctx: unknown; opts: unknown; trace: Rec[] }>,
    /** Geçerli senaryonun tx yanıtları. */
    tx: {} as TxScenario,
    /** Sahte işleyicilerin gördüğü (gövde vb.). */
    handlerSeen: [] as Rec[],
    sendTestEmailCalls: [] as unknown[],
  };
  interface TxScenario {
    /** Asıl sorgunun (SELECT/INSERT/UPDATE/DELETE/RPC) döndüreceği satırlar. */
    rows?: unknown[];
    /** count(*) sorgusunun sonucu. */
    count?: number;
    /** Asıl sorgu bu hatayla düşer. */
    error?: Record<string, unknown> & { message: string };
  }

  // Sabit, belirlenimci satırlar (Date + geçersiz Date safeStringify'ı da kilitler).
  const DEFAULT_SELECT_ROWS = () => [
    { id: 'r1', boat_id: 'b1', start_time: new Date('2026-12-01T10:00:00.000Z'), tour_date: '2026-12-01', amount: 150 },
    { id: 'r2', boat_id: 'b2', start_time: new Date('invalid'), tour_date: '2026-12-02', amount: 0 },
  ];

  function fakeTx(trace: Rec[]) {
    const mk = (prefix: string): any => {
      const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
        trace.push({ tag: prefix + strings.join('$?'), values });
        if (strings.join('').includes('app_is_admin')) return Promise.resolve([{ a: false }]);
        return Promise.resolve([]);
      };
      tag.unsafe = (text: string, params?: unknown[], options?: unknown) => {
        trace.push({ unsafe: prefix + text, params, options });
        if (/^\s*(SET|RESET|SAVEPOINT|ROLLBACK)/i.test(text) || /set_config/.test(text)) return Promise.resolve([]);
        if (/count\(\*\)/i.test(text)) return Promise.resolve([{ count: state.tx.count ?? 2 }]);
        if (state.tx.error) return Promise.reject(Object.assign(new Error(state.tx.error.message), state.tx.error));
        if (state.tx.rows) return Promise.resolve(state.tx.rows);
        if (/^SELECT public\."/.test(text)) return Promise.resolve([{ result: { ok: true, n: 1 } }]);
        if (/^(INSERT|UPDATE|DELETE)/.test(text)) return Promise.resolve([{ id: 'r1', status: 'confirmed', updated_at: new Date('2026-12-01T09:00:00.000Z') }]);
        return Promise.resolve(DEFAULT_SELECT_ROWS());
      };
      tag.savepoint = async (fn: (sp: unknown) => Promise<unknown>) => {
        trace.push({ savepoint: prefix });
        return fn(mk(prefix + 'sp: '));
      };
      return tag;
    };
    return mk('');
  }

  // Global sql: P7 öncesi yalnız admin-* rotaları server.ts'te global sql kullanır.
  const USERS: Record<string, { role: string; active: boolean }> = {
    '00000000-0000-0000-0000-0000000000a1': { role: 'super_admin', active: true },
    '00000000-0000-0000-0000-0000000000b1': { role: 'partner', active: true },
    '00000000-0000-0000-0000-0000000000c1': { role: 'crew', active: true },
    '00000000-0000-0000-0000-0000000000d1': { role: 'captain', active: false },
  };
  const globalSql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.globalSql.push({ text, values });
    const u = USERS[String(values[0])];
    if (/boat_assignments/.test(text)) {   // P7 kimlik sorgusu (off'ta hiç gelmemeli)
      return Promise.resolve(u ? [{ role: u.role, active: u.active, sva: false, asg: [] }] : []);
    }
    if (/app_guard_version/.test(text)) return Promise.resolve([{ v: 2 }]);
    if (/FROM profiles/.test(text)) return Promise.resolve(u ? [{ role: u.role }] : []);
    if (/FROM auth\.users/.test(text)) return Promise.resolve([{ id: values[0], email: 'target@test.invalid' }]);
    return Promise.resolve([]);
  };
  globalSql.unsafe = (text: string, params?: unknown[]) => { state.globalSql.push({ unsafe: text, params }); return Promise.resolve([]); };
  globalSql.json = (v: unknown) => ({ __json: v });
  globalSql.begin = async (fn: (tx: unknown) => Promise<unknown>) => { state.globalSql.push({ begin: true }); return fn(fakeTx([])); };
  globalSql.end = async () => {};

  /** Gövdeyi okuyup yansıtan sahte işleyici. mode: işleyicinin gövdeyi nasıl okuduğu. */
  const echo = (name: string, mode: 'none' | 'json' | 'text' | 'form' = 'none') => async (c: any) => {
    let body: unknown = null;
    if (mode === 'json') {
      try { body = await c.req.json(); } catch { body = '<json_error>'; }
    } else if (mode === 'text') {
      body = await c.req.text();
    } else if (mode === 'form') {
      const f = await c.req.parseBody();
      body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'string' ? v : `<file ${(v as File).name} ${(v as File).size}>`]));
    }
    const seen = {
      h: name, method: c.req.method, path: c.req.path, query: c.req.query(),
      ct: c.req.header('content-type') ?? null, body,
      role: c.get('auth')?.role ?? null,
      fnGateOk: c.get('fnGateOk') ?? null,   // P7: off'ta set edilmez
    };
    state.handlerSeen.push(seen);
    return c.json(seen, 200);
  };
  return { state, fakeTx, globalSql, echo };
});

// ── Modül sahteleri ──
vi.mock('../load-env.js', () => ({}));   // .env okunmaz (canlı değerler teste sızmasın)
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => {
    H.state.fetch = opts.fetch;            // port açılmaz, açılış callback'i (worker/cron) çağrılmaz
    return { close: (cb?: () => void) => cb?.() };
  },
}));
vi.mock('../db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db.js')>();
  return {
    ...real,
    sql: H.globalSql,
    withRequestContext: async (ctx: any, fn: (tx: unknown) => Promise<unknown>, opts?: any) => {
      const trace: Record<string, unknown>[] = [];
      H.state.wrc.push({ ctx, opts, trace });
      const tx = H.fakeTx(trace);
      await real.applyRequestContext(tx, ctx, opts);   // gerçek set_config dizisi izde görünsün
      return fn(tx);
    },
  };
});
vi.mock('../email-webhook.js', async (o) => ({ ...(await o<object>()), handleResendWebhook: H.echo('email-webhook', 'text') }));
vi.mock('../email-inbound.js', async (o) => ({ ...(await o<object>()), handleResendInbound: H.echo('email-inbound', 'text') }));
vi.mock('../email-send.js', async (o) => ({ ...(await o<object>()), handleEmailSend: H.echo('email-send', 'json') }));
vi.mock('../unsubscribe.js', async (o) => ({ ...(await o<object>()), handleUnsubscribe: H.echo('unsubscribe', 'none') }));
vi.mock('../reply-classify.js', async (o) => ({ ...(await o<object>()), handleReplyClassify: H.echo('reply-classify', 'json') }));
vi.mock('../reply-draft.js', async (o) => ({ ...(await o<object>()), handleReplyDraft: H.echo('reply-draft', 'json') }));
vi.mock('../icebreaker.js', async (o) => ({ ...(await o<object>()), handleGenerateIcebreaker: H.echo('generate-icebreaker', 'json') }));
vi.mock('../iys-check.js', async (o) => ({ ...(await o<object>()), handleIysCheck: H.echo('iys-check', 'json') }));
vi.mock('../agency-panel.js', async (o) => ({ ...(await o<object>()), handleAgencyPanel: H.echo('agency-panel', 'none') }));
vi.mock('../boat-onboarding.js', async (o) => ({ ...(await o<object>()), handleBoatOnboarding: H.echo('boat-onboarding', 'form') }));
vi.mock('../agency-forward-notify.js', async (o) => ({ ...(await o<object>()), handleAgencyForwardNotify: H.echo('agency-forward-notify', 'json') }));
vi.mock('../sales-enrollment.js', async (o) => ({ ...(await o<object>()), handleEnrollLeads: H.echo('enroll-leads', 'json') }));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({
  ...(await o<object>()),
  startCronScheduler: () => {}, stopCronScheduler: () => {},
  runOverdueTick: async () => ({ ok: true }), runRecurringTick: async () => ({ ok: true, tasks: 0, expenses: 0 }),
}));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));
vi.mock('../cron-warmup-tick.js', async (o) => ({ ...(await o<object>()), handleWarmupTick: H.echo('cron-tick-warmup') }));
vi.mock('../cron-recompute-scores.js', async (o) => ({ ...(await o<object>()), handleRecomputeScores: H.echo('cron-recompute-scores') }));
vi.mock('../cron-daily-digest.js', async (o) => ({ ...(await o<object>()), handleCronDailyDigest: H.echo('cron-daily-digest') }));
vi.mock('../cron-weekly-digest.js', async (o) => ({ ...(await o<object>()), handleCronWeeklyDigest: H.echo('cron-weekly-digest') }));
vi.mock('../daily-digest.js', async (o) => ({ ...(await o<object>()), handleDailyDigest: H.echo('daily-digest') }));
vi.mock('../wp-send.js', async (o) => ({ ...(await o<object>()), handleWpSend: H.echo('wp-send', 'json') }));
vi.mock('../wp-webhook.js', async (o) => ({ ...(await o<object>()), handleWpWebhook: H.echo('wp-webhook', 'text') }));
vi.mock('../mail-metrics.js', async (o) => ({
  ...(await o<object>()),
  handleMailMetrics: H.echo('mail-metrics'), handleMailHealth: H.echo('mail-health'), handleMailEvents: H.echo('mail-events'),
}));
vi.mock('../settlement.js', async (o) => ({
  ...(await o<object>()),
  handleSettlementSnapshot: H.echo('settlement-snapshot', 'json'),
  handleSettlementTransfer: H.echo('settlement-transfer', 'json'),
  handleSettlementTransferDelete: H.echo('settlement-transfer-delete', 'none'),
}));
vi.mock('../google-oauth.js', async (o) => ({ ...(await o<object>()), handleGoogleOAuthCallback: H.echo('google-oauth-callback', 'none') }));
vi.mock('../google-calendar.js', async (o) => ({
  ...(await o<object>()),
  handleCalendarPull: H.echo('google-calendar-pull', 'json'),
  handleCalendarPush: H.echo('google-calendar-push', 'json'),
  handleCalendarImport: H.echo('google-calendar-import', 'json'),
  handleCalendarBackfill: H.echo('google-calendar-backfill', 'json'),
}));
vi.mock('../partner-calendar-sync.js', async (o) => ({ ...(await o<object>()), handlePartnerCalendarSync: H.echo('partner-calendar-sync', 'json') }));
vi.mock('../constantine-sync.js', async (o) => ({
  ...(await o<object>()),
  handleConstantineSyncProvision: H.echo('constantine-sync-provision', 'json'),
  handleConstantineSyncRun: H.echo('constantine-sync-run', 'json'),
}));
vi.mock('../resend-send.js', async (o) => ({
  ...(await o<object>()),
  sendTestEmail: async (to: string) => { H.state.sendTestEmailCalls.push(to); return { id: 'test-1', status: 'queued' }; },
  sendEmail: async () => ({ id: 'x', status: 'queued' }),
}));

// ── Kurulum: bayraklar ve allowlist TANIMSIZ (api-vayo ve bugünkü Constantine) ──
const OFF_KEYS = [
  'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_GATE_TRANSITION', 'RPC_ALLOWLIST',
  'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RLS_SHADOW_TIMEOUT_MS', 'CORS_ORIGINS',
  'DOCS_STORE',
  'AUTH_2FA', 'AUTH_2FA_KEY_FILE', 'AUTH_2FA_KEY_ID',
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of OFF_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }

const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
await import('../server.js');
const appFetch = H.state.fetch!;

afterAll(() => {
  // server.ts'in kaydettiği sinyal dinleyicileri test sürecinde kalmasın
  for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
  for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
  for (const k of OFF_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

// ── Kimlikler (belirlenimci JWT: sabit iat/exp → `raw` her koşuda aynı) ──
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
async function token(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
}
type RoleKey = 'SA' | 'partner' | 'crew' | 'pasif' | 'service_role' | 'anon';
const TOKENS: Record<RoleKey, string | null> = {
  SA: await token({ sub: '00000000-0000-0000-0000-0000000000a1', email: 'sa@test.invalid', role: 'super_admin' }),
  partner: await token({ sub: '00000000-0000-0000-0000-0000000000b1', email: 'partner@test.invalid', role: 'partner' }),
  crew: await token({ sub: '00000000-0000-0000-0000-0000000000c1', email: 'crew@test.invalid', role: 'crew' }),
  // pasif: JWT hâlâ geçerli (captain), DB'de active=false. Off'ta DB okunmadığı için JWT rolüyle geçer.
  pasif: await token({ sub: '00000000-0000-0000-0000-0000000000d1', email: 'pasif@test.invalid', role: 'captain' }),
  service_role: await token({ role: 'service_role', iss: 'supabase' }),
  anon: null,
};
const ROLES: RoleKey[] = ['SA', 'partner', 'crew', 'pasif', 'service_role', 'anon'];

// ── İstek + kayıt ──
interface Case {
  name: string;
  role: RoleKey;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;            // nesne → JSON.stringify; string/Blob → aynen
  tx?: { rows?: unknown[]; count?: number; error?: Record<string, unknown> & { message: string } };
  /** Bu istekte beklenen global sql çağrı sayısı (P7 öncesi server.ts kodundan). Varsayılan 0. */
  globalSql?: number;
}

let logs: string[] = [];
const ANSI = /\x1b\[[0-9;]*m/g;
beforeEach(() => {
  H.state.globalSql.length = 0;
  H.state.wrc.length = 0;
  H.state.handlerSeen.length = 0;
  H.state.sendTestEmailCalls.length = 0;
  H.state.tx = {};
  logs = [];
  const cap = (lvl: string) => (...a: unknown[]) => {
    const line = a.map((x) => (x instanceof Error ? `Error(${x.message})` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ').replace(ANSI, '');
    if (/^\s*(<--|-->)\s/.test(line)) return;   // hono/logger satırı (süre içerir)
    logs.push(`${lvl}: ${line}`);
  };
  vi.spyOn(console, 'log').mockImplementation(cap('log'));
  vi.spyOn(console, 'warn').mockImplementation(cap('warn'));
  vi.spyOn(console, 'error').mockImplementation(cap('error'));
  vi.spyOn(console, 'info').mockImplementation(cap('info'));
});
afterEach(() => { vi.restoreAllMocks(); });

async function run(k: Case) {
  H.state.tx = k.tx ?? {};
  const headers: Record<string, string> = { ...(k.headers ?? {}) };
  const t = TOKENS[k.role];
  if (t) headers.Authorization = `Bearer ${t}`;
  let body: RequestInit['body'];
  if (k.body !== undefined) {
    if (typeof k.body === 'string' || k.body instanceof Blob) body = k.body as RequestInit['body'];
    else { body = JSON.stringify(k.body); if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'; }
  }
  const res = await appFetch(new Request(`http://api.test${k.path}`, { method: k.method, headers, body }));
  const text = k.method === 'HEAD' ? '' : await res.text();
  const hdrs = [...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b));
  // ctx.jwt = doğrulanmış payload'ın JSON'u; belirlenimci ama uzun → etiket.
  const label = (ctx: any) => ctx && ({ ...ctx, jwt: ctx.jwt === undefined ? undefined : `<jwt:${k.role}>` });
  return {
    request: `${k.method} ${k.path} as ${k.role}`,
    status: res.status,
    headers: Object.fromEntries(hdrs),
    body: text,
    db: H.state.wrc.map((w) => ({ ctx: label(w.ctx), opts: w.opts, trace: w.trace })),
    globalSql: [...H.state.globalSql],
    handler: [...H.state.handlerSeen],
    sendTestEmail: [...H.state.sendTestEmailCalls],
    logs: [...logs],
  };
}

/** Her golden isteğin ortak değişmezleri: opts yok, savepoint/rol değişimi yok, global sql beklenen kadar. */
function assertOffInvariants(k: Case, out: Awaited<ReturnType<typeof run>>) {
  for (const w of H.state.wrc) {
    expect(w.opts, `${out.request}: withRequestContext opts`).toBeUndefined();
    const flat = JSON.stringify(w.trace);
    expect(flat, `${out.request}: savepoint/rol`).not.toMatch(/savepoint|SET LOCAL ROLE|RESET ROLE|cy\.rls|cy\.rpc_checks|app_is_admin|app_rpc_check/);
  }
  expect(out.globalSql.length, `${out.request}: global sql çağrı sayısı`).toBe(k.globalSql ?? 0);
  // P7 kimlik sorgusu (profiles ⋈ boat_assignments) ve guard sürümü off'ta hiç çalışmaz.
  expect(JSON.stringify(out.globalSql)).not.toMatch(/boat_assignments|app_guard_version/);
  // off'ta yeni etiketli log yok.
  expect(out.logs.join('\n')).not.toMatch(/\[rls-|role_unavailable/);
  for (const s of out.handler) expect((s as any).fnGateOk, `${out.request}: fnGateOk`).toBeNull();
}

async function golden(k: Case) {
  const out = await run(k);
  assertOffInvariants(k, out);
  expect(out).toMatchSnapshot();
}

const J = { 'Content-Type': 'application/json' };
const REP = { ...J, Prefer: 'return=representation' };
const OBJ = { Accept: 'application/vnd.pgrst.object+json' };
const BID = 'c1000000-0000-0000-0000-000000000001';

// admin-* rotaları server.ts'te kendi global sql sorgularını yapar (P7 öncesi kod): girişli
// kullanıcıda 1 (rol), SA'da 3 (rol + hedef + denetim satırı). service_role'de userId yok → 0.
const adminSql = (r: RoleKey) => (r === 'SA' ? 3 : r === 'anon' || r === 'service_role' ? 0 : 1);

// ── 1. Rol matrisi: her rol için aynı çekirdek istekler ──
const MATRIX: Array<(r: RoleKey) => Case> = [
  (r) => ({ name: 'GET nested filtreli + count + Range', role: r, method: 'GET',
    path: '/rest/v1/bookings?select=*,boats(name)&boats.name=eq.Tuana&status=eq.confirmed&order=start_time.desc,boats.name.asc&limit=5',
    headers: { Prefer: 'count=exact', Range: '0-4' } }),
  (r) => ({ name: 'HEAD count', role: r, method: 'HEAD', path: '/rest/v1/bookings?select=id&boat_id=eq.b1', headers: { Prefer: 'count=exact' }, tx: { count: 7 } }),
  (r) => ({ name: 'POST düz', role: r, method: 'POST', path: '/rest/v1/bookings', headers: REP, body: { boat_id: 'b1', guest_count: 4, status: 'pending' } }),
  (r) => ({ name: 'PATCH id', role: r, method: 'PATCH', path: '/rest/v1/bookings?id=eq.r1', headers: J, body: { notes: 'n' } }),
  (r) => ({ name: 'DELETE id', role: r, method: 'DELETE', path: '/rest/v1/bookings?id=eq.r1' }),
  (r) => ({ name: 'GET public_boats', role: r, method: 'GET', path: '/rest/v1/public_boats?select=id,name' }),
  (r) => ({ name: 'RPC heartbeat', role: r, method: 'POST', path: '/rest/v1/rpc/heartbeat', body: { p_seconds_delta: 60 } }),
  (r) => ({ name: 'RPC record_collection', role: r, method: 'POST', path: '/rest/v1/rpc/record_collection', body: { p_booking_id: BID, p_mode: 'full', p_amount: 150, p_method: 'cash' } }),
  (r) => ({ name: 'fn google-calendar-push', role: r, method: 'POST', path: '/functions/v1/google-calendar-push', body: { booking_id: BID, action: 'upsert' } }),
  (r) => ({ name: 'fn google-calendar-import', role: r, method: 'POST', path: '/functions/v1/google-calendar-import', body: { imports: [{ boat_id: 'b1', events: [] }, { boat_id: '' }] } }),
  (r) => ({ name: 'fn reply-classify (onlyRoles SALES)', role: r, method: 'POST', path: '/functions/v1/reply-classify', body: { message_id: 'm1' } }),
  (r) => ({ name: 'fn cron-overdue (onlyRoles ADMIN)', role: r, method: 'POST', path: '/functions/v1/cron-overdue' }),
  (r) => ({ name: 'fn admin-unlock-login', role: r, method: 'POST', path: '/functions/v1/admin-unlock-login', body: { user_id: '00000000-0000-0000-0000-0000000000c1' }, globalSql: adminSql(r) }),
  (r) => ({ name: 'fn settlement-snapshot', role: r, method: 'POST', path: '/functions/v1/settlement-snapshot', body: { month: '2026-11' } }),
  (r) => ({ name: 'fn email-test', role: r, method: 'POST', path: '/functions/v1/email-test', body: { to: 'x@test.invalid' } }),
  (r) => ({ name: 'fn google-calendar-pull', role: r, method: 'POST', path: '/functions/v1/google-calendar-pull', body: { boat_id: 'b1' } }),
];

describe('off golden: rol matrisi (SA, partner, crew, pasif, service_role, anonim)', () => {
  for (const mk of MATRIX) {
    for (const r of ROLES) {
      const k = mk(r);
      it(`${k.name} [${r}]`, () => golden(k));
    }
  }
});

// ── 2. REST ayrıntıları ──
const REST: Case[] = [
  // GET
  { name: 'GET or + and + jsonb', role: 'partner', method: 'GET', path: '/rest/v1/leads?select=id,name&or=(status.eq.new,status.eq.open)&and=(score.gte.10)&custom_fields->>src=eq.web&order=created_at.desc&offset=10&limit=10' },
  { name: 'GET gömme leads(*) (yalnız ana tablo)', role: 'crew', method: 'GET', path: '/rest/v1/bookings?select=*,leads(*)' },
  { name: 'GET gömme boats!inner(*)', role: 'crew', method: 'GET', path: '/rest/v1/bookings?select=id,boats!inner(*)&boats.owner_id=eq.u1' },
  { name: 'GET single 1 satır', role: 'partner', method: 'GET', path: '/rest/v1/bookings?select=*&id=eq.r1', headers: OBJ, tx: { rows: [{ id: 'r1' }] } },
  { name: 'GET single 0 satır → 406', role: 'partner', method: 'GET', path: '/rest/v1/bookings?select=*&id=eq.r9', headers: OBJ, tx: { rows: [] } },
  { name: 'GET single 2 satır → 406', role: 'partner', method: 'GET', path: '/rest/v1/bookings?select=*', headers: OBJ },
  { name: 'GET count=exact 0 satır', role: 'crew', method: 'GET', path: '/rest/v1/time_off?select=*', headers: { Prefer: 'count=exact' }, tx: { rows: [], count: 0 } },
  { name: 'GET anon bookings → 403', role: 'anon', method: 'GET', path: '/rest/v1/bookings?select=*' },
  { name: 'HEAD anon public_boats', role: 'anon', method: 'HEAD', path: '/rest/v1/public_boats?select=id', headers: { Prefer: 'count=exact' }, tx: { count: 12 } },
  { name: 'GET deleted_records crew → 403', role: 'crew', method: 'GET', path: '/rest/v1/deleted_records?select=*' },
  { name: 'GET deleted_records SA', role: 'SA', method: 'GET', path: '/rest/v1/deleted_records?select=*', tx: { rows: [] } },
  { name: 'POST deleted_records SA → 403', role: 'SA', method: 'POST', path: '/rest/v1/deleted_records', headers: J, body: { x: 1 } },
  { name: 'GET pg_stat_activity (bugün açık)', role: 'crew', method: 'GET', path: '/rest/v1/pg_stat_activity?select=*', tx: { rows: [] } },
  { name: 'GET pg_settings', role: 'partner', method: 'GET', path: '/rest/v1/pg_settings?select=name', tx: { rows: [] } },
  { name: 'GET __proto__', role: 'crew', method: 'GET', path: '/rest/v1/__proto__?select=*', tx: { rows: [] } },
  { name: 'GET constructor', role: 'crew', method: 'GET', path: '/rest/v1/constructor?select=*', tx: { rows: [] } },
  { name: 'GET bilinmeyen tablo', role: 'partner', method: 'GET', path: '/rest/v1/not_a_table?select=*', tx: { error: { message: 'relation "not_a_table" does not exist', code: '42P01' } } },
  { name: 'geçersiz tablo adı → 400', role: 'crew', method: 'GET', path: '/rest/v1/bad-name?select=*' },
  { name: 'PUT → 405', role: 'partner', method: 'PUT', path: '/rest/v1/bookings?id=eq.r1', headers: J, body: { a: 1 } },
  // POST
  { name: 'POST merge + on_conflict', role: 'partner', method: 'POST', path: '/rest/v1/profiles?on_conflict=id', headers: { ...J, Prefer: 'resolution=merge-duplicates,return=representation' }, body: { id: 'p1', full_name: 'X' } },
  { name: 'POST ignore-duplicates', role: 'partner', method: 'POST', path: '/rest/v1/boat_assignments', headers: { ...J, Prefer: 'resolution=ignore-duplicates' }, body: [{ user_id: 'u1', boat_id: 'b1', role: 'crew' }, { user_id: 'u2', boat_id: 'b1', role: 'captain' }] },
  { name: 'POST representation yok → 201 boş', role: 'crew', method: 'POST', path: '/rest/v1/time_off', headers: J, body: { start_date: '2026-12-10', end_date: '2026-12-11' } },
  { name: 'POST single 1 satır', role: 'crew', method: 'POST', path: '/rest/v1/time_off', headers: { ...REP, ...OBJ }, body: { start_date: '2026-12-10' } },
  { name: 'POST single 2 satır → 406', role: 'crew', method: 'POST', path: '/rest/v1/time_off', headers: { ...REP, ...OBJ }, body: [{ a: 1 }, { a: 2 }], tx: { rows: [{ id: 1 }, { id: 2 }] } },
  { name: 'POST bozuk JSON → 400', role: 'crew', method: 'POST', path: '/rest/v1/time_off', headers: J, body: '{bozuk' },
  { name: 'POST anon → 403', role: 'anon', method: 'POST', path: '/rest/v1/agency_requests', headers: J, body: { a: 1 } },
  // PATCH
  { name: 'PATCH id + nested filtre', role: 'crew', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r1&boats.owner_id=eq.u1', headers: J, body: { notes: 'n' } },
  { name: 'PATCH yalnız nested filtre', role: 'partner', method: 'PATCH', path: '/rest/v1/bookings?boats.owner_id=eq.u1', headers: J, body: { notes: 'n' } },
  { name: 'PATCH representation', role: 'partner', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r1', headers: REP, body: { status: 'confirmed' } },
  { name: 'PATCH 0 satır representation → []', role: 'crew', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r9', headers: REP, body: { notes: 'n' }, tx: { rows: [] } },
  { name: 'PATCH 0 satır single → 406', role: 'crew', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r9', headers: { ...REP, ...OBJ }, body: { notes: 'n' }, tx: { rows: [] } },
  { name: 'PATCH 0 satır (204)', role: 'crew', method: 'PATCH', path: '/rest/v1/expenses?id=in.(r8,r9)', headers: J, body: { amount: 1 }, tx: { rows: [] } },
  { name: 'PATCH single 1 satır', role: 'partner', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r1', headers: { ...REP, ...OBJ }, body: { notes: 'n' } },
  // DELETE
  { name: 'DELETE representation', role: 'partner', method: 'DELETE', path: '/rest/v1/boat_photos?id=eq.r1', headers: { Prefer: 'return=representation' } },
  { name: 'DELETE 0 satır', role: 'crew', method: 'DELETE', path: '/rest/v1/boat_photos?id=eq.r9', tx: { rows: [] } },
  { name: 'DELETE 0 satır representation', role: 'crew', method: 'DELETE', path: '/rest/v1/boat_photos?id=eq.r9', headers: { Prefer: 'return=representation' }, tx: { rows: [] } },
  { name: 'DELETE single 1 satır', role: 'partner', method: 'DELETE', path: '/rest/v1/boat_photos?id=eq.r1', headers: { Prefer: 'return=representation', ...OBJ } },
  { name: 'DELETE filtresiz', role: 'partner', method: 'DELETE', path: '/rest/v1/boat_photos' },
  { name: 'DELETE yalnız nested filtre', role: 'partner', method: 'DELETE', path: '/rest/v1/boat_photos?boats.owner_id=eq.u1' },
  // tx hataları (off: hepsi 400 rest_error, mesaj aynen)
  { name: 'tx 42501 crm_guard_*', role: 'crew', method: 'PATCH', path: '/rest/v1/bookings?id=eq.r1', headers: J, body: { price: 1 },
    tx: { error: { message: 'Bu alanı değiştirme yetkin yok.', code: '42501', constraint_name: 'crm_guard_bookings_q2_columns', column_name: 'price', routine: 'exec_stmt_raise' } } },
  { name: 'tx 42501 crm_guard_* POST', role: 'pasif', method: 'POST', path: '/rest/v1/bookings', headers: REP, body: { boat_id: 'b9' },
    tx: { error: { message: 'Hesabın aktif değil.', code: '42501', constraint_name: 'crm_guard_inactive', routine: 'exec_stmt_raise' } } },
  { name: 'tx 42501 RLS', role: 'crew', method: 'POST', path: '/rest/v1/expenses', headers: J, body: { amount: 5 },
    tx: { error: { message: 'new row violates row-level security policy for table "expenses"', code: '42501', routine: 'ExecWithCheckOptions' } } },
  { name: 'tx 42501 grant yok (GET)', role: 'crew', method: 'GET', path: '/rest/v1/leads?select=*',
    tx: { error: { message: 'permission denied for table leads', code: '42501', routine: 'aclcheck_error' } } },
  { name: 'tx 23505', role: 'partner', method: 'POST', path: '/rest/v1/boat_assignments', headers: J, body: { user_id: 'u1', boat_id: 'b1' },
    tx: { error: { message: 'duplicate key value violates unique constraint "boat_assignments_user_id_boat_id_key"', code: '23505', constraint_name: 'boat_assignments_user_id_boat_id_key' } } },
  { name: 'tx 23514', role: 'partner', method: 'PATCH', path: '/rest/v1/profiles?id=eq.p1', headers: J, body: { role: 'x' },
    tx: { error: { message: 'new row for relation "profiles" violates check constraint "profiles_perm_check"', code: '23514', constraint_name: 'profiles_perm_check' } } },
  { name: 'tx 42501 DELETE', role: 'crew', method: 'DELETE', path: '/rest/v1/bookings?id=eq.r1',
    tx: { error: { message: 'Silme yalnız yöneticiye açık.', code: '42501', constraint_name: 'crm_guard_bookings_delete', routine: 'exec_stmt_raise' } } },
];

describe('off golden: REST ayrıntıları', () => {
  for (const k of REST) it(`${k.name} [${k.role}]`, () => golden(k));
});

// ── 3. RPC ayrıntıları ──
const RPC: Case[] = [
  { name: 'RPC geçersiz ad → 400', role: 'crew', method: 'POST', path: '/rest/v1/rpc/bad-fn', body: {} },
  { name: 'RPC allowlist yok: _restore_archived_row çağrılabilir', role: 'crew', method: 'POST', path: '/rest/v1/rpc/_restore_archived_row', body: { p_id: 1 } },
  { name: 'RPC haritada olmayan ad', role: 'partner', method: 'POST', path: '/rest/v1/rpc/not_in_map_fn', body: {} },
  { name: 'RPC SA-only ad (send_collection_alerts) crew', role: 'crew', method: 'POST', path: '/rest/v1/rpc/send_collection_alerts', body: {} },
  { name: 'RPC A(partner) ad (approve_booking) crew', role: 'crew', method: 'POST', path: '/rest/v1/rpc/approve_booking', body: { p_booking_id: BID } },
  { name: 'RPC pasif current_user_role', role: 'pasif', method: 'POST', path: '/rest/v1/rpc/current_user_role', body: {}, tx: { rows: [{ result: 'captain' }] } },
  { name: 'RPC argüman adı enjeksiyonu → 400', role: 'partner', method: 'POST', path: '/rest/v1/rpc/heartbeat', body: { 'x;drop': 1 } },
  { name: 'RPC dizi gövde → 400', role: 'partner', method: 'POST', path: '/rest/v1/rpc/heartbeat', body: [1, 2] },
  { name: 'RPC bozuk JSON gövde → argümansız', role: 'crew', method: 'POST', path: '/rest/v1/rpc/heartbeat', headers: J, body: '{bozuk' },
  { name: 'RPC gövdesiz', role: 'crew', method: 'POST', path: '/rest/v1/rpc/complete_past_bookings' },
  { name: 'RPC sonuç null', role: 'crew', method: 'POST', path: '/rest/v1/rpc/log_login', body: {}, tx: { rows: [{ result: null }] } },
  { name: 'RPC sonuç dizi', role: 'partner', method: 'POST', path: '/rest/v1/rpc/check_booking_conflicts', body: { p_boat_id: 'b1', p_date: '2026-12-05' }, tx: { rows: [{ result: [{ id: 'r1' }] }] } },
  { name: 'RPC 42501 crm_rpc_* → 403', role: 'crew', method: 'POST', path: '/rest/v1/rpc/record_collection', body: { p_booking_id: BID },
    tx: { error: { message: 'İptal edilmiş rezervasyona tahsilat girilemez.', code: '42501', constraint_name: 'crm_rpc_collection_cancelled', routine: 'exec_stmt_raise' } } },
  { name: 'RPC eski 42501 → 400 rpc_error', role: 'crew', method: 'POST', path: '/rest/v1/rpc/approve_booking', body: { p_booking_id: BID },
    tx: { error: { message: 'not authorized for this boat', code: '42501', routine: 'exec_stmt_raise' } } },
  { name: 'RPC 22P02 → 400', role: 'partner', method: 'POST', path: '/rest/v1/rpc/approve_booking', body: { p_booking_id: 'nope' },
    tx: { error: { message: 'invalid input syntax for type uuid: "nope"', code: '22P02' } } },
  { name: 'RPC GET → 404 (yalnız POST kayıtlı)', role: 'partner', method: 'GET', path: '/rest/v1/rpc/heartbeat' },
];

describe('off golden: RPC ayrıntıları', () => {
  for (const k of RPC) it(`${k.name} [${k.role}]`, () => golden(k));
});

// ── 4. /functions/v1 ayrıntıları ──
// Sabit sınırlı multipart (FormData'nın rastgele boundary'si snapshot'ı oynatırdı).
const MP_BOUNDARY = '----golden-boundary-0001';
const MP_BODY = [
  `--${MP_BOUNDARY}`, 'Content-Disposition: form-data; name="action"', '', 'upload-photo',
  `--${MP_BOUNDARY}`, 'Content-Disposition: form-data; name="token"', '', 'tok',
  `--${MP_BOUNDARY}`, 'Content-Disposition: form-data; name="file"; filename="p.jpg"', 'Content-Type: image/jpeg', '', 'abcd',
  `--${MP_BOUNDARY}--`, '',
].join('\r\n');

const FN: Case[] = [
  { name: 'fn liste', role: 'anon', method: 'GET', path: '/functions/v1/' },
  { name: 'fn bilinmeyen', role: 'crew', method: 'POST', path: '/functions/v1/nope', body: { a: 1 } },
  { name: 'fn bilinmeyen alt yol', role: 'crew', method: 'GET', path: '/functions/v1/nope/deeper' },
  { name: 'fn email-webhook (open, ham gövde)', role: 'anon', method: 'POST', path: '/functions/v1/email-webhook', headers: { 'Content-Type': 'application/json', 'svix-id': 'msg_1', 'svix-signature': 'v1,abc' }, body: '{"type":"email.delivered","data":{"id":"e1"}}' },
  { name: 'fn email-inbound (open)', role: 'anon', method: 'POST', path: '/functions/v1/email-inbound', headers: J, body: '{"from":"a@test.invalid"}' },
  { name: 'fn unsubscribe GET (open)', role: 'anon', method: 'GET', path: '/functions/v1/unsubscribe?t=tok' },
  { name: 'fn wp-webhook (open)', role: 'anon', method: 'POST', path: '/functions/v1/wp-webhook', headers: { 'Content-Type': 'text/plain' }, body: 'raw=1' },
  { name: 'fn agency-panel GET (open)', role: 'anon', method: 'GET', path: '/functions/v1/agency-panel?token=tok&month=2026-12' },
  { name: 'fn boat-onboarding multipart (open)', role: 'anon', method: 'POST', path: '/functions/v1/boat-onboarding', headers: { 'Content-Type': `multipart/form-data; boundary=${MP_BOUNDARY}` }, body: MP_BODY },
  { name: 'fn email-send (sales, onlyRoles yok)', role: 'crew', method: 'POST', path: '/functions/v1/email-send', body: { to: 'x@test.invalid', subject: 's' } },
  { name: 'fn iys-check partner', role: 'partner', method: 'POST', path: '/functions/v1/iys-check', body: { phone: '+900000000000' } },
  { name: 'fn iys-check crew → 403', role: 'crew', method: 'POST', path: '/functions/v1/iys-check', body: { phone: '+900000000000' } },
  { name: 'fn mail-health GET crew → 403', role: 'crew', method: 'GET', path: '/functions/v1/mail-health' },
  { name: 'fn mail-metrics GET crew', role: 'crew', method: 'GET', path: '/functions/v1/mail-metrics?days=7' },
  { name: 'fn cron-recurring partner → 403', role: 'partner', method: 'POST', path: '/functions/v1/cron-recurring' },
  { name: 'fn cron-recurring SA', role: 'SA', method: 'POST', path: '/functions/v1/cron-recurring' },
  { name: 'fn daily-digest crew → 403', role: 'crew', method: 'POST', path: '/functions/v1/daily-digest' },
  { name: 'fn admin-set-password crew → 403', role: 'crew', method: 'POST', path: '/functions/v1/admin-set-password', body: { user_id: 'u', new_password: 'abcdefgh' }, globalSql: 1 },
  { name: 'fn admin-set-password anon → 401', role: 'anon', method: 'POST', path: '/functions/v1/admin-set-password', body: {} },
  { name: 'fn admin%2Dunlock-login crew (router çözer)', role: 'crew', method: 'POST', path: '/functions/v1/admin%2Dunlock-login', body: { user_id: 'u' }, globalSql: 1 },
  { name: 'fn admin%2dunlock-login crew', role: 'crew', method: 'POST', path: '/functions/v1/admin%2dunlock-login', body: { user_id: 'u' }, globalSql: 1 },
  { name: 'fn admin-unlock-login bozuk JSON SA', role: 'SA', method: 'POST', path: '/functions/v1/admin-unlock-login', headers: J, body: '{bozuk', globalSql: 1 },
  { name: 'fn push text/plain gövde', role: 'crew', method: 'POST', path: '/functions/v1/google-calendar-push', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ booking_id: BID, action: 'delete' }) },
  { name: 'fn push content-type yok', role: 'crew', method: 'POST', path: '/functions/v1/google-calendar-push', body: new Blob([JSON.stringify({ booking_id: BID.toUpperCase(), action: 'DELETE' })]) },
  { name: 'fn push bozuk JSON', role: 'partner', method: 'POST', path: '/functions/v1/google-calendar-push', headers: J, body: '{bozuk' },
  { name: 'fn push {uuid} biçimi', role: 'pasif', method: 'POST', path: '/functions/v1/google-calendar-push', body: { booking_id: `{${BID}}`, action: 'delete' } },
  { name: 'fn import imports dizi değil', role: 'crew', method: 'POST', path: '/functions/v1/google-calendar-import', body: { imports: 'x' } },
  { name: 'fn backfill crew', role: 'crew', method: 'POST', path: '/functions/v1/google-calendar-backfill', body: {} },
  { name: 'fn partner-calendar-sync crew', role: 'crew', method: 'POST', path: '/functions/v1/partner-calendar-sync', body: {} },
  { name: 'fn constantine-sync-run partner', role: 'partner', method: 'POST', path: '/functions/v1/constantine-sync-run', body: {} },
  { name: 'fn oauth init=1 crew', role: 'crew', method: 'GET', path: '/functions/v1/google-oauth-callback?init=1&boat_id=b1' },
  { name: 'fn oauth init=1 boş onboarding_token', role: 'crew', method: 'GET', path: '/functions/v1/gmail-oauth-callback?init=1&onboarding_token=' },
  { name: 'fn oauth callback anon', role: 'anon', method: 'GET', path: '/functions/v1/google-oauth-callback?code=c&state=s' },
  { name: 'fn settlement-transfer POST crew', role: 'crew', method: 'POST', path: '/functions/v1/settlement-transfer', body: { amount: 10 } },
  { name: 'fn settlement-transfer DELETE partner', role: 'partner', method: 'DELETE', path: '/functions/v1/settlement-transfer/t1' },
  { name: 'fn settlement-transfer DELETE crew', role: 'crew', method: 'DELETE', path: '/functions/v1/settlement-transfer/t1' },
  { name: 'fn OPTIONS preflight', role: 'anon', method: 'OPTIONS', path: '/functions/v1/google-calendar-push',
    headers: { Origin: 'https://crm.test.invalid', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } },
  { name: 'fn agency-forward-notify crew', role: 'crew', method: 'POST', path: '/functions/v1/agency-forward-notify', body: { request_id: 'q1' } },
];

describe('off golden: /functions/v1 ayrıntıları', () => {
  for (const k of FN) it(`${k.name} [${k.role}]`, () => golden(k));
});

// ── 5. Diğer yüzeyler: logger/secureHeaders/cors ve 404 off'ta değişmez ──
describe('off golden: genel', () => {
  it('bilinmeyen kök yol 404', () => golden({ name: '404', role: 'crew', method: 'GET', path: '/nope' }));
  it('CORS Origin\'li GET', () => golden({ name: 'cors', role: 'partner', method: 'GET', path: '/rest/v1/boats?select=id', headers: { Origin: 'https://crm.test.invalid' } }));
});
