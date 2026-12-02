/**
 * SPEC-2FA §6 — uçlar ve giriş akışı kancaları. YALNIZ `AUTH_2FA=on` iken server.ts tarafından
 * `createMfa` ile kurulur; import yan etkisizdir (üst düzeyde sorgu, fs, timer, console yok).
 *
 * server.ts'e açılan yüzey (hepsi `if (MFA)` dallarından çağrılır):
 *   register(app)                       /auth/v1/mfa/*, /auth/v1/admin/mfa-*
 *   afterPassword(c, user)              password grant: şifre doğru + pasif değil → 2FA kontrolü
 *   onRefresh(c, userId, payload)       refresh grant: gen eşitliği, mfa claim'i, auth_time ömrü
 *   mfaGrant(c, body)                   grant_type=mfa
 *   adminSetPasswordGate(c, …)          admin-set-password: SA yeniden doğrulaması; dönen `commit` şifre +
 *                                       iki kişi kuralı + bump + admin_actions'ı TEK transaction'da yazar
 *   softUnlock(userId)                  admin-unlock-login: yalnız yumuşak ikinci faktör kilidi
 */
import type { Context, Hono } from 'hono';
import type { JWTPayload } from 'jose';
import { randomBytes } from 'node:crypto';
import { hashPassword, issueAccessToken, issueRefreshToken, verifyPassword, writePasswordHash, type RefreshExtra } from '../auth.js';
import {
  beginAttempt, recordInvalidInput, recordSuccess, unlockAccount, clientIp,
  LOGIN_FAILED_MESSAGE, LOGIN_LOCKED_MESSAGE, MAX_PASSWORD_LEN, type Attempt,
} from '../login-guard.js';
import { requireAuth } from '../middleware.js';
import { base32Encode } from './base32.js';
import { decryptSecret, encryptSecret, SECRET_BYTES } from './crypto.js';
import { matchTotp, otpauthUri } from './totp.js';
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode } from './recovery.js';
import { preCount, onFailure, onSuccess, type PreCountOk } from './attempts.js';
import { createChallengeStore, CHALLENGE_TTL_SEC, type Challenge } from './challenges.js';
import { createMfaReadiness, sqlProbes, type MfaReadiness } from './readiness.js';
import { defaultMfaLogger, isMissingRelation, pgCode, type MfaLogger } from './log.js';
import {
  MFA_REQUIRED_MESSAGE, MFA_FAILED_MESSAGE, MFA_TOKEN_EXPIRED_MESSAGE, MFA_LOCKED_MESSAGE,
  MFA_UNAVAILABLE_MESSAGE, MFA_SOFT_LOCKED_MESSAGE, PW_OR_CODE_FAILED_MESSAGE, TEMP_UNAVAILABLE_MESSAGE, SESSION_ENDED_MESSAGE,
} from './messages.js';

export const MFA_SESSION_MAX_SEC = 30 * 24 * 60 * 60;
const ENROLL_TTL_SEC = 600;
const UUID_RE = /^[0-9a-f-]{36}$/i;

export interface MfaDeps {
  env: Record<string, string | undefined>;
  sql: any;
  /** server.ts buildSupabaseUser (password grant'le aynı gövde). */
  buildUser: (row: any) => unknown;
  /** Anahtar dosyasının beklenen sahibi (üretimde root = 0). */
  expectedUid?: number;
  now?: () => number;
  log?: MfaLogger;
  readiness?: MfaReadiness;
}

type Hook<T> = { response: Response } | T;

class Http503 extends Error {}
/** Ön sayımdan sonra başkası sert kilit koydu: başarı transaction'ı geri alınır (§6 ortak, v3 SEC-03). */
class HardLockedAfterPreCount extends Error {}

