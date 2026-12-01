/**
 * Belge deposu bayrağı, yapılandırma ve hazırlık kontrolü (SPEC-DOCS §2).
 *
 * Import YAN ETKİSİZDİR (§2.2): üst düzeyde sorgu, fs, mkdir, zamanlayıcı, console yok.
 * server.ts yalnız `docsFlagOn(process.env)` çağırır; hazırlık yalnız bayrak açıkken ve
 * İLK İSTEKTE tembel çalışır (memo; başarısızlıkta 60 sn sonra yeniden denenir, §2.3).
 */
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { getRlsConfig, isEnforcedTable, REQUIRED_GUARD_VERSION } from '../rls.js';
import { verifyAllCanaries } from './blobstore.js';
import { KeyringError, readKeyring, type Keyring } from './keyring.js';
import { logNotReady, UNKNOWN_FLAG_LINE, type NotReadyStep } from './log.js';
import { DB_MAX_BYTE_SIZE } from './types.js';

type Env = Record<string, string | undefined>;

// ─────────────────────────────────────────────────────────────────────────────
// Bayrak (§2.1, §2.2)
// ─────────────────────────────────────────────────────────────────────────────

let warnedFlag: string | undefined;

/**
 * Yalnız tam olarak 'on' açar. Tanımsız → kapalı, log yok. 'off' → kapalı, log yok.
 * Başka her tanımlı değer ('', 'ON', ' on', 'yes', '1' …) → kapalı + tek satır uyarı
 * (aynı değer için bir kez; fn-authz.ts parseFnCheckMode kalıbı).
 */
export function docsFlagOn(env: Env = process.env): boolean {
  const v = env.DOCS_STORE;
  if (v === undefined) return false;
  if (v === 'on') return true;
  if (v === 'off') return false;
  if (warnedFlag !== v) {
    warnedFlag = v;
    console.warn(UNKNOWN_FLAG_LINE);
  }
  return false;
}

/** Test için uyarı belleğini sıfırlar. */
export function resetDocsFlagWarning(): void { warnedFlag = undefined; }

// ─────────────────────────────────────────────────────────────────────────────
// Yapılandırma (§2.1) — saf ayrıştırma, fs yok
// ─────────────────────────────────────────────────────────────────────────────

export interface DocsConfig {
  dir: string;
  keyringFile: string;
  kekIdRaw: string | undefined;
  maxBytes: number;
  minFreeMb: number;
  maxTotalMb: number;
  userTrashMb: number;
  maxTrashMb: number;
  retentionDays: number;
  mirrorDir: string;
  mirrorKeepDays: number;
  imageReencode: 'off' | 'im';
  scanner: 'off' | 'clamd';
  scannerSocket: string;
  scannerFail: 'closed' | 'open';
  auditIp: boolean;
}

export const DOCS_DEFAULTS = {
  DOCS_DIR: '/var/lib/constantine-docs',
  DOCS_KEYRING_FILE: '/etc/constantine-docs/keyring',
  DOCS_MAX_BYTES: DB_MAX_BYTE_SIZE,
  DOCS_MIN_FREE_MB: 4096,
  DOCS_MAX_TOTAL_MB: 3072,
  DOCS_USER_TRASH_MB: 256,
  DOCS_MAX_TRASH_MB: 1024,
  DOCS_RETENTION_DAYS: 30,
  DOCS_MIRROR_DIR: '/var/backups/constantine-docs/mirror',
  DOCS_MIRROR_KEEP_DAYS: 14,
  DOCS_SCANNER_SOCKET: '/run/clamav/clamd.ctl',
} as const;

export class ConfigError extends Error {
  readonly step: NotReadyStep;
  constructor(step: NotReadyStep, msg: string) { super(msg); this.name = 'ConfigError'; this.step = step; }
}

function posInt(env: Env, key: keyof typeof DOCS_DEFAULTS & string, def: number): number {
  const raw = env[key];
  if (raw === undefined) return def;
  const t = raw.trim();
  if (!/^[1-9][0-9]{0,11}$/.test(t)) throw new ConfigError('config', `${key} pozitif tamsayı değil`);
  return Number(t);
}

function oneOf<T extends string>(env: Env, key: string, allowed: readonly T[], def: T): T {
  const raw = env[key];
  if (raw === undefined) return def;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new ConfigError('config', `${key} geçersiz`);
}

