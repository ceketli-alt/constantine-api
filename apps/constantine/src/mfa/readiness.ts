/**
 * SPEC-2FA §2.3 — hazırlık (yalnız on; tembel, ilk istekte; timer yok). `docs/config.ts`
 * createReadiness birebir ALINMAZ: orada DB hatası 60 sn saklanıyordu, burada atlatma penceresi olurdu.
 *
 * R-DB üç durumlu:
 *   present → kalıcı memo; bir mfa sorgusu 42P01/3F000 dönerse `invalidate()` ile düşer.
 *   absent  → 60 sn memo (migration uygulanmamış; bugünkü giriş).
 *   error   → SAKLANMAZ (sorgu hatası ya da kısmi şema); çağıran 503 döner.
 * R-FULL = R-DB present + crm_rest'in `mfa` USAGE'ı yok + anahtar dosyası geçerli + SUPABASE_JWT_SECRET boş.
 *   başarı kalıcı memo (anahtar bellekte, değişiklik restart'ta etkili); başarısızlık 60 sn memo.
 * Başarısız adım: `[mfa] hazır değil: <adım>` (adım başına en çok 60 sn'de bir).
 */
import type { Keyring } from '../docs/keyring.js';
import { loadMfaKeys, MfaKeyError } from './keys.js';
import type { MfaLogger } from './log.js';

export type DbState = 'present' | 'absent' | 'error';
export type FullStep = 'tables' | 'partial' | 'crm_rest_usage' | 'key_file' | 'key_id' | 'second_issuer' | 'db';
export type FullResult = { ok: true; keys: Keyring } | { ok: false; step: FullStep };

export const TABLES = ['factors', 'pending_factors', 'recovery_codes', 'session_floor', 'admin_actions'] as const;
const MEMO_MS = 60_000;

/** Tek sorgu: beş tablonun varlığı. Throw → error. */
export type DbProbe = () => Promise<boolean[]>;
export type UsageProbe = () => Promise<boolean>;

export interface ReadinessDeps {
  env: Record<string, string | undefined>;
  dbProbe: DbProbe;
  usageProbe: UsageProbe;
  expectedUid: number;
  log: MfaLogger;
  now?: () => number;
  loadKeys?: (env: Record<string, string | undefined>, uid: number) => Promise<Keyring>;
}

export interface MfaReadiness {
  db(): Promise<DbState>;
  full(): Promise<FullResult>;
  /** Anahtarlık (R-FULL'den bağımsız): yalnız çözme için; başarısızsa null. */
  keys(): Promise<Keyring | null>;
  /** 42P01/3F000 görüldü: present memo düşer, log yazılır. */
  invalidate(): void;
}

export function sqlProbes(sql: any): { dbProbe: DbProbe; usageProbe: UsageProbe } {
  return {
    dbProbe: async () => {
      const [r] = await sql`
        select to_regclass('mfa.factors') is not null as a,
               to_regclass('mfa.pending_factors') is not null as b,
               to_regclass('mfa.recovery_codes') is not null as c,
               to_regclass('mfa.session_floor') is not null as d,
               to_regclass('mfa.admin_actions') is not null as e`;
      return [r.a, r.b, r.c, r.d, r.e].map(Boolean);
    },
    usageProbe: async () => {
      const [r] = await sql`
        select case when exists (select 1 from pg_roles where rolname = 'crm_rest')
                    then has_schema_privilege('crm_rest', 'mfa', 'USAGE') else false end as u`;
      return Boolean(r.u);
    },
  };
}

export function createMfaReadiness(d: ReadinessDeps): MfaReadiness {
  const now = d.now ?? (() => Date.now());
  const loadKeys = d.loadKeys ?? loadMfaKeys;
  const lastLog = new Map<string, number>();
  const warn = (step: string) => {
    const t = now();
    const prev = lastLog.get(step);
    if (prev !== undefined && t - prev < MEMO_MS) return;
    lastLog.set(step, t);
    d.log(`hazır değil: ${step}`);
  };

  let present = false;
  let absentUntil = 0;
  let fullOk: FullResult | null = null;
  let fullFailUntil = 0;
  let fullFail: FullResult | null = null;
  let keyring: Keyring | null = null;
  let keyFailUntil = 0;
  let keyFailStep: 'key_file' | 'key_id' = 'key_file';

  async function db(): Promise<DbState> {
    if (present) return 'present';
    if (absentUntil > now()) return 'absent';
    let flags: boolean[];
    try {
      flags = await d.dbProbe();
    } catch {
      warn('db');
      return 'error';
    }
    const n = flags.filter(Boolean).length;
    if (n === TABLES.length) { present = true; return 'present'; }
    if (n === 0) { absentUntil = now() + MEMO_MS; warn('tables'); return 'absent'; }
    warn('partial');
    return 'error';
  }

  async function keys(): Promise<Keyring | null> {
    if (keyring) return keyring;
    if (keyFailUntil > now()) return null;
    try {
      keyring = await loadKeys(d.env, d.expectedUid);
      return keyring;
    } catch (e) {
      keyFailStep = e instanceof MfaKeyError ? e.step : 'key_file';
      keyFailUntil = now() + MEMO_MS;
      warn(keyFailStep);
      return null;
    }
  }

  async function full(): Promise<FullResult> {
    const st = await db();
    if (st !== 'present') return { ok: false, step: st === 'absent' ? 'tables' : 'db' };
    if (fullOk) return fullOk;
    if (fullFail && fullFailUntil > now()) return fullFail;
    const fail = (step: FullStep): FullResult => {
      fullFail = { ok: false, step };
      fullFailUntil = now() + MEMO_MS;
      warn(step);
      return fullFail;
    };
    let usage: boolean;
    try { usage = await d.usageProbe(); } catch { warn('db'); return { ok: false, step: 'db' }; }
    if (usage) return fail('crm_rest_usage');
    const k = await keys();
    if (!k) return fail(keyFailStep);
    if ((d.env.SUPABASE_JWT_SECRET ?? '') !== '') return fail('second_issuer');
    fullOk = { ok: true, keys: k };
    return fullOk;
  }

  function invalidate(): void {
    present = false;
    fullOk = null;
    fullFail = null;
    absentUntil = 0;
    lastLog.set('tables', now());
    d.log('hazır değil: tables');
  }

  return { db, full, keys, invalidate };
}
