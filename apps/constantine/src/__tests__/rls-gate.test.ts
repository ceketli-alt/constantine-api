/**
 * SPEC-P7 §2 + §4 + §11: REST kapı tablosu ve RPC rol kapısı (saf; DB yok).
 *
 * Kapı tablosunun crm_rest policy'leriyle tutarlılığı (değişmez kural 2) canlı katalogda
 * salt-okuma SELECT ile kontrol edildi (1 Ara 2026: 50 policy'li tablo × 4 cmd, geniş hücre 0,
 * dar hücre 0; tek fark §2.3 geçiş hücreleri). Gerçek PG karşılaştırması: rls-pg-integration.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GATE_TABLE, GATE_TRANSITION, GATE_VIEWS, GATE_ROLES, GATE_MSG, RPC_GATE,
  decideTableGate, decideRpcGate, parseGateTransition, transitionEnforceOverlap,
  rlsDecisionForGate, gateDenyBody, rpcGateDenyBody, rpcGateUnmapped,
  type GateIdentity, type GateOp,
} from '../rls-gate.js';
import { parseQuery, buildSelectSQL } from '../pgrst-parser.js';

// Katalog (1 Ara 2026, pg_class relkind r/v, şema public): 58 tablo + 14 view; 0023 ile 59 tablo
// (activity_event_transfers, 2 Ara inceleme SEC-1); 0024 ile 60 tablo (crm_owner, SPEC-OWNER §10).
const CATALOG_TABLES = [
  'activity_event_transfers', 'activity_events', 'activity_weights', 'agencies', 'agency_requests', 'agency_tokens', 'app_config',
  'badge_definitions', 'boat_assignments', 'boat_busy_slots', 'boat_google_credentials',
  'boat_onboarding_invites', 'boat_owners', 'boat_photos', 'boat_pricing_rows', 'boats', 'booking_extras',
  'bookings', 'breakdowns', 'campaign_targets', 'campaign_warmup_state', 'campaigns', 'channel_settlements',
  'channels', 'crm_owner', 'deal_stages', 'deals', 'deleted_records', 'digest_send_log', 'email_events', 'email_messages',
  'email_templates', 'email_threads', 'expenses', 'extras', 'free_email_domains', 'google_oauth_states',
  'inbound_unmatched', 'iys_checks', 'lead_scores', 'leads', 'maintenance_records', 'notifications',
  'packages', 'partner_transactions', 'products', 'profiles', 'recurring_expense_templates',
  'recurring_task_templates', 'sales_goals', 'stock_movements', 'system_email_credentials', 'tasks',
  'time_off', 'unsubscribes', 'user_active_minutes', 'user_badges', 'user_saved_filters', 'wp_templates',
  'wp_webhook_log',
];
const CATALOG_VIEWS = [
  'activity_user_totals', 'bookings_cross_calendar', 'public_boats', 'v_boat_busy', 'v_boats_public',
  'v_campaign_ab_stats', 'v_campaign_daily', 'v_campaign_metrics', 'v_campaign_sender_stats', 'v_hot_leads',
  'v_iys_latest', 'v_people', 'v_pipeline_summary', 'v_warmup_overview',
];
// .env RPC_ALLOWLIST (1 Ara 2026, 26 ad).
const ALLOWLIST_26 = [
  'add_booking_extra', 'adjust_extra_stock', 'approve_agency_request', 'approve_booking', 'approve_time_off',
  'check_booking_conflicts', 'complete_past_bookings', 'current_user_role', 'delete_boat_photo',
  'delete_busy_slot', 'delete_pricing_row', 'gen_agency_token', 'generate_recurring_expenses',
  'generate_recurring_tasks', 'heartbeat', 'log_login', 'record_collection', 'reject_booking',
  'reject_time_off', 'remove_booking_extra', 'send_collection_alerts', 'send_pre_tour_reminders',
  'skip_collection', 'staff_manage_flags', 'swap_boat_photo_order', 'undo_skip_collection',
];

const OPS: GateOp[] = ['select', 'insert', 'update', 'delete'];

/** Kimlik kurucusu (rls-identity.buildIdentity ile aynı türetme). */
function who(profileRole: string | null, opts: { active?: boolean | null; asg?: Array<[string, string]> } = {}): GateIdentity {
  const active = opts.active === undefined ? true : opts.active === true;
  const known = active && profileRole !== null && ['super_admin', 'partner', 'accountant', 'captain', 'crew'].includes(profileRole);
  const assignments = (opts.asg ?? []).map(([boat_id, role]) => ({ boat_id, role }));
  return {
    profileRole,
    known,
    isSA: known && profileRole === 'super_admin',
    roleSetP: new Set(known ? [profileRole!] : []),
    roleSetB: new Set(known ? [profileRole!, ...assignments.map((a) => a.role)] : []),
    assignments,
  };
}
const SA = who('super_admin');
const OTHER = who('member');

