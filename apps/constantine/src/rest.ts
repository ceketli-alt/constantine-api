/**
 * /rest/v1/:table — PostgREST-uyumlu generic CRUD endpoint
 *
 * Frontend supabase-js çağrıları aynen geçer:
 *   supabase.from('leads').select('*').eq('status', 'new')
 *     → GET /rest/v1/leads?select=*&status=eq.new
 *
 *   supabase.from('leads').insert({ ... })
 *     → POST /rest/v1/leads
 *
 *   supabase.from('leads').update({ ... }).eq('id', X)
 *     → PATCH /rest/v1/leads?id=eq.X
 *
 *   supabase.from('leads').delete().eq('id', X)
 *     → DELETE /rest/v1/leads?id=eq.X
 *
 * Headers:
 *   Prefer: return=representation → INSERT/PATCH RETURNING * döner
 *   Prefer: count=exact            → toplam satır sayısı Content-Range header'da
 *   Range: 0-99                    → pagination
 */
import type { Context } from 'hono';
import { sql, withRequestContext } from './db.js';
import {
  parseQuery, buildSelectSQL, buildCountSQL, buildInsertSQL, buildPatchSQL, buildDeleteSQL, droppedFilterKeys,
} from './pgrst-parser.js';
import { checkTableAccess, requireAuth, type AuthContext } from './middleware.js';
import {
  getRlsConfig, resolveRlsDecision, GuardStateUnknownError, GUARD_UNAVAILABLE_BODY, restOpFor, restCrudOps, queryShape,
  shadowRead, shadowWriteProbe, reportShadowWrite, reportGate, mapRestError, isPkOnlyFilter, probeHiddenRow,
  ROW_FORBIDDEN_MSG, type ShadowMeta, type RlsConfig, type RlsDecision,
} from './rls.js';
import {
  decideTableGate, decideRpcGate, parseGateTransition, rlsDecisionForGate, gateDenyBody, rpcGateDenyBody,
  RPC_GATE, type GateDecision,
} from './rls-gate.js';
import {
  getIdentity, invalidateIdentityCache, invalidateIdentityUsers, identityErrorOutcome, reportIdentityError, ROLE_UNAVAILABLE_BODY,
  type Identity,
} from './rls-identity.js';
import { getFnCheckMode } from './fn-authz.js';
import type { RequestDbOptions } from './db.js';
import { ownerFlagOn, UUID_RE } from './owner/flag.js';
import {
  appConfigWriteAllowed, cronWriteIsStop, CRON_START_OWNER_BODY, secretGateDecision, SECRET_TABLES, SECRET_TABLE_BODY,
  serverOnlyWriteDenies, SERVER_ONLY_BODY,
} from './owner/secret-gate.js';
import { logDenied, ownerGuardConstraint } from './owner/denied.js';

/** SPEC-OWNER §4.4 sır okuma kapısı için çağıranın DB'deki durumu (aktif SA mı). Test için değiştirilebilir. */
export type DbSaLoader = (userId: string) => Promise<boolean>;
const defaultDbSaLoader: DbSaLoader = async (userId) => {
  if (!UUID_RE.test(userId)) return false;
  const r = await (sql as any)`SELECT (role::text = 'super_admin' AND active IS TRUE) AS sa FROM profiles WHERE id = ${userId}::uuid`;
  return r?.[0]?.sa === true;
};
let dbSaLoader: DbSaLoader = defaultDbSaLoader;
export function _setDbSaLoader(fn: DbSaLoader | null): void { dbSaLoader = fn ?? defaultDbSaLoader; }

/** SPEC-OWNER Sürüm 5 (S2): crm_owner dolu mu (yalnız SA olmayanın app_config başlatma yazmasında sorulur). */
export type OwnerConfiguredLoader = () => Promise<boolean>;
const defaultOwnerConfiguredLoader: OwnerConfiguredLoader = async () => {
  const r = await (sql as any)`SELECT public.app_owner_id() IS NOT NULL AS c`;
  return r?.[0]?.c === true;
};
let ownerConfiguredLoader: OwnerConfiguredLoader = defaultOwnerConfiguredLoader;
export function _setOwnerConfiguredLoader(fn: OwnerConfiguredLoader | null): void { ownerConfiguredLoader = fn ?? defaultOwnerConfiguredLoader; }

