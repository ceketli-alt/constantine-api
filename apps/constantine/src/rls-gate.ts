/**
 * SPEC-P7 §2 + §4: REST kapı tablosu (tablo × rol × işlem) ve RPC rol kapısı. SAF modül:
 * DB yok, log yok, ortam okuma yok (yalnız parseGateTransition'ın tek seferlik uyarısı).
 *
 * Bu dosyadaki hiçbir şey kendi başına çalışmaz; çağıran (rest.ts / server.ts) yalnız
 * RLS_MODE ≠ off iken buraya gelir. RLS_MODE tanımsızken (api-vayo) import edilmesi
 * davranış değiştirmez: modül yüklenirken sorgu, log ya da zamanlayıcı yok.
 *
 * Rol kümesi (§2.1):
 *   [B] tekne tabloları  → identity.roleSetB = {profiles.role} ∪ {atama rolleri}
 *   [P] diğer her şey    → identity.roleSetP = {profiles.role}
 *   known=false (pasif, member, bilinmeyen, profil yok) → ∅ → "diğer" hücresi (yalnız public_boats R).
 * super_admin (DB'de aktif SA = identity.isSA) tabloya bakılmadan geçer.
 *
 * Arama her yerde Object.hasOwn ile: düz nesne indekslemesi `__proto__`, `constructor`,
 * `toString` gibi adlarda prototipe düşer (TABLE_RE bu adları geçiriyor) → istisna/500 olurdu.
 */
import type { Identity } from './rls-identity.js';

export type GateRole = 'partner' | 'accountant' | 'captain' | 'crew';
export type GateOp = 'select' | 'insert' | 'update' | 'delete';
/** Hücre: 'R','RI','RU','RIU','RIUD' (R = select/HEAD, I = insert, U = update, D = delete). */
type Cells = Partial<Record<GateRole | 'other', string>>;
export interface GateRow { cls: 'B' | 'P' | 'SA'; cells: Cells }

export const GATE_ROLES: readonly GateRole[] = ['partner', 'accountant', 'captain', 'crew'];
export const OP_LETTER: Readonly<Record<GateOp, 'R' | 'I' | 'U' | 'D'>> = { select: 'R', insert: 'I', update: 'U', delete: 'D' };

const ALL4 = (s: string): Cells => ({ partner: s, accountant: s, captain: s, crew: s });
const P_ONLY = (s: string): Cells => ({ partner: s });