afterEach(() => { vi.restoreAllMocks(); });

describe('GATE_TABLE kapsamı ve biçimi', () => {
  it('katalogdaki 60 tablo (0023 + 0024 sonrası) ve 14 view\'ın hepsi tabloda, fazlası yok', () => {
    expect(CATALOG_TABLES).toHaveLength(60);
    expect(CATALOG_VIEWS).toHaveLength(14);
    expect(Object.keys(GATE_TABLE).sort()).toEqual([...CATALOG_TABLES, ...CATALOG_VIEWS].sort());
    expect([...GATE_VIEWS].sort()).toEqual([...CATALOG_VIEWS].sort());
  });

  it('hücreler yalnız R/I/U/D harfleri ve bilinen rol anahtarları taşır', () => {
    for (const [t, row] of Object.entries(GATE_TABLE)) {
      for (const [k, v] of Object.entries(row.cells)) {
        expect([...GATE_ROLES, 'other'], t).toContain(k);
        expect(v, `${t}.${k}`).toMatch(/^R?I?U?D?$/);
      }
      if (row.cls === 'SA') expect(row.cells, t).toEqual({});
    }
  });

  it('Tz: I ya da U olan her hücrede R de açık', () => {
    for (const [t, row] of Object.entries(GATE_TABLE)) {
      for (const [k, v] of Object.entries(row.cells)) {
        if (/[IU]/.test(v!)) expect(v, `${t}.${k}`).toContain('R');
      }
    }
  });

  it('view\'larda non-SA için yalnız R', () => {
    for (const v of GATE_VIEWS) {
      for (const c of Object.values(GATE_TABLE[v]!.cells)) expect(c, v).toBe('R');
    }
  });

  it('D5: tabloda hiçbir non-SA hücrede D yok; tek istisna partner boat_assignments', () => {
    const withD: string[] = [];
    for (const [t, row] of Object.entries(GATE_TABLE)) {
      for (const [k, v] of Object.entries(row.cells)) if (v!.includes('D')) withD.push(`${t}.${k}`);
    }
    expect(withD).toEqual(['boat_assignments.partner']);
  });

  it('geçiş hücreleri tabloda kapalı (tablodan geniş geçiş yok) ve yalnız [P] tablolarında', () => {
    for (const [t, cells] of Object.entries(GATE_TRANSITION)) {
      const row = GATE_TABLE[t]!;
      expect(row.cls, t).toBe('P');
      for (const [r, letter] of Object.entries(cells)) {
        expect(row.cells[r as 'partner'] ?? '', `${t}.${r}`).not.toContain(letter);
        expect(row.cells[r as 'partner'] ?? '', `${t}.${r} R`).toContain('R');
      }
    }
  });
});