/** Env'i ayrıştırır (fs yok). Geçersiz değer → ConfigError (kapalı başarısızlık). */
export function parseDocsConfig(env: Env): DocsConfig {
  const maxBytesRaw = env.DOCS_MAX_BYTES;
  let maxBytes: number = DOCS_DEFAULTS.DOCS_MAX_BYTES;
  if (maxBytesRaw !== undefined) {
    const t = maxBytesRaw.trim();
    if (!/^[1-9][0-9]{0,11}$/.test(t)) throw new ConfigError('max_bytes', 'DOCS_MAX_BYTES pozitif tamsayı değil');
    maxBytes = Number(t);
  }
  if (maxBytes > DB_MAX_BYTE_SIZE) throw new ConfigError('max_bytes', 'DOCS_MAX_BYTES > 15728640');
  return {
    dir: env.DOCS_DIR ?? DOCS_DEFAULTS.DOCS_DIR,
    keyringFile: env.DOCS_KEYRING_FILE ?? DOCS_DEFAULTS.DOCS_KEYRING_FILE,
    kekIdRaw: env.DOCS_KEK_ID,
    maxBytes,
    minFreeMb: posInt(env, 'DOCS_MIN_FREE_MB', DOCS_DEFAULTS.DOCS_MIN_FREE_MB),
    maxTotalMb: posInt(env, 'DOCS_MAX_TOTAL_MB', DOCS_DEFAULTS.DOCS_MAX_TOTAL_MB),
    userTrashMb: posInt(env, 'DOCS_USER_TRASH_MB', DOCS_DEFAULTS.DOCS_USER_TRASH_MB),
    maxTrashMb: posInt(env, 'DOCS_MAX_TRASH_MB', DOCS_DEFAULTS.DOCS_MAX_TRASH_MB),
    retentionDays: posInt(env, 'DOCS_RETENTION_DAYS', DOCS_DEFAULTS.DOCS_RETENTION_DAYS),
    mirrorDir: env.DOCS_MIRROR_DIR ?? DOCS_DEFAULTS.DOCS_MIRROR_DIR,
    mirrorKeepDays: posInt(env, 'DOCS_MIRROR_KEEP_DAYS', DOCS_DEFAULTS.DOCS_MIRROR_KEEP_DAYS),
    imageReencode: oneOf(env, 'DOCS_IMAGE_REENCODE', ['off', 'im'] as const, 'off'),
    scanner: oneOf(env, 'DOCS_SCANNER', ['off', 'clamd'] as const, 'off'),
    scannerSocket: env.DOCS_SCANNER_SOCKET ?? DOCS_DEFAULTS.DOCS_SCANNER_SOCKET,
    scannerFail: oneOf(env, 'DOCS_SCANNER_FAIL', ['closed', 'open'] as const, 'closed'),
    auditIp: oneOf(env, 'DOCS_AUDIT_IP', ['off', 'on'] as const, 'off') === 'on',
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Hazırlık (§2.3)
// ─────────────────────────────────────────────────────────────────────────────

/** Adım 4'ün DB ölçümü. */
export interface DbProbeResult {
  /** to_regclass('docs.documents') is not null */
  docsTable: boolean;
  /** public.app_guard_version() (yoksa null) */
  guardVersion: number | null;
  /** has_schema_privilege('crm_rest','docs','USAGE') (şema yoksa null) */
  crmRestUsage: boolean | null;
}
export type DbProbe = () => Promise<DbProbeResult>;

/** Varsayılan DB yoklaması (global sql ile, constantine_user). Şema/fonksiyon yoksa hata → 'db'. */
export function defaultDbProbe(sql: any): DbProbe {
  return async () => {
    const rows = await sql`
      select to_regclass('docs.documents') is not null as t,
             public.app_guard_version() as g,
             case when to_regnamespace('docs') is null then null
                  else has_schema_privilege('crm_rest', 'docs', 'USAGE') end as u`;
    const r = rows?.[0] ?? {};
    return {
      docsTable: r.t === true,
      guardVersion: r.g === null || r.g === undefined ? null : Number(r.g),
      crmRestUsage: r.u === null || r.u === undefined ? null : r.u === true,
    };
  };
}

/** §2.3 adım 5 ek şartı: ya bir env değeri ya da RLS_ENFORCE_TABLES'ta zorlanan bir tablo. */
export type AuthzExtra =
  | { kind: 'env'; key: string; value: string }
  | { kind: 'table'; table: string; why: string };

/**
 * §2.3 adım 5 ek şartları (DOCS_AUTHZ_EXTRA): T-AZ-14 envanterinin sonucu (1 Ara 2026, kod + pg_proc
 * okuması; ayrıntı belge-deposu/DOGRULA-RAPOR-v1.md):
 *
 *  - RPC_ALLOWLIST'teki 26 fonksiyondan bu dört tabloya yazan TEK yol `generate_recurring_expenses`
 *    (SECURITY DEFINER → `_rpc0020_generate_recurring_expenses`): `recurring_expense_templates`
 *    satırlarından `expenses`'e INSERT eder; `boat_id := default_boat_id`, `created_by := şablonun
 *    created_by`'ı, `status` `auto_approve`'a göre `approved` olabilir. Aynı fonksiyon her gece
 *    cron-scheduler'dan da (constantine_user) çağrılır. `app_rpc_check` bu ad için rol şartı koymaz
 *    (yalnız pasif hesap) → `RLS_RPC_CHECKS=enforce` bu yolu KAPATMAZ. Yolu kapatan şablon tablosunun
 *    yazma kuralıdır: enforce'ta `crm_recurring_expense_templates_ins/upd` yalnız SA ya da
 *    `default_boat_id` teknesinin ortağı. Şablon tablosu RLS_ENFORCE_TABLES dışında kalırsa
 *    (RLS_MODE=enforce'ta rol kapısı tayfa/kaptan/muhasebeyi durdurur ama) başka teknenin ORTAĞI
 *    REST'le yabancı tekneye şablon yazıp (created_by := kendisi) o teknede yeni bir gidere "sahip"
 *    olur (V, kendi girdiği gider dalı) ve oraya yüklenen fişleri görür; shadow'da bunu girişli
 *    herkes yapar. Bu yüzden şablon tablosu da enforce'ta olmalı (docs-authz-rest-pg.test.ts).
 *  - /functions/v1 altında bu dört tabloya doğrudan yazan işleyici yok. `cron-recurring` (yalnız ADMIN)
 *    aynı `generate_recurring_expenses`'i çağırır: kaynak yine şablon tablosu, aynı şartla kapanır.
 *    `admin-set-password` (yalnız SA) yeni auth.users açabilir → handle_new_user → atamasız profil;
 *    yetki açmaz.
 *  - Bu dört tabloya yazan tetikleyici (başka tablodan) yok; `restore_deleted_record` /
 *    `_restore_archived_row` RPC_ALLOWLIST'te değil.
 */
export const DOCS_AUTHZ_EXTRA: ReadonlyArray<AuthzExtra> = [
  { kind: 'table', table: 'recurring_expense_templates', why: 'generate_recurring_expenses → expenses (created_by/boat_id şablondan)' },
];

/** Yetkinin dayandığı tablolar (§2.3 adım 5, SEC-1). */
export const AUTHZ_INPUT_TABLES = ['expenses', 'breakdowns', 'boat_assignments', 'profiles'] as const;

/** Adım 5'in env kısmı (saf). guardVersion adım 4'ten gelir. */
export function authzInputsEnforced(env: Env, guardVersion: number | null): boolean {
  const cfg = getRlsConfig(env);
  if (cfg.mode !== 'enforce') return false;
  for (const t of AUTHZ_INPUT_TABLES) if (!isEnforcedTable(cfg, t)) return false;
  if (guardVersion === null || guardVersion < REQUIRED_GUARD_VERSION) return false;
  for (const x of DOCS_AUTHZ_EXTRA) {
    if (x.kind === 'table' && !isEnforcedTable(cfg, x.table)) return false;
    if (x.kind === 'env' && (env[x.key] ?? '').trim().toLowerCase() !== x.value) return false;
  }
  return true;
}

export interface ReadyState {
  cfg: DocsConfig;
  /** realpath'i alınmış DOCS_DIR. */
  root: string;
  keyring: Keyring;
}
export type Readiness = { ok: true; state: ReadyState } | { ok: false; step: NotReadyStep };

export interface ReadinessDeps {
  env: Env;
  dbProbe: DbProbe;
  now?: () => number;
  /** Dizin ve anahtarlık sahibi (üretimde root = 0). */
  expectedUid?: number;
  /** DOCS_IMAGE_REENCODE=im iken `work/` sahibi (üretimde nobody = 65534, §3.1). */
  workUid?: number;
}

export const READINESS_RETRY_MS = 60_000;

function underVarWww(p: string): boolean {
  return p === '/var/www' || p.startsWith('/var/www/');
}

async function checkOwnedDir(p: string, uid: number): Promise<void> {
  let st;
  try { st = await lstat(p); } catch { throw new ConfigError('dir', 'dizin yok'); }
  if (!st.isDirectory()) throw new ConfigError('dir', 'dizin değil');
  if (st.uid !== uid) throw new ConfigError('dir', 'sahibi yanlış');
  if ((st.mode & 0o777) !== 0o700) throw new ConfigError('dir', 'mod 0700 değil');
}

/** Adım 1–5'i sırayla ölçer. Başarısızlık etiketi sır/yol içermez. */
export async function checkReadiness(deps: ReadinessDeps): Promise<Readiness> {
  const uid = deps.expectedUid ?? 0;
  try {
    // 1. Yapılandırma + dizin
    const cfg = parseDocsConfig(deps.env);
    if (!path.isAbsolute(cfg.dir)) throw new ConfigError('dir', 'göreli');
    const lexical = path.resolve(cfg.dir);
    if (lexical === '/' || underVarWww(lexical)) throw new ConfigError('dir', 'yasak konum');
    let root: string;
    try { root = await realpath(cfg.dir); } catch { throw new ConfigError('dir', 'realpath'); }
    if (root === '/' || underVarWww(root)) throw new ConfigError('dir', 'yasak konum');
    await checkOwnedDir(root, uid);
    await checkOwnedDir(path.join(root, 'objects'), uid);
    await checkOwnedDir(path.join(root, 'tmp'), uid);
    // §3.1 work/ (nobody 0700) yalnız yeniden kodlama eklentisi açıkken gerekir; yoksa ImageMagick
    // geçici dosya yazamaz ve her görüntü 422 alırdı → kapalı başarısızlık burada.
    if (cfg.imageReencode === 'im') await checkOwnedDir(path.join(root, 'work'), deps.workUid ?? 65534);

    // 2. Anahtarlık + DOCS_KEK_ID
    const keyring = await readKeyring({ file: cfg.keyringFile, kekIdRaw: cfg.kekIdRaw, expectedUid: uid });

    // 3. Her anahtarın canary'si
    if (!(await verifyAllCanaries(root, keyring))) throw new ConfigError('canary', 'canary');

    // 4. DB
    let db: DbProbeResult;
    try { db = await deps.dbProbe(); } catch { throw new ConfigError('db', 'sorgu'); }
    if (!db.docsTable) throw new ConfigError('db', 'docs.documents yok');
    // [Sürüm 3, CONF-2] Adım 4 guard sürümünün yalnız ölçülebildiğini denetler; `>= 2` şartı adım 5'in
    // (authzInputsEnforced) parçasıdır, böylece guard 1 log'da `authz_inputs_not_enforced` görünür (T-CFG-04).
    if (db.guardVersion === null) throw new ConfigError('db', 'guard');
    if (db.crmRestUsage !== false) throw new ConfigError('db', 'crm_rest USAGE');

    // 5. Yetki girdileri zorlanıyor mu (SEC-1)
    if (!authzInputsEnforced(deps.env, db.guardVersion)) throw new ConfigError('authz_inputs_not_enforced', 'enforce değil');

    return { ok: true, state: { cfg, root, keyring } };
  } catch (e) {
    if (e instanceof ConfigError || e instanceof KeyringError) return { ok: false, step: e.step };
    return { ok: false, step: 'config' };
  }
}

export interface ReadinessHandle {
  /** Hazırlık sonucunu döner (ilk çağrıda ölçer; başarı kalıcı, başarısızlık 60 sn memo). */
  get(): Promise<Readiness>;
  /** Test için memo'yu siler. */
  reset(): void;
}

/**
 * Tembel memo. Eşzamanlı ilk istekler aynı ölçümü bekler. Başarısız ölçüm tek satır
 * `[docs] hazır değil: <adım>` yazar ve 60 sn boyunca yeniden ölçülmez.
 */
export function createReadiness(deps: ReadinessDeps): ReadinessHandle {
  const now = deps.now ?? Date.now;
  let ok: Readiness | null = null;
  let fail: { at: number; r: Readiness } | null = null;
  let inflight: Promise<Readiness> | null = null;
  return {
    async get() {
      if (ok) return ok;
      if (fail && now() - fail.at < READINESS_RETRY_MS) return fail.r;
      if (!inflight) {
        inflight = (async () => {
          const r = await checkReadiness(deps);
          if (r.ok) { ok = r; fail = null; } else { fail = { at: now(), r }; logNotReady(r.step); }
          return r;
        })().finally(() => { inflight = null; });
      }
      return inflight;
    },
    reset() { ok = null; fail = null; inflight = null; },
  };
}