export const GATE_TABLE: Readonly<Record<string, GateRow>> = {
  // [B] tekne tabloları (16)
  bookings:                    { cls: 'B', cells: { partner: 'RIU', accountant: 'RIU', captain: 'RIU', crew: 'RU' } }, // crew U sütunları guard'da; Q2b: crew I yok
  expenses:                    { cls: 'B', cells: ALL4('RIU') },
  tasks:                       { cls: 'B', cells: ALL4('RIU') },
  boat_assignments:            { cls: 'B', cells: { partner: 'RIUD', accountant: 'R', captain: 'R', crew: 'R' } }, // D5'in tek istisnası
  booking_extras:              { cls: 'B', cells: ALL4('R') },                       // yazma yalnız RPC
  extras:                      { cls: 'B', cells: { partner: 'RIU', accountant: 'RIU', captain: 'R', crew: 'R' } },
  stock_movements:             { cls: 'B', cells: { partner: 'R', accountant: 'R' } },
  recurring_expense_templates: { cls: 'B', cells: { partner: 'RIU', accountant: 'R' } },
  recurring_task_templates:    { cls: 'B', cells: P_ONLY('RIU') },
  channel_settlements:         { cls: 'B', cells: { partner: 'RIU', accountant: 'RIU' } },
  maintenance_records:         { cls: 'B', cells: { partner: 'RIU', accountant: 'R', captain: 'R', crew: 'R' } },
  breakdowns:                  { cls: 'B', cells: { partner: 'RIU', accountant: 'RI', captain: 'RIU', crew: 'RIU' } },
  boat_photos:                 { cls: 'B', cells: P_ONLY('RIU') },
  boat_pricing_rows:           { cls: 'B', cells: P_ONLY('RIU') },
  boat_busy_slots:             { cls: 'B', cells: { partner: 'RIU', accountant: 'R', captain: 'R', crew: 'R' } },
  boats:                       { cls: 'B', cells: { partner: 'RU', accountant: 'R', captain: 'R', crew: 'R' } },
  // [P] kendi satırı (6)
  profiles:            { cls: 'P', cells: ALL4('RU') },
  notifications:       { cls: 'P', cells: ALL4('RU') },   // I yalnız tetik/sunucu
  time_off:            { cls: 'P', cells: ALL4('RIU') },
  activity_events:     { cls: 'P', cells: { partner: 'RIU', accountant: 'R', captain: 'R', crew: 'R' } }, // U: 0023 (yalnız satış olayı; metadata.completed_at / lead'e target_id, guard v3)
  user_badges:         { cls: 'P', cells: ALL4('R') },
  user_active_minutes: { cls: 'P', cells: ALL4('R') },
  // [P] ortak, acente, ayar (10)
  channels:          { cls: 'P', cells: { partner: 'RIU', accountant: 'RI', captain: 'RI', crew: 'RI' } },
  packages:          { cls: 'P', cells: { partner: 'RIU', accountant: 'R', captain: 'R', crew: 'R' } },
  products:          { cls: 'P', cells: { partner: 'RIU', accountant: 'R', captain: 'R', crew: 'R' } },
  agency_requests:   { cls: 'P', cells: P_ONLY('RU') },
  agencies:          { cls: 'P', cells: P_ONLY('RIU') },
  agency_tokens:     { cls: 'P', cells: P_ONLY('RIU') },
  boat_owners:       { cls: 'P', cells: P_ONLY('RIU') },
  app_config:        { cls: 'P', cells: P_ONLY('RIU') },    // anahtar süzgeci RLS'te
  activity_weights:  { cls: 'P', cells: P_ONLY('R') },
  badge_definitions: { cls: 'P', cells: P_ONLY('R') },
  // [P] satış, kural S (18): partner RIU
  ...Object.fromEntries([
    'leads', 'lead_scores', 'deals', 'deal_stages', 'campaigns', 'campaign_targets', 'campaign_warmup_state',
    'email_threads', 'email_messages', 'email_events', 'email_templates', 'unsubscribes', 'iys_checks',
    'inbound_unmatched', 'free_email_domains', 'wp_templates', 'sales_goals', 'user_saved_filters',
  ].map((t) => [t, { cls: 'P', cells: P_ONLY('RIU') } as GateRow])),
  // Yalnız SA (7) + arşiv
  ...Object.fromEntries([
    'boat_google_credentials', 'google_oauth_states', 'boat_onboarding_invites', 'system_email_credentials',
    'partner_transactions', 'digest_send_log', 'wp_webhook_log',
  ].map((t) => [t, { cls: 'SA', cells: {} } as GateRow])),
  deleted_records: { cls: 'SA', cells: {} }, // eski checkTableAccess önce çalışır: SA R, yazma kimseye yok (bugünkü davranış, M)
  activity_event_transfers: { cls: 'SA', cells: {} }, // 0023 (2 Ara, SEC-1): partner lead aktarımı denetim kaydı; crm_rest grant'i yok
  crm_owner: { cls: 'SA', cells: {} }, // SPEC-OWNER 0024: sahip kaydı; SA kapıdan geçer, DB'de kimsenin grant'i yok (400/403)
  // View'lar (14). Non-SA için yalnız R; SA'ya IUD kapıda açık, DB reddeder
  public_boats:            { cls: 'P', cells: { ...ALL4('R'), other: 'R' } },
  bookings_cross_calendar: { cls: 'P', cells: ALL4('R') },  // SA'ya 0 satır döner (beklenen)
  v_boat_busy:             { cls: 'P', cells: ALL4('R') },
  v_boats_public:          { cls: 'P', cells: ALL4('R') },
  v_people:                { cls: 'P', cells: ALL4('R') },
  ...Object.fromEntries([
    'v_hot_leads', 'v_pipeline_summary', 'v_campaign_metrics', 'v_campaign_daily', 'v_campaign_sender_stats',
    'v_campaign_ab_stats', 'v_warmup_overview', 'v_iys_latest',
  ].map((t) => [t, { cls: 'P', cells: P_ONLY('R') } as GateRow])),
  activity_user_totals: { cls: 'SA', cells: {} },
};