/** SPEC-OWNER §7.3: geçerli uuid ise küçük harfli değer, değilse undefined (hata yok). */
export function clientBatchHeader(v: string | undefined): string | undefined {
  return typeof v === 'string' && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : undefined;
}

// DİKKAT: buraya SADECE içeriği herkese açık olabilecek tablolar girer.
// `agency_tokens` 2026-08-19'da BURADAN ÇIKARILDI: satırlarının kendisi kimlik
// bilgisiydi (acente portalının tek anahtarı) ve tablo internete auth'suz açıktı —
// `curl .../rest/v1/agency_tokens` 7 token'ı düz metin döndürüyordu, hiçbiri de
// süresi dolmuyordu (expires_at NULL). Token'ları okuyan tek yüzey giriş arkasındaki
// Ayarlar → Acenteler paneli; o `authenticated` olarak okumaya devam ediyor.
const PUBLIC_TABLES_VIEW = new Set([
  'public_boats',
]);

/**
 * Date-aware JSON serializer.
 *
 * postgres-js TIMESTAMP / TIMESTAMPTZ kolonlarını JS Date object olarak döndürür
 * (DATE kolonları db.ts'teki özel tiple düz 'YYYY-MM-DD' string gelir — PostgREST gibi).
 * JSON.stringify Invalid Date'i `RangeError: Invalid time value` ile fırlatır;
 * tek bir bozuk satır tüm endpoint'i 400'e düşürür. Bu replacer:
 *   - geçerli Date → ISO string
 *   - Invalid Date → null  (sessizce, log gürültüsü yok)
 *   - diğer her şey → değişmeden
 */
function safeStringify(data: unknown): string {
  return JSON.stringify(data, (_k, v) => {
    if (v instanceof Date) {
      const t = v.getTime();
      return Number.isFinite(t) ? v.toISOString() : null;
    }
    return v;
  });
}

