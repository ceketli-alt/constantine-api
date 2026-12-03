/**
 * @api/constantine — Constantine Yachts CRM backend
 * Port: 4001
 * DB: constantine (Postgres 16, localhost)
 *
 * Supabase drop-in replacement:
 *   /rest/v1/:table  → PostgREST uyumlu CRUD
 *   /rpc/:fn         → Supabase RPC karşılığı (DB function çağrısı)
 *   /auth/v1/token   → password login
 *   /storage/v1/...  → (Faz 2: lokal disk + nginx)
 */
import './load-env.js'; // ← MUST BE FIRST: .env'i tüm diğer import'lardan önce yükler (override:true)
import { Server as HttpServer } from 'node:http'; // kapanışta soket drenajı için (bkz. shutdown)
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { secureHeaders } from 'hono/secure-headers';
import { sql, withRequestContext } from './db.js';
import { authnMiddleware, requireAuth } from './middleware.js';
import { handleRest, rpcRoleGate } from './rest.js';
import { fnAuthz, fnGateBypassesJwt } from './fn-authz.js';
import { parseGateTransition, transitionEnforceOverlap, rpcGateUnmapped } from './rls-gate.js';
// functions-stub.ts kaldırıldı (Faz 4 cleanup, 2026-05-24) — tüm fn'ler artık port edildi
// storage-proxy decommissioned (Faz 4) — nginx artık /storage/v1/* için direkt /var/www/storage'tan serv ediyor
import { handleResendWebhook } from './email-webhook.js';
import { handleResendInbound } from './email-inbound.js';
import { handleEmailSend } from './email-send.js';
import { handleUnsubscribe } from './unsubscribe.js';
import { handleReplyClassify } from './reply-classify.js';
import { handleReplyDraft } from './reply-draft.js';
import { handleGenerateIcebreaker } from './icebreaker.js';
import { handleIysCheck } from './iys-check.js';
import { handleAgencyPanel } from './agency-panel.js';
import { handleBoatOnboarding } from './boat-onboarding.js';
import { handleAgencyForwardNotify } from './agency-forward-notify.js';
import { handleEnrollLeads } from './sales-enrollment.js';
import { startCampaignWorker, stopCampaignWorker } from './campaign-worker.js';
import { startCronScheduler, stopCronScheduler } from './cron-scheduler.js';
import { startMailcowReplyPoller, stopMailcowReplyPoller } from './mailcow-reply-poller.js';
import { handleWarmupTick } from './cron-warmup-tick.js';
import { handleRecomputeScores } from './cron-recompute-scores.js';
import { handleCronDailyDigest } from './cron-daily-digest.js';
import { handleCronWeeklyDigest } from './cron-weekly-digest.js';
import { handleDailyDigest } from './daily-digest.js';
import { handleWpSend } from './wp-send.js';
import { handleWpWebhook } from './wp-webhook.js';
import { handleMailMetrics, handleMailHealth, handleMailEvents } from './mail-metrics.js';
import {
  handleSettlementSnapshot, handleSettlementTransfer, handleSettlementTransferDelete, handlePartnershipSnapshot, handlePartnershipTransfer,
} from './settlement.js';
import { handleGoogleOAuthCallback } from './google-oauth.js';
import { handleCalendarPull, handleCalendarPush, handleCalendarImport, handleCalendarBackfill } from './google-calendar.js';
import { handlePartnerCalendarSync } from './partner-calendar-sync.js';
import { handleConstantineSyncProvision, handleConstantineSyncRun } from './constantine-sync.js';
import { sendTestEmail, sendEmail } from './resend-send.js';
import {
  verifyAnyJWT,
  verifyRefreshToken,
  lookupUserByEmail,
  verifyPassword,
  issueAccessToken,
  issueRefreshToken,
  hashPassword,
  setUserPassword,
} from './auth.js';
import {
  beginAttempt, recordInvalidInput, recordSuccess, unlockAccount, clientIp,
  isValidLoginInput, normEmail, LOGIN_FAILED_MESSAGE, LOGIN_LOCKED_MESSAGE,
} from './login-guard.js';
import { parseRpcAllowlist, isRpcAllowed, mapRpcError } from './rpc-allowlist.js';
import { applyRpcChecks, getRpcCheckMode, getRlsConfig } from './rls.js';
import { docsFlagOn, registerDocsRoutes } from './docs/routes.js';
import { mfaFlagOn, createMfa } from './mfa/index.js';
import { ownerFlagOn, UUID_RE } from './owner/flag.js';
import { registerOwnerRoutes } from './owner/routes.js';
import { logDenied, ownerGuardConstraint } from './owner/denied.js';
import { parseFinFlags } from './fin/flags.js';
import { registerFinRoutes } from './fin/routes.js';
import { handleCutoverSnapshot, cutoverReady } from './fin/cutover.js';
import { UUID_RE as FIN_UUID_RE } from './owner/flag.js';
import { clientBatchHeader } from './rest.js';
import { writePasswordHash } from './auth.js';

// Var olmayan hesapta da Argon2 doğrulaması yapılsın diye (süre farkı olmasın).
const DUMMY_HASH: Promise<string> = hashPassword('login-guard-dummy-' + Math.random());

const PORT = Number(process.env.PORT ?? 4001);
const CORS_ORIGINS = (process.env.CORS_ORIGINS ?? '*').split(',').map((s) => s.trim());

// export: yalnız testler rota listesini (app.routes) ve gerçek kablolamayı okusun diye (SPEC-P7 §6, §11).
export const app = new Hono();
// SPEC-2FA §2.2: AUTH_2FA tanımsız/off → null (rota, sorgu, timer, log yok); tanınmayan değer → throw.
const MFA = mfaFlagOn(process.env) ? createMfa({ env: process.env, sql, buildUser: buildSupabaseUser }) : null;
// SPEC-OWNER §2: OWNER_LAYER tanımsız/off → false (rota, FN_RULES anahtarı, sorgu, log, başlık yok); tanınmayan değer → throw.
const OWNER = ownerFlagOn(process.env);
// SPEC-FIN §2.2: FIN_* tanımsız/off → hepsi false (rota, FN_RULES anahtarı, sorgu, log yok); tanınmayan değer → throw.
const FIN = parseFinFlags(process.env);
app.use('*', logger());
app.use('*', secureHeaders());
app.use('*', cors({
  origin: (origin) => (CORS_ORIGINS.includes('*') || CORS_ORIGINS.includes(origin) ? (origin || '*') : null),
  allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],
  allowHeaders: [
    'Content-Type', 'Authorization', 'apikey',
    'X-Client-Info', 'X-Supabase-Api-Version', 'X-Supabase-Auth',
    'Prefer', 'Range', 'Range-Unit',
    'accept-profile', 'content-profile',
    ...(OWNER ? ['X-Client-Batch'] : []), // SPEC-OWNER §7.3 (kapalıyken liste bugünküyle aynı)
  ],
  exposeHeaders: ['Content-Range'],
  credentials: true,
  maxAge: 600,
}));