/** View adları (kapsam testi ve "SA'ya IUD kapıda açık, DB reddeder" notu için). */
export const GATE_VIEWS: ReadonlySet<string> = new Set([
  'public_boats', 'bookings_cross_calendar', 'v_boat_busy', 'v_boats_public', 'v_people',
  'v_hot_leads', 'v_pipeline_summary', 'v_campaign_metrics', 'v_campaign_daily', 'v_campaign_sender_stats',
  'v_campaign_ab_stats', 'v_warmup_overview', 'v_iys_latest', 'activity_user_totals',
]);

// ─────────────────────────────────────────────────────────────────────────────
// §2.3 Geçiş izinleri (RLS_GATE_TRANSITION=off ile kapanır)
// ─────────────────────────────────────────────────────────────────────────────

export const GATE_TRANSITION: Readonly<Record<string, Partial<Record<GateRole, 'D' | 'U'>>>> = {
  leads: { partner: 'D' }, deals: { partner: 'D' }, campaigns: { partner: 'D' }, email_templates: { partner: 'D' },
  unsubscribes: { partner: 'D' }, sales_goals: { partner: 'D' }, user_saved_filters: { partner: 'D' },
  // activity_events partner U: SPEC-P7 v4 — Mert 1 Ara 2026 soru 1 "ok" → kalıcı hücre (GATE_TABLE) + 0023.
};

let warnedTransition = '';

/**
 * RLS_GATE_TRANSITION: tanımsız/boş → on; yalnız tam `off` kapatır (büyük/küçük harf ve
 * boşluk tolere edilir); başka her değer → on + bir kez uyarı.
 */
export function parseGateTransition(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'on') return true;
  if (v === 'off') return false;
  if (warnedTransition !== v) {
    warnedTransition = v;
    console.warn(`[rls] bilinmeyen RLS_GATE_TRANSITION=${JSON.stringify(raw)} → on`);
  }
  return true;
}

/**
 * Açılış uyarısı için: RLS_ENFORCE_TABLES ile geçiş tablolarının kesişimi ('*' → hepsi).
 * Boş dizi = uyarı yok. Çağıran şu satırı basar:
 *   `[rls] geçiş tablosu enforce listesinde (geçiş hücreleri shadow'a zorlanıyor)`
 */
export function transitionEnforceOverlap(enforceTables: 'all' | ReadonlySet<string>): string[] {
  const names = Object.keys(GATE_TRANSITION);
  if (enforceTables === 'all') return names;
  return names.filter((t) => enforceTables.has(t));
}

// ─────────────────────────────────────────────────────────────────────────────
// Karar
// ─────────────────────────────────────────────────────────────────────────────

/** Kapının kimlikten okuduğu alanlar (Identity'nin alt kümesi; testler küçük nesne verebilsin). */
export type GateIdentity = Pick<Identity, 'known' | 'isSA' | 'profileRole' | 'roleSetP' | 'roleSetB' | 'assignments'>;

export const GATE_MSG = {
  forbidden: 'Bu işlem için yetkin yok.',
  inactive: 'Hesabın aktif değil.',
} as const;

export type GateDecision =
  /** Normal izin. */
  | { allow: true; transition: false }
  /** §2.3 geçiş hücresinden izin: shadow/enforce'ta loglanır, RLS kararı shadow'a zorlanır. */
  | { allow: true; transition: true; op: GateOp; constraint: `crm_gate_transition_${'delete' | 'update'}` }
  | { allow: false; op: GateOp | null; constraint: string; message: string };

const EMPTY: ReadonlySet<string> = new Set();
const ALLOW: GateDecision = Object.freeze({ allow: true, transition: false }) as GateDecision;

