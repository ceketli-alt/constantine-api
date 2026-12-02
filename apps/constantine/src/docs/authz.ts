/**
 * Yetki yoklamaları ve transaction kalıbı (SPEC-DOCS §6.2, §6.3). Import YAN ETKİSİZDİR.
 *
 *   - withDocsTx(sql, auth, fn): sql.begin → set_config lock_timeout 3s / statement_timeout 10s →
 *     applyRequestContext(tx, claim'ler) (opts YOK: rol değişmez) → fn(tx).
 *     55P03 (lock_timeout) / 57014 (statement_timeout) → 503 busy; 42501 → 503 docs_unavailable
 *     (ör. RESET ROLE unutulup docs şemasına crm_rest ile gidildi: kapalı başarısızlık, T-AZ-06).
 *   - asCrmRest(tx, fn): SET LOCAL ROLE crm_rest → current_user = 'crm_rest' iddiası → fn →
 *     RESET ROLE → current_user = 'constantine_user' iddiası. Tutmazsa 503 docs_unavailable.
 *   - V/W/C/P/isAdmin/activeUid asCrmRest İÇİNDE, G dışında (constantine_user) çağrılır.
 *   - skipRoleIfDbAdmin ve getIdentity önbelleği KULLANILMAZ; RLS_MODE okunmaz (§6.1).
 *   - SQL metinleri sabittir; tablo/sütun adı yalnız PARENTS'tan (istemci metni SQL'e girmez).
 *
 * Kural fonksiyonları (`rules`) saftır; liste `can_delete`'i ile DELETE kararı AYNI fonksiyondan
 * gelir (§5.2 MAT-3).
 */
import { applyRequestContext } from '../db.js';
import { DocsHttpError } from './http.js';
import {
  PARENTS,
  type AsCrmRest, type AuthzProbes, type DocRow, type DocsAuth, type DocsTx, type FingerprintOk,
  type ParentFacts, type ParentKind,
} from './types.js';

/** API'nin DB kullanıcısı (DB sahibi, BYPASSRLS). RESET ROLE sonrası current_user bu olmalı. */
export const DOCS_DB_OWNER = 'constantine_user';
export const DOCS_DB_PROBE_ROLE = 'crm_rest';

/** PG hata kodu → cevap. DocsHttpError olduğu gibi geçer; bilinmeyenler çağırana kalır. */
export function mapPgError(e: unknown): unknown {
  if (e instanceof DocsHttpError) return e;
  const code = (e as { code?: unknown } | null)?.code;
  if (code === '55P03' || code === '57014') return new DocsHttpError(503, 'busy', { retry_after: 5 });
  if (code === '42501') return new DocsHttpError(503, 'docs_unavailable');
  return e;
}

async function currentUser(tx: DocsTx): Promise<unknown> {
  const r = await tx`/* docs:who */ select current_user::text as u`;
  return r?.[0]?.u;
}

/** §6.3 kalıbı. fn'in fırlattığı her şey tx'i geri alır. */
export async function withDocsTx<T>(sql: any, auth: DocsAuth, fn: (tx: DocsTx) => Promise<T>): Promise<T> {
  try {
    return (await sql.begin(async (tx: DocsTx) => {
      await tx`/* docs:timeouts */ select set_config('lock_timeout', '3s', true), set_config('statement_timeout', '10s', true)`;
      // Yalnız claim'ler; opts YOK → rol değişmez (skipRoleIfDbAdmin kullanılmaz).
      await applyRequestContext(tx, { userId: auth.userId, role: auth.role, email: auth.email, jwt: auth.raw });
      return fn(tx);
    })) as T;
  } catch (e) {
    throw mapPgError(e);
  }
}