export function createMfa(d: MfaDeps) {
  const sql = d.sql;
  const now = d.now ?? (() => Date.now());
  const log = d.log ?? defaultMfaLogger;
  const R = d.readiness ?? createMfaReadiness({ env: d.env, ...sqlProbes(sql), expectedUid: d.expectedUid ?? 0, log, now });
  const challenges = createChallengeStore(now);
  const dummyHash: Promise<string> = hashPassword('mfa-dummy-' + randomBytes(8).toString('hex'));

  // ── yanıt yardımcıları (hepsi no-store) ──
  const j = (c: Context, body: unknown, status: number, retryAfter?: number) => {
    c.header('Cache-Control', 'no-store');
    if (retryAfter !== undefined) c.header('Retry-After', String(retryAfter));
    return c.json(body as any, status as any);
  };
  const tempUnavailable = (c: Context) => j(c, { error: 'temporarily_unavailable', error_description: TEMP_UNAVAILABLE_MESSAGE }, 503);
  const mfaUnavailable = (c: Context) => j(c, { error: 'mfa_unavailable', error_description: MFA_UNAVAILABLE_MESSAGE }, 503);
  const invalidMfa = (c: Context) => j(c, { error: 'invalid_mfa', error_code: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE }, 400);
  const pwOrCode = (c: Context) => j(c, { error: 'invalid_mfa', error_description: PW_OR_CODE_FAILED_MESSAGE }, 400);
  const pwLocked = (c: Context, sec: number) => j(c, { error: 'too_many_attempts', error_description: LOGIN_LOCKED_MESSAGE }, 429, sec);
  const factorLocked = (c: Context, pc: { kind: 'soft'; retryAfterSec: number } | { kind: 'hard' }) =>
    pc.kind === 'hard'
      ? j(c, { error: 'mfa_locked', error_description: MFA_LOCKED_MESSAGE }, 429)
      : j(c, { error: 'too_many_attempts', error_description: MFA_SOFT_LOCKED_MESSAGE }, 429, pc.retryAfterSec);
  const sessionEnded = (c: Context) => j(c, { error: 'invalid_grant', error_description: SESSION_ENDED_MESSAGE }, 400);
  const ipOf = (c: Context) => clientIp((n) => c.req.header(n));

  /** DB hatası: 42P01/3F000 → hazırlık düşer; her durumda 503, yalnız e.code loglanır. */
  const dbFail = (c: Context, e: unknown) => {
    if (e instanceof Http503) return tempUnavailable(c);
    if (isMissingRelation(e)) R.invalidate();
    else log(`db_error code=${pgCode(e)}`);
    return tempUnavailable(c);
  };

  async function event(userId: string, type: string, targetId: string, metadata: Record<string, unknown>): Promise<void> {
    try {
      await sql`
        INSERT INTO activity_events (user_id, event_type, category, points, target_type, target_id, metadata)
        VALUES (${userId}::uuid, ${type}, 'critical', 0, 'profile', ${targetId}::uuid, ${sql.json(metadata)})`;
    } catch (e) {
      console.warn(`[mfa] activity insert skipped: code=${pgCode(e)}`);
    }
  }

  async function bumpFloor(tx: any, userId: string): Promise<number> {
    const [r] = await tx`
      INSERT INTO mfa.session_floor (user_id, gen) VALUES (${userId}, 1)
      ON CONFLICT (user_id) DO UPDATE SET gen = mfa.session_floor.gen + 1, bumped_at = now()
      RETURNING gen`;
    return Number(r.gen);
  }

  async function sessionBody(userId: string, extra: RefreshExtra) {
    const rows = await sql`
      SELECT u.id, u.email, u.created_at, p.role::text AS role, p.active, p.full_name
      FROM auth.users u
      LEFT JOIN public.profiles p ON p.id = u.id
      WHERE u.id = ${userId}`;
    const r = rows[0];
    if (!r) throw new Http503();
    const s = { id: r.id, email: r.email, role: r.role ?? 'authenticated', active: r.active !== false };
    return {
      access_token: await issueAccessToken(s),
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: await issueRefreshToken(s, extra),
      user: d.buildUser(r),
    };
  }

  async function loadUser(userId: string): Promise<{ id: string; email: string; password_hash: string | null; role: string | null; active: boolean | null } | null> {
    const rows = await sql`
      SELECT u.id, u.email, u.password_hash, p.role::text AS role, p.active
      FROM auth.users u LEFT JOIN public.profiles p ON p.id = u.id
      WHERE u.id = ${userId} LIMIT 1`;
    return rows[0] ?? null;
  }

  /** Bearer uçlarında şifre: login-guard hesap + IP sayacı. Başarıda `recordSuccess` (şifre sayacı). */
  async function checkPassword(c: Context, user: { email: string; password_hash: string | null }, password: unknown):
    Promise<{ ok: true } | { ok: false; response?: Response }> {
    const ip = ipOf(c);
    if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD_LEN) {
      const g = recordInvalidInput(ip);
      return g.ok ? { ok: false } : { ok: false, response: pwLocked(c, g.retryAfterSec) };
    }
    const gate = beginAttempt(user.email, ip);
    if (!gate.ok) return { ok: false, response: pwLocked(c, gate.retryAfterSec) };
    let ok = false;
    if (user.password_hash?.startsWith('$argon2')) ok = await verifyPassword(password, user.password_hash);
    else await verifyPassword(password, await dummyHash);
    if (!ok) return { ok: false };
    recordSuccess(gate.attempt);
    return { ok: true };
  }

  /**
   * [v3] CONF-02 — §6 ortak: Bearer uçlarında (yeniden kurulum, disable, recovery-codes, SA yeniden
   * doğrulaması) kod denemesi de IP sayacına yazılır (mfa grant'teki gibi). Şifre doğruysa checkPassword
   * kendi IP kaydını geri aldığı için, bu olmadan yanlış kod IP'de net 0 iz bırakıyordu.
   * Başarıda ve sayılmayan sonuçta (`unavailable`, geçici hata) `undo` ile geri alınır.
   */
  async function withIpCount<T>(c: Context, run: () => Promise<SFResult<T>>): Promise<{ response: Response } | SFResult<T>> {
    const ip = ipOf(c);
    const g = recordInvalidInput(ip);
    if (!g.ok) return { response: pwLocked(c, g.retryAfterSec) };
    const undo = () => recordSuccess({ key: '', ip, at: g.attempt.at } as Attempt);
    let r: SFResult<T>;
    try { r = await run(); } catch (e) { undo(); throw e; }
    if (r.ok || r.kind === 'unavailable') undo();
    return r;
  }

  type SecretState = { state: 'none' } | { state: 'nokey' } | { state: 'ok'; secret: Buffer; ct: Buffer };
  /**
   * Etkin faktörün sırrı. R-FULL yoksa, key_id anahtarlıkta yoksa ya da GCM tutmazsa `nokey`.
   * [v3] CONF-05: R-FULL'ün kendi DB sorgusu hata verdiyse (`step:'db'`) "anahtar yok" DEĞİL, geçici
   * DB hatasıdır → Http503 (çağıran 503 `temporarily_unavailable`; kullanıcı kurtarma kodu harcamaz).
   */
  async function factorSecret(userId: string): Promise<SecretState> {
    const rows = await sql`SELECT key_id, secret_ct FROM mfa.factors WHERE user_id = ${userId}`;
    if (!rows.length) return { state: 'none' };
    const full = await R.full();
    if (!full.ok) {
      if (full.step === 'db') throw new Http503();
      return { state: 'nokey' };
    }
    const keyId = Number(rows[0].key_id);
    const key = full.keys.keys.get(keyId);
    if (!key) return { state: 'nokey' };
    try {
      return { state: 'ok', secret: decryptSecret(key, keyId, userId, rows[0].secret_ct), ct: Buffer.from(rows[0].secret_ct) };
    } catch {
      log(`decrypt_failed user=${userId} key=${keyId}`);
      return { state: 'nokey' };
    }
  }

  type SFResult<T> =
    | { ok: true; value: T; recovery: boolean }
    | { ok: false; kind: 'none' }
    | { ok: false; kind: 'unavailable' }
    | { ok: false; kind: 'locked'; pc: { kind: 'soft'; retryAfterSec: number } | { kind: 'hard' } }
    | { ok: false; kind: 'wrong'; lockout: boolean };

  /**
   * Ortak ikinci faktör: (kod ise sır çözülür; çözülemezse sayılmadan `unavailable`) → ön sayım →
   * tek transaction'da tüketim (TOTP: verifyAndConsumeTotp; kurtarma: tek UPDATE) + sayaç sıfırlama +
   * `inTx`. Başarısızlıkta kilit kuralı.
   */
  async function secondFactor<T>(userId: string, input: { code?: unknown; recovery?: unknown }, inTx: (tx: any) => Promise<T>): Promise<SFResult<T>> {
    const useCode = input.code !== undefined;
    let sec: SecretState | null = null;
    if (useCode) {
      sec = await factorSecret(userId);
      if (sec.state === 'none') return { ok: false, kind: 'none' };
      if (sec.state === 'nokey') return { ok: false, kind: 'unavailable' };
    }
    try {
      const pc = await preCount(sql, userId);
      if (!pc.ok) return pc.kind === 'none' ? { ok: false, kind: 'none' } : { ok: false, kind: 'locked', pc };
      let skew: number | null = null;
      const res = await sql.begin(async (tx: any) => {
        if (useCode && sec?.state === 'ok') {
          const m = matchTotp(sec.secret, input.code, now());
          skew = m.skew;
          if (m.step === null || !(await verifyAndConsumeTotp(tx, userId, sec.ct, m.step))) return null;
        } else {
          const h = hashRecoveryCode(userId, normalizeRecoveryCode(input.recovery));
          const used = await tx`
            UPDATE mfa.recovery_codes SET used_at = now()
             WHERE user_id = ${userId} AND code_hash = ${h} AND used_at IS NULL RETURNING 1`;
          if (!used.length) return null;
        }
        if (!(await onSuccess(tx, userId, pc as PreCountOk))) throw new HardLockedAfterPreCount();
        return { v: await inTx(tx) };
      }).catch((e: unknown) => {
        if (e instanceof HardLockedAfterPreCount) return 'hard' as const;
        throw e;
      });
      if (res === 'hard') return { ok: false, kind: 'locked', pc: { kind: 'hard' } };
      if (res) return { ok: true, value: res.v, recovery: !useCode };
      if (skew !== null) log(`clock_skew user=${userId} steps=${skew}`);
      const lock = await onFailure(sql, userId, pc.count);
      if (lock) {
        log(`lockout user=${userId} count=${pc.count} hard=${lock.hard}`);
        await event(userId, 'mfa_lockout', userId, { count: pc.count, hard: lock.hard, ...(skew !== null ? { skew_steps: skew } : {}) });
      }
      return { ok: false, kind: 'wrong', lockout: !!lock };
    } finally {
      if (sec?.state === 'ok') sec.secret.fill(0);
    }
  }

  /** §5 tek giriş noktası: eşleşen adım `s` atomik tüketilir; 0 satır = replay/yarış kaybı. */
  async function verifyAndConsumeTotp(tx: any, userId: string, ct: Buffer, step: number): Promise<boolean> {
    const r = await tx`
      UPDATE mfa.factors SET last_used_step = ${step}, last_used_at = now()
       WHERE user_id = ${userId} AND secret_ct = ${ct} AND (last_used_step IS NULL OR last_used_step < ${step})
      RETURNING 1`;
    return r.length === 1;
  }

  /** Kod girdisi: tam olarak biri (code | recovery_code) string olmalı. */
  function pickInput(body: any, codeKey: string, rcKey: string): { code?: unknown; recovery?: unknown } | null {
    const hasC = body?.[codeKey] !== undefined;
    const hasR = body?.[rcKey] !== undefined;
    if (hasC === hasR) return null;
    const v = hasC ? body[codeKey] : body[rcKey];
    if (typeof v !== 'string' || v.length > 64) return null;
    return hasC ? { code: v } : { recovery: v };
  }

  async function readBody(c: Context): Promise<any | undefined> {
    try { const b = await c.req.json(); return b && typeof b === 'object' && !Array.isArray(b) ? b : undefined; } catch { return undefined; }
  }

  async function newRecoveryCodes(tx: any, userId: string): Promise<string[]> {
    await tx`DELETE FROM mfa.recovery_codes WHERE user_id = ${userId}`;
    const codes = generateRecoveryCodes();
    const rows = codes.map((code) => ({ user_id: userId, code_hash: hashRecoveryCode(userId, normalizeRecoveryCode(code)) }));
    await tx`INSERT INTO mfa.recovery_codes ${tx(rows, 'user_id', 'code_hash')}`;
    return codes;
  }

  // ─────────────────────────── password grant ───────────────────────────
  async function afterPassword(c: Context, user: { id: string; email: string }): Promise<Hook<{ extra?: RefreshExtra }>> {
    const st = await R.db();
    if (st === 'error') return { response: tempUnavailable(c) };
    if (st === 'absent') return {};
    try {
      const [r] = await sql`
        SELECT (SELECT true FROM mfa.factors WHERE user_id = ${user.id}) AS mfa_on,
               (SELECT gen FROM mfa.session_floor WHERE user_id = ${user.id}) AS gen`;
      if (!r.mfa_on) return { extra: { gen: Number(r.gen ?? 0) } };
      const sec = await factorSecret(user.id);
      if (sec.state === 'none') return { extra: { gen: Number(r.gen ?? 0) } };
      const methods = sec.state === 'ok' ? ['totp', 'recovery_code'] : ['recovery_code'];
      if (sec.state === 'ok') sec.secret.fill(0);
      const token = challenges.issue(user.id, user.email);
      return {
        response: j(c, {
          error: 'mfa_required', error_code: 'mfa_required', error_description: MFA_REQUIRED_MESSAGE,
          mfa_token: token, mfa_expires_in: CHALLENGE_TTL_SEC, methods,
        }, 401),
      };
    } catch (e) {
      return { response: dbFail(c, e) };
    }
  }

  // ─────────────────────────── refresh grant ───────────────────────────
  async function onRefresh(c: Context, userId: string, p: JWTPayload): Promise<Hook<{ extra?: RefreshExtra }>> {
    const gen = (p as any).gen;
    const mfa = (p as any).mfa;
    const authTime = (p as any).auth_time;
    if (typeof p.iat !== 'number') return { response: sessionEnded(c) };
    if (gen !== undefined && !(Number.isInteger(gen) && gen >= 0)) return { response: sessionEnded(c) };
    if (mfa !== undefined && mfa !== true) return { response: sessionEnded(c) };
    if (mfa === true && typeof authTime !== 'number') return { response: sessionEnded(c) };
    const st = await R.db();
    if (st === 'error') return { response: tempUnavailable(c) };
    if (st === 'absent') return {};
    try {
      const [r] = await sql`
        SELECT (SELECT true FROM mfa.factors WHERE user_id = ${userId}) AS mfa_on,
               (SELECT gen FROM mfa.session_floor WHERE user_id = ${userId}) AS gen`;
      const dbGen = Number(r.gen ?? 0);
      if ((gen ?? 0) !== dbGen) return { response: sessionEnded(c) };
      if (r.mfa_on && mfa !== true) return { response: sessionEnded(c) };
      if (mfa === true && Math.floor(now() / 1000) - authTime > MFA_SESSION_MAX_SEC) return { response: sessionEnded(c) };
      return { extra: mfa === true && r.mfa_on ? { gen: dbGen, mfa: true, auth_time: authTime } : { gen: dbGen } };
    } catch (e) {
      return { response: dbFail(c, e) };
    }
  }

  // ─────────────────────────── grant_type=mfa ───────────────────────────
  async function mfaGrant(c: Context, body: any): Promise<Response> {
    const ip = ipOf(c);
    const input = body && typeof body === 'object' ? pickInput(body, 'code', 'recovery_code') : null;
    if (!input || typeof body.mfa_token !== 'string') {
      const g = recordInvalidInput(ip);
      return g.ok ? invalidMfa(c) : pwLocked(c, g.retryAfterSec);
    }
    // İlk await'ten ÖNCE, eşzamanlı: aynı token'la ikinci istek bunu bulamaz.
    const taken = challenges.take(body.mfa_token);
    const g = recordInvalidInput(ip);
    if (!g.ok) return pwLocked(c, g.retryAfterSec);
    if (!taken) {
      return j(c, { error: 'invalid_mfa', error_code: 'mfa_token_expired', error_description: MFA_TOKEN_EXPIRED_MESSAGE }, 400);
    }
    const { key, ch } = taken;
    const undoIp = () => recordSuccess({ key: '', ip, at: g.attempt.at } as Attempt);
    const restore = (x: Challenge) => challenges.putBack(key, x);
    try {
      const st = await R.db();
      if (st === 'error') { restore(ch); undoIp(); return tempUnavailable(c); }
      if (st === 'absent') return invalidMfa(c);
      const u = await loadUser(ch.userId);
      if (!u) return invalidMfa(c);
      if (u.active === false) return j(c, { error: 'invalid_grant', error_description: 'Hesap pasif' }, 403);
      const r = await secondFactor(ch.userId, input, async (tx) => {
        const [f] = await tx`SELECT gen FROM mfa.session_floor WHERE user_id = ${ch.userId}`;
        const left = await tx`SELECT count(*)::int AS n FROM mfa.recovery_codes WHERE user_id = ${ch.userId} AND used_at IS NULL`;
        return { gen: Number(f?.gen ?? 0), remaining: Number(left[0].n) };
      });
      if (r.ok) {
        undoIp();
        const s = await sessionBody(ch.userId, { gen: r.value.gen, mfa: true, auth_time: Math.floor(now() / 1000) });
        if (r.recovery) {
          log(`recovery_used user=${ch.userId} remaining=${r.value.remaining}`);
          await event(ch.userId, 'mfa_recovery_used', ch.userId, { remaining: r.value.remaining });
          return j(c, { ...s, recovery_codes_remaining: r.value.remaining }, 200);
        }
        return j(c, s, 200);
      }
      if (r.kind === 'unavailable') { restore(ch); undoIp(); return mfaUnavailable(c); }
      if (r.kind === 'locked') return factorLocked(c, r.pc);
      if (r.kind === 'none') return invalidMfa(c);
      ch.attempts += 1;
      log(`challenge_failed user=${ch.userId} n=${ch.attempts}`);
      if (!r.lockout) restore(ch);
      return invalidMfa(c);
    } catch (e) {
      if (e instanceof Http503) { restore(ch); undoIp(); }   // geçici (R-FULL DB adımı): deneme sayılmaz
      return dbFail(c, e);
    }
  }

  // ─────────────────────────── Bearer uçları ───────────────────────────
  /** Bearer + DB'deki kullanıcı (pasif → 403). */
  async function bearerUser(c: Context): Promise<Hook<{ user: NonNullable<Awaited<ReturnType<typeof loadUser>>> }>> {
    const a = requireAuth(c);
    if (!a?.userId || !UUID_RE.test(a.userId)) return { response: j(c, { error: 'unauthorized' }, 401) };
    const u = await loadUser(a.userId);
    if (!u) return { response: j(c, { error: 'unauthorized' }, 401) };
    if (u.active === false) return { response: j(c, { error: 'invalid_grant', error_description: 'Hesap pasif' }, 403) };
    return { user: u };
  }

  async function status(c: Context): Promise<Response> {
    if (!requireAuth(c)?.userId) return j(c, { feature: 'on' }, 200);
    try {
      const b = await bearerUser(c);
      if ('response' in b) return b.response;
      const uid = b.user.id;
      const st = await R.db();
      if (st === 'error') return tempUnavailable(c);
      if (st === 'absent') {
        return j(c, { feature: 'on', available: false, enabled: false, enabled_at: null, recovery_codes_remaining: null, recovery_codes_created_at: null, key_ok: false, locked: 'none' }, 200);
      }
      const full = await R.full();
      if (!full.ok && full.step === 'db') return tempUnavailable(c);
      const [r] = await sql`
        SELECT f.enabled_at, f.hard_locked_at IS NOT NULL AS hard, coalesce(f.locked_until > now(), false) AS soft,
               (SELECT count(*)::int FROM mfa.recovery_codes rc WHERE rc.user_id = ${uid} AND rc.used_at IS NULL) AS rc_left,
               (SELECT max(created_at) FROM mfa.recovery_codes rc WHERE rc.user_id = ${uid}) AS rc_created
          FROM (SELECT 1) x LEFT JOIN mfa.factors f ON f.user_id = ${uid}`;
      const enabled = r.enabled_at !== null && r.enabled_at !== undefined;
      let keyOk = full.ok;
      if (enabled) {
        const sec = await factorSecret(uid);
        keyOk = sec.state === 'ok';
        if (sec.state === 'ok') sec.secret.fill(0);
      }
      return j(c, {
        feature: 'on',
        available: full.ok,
        enabled,
        enabled_at: enabled ? new Date(r.enabled_at).toISOString() : null,
        recovery_codes_remaining: enabled ? Number(r.rc_left) : null,
        recovery_codes_created_at: enabled && r.rc_created ? new Date(r.rc_created).toISOString() : null,
        key_ok: keyOk,
        locked: !enabled ? 'none' : r.hard ? 'hard' : r.soft ? 'soft' : 'none',
      }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  async function enrollStart(c: Context): Promise<Response> {
    try {
      const b = await bearerUser(c);
      if ('response' in b) return b.response;
      const u = b.user;
      const full = await R.full();
      if (!full.ok) {
        if (full.step === 'db') return tempUnavailable(c);
        return mfaUnavailable(c);
      }
      const body = (await readBody(c)) ?? {};
      const has = await sql`SELECT 1 FROM mfa.factors WHERE user_id = ${u.id}`;
      let replaces = false;
      if (!has.length) {
        const pw = await checkPassword(c, u, body.password);
        if (!pw.ok) return pw.response ?? j(c, { error: 'invalid_grant', error_description: LOGIN_FAILED_MESSAGE }, 400);
      } else {
        if (body.code === undefined && body.recovery_code === undefined) return j(c, { error: 'mfa_already_enabled' }, 409);
        const input = pickInput(body, 'code', 'recovery_code');
        if (!input) return pwOrCode(c);
        const pw = await checkPassword(c, u, body.password);
        if (!pw.ok) return pw.response ?? pwOrCode(c);
        const r = await withIpCount(c, () => secondFactor(u.id, input, async () => true));
        if ('response' in r) return r.response;
        if (!r.ok) {
          if (r.kind === 'unavailable') return mfaUnavailable(c);
          if (r.kind === 'locked') return factorLocked(c, r.pc);
          return pwOrCode(c);
        }
        replaces = true;
      }
      const secret = randomBytes(SECRET_BYTES);
      try {
        const ct = encryptSecret(full.keys.keys.get(full.keys.activeId)!, full.keys.activeId, u.id, secret);
        await sql`
          INSERT INTO mfa.pending_factors (user_id, key_id, secret_ct, replaces)
          VALUES (${u.id}, ${full.keys.activeId}, ${ct}, ${replaces})
          ON CONFLICT (user_id) DO UPDATE SET key_id = EXCLUDED.key_id, secret_ct = EXCLUDED.secret_ct,
            replaces = EXCLUDED.replaces, created_at = now(), confirm_attempts = 0`;
        const b32 = base32Encode(secret);
        return j(c, { secret: b32, otpauth_uri: otpauthUri(b32, u.id), expires_in: ENROLL_TTL_SEC }, 200);
      } finally {
        secret.fill(0);
      }
    } catch (e) {
      return dbFail(c, e);
    }
  }

  async function enrollConfirm(c: Context): Promise<Response> {
    try {
      const b = await bearerUser(c);
      if ('response' in b) return b.response;
      const u = b.user;
      const full = await R.full();
      if (!full.ok) return full.step === 'db' ? tempUnavailable(c) : mfaUnavailable(c);
      const body = (await readBody(c)) ?? {};
      const code = body.code;
      class Conflict extends Error { constructor(readonly err: string) { super(err); } }
      type Out =
        | { kind: 'expired' } | { kind: 'nokey' }
        | { kind: 'wrong'; skew: number | null }
        | { kind: 'ok'; gen: number; codes: string[]; reenroll: boolean };
      let out: Out;
      try {
        out = await sql.begin(async (tx: any): Promise<Out> => {
          const rows = await tx`
            SELECT key_id, secret_ct, replaces, created_at > now() - make_interval(secs => ${ENROLL_TTL_SEC}) AS fresh, confirm_attempts
              FROM mfa.pending_factors WHERE user_id = ${u.id} FOR UPDATE`;
          const p = rows[0];
          if (!p || !p.fresh || Number(p.confirm_attempts) >= 5) {
            if (p) await tx`DELETE FROM mfa.pending_factors WHERE user_id = ${u.id}`;
            return { kind: 'expired' };
          }
          const keyId = Number(p.key_id);
          const key = full.keys.keys.get(keyId);
          if (!key) return { kind: 'nokey' };
          let secret: Buffer;
          try { secret = decryptSecret(key, keyId, u.id, p.secret_ct); } catch { log(`decrypt_failed user=${u.id} key=${keyId}`); return { kind: 'nokey' }; }
          let m;
          try { m = matchTotp(secret, code, now()); } finally { secret.fill(0); }
          if (m.step === null) {
            const [a] = await tx`UPDATE mfa.pending_factors SET confirm_attempts = confirm_attempts + 1 WHERE user_id = ${u.id} RETURNING confirm_attempts`;
            if (Number(a.confirm_attempts) >= 5) await tx`DELETE FROM mfa.pending_factors WHERE user_id = ${u.id}`;
            return { kind: 'wrong', skew: m.skew };
          }
          await tx`DELETE FROM mfa.pending_factors WHERE user_id = ${u.id}`;
          if (!p.replaces) {
            const ins = await tx`
              INSERT INTO mfa.factors (user_id, key_id, secret_ct, last_used_step, last_used_at)
              VALUES (${u.id}, ${keyId}, ${p.secret_ct}, ${m.step}, now())
              ON CONFLICT (user_id) DO NOTHING RETURNING 1`;
            if (!ins.length) throw new Conflict('mfa_already_enabled');
          } else {
            const up = await tx`
              UPDATE mfa.factors SET key_id = ${keyId}, secret_ct = ${p.secret_ct}, enabled_at = now(), last_used_step = ${m.step},
                     last_used_at = now(), failed_count = 0, locked_until = NULL
               WHERE user_id = ${u.id} RETURNING 1`;
            if (!up.length) throw new Conflict('mfa_enroll_expired');
          }
          const codes = await newRecoveryCodes(tx, u.id);
          const gen = await bumpFloor(tx, u.id);
          return { kind: 'ok', gen, codes, reenroll: !!p.replaces };
        });
      } catch (e) {
        if (e instanceof Conflict) return j(c, { error: e.err }, 409);
        throw e;
      }
      if (out.kind === 'expired') return j(c, { error: 'mfa_enroll_expired' }, 409);
      if (out.kind === 'nokey') return mfaUnavailable(c);
      if (out.kind === 'wrong') {
        if (out.skew !== null) log(`clock_skew user=${u.id} steps=${out.skew}`);
        return j(c, { error: 'invalid_mfa', error_description: MFA_FAILED_MESSAGE, ...(out.skew !== null ? { hint: 'clock_skew' } : {}) }, 400);
      }
      log(`enabled user=${u.id} reenroll=${out.reenroll}`);
      await event(u.id, 'mfa_enabled', u.id, { reenroll: out.reenroll });
      const session = await sessionBody(u.id, { gen: out.gen, mfa: true, auth_time: Math.floor(now() / 1000) });
      return j(c, { recovery_codes: out.codes, session }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  /** disable ve recovery-codes ortak: Bearer → R-DB → şifre → ikinci faktör (tüketilir) → `inTx`. */
  async function pwAndFactor<T>(c: Context, inTx: (tx: any, uid: string) => Promise<T>):
    Promise<Hook<{ uid: string; value: T }>> {
    const b = await bearerUser(c);
    if ('response' in b) return b;
    const u = b.user;
    const st = await R.db();
    if (st === 'error') return { response: tempUnavailable(c) };
    if (st === 'absent') return { response: j(c, { error: 'mfa_not_enabled' }, 409) };
    const body = (await readBody(c)) ?? {};
    const has = await sql`SELECT 1 FROM mfa.factors WHERE user_id = ${u.id}`;
    if (!has.length) return { response: j(c, { error: 'mfa_not_enabled' }, 409) };
    const input = pickInput(body, 'code', 'recovery_code');
    if (!input) return { response: pwOrCode(c) };
    const pw = await checkPassword(c, u, body.password);
    if (!pw.ok) return { response: pw.response ?? pwOrCode(c) };
    const r = await withIpCount(c, () => secondFactor(u.id, input, (tx) => inTx(tx, u.id)));
    if ('response' in r) return r;
    if (r.ok) return { uid: u.id, value: r.value };
    if (r.kind === 'unavailable') return { response: mfaUnavailable(c) };
    if (r.kind === 'locked') return { response: factorLocked(c, r.pc) };
    if (r.kind === 'none') return { response: j(c, { error: 'mfa_not_enabled' }, 409) };
    return { response: pwOrCode(c) };
  }

  async function disable(c: Context): Promise<Response> {
    try {
      const r = await pwAndFactor(c, async (tx, uid) => {
        await tx`DELETE FROM mfa.factors WHERE user_id = ${uid}`;
        await tx`DELETE FROM mfa.pending_factors WHERE user_id = ${uid}`;
        await tx`DELETE FROM mfa.recovery_codes WHERE user_id = ${uid}`;
        return bumpFloor(tx, uid);
      });
      if ('response' in r) return r.response;
      log(`disabled user=${r.uid}`);
      await event(r.uid, 'mfa_disabled', r.uid, {});
      return j(c, { disabled: true, session: await sessionBody(r.uid, { gen: r.value }) }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  async function regenerate(c: Context): Promise<Response> {
    try {
      const r = await pwAndFactor(c, (tx, uid) => newRecoveryCodes(tx, uid));
      if ('response' in r) return r.response;
      log(`recovery_regenerated user=${r.uid}`);
      await event(r.uid, 'mfa_recovery_regenerated', r.uid, {});
      return j(c, { recovery_codes: r.value }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  // ─────────────────────────── SA ───────────────────────────
  /** [v3] SEC-05: pasifleştirilmiş SA (erişim token'ı ≤1 sa geçerli kalsa da) SA işlemi yapamaz. */
  const callerInactive = (c: Context) => j(c, { error: 'forbidden', detail: 'Hesap pasif' }, 403);

  async function callerIsSA(c: Context): Promise<Hook<{ callerId: string }>> {
    const a = requireAuth(c);
    if (!a?.userId) return { response: j(c, { error: 'unauthorized' }, 401) };
    const rows = await sql`SELECT role::text AS role, active FROM profiles WHERE id = ${a.userId} LIMIT 1`;
    if (rows[0]?.role !== 'super_admin') return { response: j(c, { error: 'forbidden', detail: "Sadece super_admin 2FA sıfırlayabilir" }, 403) };
    if (rows[0].active === false) return { response: callerInactive(c) };
    return { callerId: a.userId };
  }

  /** §6.7 SA yeniden doğrulaması: çağıranın kendi şifresi + kodu (ya da kurtarma kodu). */
  async function reauthCaller(c: Context, callerId: string, body: any): Promise<Response | null> {
    const has = await sql`SELECT 1 FROM mfa.factors WHERE user_id = ${callerId}`;
    if (!has.length) {
      return j(c, { error: 'caller_mfa_required', detail: 'Bu işlem için önce kendi hesabınızda iki adımlı doğrulamayı açın' }, 403);
    }
    const input = pickInput(body, 'caller_code', 'caller_recovery_code');
    const caller = await loadUser(callerId);
    if (caller?.active === false) return callerInactive(c);
    if (!input || !caller) return pwOrCode(c);
    const pw = await checkPassword(c, caller, body.caller_password);
    if (!pw.ok) return pw.response ?? pwOrCode(c);
    const r = await withIpCount(c, () => secondFactor(callerId, input, async () => true));
    if ('response' in r) return r.response;
    if (r.ok) return null;
    if (r.kind === 'unavailable') return mfaUnavailable(c);
    if (r.kind === 'locked') return factorLocked(c, r.pc);
    if (r.kind === 'none') return j(c, { error: 'caller_mfa_required', detail: 'Bu işlem için önce kendi hesabınızda iki adımlı doğrulamayı açın' }, 403);
    return pwOrCode(c);
  }

  /**
   * [v3] SEC-02: iki kişi kuralının denetimi ile kaydı AYNI transaction'da, hedef başına danışma
   * kilidi altında. Eşzamanlı şifre + 2FA sıfırlamasında ikinci işlem kilidi bekler, sonra ilkinin
   * kaydını görür (READ COMMITTED: kilitten sonraki SELECT yeni anlık görüntü alır).
   */
  async function lockTarget(tx: any, target: string): Promise<void> {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${'cy-mfa-admin:' + target}, 0))`;
  }
  async function twoPersonBlocked(tx: any, actor: string, target: string, prior: 'password_reset' | 'mfa_reset'): Promise<boolean> {
    const r = await tx`
      SELECT 1 FROM mfa.admin_actions
       WHERE actor_id = ${actor} AND target_id = ${target} AND action = ${prior} AND at > now() - interval '24 hours' LIMIT 1`;
    return r.length > 0;
  }
  const twoPerson = (c: Context) => j(c, { error: 'two_person_required', detail: 'Aynı kişinin şifresini ve 2FA\'sını 24 saat içinde aynı yönetici sıfırlayamaz; diğer yönetici yapsın' }, 403);

  async function adminReset(c: Context): Promise<Response> {
    try {
      const sa = await callerIsSA(c);
      if ('response' in sa) return sa.response;
      const body = await readBody(c);
      const userId = body?.user_id;
      const action = body?.action ?? 'reset';
      if (typeof userId !== 'string' || !UUID_RE.test(userId) || (action !== 'reset' && action !== 'unlock')) {
        return j(c, { error: 'invalid_request', detail: 'user_id gerekli' }, 400);
      }
      if (userId.toLowerCase() === sa.callerId.toLowerCase()) {
        return j(c, { error: 'forbidden', detail: "Kendi 2FA'nızı Güvenlik ekranından kapatın" }, 403);
      }
      const st = await R.db();
      if (st === 'error') return tempUnavailable(c);
      if (st === 'absent') return j(c, { error: 'mfa_unavailable', error_description: MFA_UNAVAILABLE_MESSAGE }, 503);
      const re = await reauthCaller(c, sa.callerId, body);
      if (re) return re;
      const target = await sql`SELECT id, email FROM auth.users WHERE id = ${userId} LIMIT 1`;
      if (!target[0]) return j(c, { error: 'user_not_found' }, 404);
      if (action === 'reset') {
        const out = await sql.begin(async (tx: any) => {
          await lockTarget(tx, userId);
          if (await twoPersonBlocked(tx, sa.callerId, userId, 'password_reset')) return null;
          const f = await tx`DELETE FROM mfa.factors WHERE user_id = ${userId} RETURNING 1`;
          await tx`DELETE FROM mfa.pending_factors WHERE user_id = ${userId}`;
          await tx`DELETE FROM mfa.recovery_codes WHERE user_id = ${userId}`;
          await bumpFloor(tx, userId);
          await tx`INSERT INTO mfa.admin_actions (actor_id, target_id, action) VALUES (${sa.callerId}, ${userId}, 'mfa_reset')`;
          return { wasEnabled: f.length > 0 };
        });
        if (!out) return twoPerson(c);
        const wasEnabled = out.wasEnabled;
        unlockAccount(target[0].email);
        challenges.deleteForUser(userId);
        log(`admin_reset by=${sa.callerId} target=${userId}`);
        await event(sa.callerId, 'admin_mfa_reset', userId, { target_email: target[0].email, was_enabled: wasEnabled });
        return j(c, { ok: true, user_id: userId, was_enabled: wasEnabled }, 200);
      }
      const wasLocked = await sql.begin(async (tx: any) => {
        const r = await tx`
          UPDATE mfa.factors f SET failed_count = 0, locked_until = NULL, hard_locked_at = NULL
            FROM (SELECT user_id, (hard_locked_at IS NOT NULL OR coalesce(locked_until > now(), false)) AS was
                    FROM mfa.factors WHERE user_id = ${userId} FOR UPDATE) o
           WHERE f.user_id = o.user_id
          RETURNING o.was`;
        await tx`INSERT INTO mfa.admin_actions (actor_id, target_id, action) VALUES (${sa.callerId}, ${userId}, 'mfa_unlock')`;
        return !!r[0]?.was;
      });
      log(`admin_unlock by=${sa.callerId} target=${userId}`);
      await event(sa.callerId, 'admin_mfa_unlock', userId, { was_locked: wasLocked });
      return j(c, { ok: true, was_locked: wasLocked }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  async function adminUsers(c: Context): Promise<Response> {
    try {
      const sa = await callerIsSA(c);
      if ('response' in sa) return sa.response;
      const st = await R.db();
      if (st === 'error') return tempUnavailable(c);
      if (st === 'absent') return j(c, { users: [] }, 200);
      const rows = await sql`
        SELECT user_id::text AS user_id, enabled_at, failed_count, hard_locked_at IS NOT NULL AS hard,
               coalesce(locked_until > now(), false) AS soft, last_lockout_at
          FROM mfa.factors ORDER BY enabled_at`;
      return j(c, {
        users: rows.map((r: any) => ({
          user_id: r.user_id,
          enabled_at: new Date(r.enabled_at).toISOString(),
          failed_count: Number(r.failed_count),
          locked: r.hard ? 'hard' : r.soft ? 'soft' : 'none',
          last_lockout_at: r.last_lockout_at ? new Date(r.last_lockout_at).toISOString() : null,
        })),
      }, 200);
    } catch (e) {
      return dbFail(c, e);
    }
  }

  /**
   * admin-set-password (on): çağıran pasifse 403; hedef 2FA'lı ya da SA ise çağıranın yeniden doğrulaması.
   * [v3] Dönen `commit(newPassword)` şifreyi, floor bump'ı ve admin_actions `password_reset`'i TEK
   * transaction'da, hedef kilidi altında yazar; iki kişi kuralı (`mfa_reset` sonrası) hedef ne olursa
   * olsun orada denetlenir (SEC-01: 2FA'sı aynı SA tarafından az önce silinen non-SA hedef dahil; SEC-02:
   * eşzamanlılık). Hata → şifre değişmez, 503 + yalnız e.code (SEC-04). Dönen Response varsa istemciye
   * o gider; null = yazıldı.
   * R-DB absent → bugünkü davranış (`commit` yok); error → 503.
   */
  async function adminSetPasswordGate(c: Context, callerId: string, target: { id: string; email: string }, body: any):
    Promise<Hook<{ commit?: (newPassword: string) => Promise<Response | null> }>> {
    const st = await R.db();
    if (st === 'error') return { response: tempUnavailable(c) };
    if (st === 'absent') return {};
    try {
      const [t] = await sql`
        SELECT (SELECT true FROM mfa.factors WHERE user_id = ${target.id}) AS mfa_on,
               (SELECT role::text FROM profiles WHERE id = ${target.id}) AS role,
               (SELECT active FROM profiles WHERE id = ${callerId}) AS caller_active`;
      if (t.caller_active === false) return { response: callerInactive(c) };
      const mfaOn = !!t.mfa_on;
      if (mfaOn || t.role === 'super_admin') {
        const re = await reauthCaller(c, callerId, body ?? {});
        if (re) return { response: re };
      }
      return {
        commit: async (newPassword: string) => {
          try {
            const hash = await hashPassword(newPassword);   // kilit dışında (Argon2 süresi)
            const done = await sql.begin(async (tx: any) => {
              await lockTarget(tx, target.id);
              if (await twoPersonBlocked(tx, callerId, target.id, 'mfa_reset')) return false;
              await writePasswordHash(tx, target.id, hash);
              await bumpFloor(tx, target.id);
              await tx`INSERT INTO mfa.admin_actions (actor_id, target_id, action) VALUES (${callerId}, ${target.id}, 'password_reset')`;
              return true;
            });
            if (!done) return twoPerson(c);
            log(`admin_password_reset by=${callerId} target=${target.id} mfa=${mfaOn}`);
            return null;
          } catch (e) {
            return dbFail(c, e);
          }
        },
      };
    } catch (e) {
      return { response: dbFail(c, e) };
    }
  }

  /** admin-unlock-login (on): yalnız yumuşak ikinci faktör kilidi; failed_count ve sert kilit kalır. */
  async function softUnlock(userId: string): Promise<void> {
    try {
      if ((await R.db()) !== 'present') return;
      await sql`UPDATE mfa.factors SET locked_until = NULL WHERE user_id = ${userId}`;
    } catch (e) {
      if (isMissingRelation(e)) R.invalidate();
      else log(`db_error code=${pgCode(e)}`);
    }
  }

  function register(app: Hono): void {
    app.get('/auth/v1/mfa/status', status);
    app.post('/auth/v1/mfa/enroll/start', enrollStart);
    app.post('/auth/v1/mfa/enroll/confirm', enrollConfirm);
    app.post('/auth/v1/mfa/disable', disable);
    app.post('/auth/v1/mfa/recovery-codes', regenerate);
    app.post('/auth/v1/admin/mfa-reset', adminReset);
    app.get('/auth/v1/admin/mfa-users', adminUsers);
  }

  return { register, afterPassword, onRefresh, mfaGrant, adminSetPasswordGate, softUnlock, readiness: R, _challenges: challenges };
}

export type Mfa = ReturnType<typeof createMfa>;