// ─────────────────────────────────────────────────────────
// Health
// ─────────────────────────────────────────────────────────
app.get('/health', async (c) => {
  try {
    const rows = await sql`SELECT now() AS t, current_database() AS db, version() AS v`;
    return c.json({
      status: 'ok',
      app: 'constantine',
      db: rows[0]?.db,
      server_time: rows[0]?.t,
      version: String(rows[0]?.v).split(',')[0],
    });
  } catch (e: any) {
    return c.json({ status: 'error', message: e.message }, 503);
  }
});

// ─────────────────────────────────────────────────────────
// Authn middleware (her route'tan önce)
// ─────────────────────────────────────────────────────────
app.use('*', authnMiddleware);

// ─────────────────────────────────────────────────────────
// Auth endpoints — Supabase /auth/v1/* compat
// ─────────────────────────────────────────────────────────

// POST /auth/v1/token?grant_type=(password|refresh_token)
app.post('/auth/v1/token', async (c) => {
  const grant = c.req.query('grant_type');
  let body: any;
  try { body = await c.req.json(); } catch {
    if (grant === 'mfa' && MFA) return MFA.mfaGrant(c, undefined); // SPEC-2FA v3 §6.3 (CONF-03)
    return c.json({ error: 'invalid_request' }, 400);
  }

  // ---------- PASSWORD GRANT ----------
  if (grant === 'password') {
    const { email, password } = body ?? {};
    if (!email || !password) return c.json({ error: 'invalid_request', error_description: 'email + password gerekli' }, 400);

    // Giriş koruması (Karar 10): hesap ve IP sayacı, tek tip hata mesajı.
    // Deneme şifre kontrolünden ÖNCE ve await olmadan sayılır (eşzamanlı istek kapıyı aşamasın).
    const ip = clientIp((n) => c.req.header(n));
    const locked = (retryAfterSec: number) => {
      c.header('Retry-After', String(retryAfterSec));
      return c.json({ error: 'too_many_attempts', error_description: LOGIN_LOCKED_MESSAGE }, 429);
    };
    if (!isValidLoginInput(email, password)) {
      const g = recordInvalidInput(ip);
      if (!g.ok) return locked(g.retryAfterSec);
      return c.json({ error: 'invalid_grant', error_description: LOGIN_FAILED_MESSAGE }, 400);
    }
    const gate = beginAttempt(String(email), ip);
    if (!gate.ok) return locked(gate.retryAfterSec);

    const user = await lookupUserByEmail(normEmail(String(email)));
    // Lokal Argon2 hash check (legacy Supabase fallback kaldırıldı — Faz 4).
    // Hesap yoksa da sahte hash ile doğrulama yapılır: yanıt süresi hesabın varlığını ele vermesin.
    let ok = false;
    if (user?.password_hash && user.password_hash.startsWith('$argon2')) {
      ok = await verifyPassword(String(password), user.password_hash);
    } else {
      await verifyPassword(String(password), await DUMMY_HASH);
    }
    if (!user || !ok) {
      return c.json({ error: 'invalid_grant', error_description: LOGIN_FAILED_MESSAGE }, 400);
    }
    recordSuccess(gate.attempt);
    // Pasif bilgisi yalnız şifreyi bilen kişiye gösterilir.
    if (!user.active) return c.json({ error: 'invalid_grant', error_description: 'Hesap pasif' }, 403);
    let rtExtra;
    if (MFA) { // SPEC-2FA §6.3: 2FA'lıda token yok (401 mfa_required); 2FA'sızda refresh'e gen
      const h = await MFA.afterPassword(c, user);
      if ('response' in h) return h.response;
      rtExtra = h.extra;
    }

    const session = { id: user.id, email: user.email, role: user.role ?? 'authenticated', active: user.active };
    const access_token = await issueAccessToken(session);
    const refresh_token = await issueRefreshToken(session, rtExtra);
    const rows = await sql`
      SELECT u.id, u.email, u.created_at, p.role::text AS role, p.active, p.full_name
      FROM auth.users u
      LEFT JOIN public.profiles p ON p.id = u.id
      WHERE u.id = ${user.id}
    `;
    return c.json({
      access_token,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token,
      user: rows[0] ? buildSupabaseUser(rows[0]) : { id: user.id, email: user.email },
    });
  }

  // ---------- REFRESH TOKEN GRANT ----------
  // Supabase JS client'ı access_token expiry'sine yaklaşırken otomatik çağırır.
  // Backend bunu desteklemezse her ~1 saatte browser logout olur.
  if (grant === 'refresh_token') {
    const refreshTokenIn: string | undefined = body?.refresh_token;
    if (!refreshTokenIn) {
      return c.json({ error: 'invalid_request', error_description: 'refresh_token gerekli' }, 400);
    }
    let payload: Awaited<ReturnType<typeof verifyRefreshToken>>;
    try {
      payload = await verifyRefreshToken(refreshTokenIn);
    } catch (e: any) {
      return c.json({ error: 'invalid_grant', error_description: e?.message ?? 'Refresh token geçersiz' }, 400);
    }
    // User'ı tekrar fetch et — rolünü/aktiflik durumunu kontrol için (revoke desteği)
    const rows = await sql`
      SELECT u.id, u.email, u.created_at, p.role::text AS role, p.active, p.full_name
      FROM auth.users u
      LEFT JOIN public.profiles p ON p.id = u.id
      WHERE u.id = ${payload.sub}
      LIMIT 1
    `;
    const userRow = rows[0] as any;
    if (!userRow) {
      return c.json({ error: 'invalid_grant', error_description: 'Hesap bulunamadı' }, 400);
    }
    if (userRow.active === false) {
      return c.json({ error: 'invalid_grant', error_description: 'Hesap pasif' }, 403);
    }
    let rtExtra;
    if (MFA) { // SPEC-2FA §6.4: oturum nesli + mfa claim'i + auth_time ömrü
      const h = await MFA.onRefresh(c, userRow.id, payload.payload);
      if ('response' in h) return h.response;
      rtExtra = h.extra;
    }
    const session = {
      id: userRow.id,
      email: userRow.email,
      role: userRow.role ?? 'authenticated',
      active: userRow.active !== false,
    };
    const access_token = await issueAccessToken(session);
    // Rotating refresh — her refresh'te yeni token, eskisi (jwt stateless) doğal expire eder.
    const refresh_token = await issueRefreshToken(session, rtExtra);
    return c.json({
      access_token,
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token,
      user: buildSupabaseUser(userRow),
    });
  }

  if (grant === 'mfa' && MFA) return MFA.mfaGrant(c, body); // SPEC-2FA §6.3

  return c.json({ error: 'unsupported_grant_type', error_description: `grant_type=${grant} desteklenmiyor` }, 400);
});

