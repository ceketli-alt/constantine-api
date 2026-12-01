/**
 * SPEC-P7 §3: DB kimliği ve süreç içi önbellek.
 *
 * Kimlik JWT'den değil DB'den okunur (JWT 1 saat bayat kalabiliyor). Tek sorgu, global `sql`,
 * transaction DIŞINDA:
 *
 *   SELECT p.role::text AS role, p.active, p.settlement_view_access AS sva,
 *          COALESCE(json_agg(json_build_object('boat_id', ba.boat_id, 'role', ba.role::text))
 *                   FILTER (WHERE ba.id IS NOT NULL), '[]') AS asg
 *   FROM profiles p LEFT JOIN boat_assignments ba ON ba.user_id = p.id
 *   WHERE p.id = $1::uuid GROUP BY p.id
 *
 * Türetilen alanlar: known = active === true (NULL pasif) ve rol 5 bilinen rolden biri;
 * isSA = known ve super_admin; roleSetP = known ? {rol} : ∅; roleSetB = known ? {rol} ∪ atama rolleri : ∅.
 * Satır yok ya da 22P02 (sub uuid değil) → "diğer" (known=false).
 *
 * Önbellek: Map, TTL 30 sn, en çok 1000 kayıt; eşzamanlı istekler aynı sorguyu bekler (in-flight).
 * Temizlik (çağıran commit'ten SONRA çağırır):
 *   invalidateIdentityUsers(ids)  yalnız o kullanıcıların önbellek, in-flight, taze okuma ve son bilinen
 *                                 kayıtlarını siler (REST profiles / boat_assignments yazmasının döndürdüğü satırlar).
 *   invalidateIdentityCache()     hepsini siler (etkilenen kullanıcı bilinemediğinde).
 * İkisi de nesil (epoch) ilerletir: temizlikten önce başlamış okuma sonucunu isteğine döner ama
 * önbelleğe / son bilinene / taze okuma durumuna yazamaz (SPEC-P7 v3 §15 P7-SEC-3).
 * Taze okuma (opts.fresh, red öncesi): kullanıcı başına 5 sn'de en çok 1 DB okuması; aradakiler son
 * taze sonucu (ya da bekleyen taze okumayı) paylaşır — temizlikten önce başlamış taze okuma paylaşılmaz.
 * Hata: IdentityUnavailableError fırlatılır; enforce'ta son bilinen kimlik ≤5 dk ise o döner
 * (temizlenen kullanıcının son bilineni yoktur).
 *
 * Bu modül yalnız RLS_MODE ≠ off (REST/RPC) ya da RLS_FN_CHECKS ≠ off (/functions) iken çağrılır.
 * Yüklenmesi yan etkisizdir: sorgu, log, zamanlayıcı yok (api-vayo bit-aynılığı).
 */
import { sql } from './db.js';
import { registerIdentityStatsSource } from './rls.js';

export interface Identity {
  userId: string;
  profileRole: string | null;
  active: boolean;
  known: boolean;
  isSA: boolean;
  roleSetP: ReadonlySet<string>;
  roleSetB: ReadonlySet<string>;
  assignments: ReadonlyArray<{ boat_id: string; role: string }>;
  sva: boolean;
  at: number;
}

/** Kimlik sorgusunun ham satırı (asg: postgres.js json'u ayrıştırır; dize gelirse burada ayrıştırılır). */
export interface IdentityRow {
  role: string | null;
  active: boolean | null;
  sva: boolean | null;
  asg: unknown;
}

export class IdentityUnavailableError extends Error {
  readonly code: string;
  constructor(code: string) {
    super('kimlik okunamadı');
    this.name = 'IdentityUnavailableError';
    this.code = code;
  }
}

export const KNOWN_ROLES: ReadonlySet<string> = new Set(['super_admin', 'partner', 'accountant', 'captain', 'crew']);

export const IDENTITY_TTL_MS = 30_000;
export const IDENTITY_MAX = 1000;
export const FRESH_EVERY_MS = 5_000;
export const LAST_KNOWN_MAX_AGE_MS = 5 * 60_000;
export const MISMATCH_EVERY_MS = 10 * 60_000;
export const GATE_ERROR_EVERY_MS = 60_000;

// ─────────────────────────────────────────────────────────────────────────────
// Yükleyici (test için değiştirilebilir)
// ─────────────────────────────────────────────────────────────────────────────

export type IdentityLoader = (userId: string) => Promise<IdentityRow | null>;