function cellHas(row: GateRow, roles: ReadonlySet<string>, letter: string): boolean {
  if (roles.size === 0) {
    const c = row.cells.other;
    return typeof c === 'string' && c.includes(letter);
  }
  for (const r of roles) {
    if (!Object.hasOwn(row.cells, r)) continue;
    const c = row.cells[r as GateRole];
    if (typeof c === 'string' && c.includes(letter)) return true;
  }
  return false;
}

function transitionHas(table: string, roles: ReadonlySet<string>, letter: string): boolean {
  if (!Object.hasOwn(GATE_TRANSITION, table)) return false;
  const t = GATE_TRANSITION[table];
  if (!t) return false;
  for (const r of roles) {
    if (Object.hasOwn(t, r) && t[r as GateRole] === letter) return true;
  }
  return false;
}

/**
 * Tablo × işlem kararı (§2). `ops` restCrudOps'un çıktısı (merge-upsert → ['insert','update']).
 * Boş `ops` → izin (çağıran zaten null'da kapıyı atlar).
 *
 * Sıra: SA → bilinmeyen tablo → SA tablosu → "diğer" (∅) → hücre → geçiş.
 */
export function decideTableGate(
  table: string,
  ops: readonly GateOp[],
  identity: GateIdentity,
  transitionOn: boolean,
): GateDecision {
  if (identity.isSA) return ALLOW;
  const row = typeof table === 'string' && Object.hasOwn(GATE_TABLE, table) ? GATE_TABLE[table] : undefined;
  if (!row) {
    return { allow: false, op: ops[0] ?? null, constraint: 'crm_gate_unknown_table', message: GATE_MSG.forbidden };
  }
  const roles: ReadonlySet<string> = !identity.known ? EMPTY
    : row.cls === 'B' ? identity.roleSetB : identity.roleSetP;
  let transitionOp: GateOp | null = null;
  for (const op of ops) {
    const letter = OP_LETTER[op];
    if (row.cls !== 'SA' && cellHas(row, roles, letter)) continue;
    if (row.cls !== 'SA' && roles.size === 0) {
      return { allow: false, op, constraint: 'crm_gate_inactive', message: GATE_MSG.inactive };
    }
    if (transitionOn && (letter === 'D' || letter === 'U') && transitionHas(table, roles, letter)) {
      transitionOp ??= op;
      continue;
    }
    if (row.cls === 'SA' && !identity.known) {
      return { allow: false, op, constraint: 'crm_gate_inactive', message: GATE_MSG.inactive };
    }
    return { allow: false, op, constraint: `crm_gate_${op}`, message: GATE_MSG.forbidden };
  }
  if (transitionOp) {
    return { allow: true, transition: true, op: transitionOp, constraint: `crm_gate_transition_${transitionOp as 'delete' | 'update'}` };
  }
  return ALLOW;
}

/**
 * §2.3: geçiş hücresinden geçen istekte RLS kararı, RLS_ENFORCE_TABLES ne derse desin
 * 'shadow'a zorlanır (crm_rest altında DELETE/UPDATE sessizce 0 satır olurdu).
 * Diğer her durumda karar olduğu gibi döner.
 */
export function rlsDecisionForGate<T extends string>(gate: GateDecision, rls: T): T | 'shadow' {
  if (gate.allow && gate.transition && rls === 'enforce') return 'shadow';
  return rls;
}

/** §7: REST kapı reddinin enforce gövdesi. */
export function gateDenyBody(d: Extract<GateDecision, { allow: false }>): { code: 'forbidden'; message: string; constraint: string } {
  return { code: 'forbidden', message: d.message, constraint: d.constraint };
}

// ─────────────────────────────────────────────────────────────────────────────
// §4 RPC rol kapısı
// ─────────────────────────────────────────────────────────────────────────────

/**
 *   ALL5 = known
 *   P    = isSA ya da (known ve profileRole = partner)
 *   A(x) = isSA ya da (known ve atama rollerinden en az biri x içinde)
 *   SA   = isSA
 */
export type RpcRule =
  | { kind: 'ALL5' }
  | { kind: 'P' }
  | { kind: 'A'; roles: readonly GateRole[] }
  | { kind: 'SA' };