// POST /auth/v1/logout — frontend cookie temizler, biz no-op
app.post('/auth/v1/logout', (c) => c.body(null, 204));

// GET /auth/v1/user — current user (Bearer token)
function buildSupabaseUser(row: any) {
  const now = new Date().toISOString();
  return {
    id: row.id,
    aud: 'authenticated',
    role: 'authenticated', // Supabase auth.role'ü 'authenticated', bizim public.role ayrı
    email: row.email,
    email_confirmed_at: row.created_at ?? now,
    phone: '',
    confirmed_at: row.created_at ?? now,
    last_sign_in_at: now,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {
      email: row.email,
      email_verified: true,
      full_name: row.full_name ?? row.email,
      sub: row.id,
      phone_verified: false,
      role: row.role ?? 'crew', // public.role buraya
    },
    identities: [
      {
        id: row.id,
        user_id: row.id,
        identity_id: row.id,
        identity_data: { email: row.email, email_verified: true, sub: row.id },
        provider: 'email',
        created_at: row.created_at ?? now,
        last_sign_in_at: now,
        updated_at: now,
      },
    ],
    created_at: row.created_at ?? now,
    updated_at: now,
    is_anonymous: false,
  };
}

app.get('/auth/v1/user', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ message: 'Auth gerek', code: 'no_auth' }, 401);
  const rows = await sql`
    SELECT u.id, u.email, u.created_at, p.role::text AS role, p.active, p.full_name
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.id = u.id
    WHERE u.id = ${auth.userId}
  `;
  if (!rows[0]) return c.json({ message: 'User bulunamadı', code: 'not_found' }, 404);
  return c.json(buildSupabaseUser(rows[0]));
});

// ─────────────────────────────────────────────────────────
// /rest/v1/:table — Generic CRUD
// ─────────────────────────────────────────────────────────
const TABLE_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

app.all('/rest/v1/:table', async (c) => {
  const table = c.req.param('table');
  if (!TABLE_RE.test(table)) return c.json({ message: 'invalid table', code: 'bad_request' }, 400);
  return handleRest(c, c.req.method, table);
});

// ─────────────────────────────────────────────────────────
// /rest/v1/rpc/:fn — Postgres function çağrısı
// ─────────────────────────────────────────────────────────
const RPC_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RPC_ALLOWLIST = parseRpcAllowlist(process.env.RPC_ALLOWLIST);

// SPEC-P7 açılış uyarıları (yalnız RLS_MODE ≠ off; off'ta hiçbir satır yazılmaz).
{
  const cfg0 = getRlsConfig();
  if (cfg0.mode !== 'off') {
    if (parseGateTransition(process.env.RLS_GATE_TRANSITION) && transitionEnforceOverlap(cfg0.enforceTables).length > 0) {
      console.warn("[rls] geçiş tablosu enforce listesinde (geçiş hücreleri shadow'a zorlanıyor)");
    }
    const unmapped = rpcGateUnmapped(RPC_ALLOWLIST);
    if (unmapped.length > 0) {
      console.warn(`[rls] RPC_ALLOWLIST'te rol kapısı haritasında olmayan ad: ${unmapped.join(',')} (enforce'ta yalnız SA)`);
    }
  }
}