const defaultLoader: IdentityLoader = async (userId) => {
  const rows = await sql`
    SELECT p.role::text AS role, p.active, p.settlement_view_access AS sva,
           COALESCE(json_agg(json_build_object('boat_id', ba.boat_id, 'role', ba.role::text))
                    FILTER (WHERE ba.id IS NOT NULL), '[]') AS asg
    FROM profiles p LEFT JOIN boat_assignments ba ON ba.user_id = p.id
    WHERE p.id = ${userId}::uuid GROUP BY p.id`;
  return (rows[0] as IdentityRow | undefined) ?? null;
};

let loader: IdentityLoader = defaultLoader;

/** Yalnız test: yükleyiciyi değiştirir (null → varsayılan). */
export function _setIdentityLoader(fn: IdentityLoader | null): void {
  loader = fn ?? defaultLoader;
}

// ─────────────────────────────────────────────────────────────────────────────
// Satır → Identity
// ─────────────────────────────────────────────────────────────────────────────

const UUIDISH = /^[0-9a-fA-F-]{1,64}$/;

function parseAssignments(raw: unknown): Array<{ boat_id: string; role: string }> {
  let v = raw;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return []; }
  }
  if (!Array.isArray(v)) return [];
  const out: Array<{ boat_id: string; role: string }> = [];
  for (const a of v) {
    if (a && typeof a === 'object' && typeof (a as any).boat_id === 'string' && typeof (a as any).role === 'string') {
      out.push({ boat_id: (a as any).boat_id, role: (a as any).role });
    }
  }
  return out;
}

export function buildIdentity(userId: string, row: IdentityRow | null, at: number): Identity {
  const profileRole = row && typeof row.role === 'string' ? row.role : null;
  const active = row?.active === true;
  const known = active && profileRole !== null && KNOWN_ROLES.has(profileRole);
  const assignments = row ? parseAssignments(row.asg) : [];
  const roleSetP = new Set<string>();
  const roleSetB = new Set<string>();
  if (known) {
    roleSetP.add(profileRole!);
    roleSetB.add(profileRole!);
    for (const a of assignments) roleSetB.add(a.role);
  }
  return {
    userId,
    profileRole,
    active,
    known,
    isSA: known && profileRole === 'super_admin',
    roleSetP,
    roleSetB,
    assignments: Object.freeze(assignments.map((a) => Object.freeze(a))),
    sva: row?.sva === true,
    at,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Önbellek durumu
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Nesil (epoch): her temizlik `epoch++` yapar. Okuma başladığı epoch'u taşır; sonuç ancak o epoch
 * hem genel temizlikten (globalEpoch) hem kullanıcının kendi temizliğinden (userEpoch) yeni ya da
 * eşitse önbelleğe / son bilinene yazılır ve paylaşılır.
 */
let epoch = 0;
let globalEpoch = 0;
/** Kullanıcı başına son hedefli temizliğin epoch'u (anahtar küçük harf). Sınırlı; düşen kayıt globalEpoch'a katlanır. */
const userEpoch = new Map<string, number>();
const cache = new Map<string, Identity>();
const inflight = new Map<string, { epoch: number; p: Promise<Identity> }>();
/** Son başarılı okuma (TTL'den bağımsız; enforce'ta okuma hatasında ≤5 dk ise kullanılır). */
const lastKnown = new Map<string, Identity>();
/** Taze okuma sınırı: kullanıcı başına son taze okumanın başlangıcı, epoch'u ve sonucu. */
const freshState = new Map<string, { at: number; epoch: number; p: Promise<Identity> }>();
const mismatchLoggedAt = new Map<string, number>();
let gateErrorLoggedAt = 0;
const istats = { role_mismatches: 0, identity_errors: 0, db_reads: 0 };

const lcKey = (u: string): string => u.toLowerCase();

/** Bu epoch'ta başlamış okuma hâlâ geçerli mi (sonrasında ne genel ne bu kullanıcıya hedefli temizlik oldu)? */
function isCurrent(userId: string, e: number): boolean {
  return e >= globalEpoch && e >= (userEpoch.get(lcKey(userId)) ?? 0);
}

/** Sınırlı Map'e yazar: anahtar yenilenir (sona taşınır), sınır aşılırsa en eski düşer. */
function boundedSet<V>(m: Map<string, V>, k: string, v: V, max = IDENTITY_MAX): void {
  m.delete(k);
  m.set(k, v);
  while (m.size > max) {
    const oldest = m.keys().next().value as string;
    m.delete(oldest);
  }
}

/**
 * Hepsini siler (önbellek, in-flight, taze okuma, son bilinen). Etkilenen kullanıcı bilinemediğinde
 * (ör. boat_assignments.user_id ya da profiles.id değiştiren PATCH) çağrılır; COMMIT'ten SONRA.
 * Bekleyen okumalar sonuçlarını kendi isteklerine döner ama hiçbir yere yazamaz (epoch değişti).
 */
export function invalidateIdentityCache(): void {
  epoch++;
  globalEpoch = epoch;
  userEpoch.clear();
  cache.clear();
  inflight.clear();
  freshState.clear();
  lastKnown.clear();
}

/**
 * Yalnız verilen kullanıcıların kayıtlarını siler (önbellek, in-flight, taze okuma, son bilinen);
 * diğer kullanıcıların önbelleğine dokunmaz. REST profiles / boat_assignments yazmasının döndürdüğü
 * satırların id / user_id'siyle, COMMIT'ten SONRA çağrılır. Boş liste → hiçbir şey.
 */
export function invalidateIdentityUsers(userIds: Iterable<string>): void {
  const keys = new Set<string>();
  for (const u of userIds) if (typeof u === 'string' && u) keys.add(lcKey(u));
  if (keys.size === 0) return;
  if (keys.size > IDENTITY_MAX) { invalidateIdentityCache(); return; }
  epoch++;
  for (const k of keys) {
    userEpoch.delete(k);
    userEpoch.set(k, epoch);
  }
  while (userEpoch.size > IDENTITY_MAX) {
    const [oldest, e] = userEpoch.entries().next().value as [string, number];
    userEpoch.delete(oldest);
    // Düşen kaydın koruması kaybolmasın: o epoch'tan önce başlamış tüm okumalar yazamaz.
    if (e > globalEpoch) globalEpoch = e;
  }
  for (const m of [cache, inflight, freshState, lastKnown] as Array<Map<string, unknown>>) {
    for (const k of [...m.keys()]) if (keys.has(lcKey(k))) m.delete(k);
  }
}

/** Yalnız test/yeniden başlatma: tüm durum ve sınırlayıcılar sıfırlanır. */
export function resetIdentityCache(): void {
  epoch++;
  globalEpoch = epoch;
  userEpoch.clear();
  cache.clear();
  inflight.clear();
  lastKnown.clear();
  freshState.clear();
  mismatchLoggedAt.clear();
  gateErrorLoggedAt = 0;
  istats.role_mismatches = 0;
  istats.identity_errors = 0;
  istats.db_reads = 0;
}

export function getIdentityStats(): { role_mismatches: number; identity_errors: number; db_reads: number; cached: number } {
  return { ...istats, cached: cache.size };
}

// [rls-shadow-stats] satırı (rls.ts) bu sayaçları buradan okur. Yalnız fonksiyon ataması: sorgu/log yok.
registerIdentityStatsSource(() => istats);

function pgCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c) ? c : 'unknown';
}