export const asCrmRest: AsCrmRest = async (tx, fn) => {
  await tx.unsafe(`SET LOCAL ROLE ${DOCS_DB_PROBE_ROLE}`, [], { simple: false });
  if ((await currentUser(tx)) !== DOCS_DB_PROBE_ROLE) throw new DocsHttpError(503, 'docs_unavailable');
  const out = await fn(tx);
  await tx.unsafe('RESET ROLE', [], { simple: false });
  if ((await currentUser(tx)) !== DOCS_DB_OWNER) throw new DocsHttpError(503, 'docs_unavailable');
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────
// §6.2 yoklamaları (sabit SQL; tablo adı PARENTS'tan)
// ─────────────────────────────────────────────────────────────────────────────

const SQL_V: Record<ParentKind, string> = {
  expense: `/* docs:v */ select boat_id::text as boat_id, ${PARENTS.expense.creatorCol}::text as creator from ${PARENTS.expense.table} where id = $1::uuid`,
  breakdown: `/* docs:v */ select boat_id::text as boat_id, ${PARENTS.breakdown.creatorCol}::text as creator from ${PARENTS.breakdown.table} where id = $1::uuid`,
};
const SQL_W: Record<ParentKind, string> = {
  expense: `/* docs:w */ select 1 as ok from ${PARENTS.expense.table} where id = $1::uuid for key share`,
  breakdown: `/* docs:w */ select 1 as ok from ${PARENTS.breakdown.table} where id = $1::uuid for key share`,
};

const lowerOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v.toLowerCase() : null);

export interface DocsProbes extends AuthzProbes {
  /** public.app_active_uid() (crm_rest altında; pasif/profilsiz → null). */
  activeUid(tx: DocsTx): Promise<string | null>;
}

export const probes: DocsProbes = {
  async probeV(tx, pk, parentId): Promise<ParentFacts | null> {
    const r = await tx.unsafe(SQL_V[pk], [parentId], { simple: false });
    const row = r?.[0];
    if (!row) return null;
    return { boat_id: lowerOrNull(row.boat_id), creator: lowerOrNull(row.creator) };
  },
  async probeW(tx, pk, parentId): Promise<boolean> {
    const r = await tx.unsafe(SQL_W[pk], [parentId], { simple: false });
    return Array.isArray(r) ? r.length > 0 : !!r?.[0];
  },
  async probeC(tx, pk, v): Promise<boolean> {
    if (pk !== 'breakdown' || !v.creator) return false;
    const r = await tx`/* docs:c */ select coalesce(${v.creator}::uuid = public.app_active_uid(), false) as c`;
    return r?.[0]?.c === true;
  },
  async probeP(tx, boatId): Promise<boolean> {
    const r = await tx`/* docs:p */ select (public.app_is_admin() or coalesce(${boatId}::uuid = any(public.app_boat_ids_with('{partner}'::public.boat_role[])), false)) as p`;
    return r?.[0]?.p === true;
  },
  async probeG(tx, pk, parentId): Promise<boolean> {
    const archive = PARENTS[pk].archive;
    if (archive === null) return true;
    const r = await tx`/* docs:g */ select not exists (select 1 from public.deleted_records d where d.table_name = ${archive} and d.record_id = ${parentId}::uuid and d.restored_at is null) as g`;
    return r?.[0]?.g === true;
  },
  async isAdmin(tx): Promise<boolean> {
    const r = await tx`/* docs:admin */ select public.app_is_admin() as a`;
    return r?.[0]?.a === true;
  },
  async activeUid(tx): Promise<string | null> {
    const r = await tx`/* docs:uid */ select public.app_active_uid()::text as u`;
    return lowerOrNull(r?.[0]?.u);
  },
};

/** F (§6.2): doc.boat_id IS NOT DISTINCT FROM V.boat_id AND doc.parent_creator IS NOT DISTINCT FROM V.creator. */
export const fingerprintOk: FingerprintOk = (doc, v) =>
  (doc.boat_id ?? null) === (v.boat_id ?? null) && (doc.parent_creator ?? null) === (v.creator ?? null);