app.post('/rest/v1/rpc/:fn', async (c) => {
  const fn = c.req.param('fn');
  if (!RPC_RE.test(fn)) return c.json({ message: 'invalid rpc', code: 'bad_request' }, 400);
  const auth = requireAuth(c);
  // 2026-08-19 denetimi: `requireAuth` çağrılıyordu ama DÖNÜŞ DEĞERİ HİÇ KONTROL
  // EDİLMİYORDU — yani anonim bir istek public şemasındaki her fonksiyonu
  // çalıştırabiliyordu. Hassas olanların çoğu kendi içinde `auth.uid()` kontrol
  // ettiği için reddediyordu, ama hepsi değil: `adjust_extra_stock` (SECURITY
  // DEFINER, hiçbir yetki kontrolü yok — stok miktarını değiştirip user_id=NULL
  // hareket satırı yazıyor) ve `notify_unique` (herhangi bir kullanıcının bildirim
  // ziline rastgele içerik enjekte edilebiliyordu) korumasızdı.
  // Frontend'deki TÜM rpc çağrıları giriş arkasında (agency portalı ve kaptan
  // onboarding sayfaları RPC kullanmıyor, kendi tokenli fonksiyon uçlarını kullanıyor).
  if (!auth) return c.json({ message: 'Auth gerek', code: 'unauthorized' }, 401);
  // 2026-11-30: yalnız uygulamanın kullandığı fonksiyonlar çağrılabilir (RPC_ALLOWLIST, .env).
  // Öncesinde giriş yapmış herkes public şemadaki 45 fonksiyonun hepsini çağırabiliyordu;
  // ör. `_restore_archived_row` (arşivden geri yükleme yardımcısı) herhangi bir tabloya
  // istenen satırı yazabiliyordu. Liste yoksa (aynı kodu kullanan başka uygulama) eski davranış.
  if (!isRpcAllowed(fn, RPC_ALLOWLIST)) {
    return c.json({ message: 'Bu fonksiyon çağrılamaz', code: 'forbidden' }, 403);
  }
  // SPEC-P7 §4: RPC rol kapısı — allowlist'ten hemen sonra, gövde ayrıştırılmadan önce.
  // RLS_MODE tanımsız/off → hiçbir şey (kimlik sorgusu yok; api-vayo).
  const rlsCfg = getRlsConfig();
  let rpcIsSA: boolean | undefined;
  if (rlsCfg.mode !== 'off') {
    const g = await rpcRoleGate(c, rlsCfg, auth, fn);
    if ('response' in g) return g.response;
    rpcIsSA = g.isSA;
  }
  let body: Record<string, any> = {};
  try { body = await c.req.json(); } catch {}
  const params = body && typeof body === 'object' ? body : {};
  const argNames = Object.keys(params);
  // Identifier injection guard — argNames double-quoted SQL identifier'a interpolated edilir.
  for (const n of argNames) {
    if (!RPC_RE.test(n)) {
      return c.json({ message: `invalid rpc arg name: ${n}`, code: 'bad_request' }, 400);
    }
  }
  // SPEC-FIN §4.9, PARCA-1 §4.4: hareket kaydı açıkken eski tahsilat yazma RPC'leri durur (DB bekçisi ikinci kez durdurur).
  // "Takibe al" (skip_collection follow_up) ve undo_skip_collection geçer. Bayrak kapalıyken bu blok hiç çalışmaz.
  if (FIN.ledger && (fn === 'record_collection' || (fn === 'skip_collection' && params.p_reason === 'agency'))) {
    console.warn(`[fin] rpc blocked fn=${fn}`);
    return c.json({ message: 'Tahsilatlar artık hareket kaydında. Sayfayı yenileyin.', code: 'fin_ledger_active' }, 409);
  }
  // SPEC-FIN F3 (PARCA-F3 §5.4): onaylanan acente talebi, kendi rezervasyon INSERT'inde "bekleyen talep" olarak sayılmasın
  // (0020 RPC'si booking'i talep hâlâ pending iken yazar). Bayrak kapalıyken null: ek sorgu yok.
  const conflictReq = FIN.conflict && fn === 'approve_agency_request' && typeof params.p_request_id === 'string'
    && FIN_UUID_RE.test(params.p_request_id) ? params.p_request_id.toLowerCase() : null;
  // SPEC-FIN F5 (PARCA-F5 §3.3, S4-1): onaylanan acente talebinin rezervasyonu talebin para birimiyle (€) ve TCMB değerleme
  // kuruyla açılsın. Bayrak kapalıyken GUC yok → 0036 gövdesi sütun varsayılanlarını (TRY / 1 / 0) yazar (bugünkü satır).
  const fxAgency = FIN.fx && fn === 'approve_agency_request';
  const argList = argNames.map((n, i) => `"${n}" => $${i + 1}`).join(', ');
  const sqlText = `SELECT public."${fn}"(${argList}) AS result`;
  const ctx: { userId?: string; role: string; email?: string; jwt?: string; clientBatch?: string } =
    { userId: auth?.userId, role: auth?.role ?? 'anon', email: auth?.email, jwt: auth?.raw };
  if (OWNER) { // SPEC-OWNER §7.3
    const cb = clientBatchHeader(c.req.header('X-Client-Batch'));
    if (cb) ctx.clientBatch = cb;
  }
  // 0020 §6.3: RPC iç kontrolleri (RLS_RPC_CHECKS; tanımsız = off = ek sorgu yok, api-vayo).
  const rpcChecks = getRpcCheckMode();
  try {
    return await withRequestContext(ctx, async (tx) => {
      if (rpcChecks !== 'off') {
        await applyRpcChecks(tx as any, rpcChecks, rlsCfg, auth, fn, params, rpcIsSA);
      }
      if (conflictReq) await (tx as any)`SELECT set_config('cy.fin_conflict_request', ${conflictReq}, true)`;
      if (fxAgency) await (tx as any)`SELECT set_config('cy.fin_fx_agency', 'EUR', true)`;
      const rows = await (tx as any).unsafe(sqlText, argNames.map((n) => params[n]));
      const result = rows[0]?.result;
      // PostgREST: skaler ya da array dönebilir
      return c.json(result ?? null);
    });
  } catch (e: any) {
    console.error(`[rpc] ${fn}:`, e.message);
    if (OWNER) { // SPEC-OWNER §4.4: reddedilen sahip işlemi kaydı (ret yanıtı değişmez)
      const oc = ownerGuardConstraint(e);
      if (oc) await logDenied(auth.userId, auth.role, 'rpc', `rpc:${fn}`, oc);
    }
    // 42501 + crm_rpc_* (0020) → 403 forbidden; diğerleri bugünkü gibi 400 rpc_error.
    const { status, body: errBody } = mapRpcError(e);
    return c.json(errBody, status);
  }
});

// ─────────────────────────────────────────────────────────
// /functions/v1/<name> — Edge function: gerçek + stublar
// ─────────────────────────────────────────────────────────
// SPEC-P7 §6: /functions/v1 yetki kapısı. authnMiddleware'den sonra, ilk fonksiyon rotasından önce.
// RLS_FN_CHECKS tanımsız/off → ilk satırı `return next()` (gövde okunmaz, sorgu/log yok).
app.use('/functions/v1/*', fnAuthz);

app.get('/functions/v1/', (c) => c.json({
  ports: [
    'email-send', 'email-inbound', 'email-webhook', 'reply-classify',
    'iys-check', 'agency-panel', 'enroll-leads',
    'cron-tick-warmup', 'cron-recompute-scores', 'cron-overdue', 'cron-recurring',
    'cron-daily-digest', 'cron-weekly-digest', 'daily-digest',
    'wp-send', 'wp-webhook',
    'gmail-oauth-callback', 'google-oauth-callback',
    'google-calendar-pull', 'google-calendar-push', 'google-calendar-import', 'google-calendar-backfill',
    'partner-calendar-sync', 'constantine-sync-provision', 'constantine-sync-run',
    'mail-metrics', 'mail-health', 'mail-events',
  ],
}));

// Resend webhook — Resend Dashboard'da bu URL'ye event'ler düşer
app.post('/functions/v1/email-webhook', (c) => handleResendWebhook(c));

// Resend send — sales UI'ın ana send akışı (CampaignWizard, LeadEmailCompose, ReplyComposer)
app.post('/functions/v1/email-send', (c) => handleEmailSend(c));