const R_ALL5: RpcRule = { kind: 'ALL5' };
const R_P: RpcRule = { kind: 'P' };
const R_SA: RpcRule = { kind: 'SA' };
const R_A_PA: RpcRule = { kind: 'A', roles: ['partner', 'accountant'] };
const R_A_P: RpcRule = { kind: 'A', roles: ['partner'] };

export const RPC_GATE: Readonly<Record<string, RpcRule>> = {
  // ALL5 (12)
  add_booking_extra: R_ALL5, complete_past_bookings: R_ALL5, generate_recurring_expenses: R_ALL5,
  generate_recurring_tasks: R_ALL5, heartbeat: R_ALL5, log_login: R_ALL5, record_collection: R_ALL5,
  skip_collection: R_ALL5, undo_skip_collection: R_ALL5, current_user_role: R_ALL5,
  check_booking_conflicts: R_ALL5, staff_manage_flags: R_ALL5,
  // A{partner, accountant} (1)
  adjust_extra_stock: R_A_PA,
  // A{partner} (8)
  approve_booking: R_A_P, reject_booking: R_A_P, approve_time_off: R_A_P, reject_time_off: R_A_P,
  swap_boat_photo_order: R_A_P, delete_busy_slot: R_A_P, delete_boat_photo: R_A_P, delete_pricing_row: R_A_P,
  // P (2)
  approve_agency_request: R_P, gen_agency_token: R_P,   // approve_agency_request: Q3 global
  // SA (3)
  remove_booking_extra: R_SA, send_collection_alerts: R_SA, send_pre_tour_reminders: R_SA,
};

export type RpcGateDecision =
  | { allow: true }
  | { allow: false; constraint: 'crm_gate_rpc_role' | 'crm_gate_rpc_inactive' | 'crm_gate_rpc_unmapped'; message: string };

const RPC_ALLOW: RpcGateDecision = Object.freeze({ allow: true }) as RpcGateDecision;

/**
 * §4 kararı. Haritada olmayan ad → crm_gate_rpc_unmapped (shadow'da log, enforce'ta SA dışına kapalı).
 * Mesaj hiçbir zaman "çağrılamaz" içermez (deleteRpc.ts / bookingConflicts.ts o kelimede eski yola düşüyor).
 */
export function decideRpcGate(fn: string, identity: GateIdentity): RpcGateDecision {
  if (identity.isSA) return RPC_ALLOW;
  const rule = typeof fn === 'string' && Object.hasOwn(RPC_GATE, fn) ? RPC_GATE[fn] : undefined;
  if (!rule) {
    return { allow: false, constraint: 'crm_gate_rpc_unmapped', message: GATE_MSG.forbidden };
  }
  if (!identity.known) return { allow: false, constraint: 'crm_gate_rpc_inactive', message: GATE_MSG.inactive };
  let ok: boolean;
  switch (rule.kind) {
    case 'ALL5': ok = true; break;
    case 'P': ok = identity.profileRole === 'partner'; break;
    case 'A': { const allowed: readonly string[] = rule.roles; ok = identity.assignments.some((a) => allowed.includes(a.role)); break; }
    case 'SA': ok = false; break;
  }
  return ok ? RPC_ALLOW : { allow: false, constraint: 'crm_gate_rpc_role', message: GATE_MSG.forbidden };
}

/** §7/§4: RPC rol reddinin enforce gövdesi. */
export function rpcGateDenyBody(d: Extract<RpcGateDecision, { allow: false }>): { code: 'forbidden'; message: string; constraint: string } {
  return { code: 'forbidden', message: d.message, constraint: d.constraint };
}

/** Açılış uyarısı için: allowlist'te olup RPC_GATE'te olmayan adlar. */
export function rpcGateUnmapped(allowlist: Iterable<string> | null | undefined): string[] {
  if (!allowlist) return [];
  const out: string[] = [];
  for (const n of allowlist) if (!Object.hasOwn(RPC_GATE, n)) out.push(n);
  return out.sort();
}
