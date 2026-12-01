/**
 * Yetki yoklamaları (SPEC-DOCS §6). SÖZLEŞME + KAPALI STUB.
 *
 * Sözleşme (types.ts AuthzProbes, WithDocsTx, AsCrmRest, FingerprintOk):
 *   - withDocsTx(auth, fn): sql.begin → set_config lock_timeout 3s / statement_timeout 10s →
 *     applyRequestContext(tx, ctx) (opts YOK, rol değişmez) → fn(tx). 55P03 → DocsHttpError(503,'busy').
 *   - asCrmRest(tx, fn): SET LOCAL ROLE crm_rest → current_user = 'crm_rest' iddiası → fn(tx) →
 *     RESET ROLE → current_user = 'constantine_user' iddiası. İddia tutmazsa 503 docs_unavailable.
 *   - V/W/C/P/isAdmin asCrmRest İÇİNDE, G dışında (constantine_user) çağrılır.
 *   - skipRoleIfDbAdmin KULLANILMAZ; getIdentity önbelleği KULLANILMAZ; RLS_MODE okunmaz.
 *
 * TODO(yetki ajanı): gerçek SQL (§6.2 tablosu) ve §6.3 kalıbı. O zamana kadar her yoklama
 * 503 docs_unavailable fırlatır (kapalı başarısızlık). fingerprintOk saf ve tamdır.
 */
import { DocsHttpError } from './http.js';
import type { AsCrmRest, AuthzProbes, DocsAuth, DocsTx, FingerprintOk, ParentFacts, ParentKind } from './types.js';

const closed = (): never => { throw new DocsHttpError(503, 'docs_unavailable'); };

export async function withDocsTx<T>(_sql: any, _auth: DocsAuth, _fn: (tx: DocsTx) => Promise<T>): Promise<T> { return closed(); }
export const asCrmRest: AsCrmRest = async () => closed();

export const probes: AuthzProbes = {
  probeV: async (_tx: DocsTx, _pk: ParentKind, _id: string): Promise<ParentFacts | null> => closed(),
  probeW: async () => closed(),
  probeC: async () => closed(),
  probeP: async () => closed(),
  probeG: async () => closed(),
  isAdmin: async () => closed(),
};

/** F (§6.2): doc.boat_id IS NOT DISTINCT FROM V.boat_id AND doc.parent_creator IS NOT DISTINCT FROM V.creator. */
export const fingerprintOk: FingerprintOk = (doc, v) =>
  (doc.boat_id ?? null) === (v.boat_id ?? null) && (doc.parent_creator ?? null) === (v.creator ?? null);