// Admin: kullanıcı şifresini sıfırla (sadece super_admin) — Settings → StaffPanel'den
// çağrılır. Yeni şifre Argon2 hash'lenip auth.users.password_hash'e yazılır.
// Audit: activity_events.event_type = 'admin_password_reset' (category=critical).
app.post('/functions/v1/admin-set-password', async (c) => {
  const auth = requireAuth(c);
  if (!auth?.userId) return c.json({ error: 'unauthorized' }, 401);
  const callerProf = await sql`SELECT role::text AS role FROM profiles WHERE id = ${auth.userId} LIMIT 1`;
  if (callerProf[0]?.role !== 'super_admin') {
    return c.json({ error: 'forbidden', detail: 'Sadece super_admin şifre sıfırlayabilir' }, 403);
  }

  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'invalid_json' }, 400); }
  let userId: string | undefined = body?.user_id;
  const newPassword: string | undefined = body?.new_password;
  if (!userId || typeof userId !== 'string') {
    return c.json({ error: 'invalid_request', detail: 'user_id gerekli' }, 400);
  }
  if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return c.json({ error: 'invalid_request', detail: 'new_password en az 6 karakter olmalı' }, 400);
  }
  if (OWNER) { // SPEC-OWNER Sürüm 3 (OWN-R2, F9): yalnız kanonik uuid (PG'nin büyük harf / {..} / tiresiz biçimleri kapıyı atlatmasın)
    if (!UUID_RE.test(userId)) return c.json({ error: 'invalid_request', detail: 'user_id geçersiz' }, 400);
    userId = userId.toLowerCase();
  }

  const target = await sql<Array<{ id: string; email: string }>>`
    SELECT id, email FROM auth.users WHERE id = ${userId} LIMIT 1
  `;
  if (!target[0]) return c.json({ error: 'user_not_found' }, 404);
  if (OWNER) { // SPEC-OWNER §4.2 madde 7, §4.4: çağıran DB'de aktif; yetkili kişi (SA/ortak/muhasebeci, tekne ataması dahil) ya da sahip hedefi yalnız sahibe
    userId = String(target[0].id); // kapıya ve yazmaya DB'nin kanonik id'si
    const g = await ownerTargetGate(auth, userId, 'admin-set-password', 'Bu hesabın şifresini yalnız sahip sıfırlayabilir.');
    if (g) return c.json(g.body, g.status);
  }
  let mfaCommit: ((pw: string) => Promise<Response | null>) | undefined;
  if (MFA) { // SPEC-2FA §6.7 (v3): yeniden doğrulama; şifre + iki kişi kuralı + gen bump tek transaction'da
    const g = await MFA.adminSetPasswordGate(c, auth.userId, target[0], body);
    if ('response' in g) return g.response;
    mfaCommit = g.commit;
  }

  try {
    if (mfaCommit) {
      const r = await mfaCommit(newPassword);
      if (r) return r;
    } else if (OWNER) {
      // SPEC-OWNER §4.4 Sınıf A: yazma istek bağlamında (claim = çağıran) → crm_owner_guard_auth_users ve geçmiş çağıranı görür.
      const hash = await hashPassword(newPassword);
      await withRequestContext({ userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw }, async (tx) => {
        await tx`SELECT set_config('audit.origin', 'fn:admin-set-password', true)`;
        await writePasswordHash(tx, userId, hash);
      });
    } else {
      await setUserPassword(userId, newPassword);
    }
    unlockAccount(target[0].email); // şifre sıfırlanan hesabın giriş kilidi de kalkar
    try {
      await sql`
        INSERT INTO activity_events (user_id, event_type, category, points, target_type, target_id, metadata)
        VALUES (
          ${auth.userId}::uuid, 'admin_password_reset', 'critical', 0, 'profile', ${userId}::uuid,
          ${sql.json({ target_email: target[0].email, source: 'admin_panel' })}
        )
      `;
    } catch (e: any) {
      console.warn('[admin-set-password] audit insert skipped:', e?.message);
    }
    return c.json({ ok: true, user_id: userId, email: target[0].email });
  } catch (e: any) {
    console.error('[admin-set-password] failed:', e);
    return c.json({ error: 'internal_error', message: e?.message ?? 'unknown' }, 500);
  }
});

// Admin: giriş kilidini aç (sadece super_admin) — Settings → StaffPanel'den.
// Kilit 15 dk sonra kendiliğinden de açılır (login-guard.ts).
app.post('/functions/v1/admin-unlock-login', async (c) => {
  const auth = requireAuth(c);
  if (!auth?.userId) return c.json({ error: 'unauthorized' }, 401);
  const callerProf = await sql`SELECT role::text AS role FROM profiles WHERE id = ${auth.userId} LIMIT 1`;
  if (callerProf[0]?.role !== 'super_admin') {
    return c.json({ error: 'forbidden', detail: 'Sadece super_admin giriş kilidi açabilir' }, 403);
  }
  // SPEC-OWNER §4.2 madde 8: çağıran DB'de aktif olmalı. Sürüm 3 (OWN-R7): hedef sahip ya da yetkili kişi ise yalnız sahip.
  if (OWNER && !(await callerActive(auth.userId))) {
    return c.json({ error: 'forbidden', detail: 'Hesap pasif' }, 403);
  }
  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ error: 'invalid_json' }, 400); }
  let userId: string | undefined = body?.user_id;
  if (!userId || typeof userId !== 'string') {
    return c.json({ error: 'invalid_request', detail: 'user_id gerekli' }, 400);
  }
  if (OWNER) {
    if (!UUID_RE.test(userId)) return c.json({ error: 'invalid_request', detail: 'user_id geçersiz' }, 400);
    userId = userId.toLowerCase();
  }
  const target = await sql<Array<{ id: string; email: string }>>`
    SELECT id, email FROM auth.users WHERE id = ${userId} LIMIT 1
  `;
  if (!target[0]) return c.json({ error: 'user_not_found' }, 404);
  if (OWNER) {
    userId = String(target[0].id);
    const g = await ownerTargetGate(auth, userId, 'admin-unlock-login', 'Bu hesabın giriş kilidini yalnız sahip açabilir.');
    if (g) return c.json(g.body, g.status);
  }
  const wasLocked = unlockAccount(target[0].email);
  if (MFA) await MFA.softUnlock(userId); // SPEC-2FA §6.7: yalnız yumuşak ikinci faktör kilidi
  try {
    await sql`
      INSERT INTO activity_events (user_id, event_type, category, points, target_type, target_id, metadata)
      VALUES (
        ${auth.userId}::uuid, 'admin_login_unlock', 'critical', 0, 'profile', ${userId}::uuid,
        ${sql.json({ target_email: target[0].email, was_locked: wasLocked })}
      )
    `;
  } catch (e: any) {
    console.warn('[admin-unlock-login] audit insert skipped:', e?.message);
  }
  return c.json({ ok: true, user_id: userId, was_locked: wasLocked });
});

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-OWNER yardımcıları (yalnız OWNER_LAYER=on iken çağrılır)
// ─────────────────────────────────────────────────────────────────────────────
async function callerActive(userId: string): Promise<boolean> {
  const r = await sql`SELECT active FROM profiles WHERE id = ${userId} LIMIT 1`;
  return r[0]?.active === true;
}

/**
 * admin-set-password / admin-unlock-login sahip kapısı (§4.4). null = geç. `targetId` DB'den okunmuş kanonik id
 * (Sürüm 3, OWN-R2). Tek istek bağlamlı sorgu: çağıranın aktifliği, hedef yetkili kişi mi
 * (audit.is_privileged_person: profil rolü SA/ortak/muhasebeci ya da tekne ataması ortak/muhasebeci; OWN-R1),
 * hedef sahip mi (uuid karşılaştırması) ve çağıran için app_is_owner(). crm_owner boşsa bugünkü davranış (yalnız aktiflik).
 */
