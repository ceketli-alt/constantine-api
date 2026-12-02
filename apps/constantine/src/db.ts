/**
 * Postgres client — postgres-js, session_replication_role işi için sade.
 */
import postgres from 'postgres';

export const DATABASE_URL = process.env.DATABASE_URL ?? '';
if (!DATABASE_URL) throw new Error('DATABASE_URL tanımsız');

export const sql = postgres(DATABASE_URL, {
  max: 10,
  idle_timeout: 30,
  connect_timeout: 10,
  prepare: false,
  types: {
    // Supabase davranışı: numeric/decimal/bigint → JS number (frontend matematik için)
    numeric: { to: 1700, from: [1700, 700, 701], serialize: (x: number) => String(x), parse: (x: string) => parseFloat(x) },
    bigint:  { to: 20,   from: [20],             serialize: (x: number) => String(x), parse: (x: string) => parseInt(x, 10) },
    // DATE (OID 1082) → düz 'YYYY-MM-DD' string, PostgREST ile birebir. postgres-js varsayılanı
    // DATE'i JS Date'e çeviriyor, REST katmanı da onu '2026-09-15T00:00:00.000Z' diye basıyordu:
    // tarayıcının <input type="date">'i bunu BOŞ gösteriyor (düzenleme formunda tarih "sıfırlandı"
    // sanılıyordu), `due_date === today` gibi eşitlikler hiç tutmuyordu. TIMESTAMP(TZ) (1114/1184)
    // Date kalır → ISO. Saat dilimi hilesi yok: '2026-09-15' hangi makinede okunursa okunsun aynı gün.
    date:    { to: 1082, from: [1082],            serialize: (x: string) => x,         parse: (x: string) => x },
  },
});

type TxSql = postgres.TransactionSql<{ numeric: number; bigint: number }>;

export interface RequestContext {
  userId?: string; role?: string; email?: string; jwt?: string;
  /**
   * SPEC-OWNER §7.3: X-Client-Batch (doğrulanmış uuid) → audit.client_batch. Yalnız OWNER_LAYER=on iken rest.ts / RPC
   * doldurur; verilmezse (bugünkü tüm çağrılar) hiçbir şey yapılmaz. Yalnız gruplama etiketi, yetki kararı değil.
   */
  clientBatch?: string;
}

/**
 * RLS (0019) seçenekleri. Verilmezse (bugünkü tüm çağrılar) davranış birebir eskisi gibi.
 *   dbRole           'crm_rest' → istek transaction'ında SET LOCAL ROLE crm_rest (RLS uygulanır).
 *                    LOCAL şart: transaction bitince sıfırlanır, havuzdaki bağlantıya sızmaz.
 *   rlsGuc           cy.rls GUC'u; yalnız SET LOCAL ROLE gerçekten yapıldıysa set edilir (bilgi amaçlı;
 *                    0019 guard tetikleri current_user = 'crm_rest'e bakar, bu GUC'a değil).
 *   skipRoleIfDbAdmin JWT super_admin diyorsa DB'den doğrula (app_is_admin()); doğrulanırsa rol
 *                    değişmez (super_admin hiçbir modda crm_rest'e geçmez). JWT 1 saat bayat
 *                    kalabildiği için yalnız JWT'ye güvenilmez.
 */
export interface RequestDbOptions {
  dbRole?: 'crm_rest';
  rlsGuc?: 'shadow' | 'enforce';
  skipRoleIfDbAdmin?: boolean;
}

/** Yalnız bu rol adları SQL metnine yazılabilir (SET ROLE parametre alamaz). */
const ALLOWED_DB_ROLES = new Set(['crm_rest']);

/** Minimal tagged-template + unsafe arayüzü (testte sahte tx verilebilsin diye). */
export interface ContextTx {
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<any>;
  unsafe(query: string, params?: unknown[], opts?: Record<string, unknown>): PromiseLike<any>;
}

/** İstek bağlamını transaction'a uygular. `opts` yoksa yalnız eski 4 set_config. */
export async function applyRequestContext(tx: ContextTx, ctx: RequestContext, opts?: RequestDbOptions): Promise<void> {
  // Postgres'in `current_setting('request.jwt.claim.sub')` ile auth.uid() döner
  if (ctx.userId) await tx`SELECT set_config('request.jwt.claim.sub', ${ctx.userId}, true)`;
  if (ctx.role) await tx`SELECT set_config('request.jwt.claim.role', ${ctx.role}, true)`;
  if (ctx.email) await tx`SELECT set_config('request.jwt.claim.email', ${ctx.email}, true)`;
  if (ctx.jwt) await tx`SELECT set_config('request.jwt.claims', ${ctx.jwt}, true)`;
  if (ctx.clientBatch) await tx`SELECT set_config('audit.client_batch', ${ctx.clientBatch}, true)`;
  if (!opts) return;
  // cy.rls YALNIZ rol gerçekten crm_rest'e geçtiğinde set edilir (DB doğrulamalı SA'da set edilmez):
  // GUC "bu transaction crm_rest altında" demektir; rol değişmeden set edilmesi yanıltıcı olurdu.
  if (opts.dbRole) {
    if (!ALLOWED_DB_ROLES.has(opts.dbRole)) throw new Error(`izin verilmeyen DB rolü: ${String(opts.dbRole)}`);
    if (opts.skipRoleIfDbAdmin) {
      const r = await tx`SELECT public.app_is_admin() AS a`;
      if (r?.[0]?.a === true) return;
    }
    await tx.unsafe(`SET LOCAL ROLE ${opts.dbRole}`, [], { simple: false });
    if (opts.rlsGuc) await tx`SELECT set_config('cy.rls', ${opts.rlsGuc}, true)`;
  }
}

export async function withRequestContext<T>(
  ctx: RequestContext,
  fn: (sql: TxSql) => Promise<T>,
  opts?: RequestDbOptions,
): Promise<T> {
  return sql.begin(async (tx) => {
    await applyRequestContext(tx as unknown as ContextTx, ctx, opts);
    return fn(tx);
  }) as Promise<T>;
}