/** DB'den okur; satır yok / 22P02 → "diğer". Başka hata → IdentityUnavailableError. */
async function loadOnce(userId: string, e: number): Promise<Identity> {
  let row: IdentityRow | null;
  try {
    istats.db_reads++;
    row = await loader(userId);
  } catch (err) {
    const code = pgCode(err);
    if (code !== '22P02') throw new IdentityUnavailableError(code);
    row = null;
  }
  const id = buildIdentity(userId, row, Date.now());
  if (isCurrent(userId, e)) {
    boundedSet(cache, userId, id);
    boundedSet(lastKnown, userId, id);
  }
  return id;
}

function startLoad(userId: string): Promise<Identity> {
  const e = epoch;
  const p = loadOnce(userId, e).finally(() => {
    const cur = inflight.get(userId);
    if (cur && cur.p === p) inflight.delete(userId);
  });
  inflight.set(userId, { epoch: e, p });
  return p;
}

function startFresh(userId: string): Promise<Identity> {
  const now = Date.now();
  const prev = freshState.get(userId);
  // Temizlikten önce başlamış taze okuma paylaşılmaz (bayat kimliği 5 sn boyunca geri vermesin).
  if (prev && now - prev.at < FRESH_EVERY_MS && isCurrent(userId, prev.epoch)) return prev.p;
  const e = epoch;
  const p = loadOnce(userId, e);
  // Reddedilen sözün "unhandled rejection" sayılmaması için (çağıran yine kendi kopyasını bekler).
  p.catch(() => {});
  boundedSet(freshState, userId, { at: now, epoch: e, p });
  return p;
}

/**
 * İsteğin DB kimliği.
 *   opts.fresh    önbelleği atla (enforce'ta red öncesi); kullanıcı başına 5 sn'de en çok 1 okuma.
 *   opts.jwtRole  JWT'deki rol; yalnız uyuşmazlık logu için (karar DB'den).
 *   opts.mode     'enforce' iken okuma hatasında son bilinen kimlik (≤5 dk) döner; değilse fırlatır.
 * Fırlatır: IdentityUnavailableError. Çağıran shadow'da kapıyı atlar; enforce'ta
 * identityErrorOutcome(...) ile JWT SA → geç, diğerleri 503 role_unavailable.
 */