async function ownerTargetGate(
  auth: { userId: string; role: string; email: string; raw: string },
  targetId: string,
  fnName: 'admin-set-password' | 'admin-unlock-login',
  denyDetail: string,
): Promise<{ status: 403; body: Record<string, string> } | null> {
  const rows = await withRequestContext({ userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw }, (tx) => tx`
    SELECT (SELECT p.active FROM profiles p WHERE p.id::text = ${auth.userId}) AS caller_active,
           audit.is_privileged_person(${targetId}::uuid) AS target_privileged,
           public.app_owner_id() IS NOT NULL AS configured,
           public.app_owner_id() = ${targetId}::uuid AS target_is_owner,
           public.app_is_owner() AS is_owner`);
  const s = (rows[0] ?? {}) as { caller_active?: boolean | null; target_privileged?: boolean | null; configured?: boolean; target_is_owner?: boolean | null; is_owner?: boolean };
  if (s.caller_active !== true) return { status: 403, body: { error: 'forbidden', detail: 'Hesap pasif' } };
  if (!s.configured) return null;
  const sensitive = s.target_privileged === true || s.target_is_owner === true;
  if (sensitive && s.is_owner !== true) {
    console.warn(`[owner] deny code=owner_only target=fn:${fnName}`);
    await logDenied(auth.userId, auth.role, 'fn', `fn:${fnName}`, 'owner_only');
    return { status: 403, body: { error: 'forbidden', code: 'owner_only', detail: denyDetail } };
  }
  return null;
}

// Rol kapısı: girişsiz → 401, rol dışı → 403. Rol, giriş anındaki token'dan gelir.
// SPEC-P7 §6 adım 5: RLS_FN_CHECKS=enforce iken fnAuthz isteği DB kimliğiyle onayladıysa (fnGateOk)
// JWT rolü atlanır (DB rolü esas; JWT'si bayat ama DB'de yetkili kişi reddedilmez). Off/shadow: bugünkü JWT.
const ADMIN = ['super_admin'] as const;
const SALES = ['super_admin', 'partner'] as const; // satış uygulamasının kapısıyla aynı
function onlyRoles(roles: readonly string[], h: (c: Context) => Response | Promise<Response>) {
  return async (c: Context) => {
    const auth = requireAuth(c);
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    if (!roles.includes(auth.role) && !fnGateBypassesJwt(c)) return c.json({ error: 'forbidden' }, 403);
    return h(c);
  };
}

// Unsubscribe — RFC 8058 one-click (POST, mail sağlayıcısı) + footer linki (GET, insan). Auth YOK (tokenli).
app.get('/functions/v1/unsubscribe', (c) => handleUnsubscribe(c));
app.post('/functions/v1/unsubscribe', (c) => handleUnsubscribe(c));

// Resend inbound — DNS MX → Resend → POST. Reply'lerin otomatik thread'lenmesi için.
app.post('/functions/v1/email-inbound', (c) => handleResendInbound(c));

// Reply classify — inbound mesajı Claude Haiku 4.5 ile 6 kategoride sınıflandır
app.post('/functions/v1/reply-classify', onlyRoles(SALES, (c) => handleReplyClassify(c)));

// Reply draft — inbound yanıta Claude ile yanıt taslağı üret (human-in-the-loop, GÖNDERMEZ)
app.post('/functions/v1/reply-draft', (c) => handleReplyDraft(c));

// Generate icebreaker — lead başına AI kişiselleştirilmiş açılış cümlesi (custom_fields.ai_icebreaker)
app.post('/functions/v1/generate-icebreaker', (c) => handleGenerateIcebreaker(c));

// İYS check — opt-out registry kontrolü (stub mode + 30-gün cache)
app.post('/functions/v1/iys-check', onlyRoles(SALES, (c) => handleIysCheck(c)));

app.post('/functions/v1/enroll-leads', (c) => handleEnrollLeads(c));

// Agency panel — token-bazlı public view (acente paneli)
app.get('/functions/v1/agency-panel', (c) => handleAgencyPanel(c));
app.post('/functions/v1/agency-panel', (c) => handleAgencyPanel(c));

// Self-service kaptan onboarding (v4) — invite(admin)/validate/submit/upload-photo/publish(admin)/submissions(admin)
app.get('/functions/v1/boat-onboarding', (c) => handleBoatOnboarding(c));
app.post('/functions/v1/boat-onboarding', (c) => handleBoatOnboarding(c));

// Partner talebini tekneciye yönlendirme maili (admin, super_admin/partner)
app.post('/functions/v1/agency-forward-notify', (c) => handleAgencyForwardNotify(c));

// Cron jobs (manuel tetikleme için endpoint, scheduler aynı zamanda otomatik çalıştırır —
// scheduler bu uçları HTTP ile çağırmaz, fonksiyonları doğrudan çalıştırır).
// 2026-11-30: girişsiz açıktı (ör. warmup sayacını sıfırlıyor, personele özet maili atıyordu);
// artık yalnız yönetici tetikleyebilir.
app.post('/functions/v1/cron-tick-warmup', onlyRoles(ADMIN, (c) => handleWarmupTick(c)));
app.post('/functions/v1/cron-recompute-scores', onlyRoles(ADMIN, (c) => handleRecomputeScores(c)));
app.post('/functions/v1/cron-overdue', onlyRoles(ADMIN, async (c) => c.json(await (await import('./cron-scheduler.js')).runOverdueTick())));
app.post('/functions/v1/cron-recurring', onlyRoles(ADMIN, async (c) => c.json(await (await import('./cron-scheduler.js')).runRecurringTick())));
app.post('/functions/v1/cron-daily-digest', onlyRoles(ADMIN, (c) => handleCronDailyDigest(c)));
app.post('/functions/v1/cron-weekly-digest', onlyRoles(ADMIN, (c) => handleCronWeeklyDigest(c)));

// Operations daily digest (TR 09:00) — Gmail OAuth ile system_email_credentials üzerinden gönderim.
// Elle tetikleme yalnız Ayarlar → Sistem Mail'deki test düğmesinden (yönetici).
app.post('/functions/v1/daily-digest', onlyRoles(ADMIN, (c) => handleDailyDigest(c)));

// WhatsApp send (Meta Cloud API template) + inbound webhook (verify + quick-reply parser)
app.post('/functions/v1/wp-send', (c) => handleWpSend(c));
app.get('/functions/v1/wp-webhook', (c) => handleWpWebhook(c));
app.post('/functions/v1/wp-webhook', (c) => handleWpWebhook(c));