// ─────────────────────────────────────────────────────────────────────────────
// Üst kayıt ölçümü + saf kurallar (§6.2 işlem tablosu)
// ─────────────────────────────────────────────────────────────────────────────

/** Bir üst kayıt için tek tx'te ölçülen gerçekler. */
export interface ParentAuth {
  /** G: silinme izi yok. */
  g: boolean;
  /** V: görünürse {boat_id, creator}. */
  v: ParentFacts | null;
  admin: boolean;
  /** W: FOR KEY SHARE 1 satır. */
  w: boolean;
  /** C: kendi açtığı arıza. */
  c: boolean;
  /** P: SA ya da pBoat teknesinin ortağı. */
  p: boolean;
  /** app_active_uid(). */
  me: string | null;
}

export interface MeasureOpts {
  /** W, C, P ve me de ölçülsün mü (yükleme, silme, liste). */
  write: boolean;
  /** P hangi tekneyle ölçülsün; verilmezse V.boat_id (§5.5: "P satırın boat_id'siyle"). */
  pBoat?: string | null;
}

/**
 * §6.3 sırası: G (constantine_user) → SET LOCAL ROLE crm_rest → V → isAdmin → [W, C, me, P] →
 * RESET ROLE. G yanlışsa rol hiç değişmez (üst kayıt "yok").
 */
export async function measureParent(
  tx: DocsTx, pk: ParentKind, parentId: string, o: MeasureOpts, pr: DocsProbes = probes,
): Promise<ParentAuth> {
  const pa: ParentAuth = { g: false, v: null, admin: false, w: false, c: false, p: false, me: null };
  pa.g = await pr.probeG(tx, pk, parentId);
  if (!pa.g) return pa;
  return asCrmRest(tx, async (t) => {
    pa.v = await pr.probeV(t, pk, parentId);
    if (!pa.v) return pa;
    pa.admin = await pr.isAdmin(t);
    if (o.write) {
      pa.w = await pr.probeW(t, pk, parentId);
      pa.c = await pr.probeC(t, pk, pa.v);
      pa.me = await pr.activeUid(t);
      pa.p = await pr.probeP(t, o.pBoat === undefined ? pa.v.boat_id : o.pBoat);
    }
    return pa;
  });
}

type FpRow = Pick<DocRow, 'boat_id' | 'parent_creator' | 'uploaded_by'>;

/** §6.2 işlem tablosu (saf). 0 satır ya da G yanlış → 404; F yanlış → SA dışına 404; kural tutmuyor → 403. */
export const rules = {
  /** liste/yükleme önkoşulu: V ve G. */
  visible(pa: ParentAuth): boolean {
    return pa.g && pa.v !== null;
  },
  /** Satır bu kullanıcıya görünür mü: V ve G ve (F ya da SA). */
  rowVisible(pa: ParentAuth, doc: Pick<DocRow, 'boat_id' | 'parent_creator'>): boolean {
    return rules.visible(pa) && (pa.admin || fingerprintOk(doc, pa.v as ParentFacts));
  },
  /** Satır SA'ya parmak izi uyuşmadan mı görünüyor (parent_changed). */
  parentChanged(pa: ParentAuth, doc: Pick<DocRow, 'boat_id' | 'parent_creator'>): boolean {
    return rules.visible(pa) && pa.admin && !fingerprintOk(doc, pa.v as ParentFacts);
  },
  /** yükleme: V ve G ve (W ya da C). */
  upload(pa: ParentAuth): boolean {
    return rules.visible(pa) && (pa.w || pa.c);
  },
  /**
   * silme: V ve G ve (F ya da SA) ve (W ya da C) ve (uploaded_by = app_active_uid() ya da P).
   * Liste `can_delete` bu fonksiyonla hesaplanır (MAT-3).
   */
  del(pa: ParentAuth, doc: FpRow): boolean {
    return rules.rowVisible(pa, doc) && (pa.w || pa.c) && ((pa.me !== null && doc.uploaded_by === pa.me) || pa.p);
  },
} as const;