export async function getIdentity(
  userId: string,
  opts: { fresh?: boolean; jwtRole?: string; mode?: 'shadow' | 'enforce' } = {},
): Promise<Identity> {
  let id: Identity;
  try {
    if (opts.fresh) {
      id = await startFresh(userId);
    } else {
      const hit = cache.get(userId);
      if (hit && Date.now() - hit.at < IDENTITY_TTL_MS) {
        id = hit;
      } else {
        if (hit) cache.delete(userId);
        const cur = inflight.get(userId);
        id = await (cur && isCurrent(userId, cur.epoch) ? cur.p : startLoad(userId));
      }
    }
  } catch (e) {
    istats.identity_errors++;
    const err = e instanceof IdentityUnavailableError ? e : new IdentityUnavailableError(pgCode(e));
    if (opts.mode === 'enforce') {
      const lk = lastKnown.get(userId);
      if (lk && Date.now() - lk.at <= LAST_KNOWN_MAX_AGE_MS) {
        maybeLogMismatch(lk, opts.jwtRole);
        return lk;
      }
    }
    throw err;
  }
  maybeLogMismatch(id, opts.jwtRole);
  return id;
}

/**
 * Okuma hatasında (son bilinen de yoksa) ne yapılacağı (§3):
 *   shadow  → 'skip'        kapı bu istekte değerlendirilmez, istek sürer
 *   enforce → 'allow_sa'    JWT rolü super_admin ise geçer (SA reddedilmez)
 *           → 'unavailable' diğer herkese 503 {code:'role_unavailable'}
 */
export function identityErrorOutcome(mode: 'shadow' | 'enforce', jwtRole: string | undefined): 'skip' | 'allow_sa' | 'unavailable' {
  if (mode !== 'enforce') return 'skip';
  return jwtRole === 'super_admin' ? 'allow_sa' : 'unavailable';
}

export const ROLE_UNAVAILABLE_BODY = Object.freeze({
  code: 'role_unavailable',
  message: 'Yetki şu an doğrulanamıyor, tekrar dene.',
});

// ─────────────────────────────────────────────────────────────────────────────
// Loglar
// ─────────────────────────────────────────────────────────────────────────────

function safeLog(tag: string, obj: Record<string, unknown>): void {
  try { console.log(`${tag} ${JSON.stringify(obj)}`); } catch { /* log isteği bozmasın */ }
}

const ROLE_NAME_RE = /^[a-z_]{1,32}$/;
const roleOrNull = (v: unknown): string | null => (typeof v === 'string' && ROLE_NAME_RE.test(v) ? v : null);

/**
 * `[rls-role-mismatch]` (§3): JWT rolü DB rolünden farklıysa ya da (DB'de SA değilken)
 * atama rollerinden biri profil rolünden farklıysa; kullanıcı başına 10 dakikada bir.
 * İçerik: yalnız id, rol adları, active. jwtRole verilmezse yalnız atama karşılaştırılır.
 */
function maybeLogMismatch(id: Identity, jwtRole: string | undefined): void {
  try {
    const jwtDiff = jwtRole !== undefined && jwtRole !== id.profileRole;
    const assignRoles = [...new Set(id.assignments.map((a) => a.role))].sort();
    const assignDiff = !id.isSA && id.profileRole !== null && assignRoles.some((r) => r !== id.profileRole);
    if (!jwtDiff && !assignDiff) return;
    const now = Date.now();
    const last = mismatchLoggedAt.get(id.userId);
    if (last !== undefined && now - last < MISMATCH_EVERY_MS) return;
    boundedSet(mismatchLoggedAt, id.userId, now);
    istats.role_mismatches++;
    safeLog('[rls-role-mismatch]', {
      ts: new Date(now).toISOString(),
      user: UUIDISH.test(id.userId) ? id.userId : '?',
      jwt_role: roleOrNull(jwtRole),
      db_role: roleOrNull(id.profileRole),
      active: id.active,
      assign_roles: assignRoles.filter((r) => ROLE_NAME_RE.test(r)),
    });
  } catch { /* yok say */ }
}

/**
 * `[rls-gate-error] {"ts","where","code"}`: kimlik okunamadı; süreç genelinde dakikada en çok 1 satır.
 * true = yazıldı.
 */
export function reportIdentityError(where: 'rest' | 'rpc' | 'fn', err: unknown): boolean {
  const now = Date.now();
  if (gateErrorLoggedAt !== 0 && now - gateErrorLoggedAt < GATE_ERROR_EVERY_MS) return false;
  gateErrorLoggedAt = now;
  const code = err instanceof IdentityUnavailableError ? err.code : pgCode(err);
  safeLog('[rls-gate-error]', { ts: new Date(now).toISOString(), where, code });
  return true;
}