describe('decideTableGate: SA ve "diğer"', () => {
  it('SA her tabloda, her işlemde geçer (bilinmeyen tablo, SA tablosu, view yazması dahil)', () => {
    for (const t of [...Object.keys(GATE_TABLE), 'pg_stat_activity', 'nope', '__proto__']) {
      for (const op of OPS) expect(decideTableGate(t, [op], SA, true), `${t} ${op}`).toEqual({ allow: true, transition: false });
    }
  });

  it('"diğer" (member) yalnız public_boats R; geri kalan her şey crm_gate_inactive', () => {
    for (const t of Object.keys(GATE_TABLE)) {
      for (const op of OPS) {
        const d = decideTableGate(t, [op], OTHER, true);
        if (t === 'public_boats' && op === 'select') expect(d.allow).toBe(true);
        else {
          expect(d.allow, `${t} ${op}`).toBe(false);
          if (!d.allow) {
            expect(d.constraint).toBe('crm_gate_inactive');
            expect(d.message).toBe(GATE_MSG.inactive);
          }
        }
      }
    }
  });

  it('pasif partner, active=null, profilsiz (rol null) ve bilinmeyen rol "diğer" sayılır', () => {
    for (const id of [who('partner', { active: false }), who('partner', { active: null }), who(null), who('wizard')]) {
      expect(id.known).toBe(false);
      const d = decideTableGate('leads', ['select'], id, true);
      expect(d).toMatchObject({ allow: false, constraint: 'crm_gate_inactive' });
      expect(decideTableGate('public_boats', ['select'], id, true).allow).toBe(true);
    }
  });

  it('pasif kişinin atamaları kümeye girmez ([B] tabloda da red)', () => {
    const id = who('captain', { active: false, asg: [['b1', 'partner']] });
    expect(decideTableGate('bookings', ['select'], id, true)).toMatchObject({ allow: false, constraint: 'crm_gate_inactive' });
  });
});

describe('decideTableGate: roller', () => {
  it('D5: delete yalnız SA; partner için boat_assignments ve geçiş hücreleri istisna', () => {
    const roles = GATE_ROLES.map((r) => who(r, { asg: [['b1', r]] }));
    for (const t of Object.keys(GATE_TABLE)) {
      for (const id of roles) {
        const d = decideTableGate(t, ['delete'], id, true);
        const expected = id.profileRole === 'partner'
          && (t === 'boat_assignments' || GATE_TRANSITION[t]?.partner === 'D');
        expect(d.allow, `${t} ${id.profileRole}`).toBe(expected);
      }
    }
  });

  it('Q2b: crew bookings insert red, update ve select izinli', () => {
    const crew = who('crew', { asg: [['b1', 'crew']] });
    expect(decideTableGate('bookings', ['insert'], crew, true)).toEqual({
      allow: false, op: 'insert', constraint: 'crm_gate_insert', message: GATE_MSG.forbidden,
    });
    expect(decideTableGate('bookings', ['update'], crew, true).allow).toBe(true);
    expect(decideTableGate('bookings', ['select'], crew, true).allow).toBe(true);
  });

  it('kaptan bookings RIU; partner boats U ama I yok; accountant breakdowns U yok', () => {
    const cap = who('captain', { asg: [['b1', 'captain']] });
    for (const op of ['select', 'insert', 'update'] as const) expect(decideTableGate('bookings', [op], cap, true).allow).toBe(true);
    const p = who('partner', { asg: [['b1', 'partner']] });
    expect(decideTableGate('boats', ['update'], p, true).allow).toBe(true);
    expect(decideTableGate('boats', ['insert'], p, true)).toMatchObject({ allow: false, constraint: 'crm_gate_insert' });
    const acc = who('accountant', { asg: [['b1', 'accountant']] });
    expect(decideTableGate('breakdowns', ['insert'], acc, true).allow).toBe(true);
    expect(decideTableGate('breakdowns', ['update'], acc, true)).toMatchObject({ allow: false, constraint: 'crm_gate_update' });
  });

  it('SA tablosu non-SA için her işlemde crm_gate_<op>', () => {
    const p = who('partner');
    for (const t of ['boat_google_credentials', 'deleted_records', 'activity_user_totals', 'partner_transactions']) {
      for (const op of OPS) expect(decideTableGate(t, [op], p, true)).toMatchObject({ allow: false, constraint: `crm_gate_${op}` });
    }
  });

  it('union: profili crew + captain ataması → [B] insert geçer, [P] leads red', () => {
    const id = who('crew', { asg: [['b1', 'captain']] });
    expect(decideTableGate('bookings', ['insert'], id, true).allow).toBe(true);
    expect(decideTableGate('leads', ['select'], id, true)).toMatchObject({ allow: false, constraint: 'crm_gate_select' });
  });

  it('union [P]\'ye sızmaz: profili crew + partner ataması leads okuyamaz, agency_requests HEAD 403 (§9 #4b)', () => {
    const id = who('crew', { asg: [['b1', 'partner']] });
    expect(decideTableGate('leads', ['select'], id, true).allow).toBe(false);
    expect(decideTableGate('agency_requests', ['select'], id, true).allow).toBe(false);
    expect(decideTableGate('boat_photos', ['update'], id, true).allow).toBe(true); // [B]: atama rolü
  });

  it('profili member + atama → ∅ (atama rolleri yalnız aktif bilinen profilde girer)', () => {
    const id = who('member', { asg: [['b1', 'partner']] });
    expect(id.roleSetB.size).toBe(0);
    expect(decideTableGate('bookings', ['select'], id, true)).toMatchObject({ allow: false, constraint: 'crm_gate_inactive' });
  });

  it('atamasız partner [B] tabloda kapıdan geçer (satırı RLS daraltır)', () => {
    expect(decideTableGate('bookings', ['select'], who('partner'), true).allow).toBe(true);
  });

  it('merge-upsert: insert+update ikisi de gerekir; biri yoksa o işlemle red', () => {
    const p = who('partner');
    expect(decideTableGate('leads', ['insert', 'update'], p, true).allow).toBe(true);
    // activity_events: partner I + U kalıcı (SPEC-P7 v4, 0023) — geçiş bayrağından bağımsız normal izin
    expect(decideTableGate('activity_events', ['insert', 'update'], p, true)).toEqual({ allow: true, transition: false });
    expect(decideTableGate('activity_events', ['insert', 'update'], p, false)).toEqual({ allow: true, transition: false });
    // diğer roller U'da red (policy'de de yok: app_is_sales() = SA + partner)
    for (const r of ['accountant', 'captain', 'crew'] as const) {
      expect(decideTableGate('activity_events', ['update'], who(r), true)).toMatchObject({ allow: false, op: 'update', constraint: 'crm_gate_update' });
    }
    const cap = who('captain');
    expect(decideTableGate('channels', ['insert', 'update'], cap, true)).toMatchObject({ allow: false, op: 'update' });
  });

  it('boş ops → izin', () => {
    expect(decideTableGate('leads', [], who('crew'), true).allow).toBe(true);
  });
});