// Mail provider metrics (Resend / future adapter) — `Reports` sayfası için
app.get('/functions/v1/mail-metrics', (c) => handleMailMetrics(c));
app.post('/functions/v1/mail-metrics', (c) => handleMailMetrics(c));
app.get('/functions/v1/mail-health', onlyRoles(SALES, (c) => handleMailHealth(c)));
app.post('/functions/v1/mail-health', onlyRoles(SALES, (c) => handleMailHealth(c)));
app.get('/functions/v1/mail-events', (c) => handleMailEvents(c));
app.post('/functions/v1/mail-events', (c) => handleMailEvents(c));

// Gmail OAuth callback — Google Calendar OAuth flow ile aynı handler, sadece alias
app.get('/functions/v1/gmail-oauth-callback', (c) => handleGoogleOAuthCallback(c));

// Google OAuth — init (frontend GET) + callback (Google redirect GET)
app.get('/functions/v1/google-oauth-callback', (c) => handleGoogleOAuthCallback(c));
app.post('/functions/v1/google-calendar-pull', (c) => handleCalendarPull(c));
app.post('/functions/v1/google-calendar-push', (c) => handleCalendarPush(c));
app.post('/functions/v1/google-calendar-import', (c) => handleCalendarImport(c));
app.post('/functions/v1/google-calendar-backfill', (c) => handleCalendarBackfill(c));

// Partner tekne takvim senkronu — manuel tetik (cron 10dk'da bir otomatik koşar)
app.post('/functions/v1/partner-calendar-sync', (c) => handlePartnerCalendarSync(c));

// Constantine çift-yön takvim senkronu (Simon) — provision (takvim oluştur+paylaş) + manuel tetik
app.post('/functions/v1/constantine-sync-provision', (c) => handleConstantineSyncProvision(c));
app.post('/functions/v1/constantine-sync-run', (c) => handleConstantineSyncRun(c));

// Settlement (Hesaplaşma) — CONSTANTINE teknesi için ortak hesap kitap
// SPEC-FIN §9 / PARCA-F6 §4.8: FIN_PARTNERSHIP açıkken aynı yollar tekne parametreli işleyicilere bağlanır (rota listesi aynı).
// PARCA-F8 §5.8: FIN_CUTOVER_DATE açıkken (⇒ FIN_PARTNERSHIP) hesaplaşma geçiş işleyicisine (dönem < geçiş → F6 aynen).
if (FIN.cutover) {
  const C = FIN.cutover;
  app.post('/functions/v1/settlement-snapshot', (c) => handleCutoverSnapshot(c, C));
  app.post('/functions/v1/settlement-transfer', (c) => handlePartnershipTransfer(c));
} else if (FIN.partnership) {
  app.post('/functions/v1/settlement-snapshot', (c) => handlePartnershipSnapshot(c));
  app.post('/functions/v1/settlement-transfer', (c) => handlePartnershipTransfer(c));
} else {
  app.post('/functions/v1/settlement-snapshot', (c) => handleSettlementSnapshot(c));
  app.post('/functions/v1/settlement-transfer', (c) => handleSettlementTransfer(c));
}
app.delete('/functions/v1/settlement-transfer/:id', (c) => handleSettlementTransferDelete(c));

// Test mail at — auth'la korumalı, sadece super_admin
app.post('/functions/v1/email-test', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ message: 'Auth gerek' }, 401);
  if (auth.role !== 'super_admin' && !fnGateBypassesJwt(c)) return c.json({ message: 'super_admin gerek' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const to = body.to ?? auth.email;
  const result = await sendTestEmail(to);
  return c.json(result, result.status === 'queued' ? 200 : 500);
});

// SPEC-OWNER §4.4 "kayıt sırası": owner rotaları yakalayıcılardan ÖNCE (sonra kaydedilirse 404 function_not_found).
if (OWNER) registerOwnerRoutes(app);
// SPEC-FIN §2.3: fin rotaları da yakalayıcılardan ÖNCE ve yalnız en az bir FIN_* açıkken.
if (FIN.any) registerFinRoutes(app, { flags: FIN, owner: OWNER });
// SPEC-FIN §2.7 / PARCA-1 §4.5: açılışta bir kez drift sayısı (beklemeden; süreç durmaz).
if (FIN.ledger) {
  void Promise.resolve(sql`SELECT count(*)::int AS n FROM fin.drift()`).then(
    (r) => {
      const n = Number(r[0]?.n ?? 0);
      if (n > 0) console.error(`[fin] drift=${n} (fin/reconcile; bu rezervasyonlarda collect/reverse 409 reconcile_required)`);
      else console.log('[fin] drift=0');
    },
    () => console.error('[fin] 0029 uygulanmamış; fin uçları 503 döner'),
  );
}
// PARCA-F6 §4.8: açılışta bir kez 0037 kontrolü (beklemeden; kapalıyken sorgu yok).
if (FIN.partnership) {
  void Promise.resolve(sql`SELECT to_regclass('fin.partnership') IS NOT NULL AS ok`).then(
    (r) => (r[0]?.ok === true ? console.log('[fin] partnership=on') : console.error('[fin] FIN_PARTNERSHIP=on ama 0037 uygulanmamış → sabit kod yolu')),
    () => console.error('[fin] partnership kontrolü başarısız'),
  );
}

// PARCA-F4 §5.5: açılışta bir kez 0034 kontrolü (beklemeden; kapalıyken sorgu ve log yok).
if (FIN.cancel) {
  void Promise.resolve(sql`SELECT to_regclass('fin.cancel_request') IS NOT NULL AS ok`).then(
    (r) => (r[0]?.ok === true ? console.log('[fin] cancel=on') : console.error('[fin] FIN_CANCEL=on ama 0034 uygulanmamış')),
    () => console.error('[fin] cancel kontrolü başarısız'),
  );
}

// PARCA-F5 §5.7: açılışta bir kez 0036 kontrolü (beklemeden; kapalıyken sorgu yok).
if (FIN.fx) {
  void Promise.resolve(sql`SELECT to_regclass('fin.currency') IS NOT NULL AS ok`).then(
    (r) => (r[0]?.ok === true ? console.log('[fin] fx=on') : console.error('[fin] FIN_FX=on ama 0036 uygulanmamış → döviz uçları 503')),
    () => console.error('[fin] fx kontrolü başarısız'),
  );
}