/** 0019 guard sürümü (constantine_user olarak; rls.ts 60 sn önbellekler). Yalnız RLS_MODE açıkken çağrılır. */
async function guardVersionProbe(): Promise<number | null> {
  const r = await (sql as any)`SELECT public.app_guard_version() AS v`;
  const v = Number(r?.[0]?.v);
  return Number.isFinite(v) ? v : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7: DB kimliği + kapı (yalnız RLS_MODE ≠ off; off'ta bu fonksiyonlar hiç çağrılmaz)
// ─────────────────────────────────────────────────────────────────────────────

type IdentityStep = { kind: 'ok'; identity: Identity } | { kind: 'skip' } | { kind: 'unavailable' };

/**
 * §3 okuma hatası: shadow → kapı bu istekte değerlendirilmez ('skip'); enforce → (son bilinen ≤5 dk
 * rls-identity içinde) JWT SA geçer ('skip'), diğerleri 503 ('unavailable').
 */
async function loadGateIdentity(auth: AuthContext, mode: 'shadow' | 'enforce', where: 'rest' | 'rpc'): Promise<IdentityStep> {
  try {
    return { kind: 'ok', identity: await getIdentity(auth.userId, { jwtRole: auth.role, mode }) };
  } catch (e) {
    reportIdentityError(where, e);
    return identityErrorOutcome(mode, auth.role) === 'unavailable' ? { kind: 'unavailable' } : { kind: 'skip' };
  }
}

/** Red öncesi taze okuma (rls-identity kullanıcı başına 5 sn'de 1 ile sınırlar). Hata → null (ilk karar geçerli). */
async function freshGateIdentity(auth: AuthContext, mode: 'shadow' | 'enforce'): Promise<Identity | null> {
  try { return await getIdentity(auth.userId, { fresh: true, jwtRole: auth.role, mode }); } catch { return null; }
}

/**
 * Kimliğin kayıt/kapı işlemlerinde kullanılan rolü (§3 effAuth). Bilinmeyen kimlik (pasif, member,
 * profilsiz) 'none': pasif bir super_admin'in profil rolü RLS kararında "SA → off" sayılmasın,
 * shadow karşılaştırması onun için de çalışsın (SPEC-P7 v3 §15 F4; "pasif = diğer").
 */
export function effectiveRole(identity: Identity): string {
  if (identity.isSA) return 'super_admin';
  return identity.known ? (identity.profileRole ?? 'none') : 'none';
}

/**
 * profiles / boat_assignments yazmasında kimlik önbelleğinden düşecek kullanıcılar (§3, P7-SEC-4).
 * Satırlar `RETURNING *` sonucu (yalnız gerçekten yazılan satırlar). profiles → id, boat_assignments → user_id.
 * 'all': etkilenen kullanıcı satırdan bilinemiyor (PATCH gövdesi anahtar sütunu değiştiriyor ya da satırda
 * anahtar yok) → tüm önbellek. Boş dizi → temizlik yok (0 satır).
 */
export function identityWriteTargets(table: string, rows: unknown, patchBody?: unknown): string[] | 'all' {
  const col = table === 'profiles' ? 'id' : 'user_id';
  if (patchBody !== null && typeof patchBody === 'object' && Object.hasOwn(patchBody, col)) return 'all';
  if (!Array.isArray(rows)) return 'all';
  const out: string[] = [];
  for (const r of rows) {
    const v = r !== null && typeof r === 'object' ? (r as Record<string, unknown>)[col] : undefined;
    if (typeof v !== 'string' || v === '') return 'all';
    out.push(v);
  }
  return out;
}

const RPC_RULE_NAME = (fn: string): string => (Object.hasOwn(RPC_GATE, fn) ? RPC_GATE[fn]!.kind : 'unmapped');

/**
 * SPEC-P7 §4: RPC rol kapısı. server.ts'te allowlist kontrolünden hemen sonra, gövde ayrıştırılmadan
 * önce çağrılır; yalnız RLS_MODE ≠ off. service_role atlanır (kimlik okunmaz).
 * Dönüş: `response` → istek burada biter (enforce 403 / 503); değilse `isSA` applyRpcChecks'e gider
 * (undefined = kimlik okunamadı/atlandı → bugünkü JWT davranışı).
 */
export async function rpcRoleGate(
  c: Context,
  cfg: RlsConfig,
  auth: AuthContext,
  fn: string,
): Promise<{ response: Response } | { isSA: boolean | undefined }> {
  if (cfg.mode === 'off' || auth.role === 'service_role') return { isSA: undefined };
  const mode = cfg.mode;
  const step = await loadGateIdentity(auth, mode, 'rpc');
  if (step.kind === 'unavailable') return { response: c.json(ROLE_UNAVAILABLE_BODY, 503) };
  if (step.kind === 'skip') return { isSA: undefined };
  let identity = step.identity;
  let d = decideRpcGate(fn, identity);
  if (!d.allow && mode === 'enforce') {
    const fresh = await freshGateIdentity(auth, mode);
    if (fresh) { identity = fresh; d = decideRpcGate(fn, fresh); }
  }
  if (!d.allow) {
    reportGate({
      user: auth.userId, role: identity.profileRole ?? 'none', jwtRole: auth.role,
      method: 'RPC', table: `rpc:${fn}`, query: `rule=${RPC_RULE_NAME(fn)}`,
      constraint: d.constraint, kind: 'gate', wouldStatus: 403,
    });
    if (mode === 'enforce') return { response: c.json(rpcGateDenyBody(d), 403) };
  }
  return { isSA: identity.isSA };
}

const UNSUPPORTED_FILTER_BODY = { code: 'unsupported_filter', message: 'Gömülü kaynak filtresi yazmada desteklenmiyor' } as const;
const FORBIDDEN_ROW_BODY = { code: 'forbidden_row', message: ROW_FORBIDDEN_MSG } as const;
/** Bu tablolara başarılı yazmadan sonra (commit SONRASI) kimlik önbelleği temizlenir (§3). */
const IDENTITY_TABLES: ReadonlySet<string> = new Set(['profiles', 'boat_assignments']);

export async function handleRest(c: Context, method: string, table: string): Promise<Response> {
  const auth = c.get('auth');
  // HEAD (supabase-js `{ count: 'exact', head: true }`) bir OKUMADIR; 2026-11-30'a kadar 'write'
  // sayılıyordu (anonim public_boats HEAD'i ve yönetici deleted_records HEAD'i 403 alıyordu).
  const op = restOpFor(method);
  const access = checkTableAccess(table, op, auth);
  if (!access.ok) return c.json({ message: access.reason ?? 'Yetki yok', code: 'forbidden' }, 403);

  const url = new URL(c.req.url);
  const pq = parseQuery(url);
  // SPEC-OWNER §4.4 (OWN-SEC-12): OWNER_LAYER=on iken SA olmayana sır tabloları kapalı. Kapalıyken: sorgu/log yok.
  const ownerOn = ownerFlagOn();
  if (ownerOn && auth && auth.role !== 'service_role' && SECRET_TABLES.has(table)) {
    let isDbSA = false;
    try { isDbSA = await dbSaLoader(auth.userId); } catch { isDbSA = false; }
    // Sürüm 4 (OWN-P1): SA olmayanın app_config yazması yalnız yazılabilir açık anahtarda; karar gövdeye bakar.
    // Hono gövdeyi önbelleğe alır: aşağıdaki POST/PATCH dalı aynı gövdeyi yeniden okur.
    let body: unknown;
    if (!isDbSA && table === 'app_config' && (method === 'POST' || method === 'PATCH')) {
      try { body = await c.req.json(); } catch { body = undefined; }
    }
    // Sürüm 5 (S2): yapısal olarak izinli ama durdurma olmayan (başlatma) yazmada sahip satırı sorulur; hata → dolu say.
    let ownerConfigured = false;
    if (body !== undefined && appConfigWriteAllowed(method, pq, body) && !cronWriteIsStop(body)) {
      try { ownerConfigured = await ownerConfiguredLoader(); } catch { ownerConfigured = true; }
    }
    const decision = secretGateDecision(table, method, pq, isDbSA, body, ownerConfigured);
    if (decision === 'owner_only') {
      await logDenied(auth.userId, auth.role, 'rest', table, 'crm_guard_owner_settings');
      return c.json(CRON_START_OWNER_BODY, 403);
    }
    if (decision !== 'allow') {
      await logDenied(auth.userId, auth.role, 'rest', table, 'secret_table');
      return c.json(SECRET_TABLE_BODY, 403);
    }
  }
  // Sürüm 4 (DB-3): sunucuya ait tablolar REST'ten yazılamaz (SA dahil); origin_actor / google_connected_by kaynağı.
  if (ownerOn && auth && auth.role !== 'service_role' && serverOnlyWriteDenies(table, method)) {
    await logDenied(auth.userId, auth.role, 'rest', table, 'server_only_table');
    return c.json(SERVER_ONLY_BODY, 403);
  }

  // pagination header'ları
  const rangeHeader = c.req.header('Range');
  if (rangeHeader) {
    const m = rangeHeader.match(/^(\d+)-(\d+)$/);
    if (m) {
      pq.offset = pq.offset ?? Number(m[1]);
      pq.limit = pq.limit ?? Number(m[2]) - Number(m[1]) + 1;
    }
  }
  const prefer = (c.req.header('Prefer') ?? '').toLowerCase();
  const returnRepresentation = prefer.includes('return=representation');
  const countExact = prefer.includes('count=exact');

  const ctx: { userId?: string; role: string; email?: string; jwt?: string; clientBatch?: string } = {
    userId: auth?.userId,
    role: auth?.role ?? 'anon',
    email: auth?.email,
    jwt: auth?.raw,
  };
  // SPEC-OWNER §7.3: yalnız açıkken başlık okunur (kapalıyken ctx bugünküyle aynı nesne şekli).
  if (ownerOn) {
    const cb = clientBatchHeader(c.req.header('X-Client-Batch'));
    if (cb) ctx.clientBatch = cb;
  }

  // RLS geçişi (0019, rls.ts). RLS_MODE tanımsız/off → rls='off': kimlik, kapı, dbOpts ve shadow yok,
  // aşağıdaki her dal bugünkü kodun aynısını çalıştırır (Vayo bit-aynılığı, rls-off-golden.test.ts).
  const rlsCfg = getRlsConfig();
  let effAuth: AuthContext | undefined = auth;
  let identity: Identity | null = null;
  let gate: GateDecision | null = null;
  if (rlsCfg.mode !== 'off') {
    // SPEC-P7 sıra: (eski checkTableAccess yukarıda) → kimlik → kapı → nested → effAuth ile karar.
    const mode = rlsCfg.mode;
    const ops = restCrudOps(method, prefer);
    const logBase = () => ({
      user: auth?.userId ?? '?', role: identity ? (identity.profileRole ?? 'none') : (auth?.role ?? 'none'),
      jwtRole: auth?.role, method, table, query: queryShape(url.searchParams),
    });
    if (ops && auth && auth.role !== 'service_role') {
      const step = await loadGateIdentity(auth, mode, 'rest');
      if (step.kind === 'unavailable') return c.json(ROLE_UNAVAILABLE_BODY, 503);
      if (step.kind === 'ok') {
        identity = step.identity;
        const transitionOn = parseGateTransition(process.env.RLS_GATE_TRANSITION);
        gate = decideTableGate(table, ops, identity, transitionOn);
        if (!gate.allow && mode === 'enforce') {
          const fresh = await freshGateIdentity(auth, mode);
          if (fresh) { identity = fresh; gate = decideTableGate(table, ops, fresh, transitionOn); }
        }
        if (!gate.allow) {
          reportGate({ ...logBase(), constraint: gate.constraint, kind: 'gate', wouldStatus: 403 });
          if (mode === 'enforce') return c.json(gateDenyBody(gate), 403);
        } else if (gate.transition) {
          reportGate({ ...logBase(), constraint: gate.constraint, kind: 'gate', wouldStatus: 200, transition: true });
        }
        effAuth = { ...auth, role: effectiveRole(identity) };
      }
    }
    // §5.1 yazmada düşen gömülü filtre: SA dahil herkese (istek biçimi hatası, yetki reddi değil).
    if (method === 'PATCH' || method === 'DELETE') {
      if (droppedFilterKeys(url.searchParams).length > 0) {
        reportGate({ ...logBase(), constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400, code: '0A000' });
        if (mode === 'enforce') return c.json(UNSUPPORTED_FILTER_BODY, 400);
      }
    }
  }
  let rls: RlsDecision = 'off';
  if (rlsCfg.mode !== 'off') {
    try {
      rls = await resolveRlsDecision(rlsCfg, table, effAuth, guardVersionProbe, Math.random, op);
    } catch (e) {
      if (!(e instanceof GuardStateUnknownError)) throw e;
      console.warn(`[rls] guard durumu bilinmiyor: ${table} yazması 503`);
      return c.json(GUARD_UNAVAILABLE_BODY, 503);
    }
  }
  // §2.3: geçiş hücresinden geçen istekte RLS kararı enforce olamaz (crm_rest altında sessiz 0 satır olurdu).
  if (gate) rls = rlsDecisionForGate(gate, rls);
  const dbOpts: RequestDbOptions | undefined = rls === 'enforce'
    // §3: transaction içindeki app_is_admin() tek yetkili kaynak (önbellek bayat olsa da DB'de SA crm_rest'e düşmez).
    ? { dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true }
    : undefined;
  const shadow: ShadowMeta | null = rls === 'shadow'
    ? { user: auth?.userId ?? '', role: effAuth?.role ?? '', method, table, query: queryShape(url.searchParams) }
    : null;
  // §5.3: enforce'ta id filtreli PATCH/DELETE 0 satıra dokunduysa gizli satır yoklaması (DB'de SA değilse).
  const probeRow = rls === 'enforce' && !identity?.isSA && isPkOnlyFilter(pq);
  const pkOnly = shadow !== null && isPkOnlyFilter(pq);
  const forbiddenRow = (tx: any): Promise<Response | null> => probeHiddenRow(tx, rlsCfg, table, pq).then((hidden) => {
    if (!hidden) return null;
    reportGate({
      user: auth?.userId ?? '?', role: identity ? (identity.profileRole ?? 'none') : (auth?.role ?? 'none'), jwtRole: auth?.role,
      method, table, query: queryShape(url.searchParams), constraint: 'crm_gate_forbidden_row', kind: 'forbidden_row', wouldStatus: 403,
    });
    return c.json(FORBIDDEN_ROW_BODY, 403);
  });
  // §3: profiles / boat_assignments yazmasından sonra kimlik önbelleği, withRequestContext döndükten
  // (COMMIT'ten) SONRA temizlenir. Kimlik önbelleği yalnız RLS_MODE ya da RLS_FN_CHECKS açıkken kullanılır.
  // Yalnız gerçekten satır yazan istekte ve yalnız o satırların kullanıcıları (P7-SEC-4): 0 satır,
  // forbidden_row 403'ü ve hata temizlemez; başka kullanıcıların önbelleğine dokunulmaz.
  let written: unknown[] | null = null;
  let patchBody: unknown;
  const afterWrite = (res: Response): Response => {
    if (!IDENTITY_TABLES.has(table) || (rlsCfg.mode === 'off' && getFnCheckMode() === 'off')) return res;
    if (written === null || written.length === 0) return res;
    const targets = identityWriteTargets(table, written, patchBody);
    if (targets === 'all') invalidateIdentityCache(); else invalidateIdentityUsers(targets);
    return res;
  };

  // NOT (2026-08-19): aşağıdaki tüm `.unsafe(...)` çağrıları `{ simple: false }` taşır.
  // postgres.js protokolü şöyle seçiyor: `simple = 'simple' in options ? options.simple
  // : args.length === 0` — yani PARAMETRESİZ bir sorgu otomatik olarak *simple protocol*
  // ile gidiyordu ve o protokol ZİNCİRLENMİŞ komutlara ("...; DROP ...") izin verir.
  // Asıl açık pgrst-parser'daki `is` dalıydı ve orada kapatıldı; bu ikinci katman,
  // ileride benzer bir enterpolasyon hatası olursa tek bir istekte birden fazla
  // komut çalıştırılmasını PROTOKOL düzeyinde imkânsız kılar.
  try {
    if (method === 'GET' || method === 'HEAD') {
      return await withRequestContext(ctx, async (tx) => {
        const params: unknown[] = [];
        const { sqlText } = buildSelectSQL(table, pq, params);
        const rows = await (tx as any).unsafe(sqlText, params, { simple: false });
        let total: number | undefined;
        let countText: string | undefined;
        const cparams: unknown[] = [];
        if (countExact) {
          ({ sqlText: countText } = buildCountSQL(table, pq, cparams));
          const cres = await (tx as any).unsafe(countText, cparams, { simple: false });
          total = Number(cres[0]?.count ?? 0);
        }
        if (shadow) {
          await shadowRead(tx as any, rlsCfg, shadow, { sqlText, params, countText, countParams: cparams, realRows: rows, realTotal: total });
        }
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (total !== undefined) {
          const from = pq.offset ?? 0;
          const to = from + rows.length - 1;
          headers['Content-Range'] = `${from}-${to < from ? from - 1 : to}/${total}`;
        }
        if (method === 'HEAD') return new Response(null, { status: 200, headers });
        // PostgREST .single() / .maybeSingle() support
        const accept = c.req.header('accept') || c.req.header('Accept') || '';
        if (accept.includes('application/vnd.pgrst.object+json')) {
          if (rows.length === 1) return new Response(safeStringify(rows[0]), { status: 200, headers });
          if (rows.length === 0) return new Response(JSON.stringify({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain 0 rows' }), { status: 406, headers });
          return new Response(JSON.stringify({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain ' + rows.length + ' rows' }), { status: 406, headers });
        }
        return new Response(safeStringify(rows), { status: 200, headers });
      }, dbOpts);
    }

    if (method === 'POST') {
      const body = await c.req.json();
      const rows = Array.isArray(body) ? body : [body];
      return afterWrite(await withRequestContext(ctx, async (tx) => {
        const params: unknown[] = [];
        const resolution = prefer.includes('resolution=ignore-duplicates') ? 'ignore'
          : prefer.includes('resolution=merge-duplicates') ? 'merge' : undefined;
        const { sqlText } = buildInsertSQL(table, rows, params, resolution, url.searchParams.get('on_conflict'));
        const probe = shadow ? await shadowWriteProbe(tx as any, rlsCfg, { sqlText, params }) : null;
        const inserted = await (tx as any).unsafe(sqlText, params, { simple: false });
        written = inserted;
        if (shadow && probe) reportShadowWrite(shadow, probe, inserted);
        // PostgREST: INSERT → 201 Created. Body null değil; representation yoksa boş array konvansiyonu.
        // Not: 201 null-body status değil, '' yerine null da kabul olur ama '[]' supabase-js client
        // .single()/array beklentilerine daha az sürpriz.
        if (!returnRepresentation) {
          return new Response('', { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        // .single() çağrıları için Accept: application/vnd.pgrst.object+json — tek nesne dön
        const accept = c.req.header('accept') || c.req.header('Accept') || '';
        if (accept.includes('application/vnd.pgrst.object+json')) {
          if (inserted.length === 1) {
            return new Response(safeStringify(inserted[0]), { status: 201, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain ' + inserted.length + ' rows' }), { status: 406, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(safeStringify(inserted), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }, dbOpts));
    }

    if (method === 'PATCH') {
      const body = await c.req.json();
      patchBody = body;
      return afterWrite(await withRequestContext(ctx, async (tx) => {
        const params: unknown[] = [];
        const { sqlText } = buildPatchSQL(table, pq, body, params);
        const probe = shadow ? await shadowWriteProbe(tx as any, rlsCfg, { sqlText, params }) : null;
        const updated = await (tx as any).unsafe(sqlText, params, { simple: false });
        written = updated;
        if (shadow && probe) reportShadowWrite(shadow, probe, updated, { pkOnly });
        if (probeRow && updated.length === 0) {
          const denied = await forbiddenRow(tx);
          if (denied) return denied;
        }
        // Fetch spec: 204 No Content MUST have null body. '' bile undici Response constructor'da
        // TypeError atar. representation yoksa null body + 204 dön.
        if (!returnRepresentation) {
          return new Response(null, { status: 204 });
        }
        const accept = c.req.header('accept') || c.req.header('Accept') || '';
        if (accept.includes('application/vnd.pgrst.object+json')) {
          if (updated.length === 1) {
            return new Response(safeStringify(updated[0]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain ' + updated.length + ' rows' }), { status: 406, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(safeStringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }, dbOpts));
    }

    if (method === 'DELETE') {
      return afterWrite(await withRequestContext(ctx, async (tx) => {
        const params: unknown[] = [];
        const { sqlText } = buildDeleteSQL(table, pq, params);
        const probe = shadow ? await shadowWriteProbe(tx as any, rlsCfg, { sqlText, params }) : null;
        const deleted = await (tx as any).unsafe(sqlText, params, { simple: false });
        written = deleted;
        if (shadow && probe) reportShadowWrite(shadow, probe, deleted, { pkOnly });
        if (probeRow && deleted.length === 0) {
          const denied = await forbiddenRow(tx);
          if (denied) return denied;
        }
        if (!returnRepresentation) {
          return new Response(null, { status: 204 });
        }
        const accept = c.req.header('accept') || c.req.header('Accept') || '';
        if (accept.includes('application/vnd.pgrst.object+json')) {
          if (deleted.length === 1) {
            return new Response(safeStringify(deleted[0]), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: 'Results contain ' + deleted.length + ' rows' }), { status: 406, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(safeStringify(deleted), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }, dbOpts));
    }

    return c.json({ message: `Method ${method} desteklenmiyor`, code: 'method_not_allowed' }, 405);
  } catch (e: any) {
    console.error(`[rest] ${method} ${table}:`, e.message);
    if (ownerOn) {
      const oc = ownerGuardConstraint(e);
      if (oc) await logDenied(auth?.userId, auth?.role, 'rest', table, oc);
    }
    // §5.2: enforce + 42501 → 403; off/shadow ve diğer her hata bugünkü 400 rest_error.
    const m = mapRestError(e, rlsCfg);
    return c.json(m.body, m.status);
  }
}
