/**
 * SPEC-P7 §6 / §6.1 — /functions/v1 yetki kapısı (RLS_FN_CHECKS=off|shadow|enforce).
 *
 *   off (varsayılan; tanımsız/boş/bilinmeyen; api-vayo)
 *       İlk iş `return next()`. DB sorgusu yok, gövde okunmaz, log yazılmaz.
 *   shadow
 *       Karar hesaplanır; red olursa `[rls-shadow]` satırı (§8) yazılır, istek bugünkü gibi sürer.
 *   enforce
 *       Red → 403 {error:'forbidden', code:'forbidden_fn'} (önce kimlik bir kez taze okunur).
 *       Dalga bağı: push/import tekne kuralları ancak RLS_MODE=enforce VE bookings enforce
 *       listesindeyken uygulanır (W5); o zamana kadar yalnız loglanır. via_agency dalı
 *       agency_requests enforce edilene kadar yalnız log.
 *
 * Kural anahtarı YALNIZ `c.req.path`'ten (router'ın gördüğü, decodeURI uygulanmış yol) çıkarılır;
 * ham URL kullanılmaz (`admin%2Dset-password` router'da admin-set-password'a gider).
 *
 * Kapı yüklemleri işleyicilerin ayrıştırmasıyla birebir:
 *   - push/import gövdesi content-type'tan bağımsız `c.req.text()` + JSON.parse ile okunur
 *     (Hono 4.12.21 gövdeyi "text" anahtarıyla önbelleğe alıyor; işleyicinin json()'u aynı metni alır).
 *   - booking_id regex'le süzülmez; ham haliyle `$1::uuid` olarak sorguya gider. Dize olmayan
 *     booking_id (dizi, sayı, nesne) karar dışı bırakılmaz: postgres.js tipsiz parametreyi `'' + x`
 *     ile yazdığı için `["<uuid>"]` işleyicide düz uuid'e dönüşüyor. Bu biçim frontend'de yok →
 *     her kipte red kararı (`crm_gate_fn_push_bad_id`, dalga bağı yok; SPEC-P7 v3 §15 P7-SEC-1).
 *   - push'ta tek yüklem `action === 'delete'`; diğer her değer upsert.
 *   - import'ta boş boat_id atlanır; imports dizi değilse karar verilmez.
 *   - OAuth init'te onboarding_token doğruluk değeriyle (boş dize = yok).
 * Kapının "karar verilemedi → next()" dediği her durumda işleyici de başarısız olur.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';
import { sql } from './db.js';
import { ownerFlagOn, UUID_RE } from './owner/flag.js';
import { finAny, finPartnership } from './fin/flags.js';
import { getRlsConfig, isEnforcedTable, reportGate, resetGateState } from './rls.js';
import {
  getIdentity, identityErrorOutcome, reportIdentityError, ROLE_UNAVAILABLE_BODY, type Identity,
} from './rls-identity.js';

declare module 'hono' {
  interface ContextVariableMap {
    /** fnAuthz bu isteği DB kimliğiyle onayladı (SA ya da kural geçti). */
    fnGateOk?: boolean;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Bayrak
// ─────────────────────────────────────────────────────────────────────────────

export type FnCheckMode = 'off' | 'shadow' | 'enforce';

let warnedFnMode = '';

/** Tanımsız / boş / bilinmeyen → off (bilinmeyen değerde bir kez uyarır). */
export function parseFnCheckMode(raw: string | undefined): FnCheckMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'shadow' || v === 'enforce' || v === 'off') return v;
  if (v && warnedFnMode !== v) {
    warnedFnMode = v;
    console.warn(`[rls] bilinmeyen RLS_FN_CHECKS=${JSON.stringify(raw)} → off`);
  }
  return 'off';
}

export function getFnCheckMode(env: Record<string, string | undefined> = process.env): FnCheckMode {
  return parseFnCheckMode(env.RLS_FN_CHECKS);
}

/**
 * onlyRoles / email-test için (§6 adım 5): RLS_FN_CHECKS=enforce iken fnAuthz isteği DB kimliğiyle
 * onayladıysa JWT rol kontrolü atlanır. Off ve shadow'da her zaman false (bugünkü JWT davranışı).
 */