// PARCA-F7 §5.6: açılışta bir kez 0038 kontrolü + kasa eşitleme sayısı (beklemeden; kapalıyken sorgu ve log yok).
if (FIN.kasa) {
  void Promise.resolve(sql`SELECT to_regclass('fin.account') IS NOT NULL AS ok`).then(
    (r) => {
      if (r[0]?.ok !== true) { console.error('[fin] FIN_KASA=on ama 0038 uygulanmamış → kasa uçları 503'); return; }
      console.log('[fin] kasa=on');
      return Promise.resolve(sql`SELECT fin.kasa_drift() AS n`).then(
        (d) => {
          const n = Number(d[0]?.n ?? 0);
          if (n > 0) console.error(`[fin] kasa_drift=${n} (fin/kasa/reconcile)`);
          else console.log('[fin] kasa_drift=0');
        },
        () => console.error('[fin] kasa_drift kontrolü başarısız'),
      );
    },
    () => console.error('[fin] kasa kontrolü başarısız'),
  );
}

// PARCA-F8 §5.8: açılışta bir kez geçiş hazırlığı (0040 ∧ 0039 ∧ tarih ≥ milat; beklemeden; kapalıyken sorgu ve log yok).
if (FIN.cutover) {
  const C = FIN.cutover;
  void cutoverReady(C).then(
    (r) => (r.ok ? console.log(`[fin] cutover=${C}`) : console.error(`[fin] FIN_CUTOVER_DATE=${C} ama ${r.reason} → hesaplaşma F6 yolunda`)),
    () => console.error('[fin] cutover kontrolü başarısız'),
  );
}

// Bilinmeyen /functions/v1/<fn> → temiz 404
app.all('/functions/v1/:fn', (c) => c.json({
  error: 'function_not_found',
  message: `'${c.req.param('fn')}' bu backend'de tanımlı değil. /functions/v1/ ile listeyi gör.`,
}, 404));
app.all('/functions/v1/:fn/*', (c) => c.json({
  error: 'function_not_found',
  message: `'${c.req.param('fn')}' bu backend'de tanımlı değil.`,
}, 404));

// /storage/v1/* — Artık nginx tarafından lokal /var/www/storage'tan serv ediliyor.
// Hono'ya ulaşırsa demek ki nginx config bozulmuş, 410 Gone döndür ki sorun farkedilsin.
app.all('/storage/v1/*', (c) => c.json({
  error: 'storage_proxy_decommissioned',
  message: 'nginx config kontrol et — /storage/v1/* lokal disk\'ten serv edilmeli',
}, 410));

if (docsFlagOn(process.env)) registerDocsRoutes(app);
if (MFA) MFA.register(app); // SPEC-2FA §6: /auth/v1/mfa/*, /auth/v1/admin/mfa-*

// ─────────────────────────────────────────────────────────
// 404 + error
// ─────────────────────────────────────────────────────────
app.notFound((c) => c.json({ message: 'Bulunamadı', code: 'not_found' }, 404));
app.onError((err, c) => {
  console.error('[error]', err);
  return c.json({ message: err.message, code: 'internal_error' }, 500);
});

const server = serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, ({ port, address }) => {
  console.log(`✓ @api/constantine ${address}:${port}'da dinliyor`);
  console.log(`  Health: http://${address}:${port}/health`);
  console.log(`  REST  : http://${address}:${port}/rest/v1/<table>`);
  console.log(`  Auth  : http://${address}:${port}/auth/v1/token`);
  // In-process campaign worker (5s delay → ilk tick)
  startCampaignWorker();
  // Cron scheduler (warmup-tick daily + recompute-scores 15dk)
  startCronScheduler({ finFx: FIN.fx, finCutover: FIN.cutover });
  // Mailcow IMAP reply köprüsü (gated: MAILCOW_REPLY_POLLER_ENABLED)
  startMailcowReplyPoller();
});

// --- Düzgün kapanış -------------------------------------------------------
// NEDEN (2026-07-31 ölçümü): buradaki handler 336 saattir HİÇ ÇALIŞMADI.
// PM2 `pnpm dev`i süpervize ediyordu, gerçek dinleyici torunun torunuydu
// (pnpm→sh→tsx watch→node); sinyal ona ulaşmıyordu. PM2 tarafı düzeltildi
// (ecosystem.config.cjs artık node'u DOĞRUDAN çalıştırıyor).
//
// İKİNCİ VE AYRI HATA — SIGTERM YETMİYOR: PM2 7.0.1 kapatırken SIGTERM değil
// SIGINT gönderiyor (constants.js:106 → PM2_KILL_SIGNAL || 'SIGINT') ve bu
// sürümde per-app `kill_signal` alanı okunmuyor. Yani yalnız SIGTERM dinleyen
// bir handler PM2 altında yine hiç çalışmaz: süreç Node'un varsayılan
// davranışıyla anında ölür. Ölçüldü (spare port 4099): SIGINT'te süreç öldü,
// tek satır kapanış logu basılmadı. Bu yüzden İKİ sinyal de karşılanıyor.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return; // ikinci sinyal ilkini bozmasın
  shuttingDown = true;
  console.log(`[shutdown] ${signal} — yeni bağlantı kabul edilmiyor`);

  // Asılı bir bağlantı kapanışı sonsuza dek bekletmesin: PM2'nin kill_timeout'u
  // (12sn) devreye girmeden ÖNCE kendimiz çıkarız, ki port SIGKILL'e kalmadan
  // serbest kalsın.
  const guard = setTimeout(() => {
    console.error('[shutdown] 10sn içinde kapanmadı — zorla çıkılıyor');
    process.exit(1);
  }, 10_000);
  guard.unref();

  try {
    // Zamanlayıcıları önce durdur: kapanış sırasında yeni bir kampanya
    // gönderimi ya da IMAP çekimi başlamasın.
    stopCronScheduler();
    stopCampaignWorker();
    // Handler bunu çağırmıyordu — IMAP bağlantıları açık kalıyordu.
    stopMailcowReplyPoller();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // DİKKAT: server.close() TEK BAŞINA YETMEZ. CRM frontend'i keep-alive
      // soket tutuyor (heartbeat RPC'si var); close() açık soket kaldığı sürece
      // callback'i çağırmaz ve her kapanış yukarıdaki 10sn guard'a düşüp
      // exit(1) ile biterdi — yani "düzgün kapanış" adı altında her seferinde
      // 10sn'lik kirli çıkış. Boştaki keep-alive soketlerini hemen kapat,
      // 3sn sonra hâlâ uçuşta olan istek varsa onu da kes.
      // instanceof şart: serve() dönüş tipi ServerType = Server | Http2Server |
      // Http2SecureServer ve bu metodlar yalnız http.Server'da var (opsiyonel
      // çağrı tsc'yi geçmez). Burada http2 seçeneği verilmediği için gerçek tip
      // zaten http.Server.
      if (server instanceof HttpServer) {
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 3_000).unref();
      }
    });

    await sql.end();
    console.log('[shutdown] temiz çıkış');
    process.exit(0);
  } catch (e) {
    console.error('[shutdown] kapanışta hata', e);
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