describe('bilinmeyen tablo ve prototip adları', () => {
  const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', 'pg_stat_activity', 'pg_settings', 'pg_proc', 'pg_roles', 'a1'];
  it.each(names)('%s → crm_gate_unknown_table (istisna yok)', (t) => {
    for (const id of [who('partner'), who('crew', { asg: [['b1', 'crew']] }), OTHER]) {
      for (const op of OPS) {
        expect(() => decideTableGate(t, [op], id, true)).not.toThrow();
        expect(decideTableGate(t, [op], id, true)).toEqual({
          allow: false, op, constraint: 'crm_gate_unknown_table', message: GATE_MSG.forbidden,
        });
      }
    }
  });

  it('rol adı prototip adı olsa da hücre aramasında istisna yok', () => {
    const odd: GateIdentity = { ...who('partner'), roleSetP: new Set(['__proto__', 'constructor']), roleSetB: new Set(['toString']) };
    expect(() => decideTableGate('leads', ['select'], odd, true)).not.toThrow();
    expect(decideTableGate('leads', ['select'], odd, true).allow).toBe(false);
    expect(decideTableGate('bookings', ['delete'], odd, true).allow).toBe(false);
  });
});

describe('geçiş izinleri (§2.3)', () => {
  const p = who('partner');

  it('her geçiş hücresi açıkken izin + transition:true + crm_gate_transition_<op>', () => {
    for (const [t, cells] of Object.entries(GATE_TRANSITION)) {
      const op: GateOp = cells.partner === 'D' ? 'delete' : 'update';
      expect(decideTableGate(t, [op], p, true)).toEqual({
        allow: true, transition: true, op, constraint: `crm_gate_transition_${op}`,
      });
    }
  });

  it('RLS_GATE_TRANSITION=off → normal red', () => {
    for (const [t, cells] of Object.entries(GATE_TRANSITION)) {
      const op: GateOp = cells.partner === 'D' ? 'delete' : 'update';
      expect(decideTableGate(t, [op], p, false)).toMatchObject({ allow: false, constraint: `crm_gate_${op}` });
    }
  });

  it('geçiş yalnız partner için; crew/captain aynı hücrede red', () => {
    expect(decideTableGate('activity_events', ['update'], who('crew'), true).allow).toBe(false);
    expect(decideTableGate('leads', ['delete'], who('captain'), true).allow).toBe(false);
  });

  it('geçiş isteğinde enforce kararı shadow\'a zorlanır; diğer kararlar aynen', () => {
    const tr = decideTableGate('leads', ['delete'], p, true);
    expect(rlsDecisionForGate(tr, 'enforce')).toBe('shadow');
    expect(rlsDecisionForGate(tr, 'shadow')).toBe('shadow');
    expect(rlsDecisionForGate(tr, 'off')).toBe('off');
    const normal = decideTableGate('leads', ['update'], p, true);
    expect(rlsDecisionForGate(normal, 'enforce')).toBe('enforce');
  });

  it('enforce listesiyle kesişim: liste, * ve boş', () => {
    expect(transitionEnforceOverlap(new Set(['boat_assignments']))).toEqual([]);
    // v4: activity_events artık geçiş tablosu değil (kalıcı U, 0023)
    expect(transitionEnforceOverlap(new Set(['boat_assignments', 'leads', 'activity_events'])).sort()).toEqual(['leads']);
    expect(Object.hasOwn(GATE_TRANSITION, 'activity_events')).toBe(false);
    expect(Object.values(GATE_TRANSITION).every((c) => c.partner === 'D')).toBe(true);
    expect(transitionEnforceOverlap('all').sort()).toEqual(Object.keys(GATE_TRANSITION).sort());
    expect(transitionEnforceOverlap(new Set())).toEqual([]);
  });

  it('parseGateTransition: tanımsız/boş → on; yalnız off kapatır; bilinmeyen → on + bir kez uyarı', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseGateTransition(undefined)).toBe(true);
    expect(parseGateTransition('')).toBe(true);
    expect(parseGateTransition('on')).toBe(true);
    expect(parseGateTransition('off')).toBe(false);
    expect(parseGateTransition(' OFF ')).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(parseGateTransition('kapali')).toBe(true);
    expect(parseGateTransition('kapali')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('gömme regresyonu (§2.4): gömülü kaynak SQL\'e girmez', () => {
  it.each([
    ['/rest/v1/bookings?select=*,leads(*)', 'bookings'],
    ['/rest/v1/bookings?select=id,boats!inner(*)', 'bookings'],
  ])('%s → yalnız ana tablo', (path, table) => {
    const pq = parseQuery(new URL('http://x' + path));
    const { sqlText } = buildSelectSQL(table, pq, []);
    const tables = [...sqlText.matchAll(/FROM\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(tables).toEqual([table]);
    expect(sqlText).not.toMatch(/leads|boats|JOIN/i);
  });
});

describe('RPC_GATE ve decideRpcGate (§4)', () => {
  it('26 adı birebir kapsar (.env RPC_ALLOWLIST ile aynı)', () => {
    expect(Object.keys(RPC_GATE).sort()).toEqual([...ALLOWLIST_26].sort());
    expect(rpcGateUnmapped(new Set(ALLOWLIST_26))).toEqual([]);
    expect(rpcGateUnmapped(['heartbeat', 'yeni_fn'])).toEqual(['yeni_fn']);
    expect(rpcGateUnmapped(null)).toEqual([]);
  });

  it('kural sayıları: ALL5 12, A{p,a} 1, A{p} 8, P 2, SA 3', () => {
    const count: Record<string, number> = {};
    for (const r of Object.values(RPC_GATE)) {
      const k = r.kind === 'A' ? `A{${r.roles.join(',')}}` : r.kind;
      count[k] = (count[k] ?? 0) + 1;
    }
    expect(count).toEqual({ ALL5: 12, 'A{partner,accountant}': 1, 'A{partner}': 8, P: 2, SA: 3 });
  });

  it('SA her RPC\'de (haritada olmayan dahil) geçer', () => {
    for (const fn of [...ALLOWLIST_26, 'bilinmeyen', '__proto__']) expect(decideRpcGate(fn, SA)).toEqual({ allow: true });
  });

  it('haritada olmayan ad (prototip adları dahil) → crm_gate_rpc_unmapped, istisna yok', () => {
    for (const fn of ['bilinmeyen', '__proto__', 'constructor', 'toString']) {
      expect(decideRpcGate(fn, who('partner'))).toEqual({ allow: false, constraint: 'crm_gate_rpc_unmapped', message: GATE_MSG.forbidden });
    }
  });

  it('"diğer" → crm_gate_rpc_inactive (ALL5 dahil)', () => {
    for (const fn of ['heartbeat', 'approve_booking']) {
      expect(decideRpcGate(fn, who('crew', { active: false }))).toEqual({
        allow: false, constraint: 'crm_gate_rpc_inactive', message: GATE_MSG.inactive,
      });
    }
  });

  it('ALL5: her bilinen rol geçer (complete_past_bookings, heartbeat, record_collection)', () => {
    for (const r of GATE_ROLES) {
      for (const fn of ['complete_past_bookings', 'heartbeat', 'record_collection']) expect(decideRpcGate(fn, who(r)).allow).toBe(true);
    }
  });

  it('A(x) atama rolüne bakar, profil rolüne değil', () => {
    expect(decideRpcGate('approve_booking', who('partner', { asg: [['b1', 'partner']] })).allow).toBe(true);
    expect(decideRpcGate('approve_booking', who('partner')).allow).toBe(false);             // atamasız partner
    expect(decideRpcGate('approve_booking', who('crew', { asg: [['b1', 'partner']] })).allow).toBe(true);
    expect(decideRpcGate('approve_booking', who('accountant', { asg: [['b1', 'accountant']] }))).toMatchObject({ allow: false, constraint: 'crm_gate_rpc_role' });
    expect(decideRpcGate('adjust_extra_stock', who('accountant', { asg: [['b1', 'accountant']] })).allow).toBe(true);
    expect(decideRpcGate('adjust_extra_stock', who('captain', { asg: [['b1', 'captain']] })).allow).toBe(false);
  });

  it('P profil rolüne bakar (Q3 global): atamasız partner geçer, partner atamalı crew geçmez', () => {
    expect(decideRpcGate('approve_agency_request', who('partner')).allow).toBe(true);
    expect(decideRpcGate('gen_agency_token', who('crew', { asg: [['b1', 'partner']] })).allow).toBe(false);
  });

  it('SA kuralı: partner dahil non-SA red', () => {
    for (const fn of ['remove_booking_extra', 'send_collection_alerts', 'send_pre_tour_reminders']) {
      expect(decideRpcGate(fn, who('partner', { asg: [['b1', 'partner']] }))).toMatchObject({ allow: false, constraint: 'crm_gate_rpc_role' });
    }
  });
});

describe('mesajlar', () => {
  it('403 gövdelerinde "çağrılamaz" geçmez', () => {
    const bodies: unknown[] = [];
    for (const id of [who('partner'), who('crew'), OTHER]) {
      for (const t of ['leads', 'nope', 'deleted_records', 'bookings']) {
        const d = decideTableGate(t, ['delete'], id, false);
        if (!d.allow) bodies.push(gateDenyBody(d));
      }
      for (const fn of ['remove_booking_extra', 'nope', 'heartbeat']) {
        const d = decideRpcGate(fn, id);
        if (!d.allow) bodies.push(rpcGateDenyBody(d));
      }
    }
    expect(bodies.length).toBeGreaterThan(5);
    for (const b of [...bodies, GATE_MSG]) expect(JSON.stringify(b)).not.toMatch(/çağrılamaz/i);
    expect(gateDenyBody({ allow: false, op: 'delete', constraint: 'crm_gate_delete', message: GATE_MSG.forbidden }))
      .toEqual({ code: 'forbidden', message: 'Bu işlem için yetkin yok.', constraint: 'crm_gate_delete' });
  });
});