export function fnGateBypassesJwt(c: Context, env: Record<string, string | undefined> = process.env): boolean {
  return getFnCheckMode(env) === 'enforce' && c.get('fnGateOk') === true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Kural tablosu
// ─────────────────────────────────────────────────────────────────────────────

export type FnRule =
  | 'open' | 'sales' | 'admin' | 'activeKnown' | 'push' | 'import' | 'settlement' | 'settlementDel';

/** Tablodaki ham kural: 'oauth' istek başına activeKnown/open'a, settlement-transfer DELETE settlementDel'e çözülür. */
export type RawRule = FnRule | 'oauth';

const FN_PREFIX = '/functions/v1/';

/** settlement.ts:26 ile aynı (orada export edilmiyor; eşitliği fn-authz.test.ts doğrular). */
export const CONSTANTINE_BOAT_ID = '222a10f8-6d66-41ec-9162-198d26d84cde';

const RULE_GROUPS: Array<[RawRule, string[]]> = [
  ['open', ['', 'email-webhook', 'email-inbound', 'unsubscribe', 'wp-webhook', 'agency-panel', 'boat-onboarding']],
  ['sales', ['email-send', 'enroll-leads', 'reply-draft', 'generate-icebreaker', 'reply-classify', 'iys-check',
    'mail-health', 'wp-send', 'mail-metrics', 'mail-events', 'agency-forward-notify']],
  ['admin', ['admin-set-password', 'admin-unlock-login', 'email-test', 'cron-tick-warmup', 'cron-recompute-scores',
    'cron-overdue', 'cron-recurring', 'cron-daily-digest', 'cron-weekly-digest', 'daily-digest',
    'google-calendar-backfill', 'partner-calendar-sync', 'constantine-sync-provision', 'constantine-sync-run']],
  ['activeKnown', ['google-calendar-pull']],
  ['oauth', ['gmail-oauth-callback', 'google-oauth-callback']],
  ['push', ['google-calendar-push']],
  ['import', ['google-calendar-import']],
  ['settlement', ['settlement-snapshot', 'settlement-transfer']],
];

/**
 * SPEC-OWNER §4.4 (R10): `owner` anahtarı YALNIZ OWNER_LAYER=on iken `admin` kuralıyla eklenir (kapı SA'yı geçirir,
 * sahip kontrolü işleyicide). Kapalıyken tabloda yok: resolveFnRule `open` döner, kimlik sorgusu / [rls-shadow] satırı
 * yok; enforce'ta da yakalayıcının 404 function_not_found'u (403 forbidden_fn değil). Modül yüklenirken bir kez kurulur.
 */
export function buildFnRules(env: Record<string, string | undefined> = process.env): ReadonlyMap<string, RawRule> {
  const groups: Array<[RawRule, string[]]> = ownerFlagOn(env) ? [...RULE_GROUPS, ['admin', ['owner']]] : [...RULE_GROUPS];
  // SPEC-FIN §2.3: `fin` anahtarı YALNIZ en az bir FIN_* dilimi açıkken (owner deseni); alt rotanın rol kuralı işleyicide/DB'de.
  if (finAny(env)) groups.push(['activeKnown', ['fin']]);
  return new Map(groups.flatMap(([rule, names]) => names.map((n) => [n, rule] as [string, RawRule])));
}

/** Map: `__proto__` / `constructor` gibi adlar prototipe düşmez. Tabloda olmayan ad = open (işleyici 404). */
export const FN_RULES: ReadonlyMap<string, RawRule> = buildFnRules();
/** F6 (PARCA-F6 §4.7): FIN_PARTNERSHIP açıkken hesaplaşma kapısı ?boat= ile istenen tekneye bakar. Modül yüklenirken bir kez. */
const PARTNERSHIP = finPartnership();

/** `c.req.path` → kural anahtarı (/functions/v1/ sonrası ilk parça). Önek yoksa null. */
export function fnKeyFromPath(path: string): string | null {
  if (!path.startsWith(FN_PREFIX)) return null;
  const rest = path.slice(FN_PREFIX.length);
  const i = rest.indexOf('/');
  return i === -1 ? rest : rest.slice(0, i);
}

/**
 * İsteğin kuralı. `searchParam` yalnız OAuth init ayrımı için (işleyiciyle aynı: URL.searchParams.get).
 */
export function resolveFnRule(
  path: string,
  method: string,
  searchParam: (name: string) => string | null,
): { key: string; rule: FnRule } {
  const key = fnKeyFromPath(path);
  if (key === null) return { key: '', rule: 'open' };
  const raw = FN_RULES.get(key) ?? 'open';
  if (raw === 'oauth') {
    // İşleyici: init === '1' ise init modu; onboarding_token doğruluk değeriyle (boş dize yok sayılır).
    const rule: FnRule = searchParam('init') === '1' && !searchParam('onboarding_token') ? 'activeKnown' : 'open';
    return { key, rule };
  }
  if (raw === 'settlement' && key === 'settlement-transfer' && method === 'DELETE') return { key, rule: 'settlementDel' };
  return { key, rule: raw };
}

// ─────────────────────────────────────────────────────────────────────────────
// Saf karar
// ─────────────────────────────────────────────────────────────────────────────

export type FnConstraint =
  | 'crm_gate_fn_role' | 'crm_gate_fn_inactive' | 'crm_gate_fn_push_boat' | 'crm_gate_fn_push_delete_active'
  | 'crm_gate_fn_push_pending_upsert' | 'crm_gate_fn_import_boat' | 'crm_gate_fn_settlement_flag'
  | 'crm_gate_fn_settlement_boat' | 'crm_gate_fn_settlement_delete' | 'crm_gate_fn_eval_error'
  | 'crm_gate_fn_push_bad_id';

export interface PushRow {
  boat_id: string | null;
  status: string | null;
  approval_status: string | null;
  requested_by: string | null;
  via_agency: boolean;
}

export interface FnInput {
  /** push: işleyiciyle aynı yüklem — yalnız 'delete' silme, gerisi upsert. */
  action?: 'delete' | 'upsert';
  /** push: §6.1 sorgusunun satırı. */
  booking?: PushRow;
  /** import: gövdedeki imports[].boat_id değerleri (boşlar dahil; boş olanlar atlanır). */
  importBoatIds?: unknown[];
  /** via_agency dalı kabul edilir mi (agency_requests enforce ediliyor). */
  agencyVerified?: boolean;
  /** push: booking_id dize değil (dizi/sayı/nesne) → satır okunmaz, red. */
  badBookingId?: boolean;
  /** settlement, FIN_PARTNERSHIP=on: ?boat= (küçük harf uuid; yoksa CONSTANTINE). */
  settlementBoat?: string;
}

export interface FnDecision {
  allow: boolean;
  constraint?: FnConstraint;
  /** W5'e bağlı (push_boat / push_pending_upsert / import_boat): bookings enforce edilene kadar yalnız log. */
  waveBound?: boolean;
  /** via_agency dalı agency_requests enforce edilmeden kullanıldı: her kipte yalnız log. */
  viaAgencyUnverified?: boolean;
}

const lc = (v: string | null | undefined): string => (typeof v === 'string' ? v.toLowerCase() : '');

/**
 * PG uuid girişinin kabul ettiği biçimler: büyük/küçük harf, isteğe bağlı `{…}`, 4 hanelik
 * gruplardan sonra isteğe bağlı tire. Kanonik küçük harfli biçim döner; uymuyorsa null.
 * (Yalnız import'ta atama eşlemesi için; uymayan değer "eşleşmedi" sayılır = kapalı taraf.)
 */
export function normalizeUuid(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v;
  if (s.length > 1 && s[0] === '{' && s[s.length - 1] === '}') s = s.slice(1, -1);
  if (!/^[0-9a-fA-F]{4}(?:-?[0-9a-fA-F]{4}){7}$/.test(s)) return null;
  const h = s.replace(/-/g, '').toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * F6 (FIN_PARTNERSHIP=on) hesaplaşma kapısının girdisi, saf: gövde okunmaz; ?boat= yoksa {} (bugünkü karar = CONSTANTINE),
 * uuid değilse 'skip' (kapı karar vermez, işleyici 400 verir), uuid ise küçük harfli tekne.
 */
export function settlementGateInput(raw: string | null): FnInput | 'skip' {
  if (raw === null) return {};
  if (!UUID_RE.test(raw)) return 'skip';
  return { settlementBoat: raw.toLowerCase() };
}

/** Kural × kimlik (× push satırı / import tekneleri) → karar. DB'ye ve isteğe dokunmaz. */
export function decideFn(rule: FnRule, identity: Identity, input: FnInput = {}): FnDecision {
  if (identity.isSA || rule === 'open') return { allow: true };
  if (!identity.known) return { allow: false, constraint: 'crm_gate_fn_inactive' };
  const asg = identity.assignments ?? [];
  switch (rule) {
    case 'sales':
      return identity.profileRole === 'partner' ? { allow: true } : { allow: false, constraint: 'crm_gate_fn_role' };
    case 'admin':
      return { allow: false, constraint: 'crm_gate_fn_role' };
    case 'activeKnown':
      return { allow: true };
    case 'settlement': {
      if (identity.sva !== true) return { allow: false, constraint: 'crm_gate_fn_settlement_flag' };
      // F6 (PARCA-F6 §4.7): istenen tekne (girdi yoksa CONSTANTINE = bugünkü karar).
      const boat = input.settlementBoat ?? CONSTANTINE_BOAT_ID;
      if (!asg.some((a) => lc(a.boat_id) === boat)) return { allow: false, constraint: 'crm_gate_fn_settlement_boat' };
      return { allow: true };
    }
    case 'settlementDel':
      return { allow: false, constraint: 'crm_gate_fn_settlement_delete' };
    case 'import': {
      for (const raw of input.importBoatIds ?? []) {
        if (!raw) continue; // işleyici: `if (!row.boat_id) continue`
        const id = normalizeUuid(raw);
        const ok = id !== null && asg.some((a) => lc(a.boat_id) === id && (a.role === 'partner' || a.role === 'accountant'));
        if (!ok) return { allow: false, constraint: 'crm_gate_fn_import_boat', waveBound: true };
      }
      return { allow: true };
    }
    case 'push': {
      // Dize olmayan booking_id: postgres.js `'' + x` ile düz uuid'e çevirebiliyor (["<uuid>"]); kapı
      // satırı bilemez → red, dalga bağı yok (frontend bu biçimi hiç göndermez).
      if (input.badBookingId) return { allow: false, constraint: 'crm_gate_fn_push_bad_id' };
      const b = input.booking;
      if (!b) return { allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true };
      const boat = lc(b.boat_id);
      const tstar = boat !== '' && asg.some((a) => lc(a.boat_id) === boat);
      const ownPending = lc(b.requested_by) !== '' && lc(b.requested_by) === lc(identity.userId) && b.approval_status === 'pending';
      const closed = b.status === 'cancelled' || b.approval_status === 'rejected';
      if (input.action === 'delete') {
        // Önce `closed`: aktif rezervasyonun etkinliğini non-SA hiçbir koşulda silemez; tekne yabancı
        // olsa da push_delete_active (dalga bağı yok, W3'te enforce). Bayat PWA'da "Sil" → 403, yetim
        // etkinlik oluşmaz (§6.1). Yalnız closed + okunamıyor dalga bağlı push_boat (SPEC-P7 v3 §15 F1).
        if (!closed) return { allow: false, constraint: 'crm_gate_fn_push_delete_active' };
        if (!(tstar || ownPending)) return { allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true };
        return { allow: true };
      }
      if (tstar) return { allow: true };
      if (b.via_agency === true) {
        if (input.agencyVerified) return { allow: true };
        return { allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true, viaAgencyUnverified: true };
      }
      if (ownPending) return { allow: false, constraint: 'crm_gate_fn_push_pending_upsert', waveBound: true };
      return { allow: false, constraint: 'crm_gate_fn_push_boat', waveBound: true };
    }
    default:
      return { allow: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Log (§8 [rls-shadow] şeması; dedupe 60 sn, en çok 5000 anahtar)
// ─────────────────────────────────────────────────────────────────────────────

export interface FnGateReport {
  user: string;
  /** DB rolü ya da 'none'. */
  role: string;
  /** JWT rolü; yalnız `role`'den farklıysa yazılır. */
  jwtRole?: string;
  /** Kural anahtarı (tablodaki ad; istemcinin serbest metni değil). */
  fn: string;
  /** `action=<delete|upsert>` ya da `rule=<kural>`. */
  query: string;
  constraint: FnConstraint;
  wouldStatus: number;
  /** SQLSTATE (red: 42501; değerlendirme hatası: PG kodu ya da 'unknown'). */
  code?: string;
  viaAgencyUnverified?: boolean;
}

const fnStats = { gate_denies: 0, eval_errors: 0 };

export function getFnGateStats() { return { ...fnStats }; }

/** Test için (ortak kapı dedupe'u ve sayaçları da sıfırlanır). */
export function resetFnGateState(): void {
  resetGateState();
  fnStats.gate_denies = 0; fnStats.eval_errors = 0;
  warnedFnMode = '';
}

const NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/;

/**
 * Tek `[rls-shadow]` satırı (§8) — rls.ts'teki ortak reportGate üzerinden (dedupe 60 sn / 5000
 * anahtar ve [rls-shadow-stats] sayaçları REST/RPC ile ortak). Satır içeriği, gövde değeri,
 * booking id, e-posta ya da isim YOK. Anahtar (user|FN|fn:<ad>|constraint). true = yazıldı.
 */
export function reportFnGate(r: FnGateReport, now: number = Date.now()): boolean {
  return reportGate({
    user: r.user,
    role: r.role,
    jwtRole: r.jwtRole,
    method: 'FN',
    table: `fn:${NAME_RE.test(r.fn) ? r.fn : '?'}`,
    query: r.query,
    constraint: r.constraint,
    kind: 'gate',
    wouldStatus: r.wouldStatus,
    code: r.code,
    viaAgencyUnverified: r.viaAgencyUnverified,
  }, now);
}

// ─────────────────────────────────────────────────────────────────────────────
// Push sorgusu (§6.1) — test için değiştirilebilir
// ─────────────────────────────────────────────────────────────────────────────

export type PushRowLoader = (bookingId: string, uid: string) => Promise<PushRow | null>;

const defaultPushLoader: PushRowLoader = async (bookingId, uid) => {
  // $1 ham booking_id (regex yok): PG'nin uuid ayrıştırıcısı işleyicidekiyle aynı biçimleri kabul eder.
  const rows = await sql`
    SELECT b.boat_id::text AS boat_id, b.status::text AS status, b.approval_status, b.requested_by::text AS requested_by,
           EXISTS(SELECT 1 FROM agency_requests ar
                   WHERE ar.converted_booking_id = b.id AND ar.boat_id = b.boat_id
                     AND ar.status = 'converted' AND ar.reviewed_by = ${uid}::uuid) AS via_agency
    FROM bookings b WHERE b.id = ${bookingId}::uuid`;
  const r = rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    boat_id: (r.boat_id as string | null) ?? null,
    status: (r.status as string | null) ?? null,
    approval_status: (r.approval_status as string | null) ?? null,
    requested_by: (r.requested_by as string | null) ?? null,
    via_agency: r.via_agency === true,
  };
};

let pushLoader: PushRowLoader = defaultPushLoader;

/** Test için: null → varsayılan (global sql). */
export function _setPushRowLoader(fn: PushRowLoader | null): void { pushLoader = fn ?? defaultPushLoader; }

// ─────────────────────────────────────────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────────────────────────────────────────

const FORBIDDEN_FN = { error: 'forbidden', code: 'forbidden_fn' };
const UUIDISH = /^[0-9a-fA-F-]{32,36}$/;

/** Gövde: content-type'a bakılmaz (işleyicinin json()'u da bakmıyor). Okunamaz/ayrıştırılamazsa ok:false. */
async function readJsonBody(c: Context): Promise<{ ok: true; value: unknown } | { ok: false }> {
  let text: string;
  try { text = await c.req.text(); } catch { return { ok: false }; }
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

type PrepInput = { kind: 'input'; input: FnInput; action?: 'delete' | 'upsert' };
type PrepSkip = { kind: 'skip' };                                              // karar verilemedi → next() (işleyici de başarısız olur)
type PrepError = { kind: 'error'; code: string; action?: 'delete' | 'upsert' }; // değerlendirme hatası
type Prep = PrepInput | PrepSkip | PrepError;
type Outcome = { kind: 'decision'; d: FnDecision } | PrepSkip | PrepError;

/** fnAuthz: app.use('/functions/v1/*', fnAuthz) — authnMiddleware'den sonra, ilk fonksiyon rotasından önce. */
export const fnAuthz: MiddlewareHandler = async (c: Context, next: Next) => {
  const mode = getFnCheckMode();
  if (mode === 'off') return next(); // Vayo: ek sorgu, gövde okuma, log yok
  if (c.req.method === 'OPTIONS') return next();

  const { key, rule } = resolveFnRule(c.req.path, c.req.method, (n) => new URL(c.req.url).searchParams.get(n));
  if (rule === 'open') return next(); // gövde okunmaz (imzalar, multipart bozulmaz)
  const auth = c.get('auth');
  if (!auth) return next(); // işleyici bugünkü 401'ini verir
  if (auth.role === 'service_role') return next();
  // push/import yalnız POST'ta kayıtlı; diğer yöntemler catch-all 404'e gider, gövde okunmaz.
  if ((rule === 'push' || rule === 'import') && c.req.method !== 'POST') return next();

  let identity: Identity;
  try {
    identity = await getIdentity(auth.userId, { jwtRole: auth.role, mode });
  } catch (e) {
    reportIdentityError('fn', e);
    const out = identityErrorOutcome(mode, auth.role);
    if (out === 'unavailable') return c.json(ROLE_UNAVAILABLE_BODY, 503);
    return next(); // shadow: kapı bu istekte değerlendirilmez; enforce + JWT SA: SA reddedilmez
  }
  if (identity.isSA) { c.set('fnGateOk', true); return next(); }

  // push/import girdisi tek kez hazırlanır (taze okumada yeniden kullanılır).
  let prep: Prep | null = null;
  const evaluate = async (id: Identity): Promise<Outcome> => {
    if (rule === 'settlement' && PARTNERSHIP && !id.isSA && id.known) {
      const i = settlementGateInput(new URL(c.req.url).searchParams.get('boat'));
      if (i === 'skip') return { kind: 'skip' };
      return { kind: 'decision', d: decideFn(rule, id, i) };
    }
    if (id.isSA || !id.known || (rule !== 'push' && rule !== 'import')) return { kind: 'decision', d: decideFn(rule, id) };
    if (!prep) prep = await buildInput(c, rule, auth.userId);
    if (prep.kind !== 'input') return prep;
    return { kind: 'decision', d: decideFn(rule, id, prep.input) };
  };
  const report = (id: Identity, r: Pick<FnGateReport, 'constraint' | 'wouldStatus' | 'code' | 'viaAgencyUnverified'>) =>
    reportFnGate({
      user: UUIDISH.test(auth.userId) ? auth.userId : '?',
      role: id.profileRole ?? 'none',
      jwtRole: auth.role,
      fn: key,
      query: rule === 'push' ? `action=${prepAction(prep)}` : `rule=${rule}`,
      ...r,
    });
  /** skip → next(); error → log + shadow'da next(), enforce'ta 503 (non-SA; SA yukarıda geçti). */
  const finishNonDecision = (id: Identity, o: PrepSkip | PrepError) => {
    if (o.kind === 'skip') return next();
    fnStats.eval_errors++;
    report(id, { constraint: 'crm_gate_fn_eval_error', wouldStatus: 503, code: o.code });
    if (mode === 'shadow') return next();
    return c.json(ROLE_UNAVAILABLE_BODY, 503);
  };

  let o = await evaluate(identity);
  if (o.kind !== 'decision') return finishNonDecision(identity, o);
  let d = o.d;
  if (d.allow) { c.set('fnGateOk', true); return next(); }

  if (mode === 'enforce' && isEnforcedDecision(d)) {
    // Red öncesi taze okuma (rls-identity kullanıcı başına 5 sn'de 1 ile sınırlar).
    let fresh: Identity | null = null;
    try { fresh = await getIdentity(auth.userId, { fresh: true, jwtRole: auth.role, mode }); } catch { fresh = null; }
    if (fresh) {
      if (fresh.isSA) { c.set('fnGateOk', true); return next(); }
      o = await evaluate(fresh);
      if (o.kind !== 'decision') return finishNonDecision(fresh, o);
      if (o.d.allow) { c.set('fnGateOk', true); return next(); }
      identity = fresh;
      d = o.d;
    }
  }
  const enforced = mode === 'enforce' && isEnforcedDecision(d);
  fnStats.gate_denies++;
  report(identity, {
    constraint: d.constraint ?? 'crm_gate_fn_role',
    wouldStatus: 403,
    viaAgencyUnverified: d.viaAgencyUnverified,
  });
  if (enforced) return c.json(FORBIDDEN_FN, 403);
  return next(); // shadow ya da dalga bağı nedeniyle yalnız log
};

function prepAction(p: Prep | null): 'delete' | 'upsert' {
  return p && p.kind !== 'skip' && p.action === 'delete' ? 'delete' : 'upsert';
}

/** Dalga bağı (§6.1): rol/settlement/push_delete_active hemen; tekne kuralları W5'te; via_agency doğrulanmadan hiç. */
function isEnforcedDecision(d: FnDecision): boolean {
  if (d.viaAgencyUnverified) return false;
  if (!d.waveBound) return true;
  const cfg = getRlsConfig();
  return cfg.mode === 'enforce' && isEnforcedTable(cfg, 'bookings');
}

function errCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'unknown';
}

async function buildInput(c: Context, rule: FnRule, uid: string): Promise<Prep> {
  const body = await readJsonBody(c);
  if (!body.ok) return { kind: 'skip' }; // işleyici aynı metni ayrıştıramaz → bugünkü 400
  const v = body.value;
  if (v === null || typeof v !== 'object') return { kind: 'skip' }; // işleyici: null → hata, skaler → 400
  const obj = v as Record<string, unknown>;

  if (rule === 'import') {
    const imports = obj.imports;
    if (!Array.isArray(imports)) return { kind: 'skip' }; // işleyici 400
    return { kind: 'input', input: { importBoatIds: imports.map((row) => (row == null ? undefined : (row as Record<string, unknown>).boat_id)) } };
  }

  // push
  const bookingId = obj.booking_id;
  if (!bookingId || !obj.action) return { kind: 'skip' };          // işleyici 400
  const action: 'delete' | 'upsert' = obj.action === 'delete' ? 'delete' : 'upsert';
  // Dize olmayan booking_id "işleyici hata verir" diye atlanamaz: postgres.js 3.4.9 tipsiz parametreyi
  // `'' + x` ile yazar, `["<uuid>"]` / `[["<uuid>"]]` işleyicinin WHERE b.id = ${...}'inde düz uuid olur.
  if (typeof bookingId !== 'string') return { kind: 'input', input: { action, badBookingId: true }, action };
  let booking: PushRow | null;
  try {
    booking = await pushLoader(bookingId, uid);
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === '22P02') return { kind: 'skip' }; // işleyici de ayrıştıramaz
    return { kind: 'error', code: errCode(e), action };
  }
  if (!booking) return { kind: 'skip' }; // işleyici 404
  const cfg = getRlsConfig();
  const agencyVerified = cfg.mode === 'enforce' && isEnforcedTable(cfg, 'agency_requests');
  return { kind: 'input', input: { action, booking, agencyVerified }, action };
}
