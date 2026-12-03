/**
 * SPEC-FIN §11 (F8), PARCA-F8 §4.3 / §5.3 — geçiş sonrası hesaplaşma (nakit / cep esaslı yeni yol), saf (DB yok).
 * settlement.ts'i IMPORT ETMEZ (computeSettlement ve F6 işleyicileri satır satır aynı kalsın); ortak tipler
 * partnership-config.ts'ten. Satırlar fin._settlement_lines'tan (0040) gelir; tutarlar TL kuruş (tam sayı).
 *
 * Model (Karar 1 cevabı 5): kasadaki ve personeldeki para teknenindir (havuz; ortaklara oranla aittir); ortak dışı tahsilat
 * bir ortağa yazılmaz. Gelir F6 gibi tur tarihine (yalnız ödendi turlar), "cebine giren" paranın girdiği hesaba göre.
 *
 * Parça (ortaklık dönemi) başına:
 *   Net  = G + F − GAP + FX + CF + AC + CD − E − M + ST
 *   pos_p = paid_p − held_p + gave_p − recv_p      (yalnız ortaklar)
 *   pool  = paid_havuz − held_havuz − Σ gave + Σ recv
 *   Değişmez: Net + Σ pos + pool = 0 (tam sayıda kesin).
 * Ortak bakiyesi = Σ_parça [ r(pct × Net) + r(pct × pool) ] + pos_p + (ortaklar arası transfer: verdiği − aldığı).
 */
import { addDays, segmentOf, type PartnershipSegment, type SettlementConfig } from './partnership-config.js';

export type SettlementLineKind = 'rev' | 'gap' | 'agency_cash' | 'card_fee' | 'exp' | 'merkez' | 'flow' | 'adjust';

export interface SettlementLine {
  kind: SettlementLineKind;
  ref_id: string;
  booking_id: string | null;
  line_date: string;
  holder_id: string | null;
  pool: boolean;
  amount_minor: number;
  base_minor: number | null;
  meta: Record<string, unknown> | null;
}

/** F4 satırı (settlement.ts ForfeitRow ile aynı biçim; döngü olmasın diye burada yeniden tanımlı). */
export interface CashForfeitRow {
  booking_id: string; date: string; holder_id: string | null; amount_try: number; total_price_try: number; our_share_try: number;
}

export interface CashSettlementInput {
  start: string;
  end: string;
  cutover: string;
  /** F6 rezervasyon sorgusunun satırları (iptal hariç): ajans hacmi, sayılar ve tahsil edilmeyenler listesi F6 formülüyle. */
  bookings: any[];
  /** partner_transactions (F6 sorgusu, occurred_at ∈ [start, end]) */
  transactions: any[];
  forfeits?: CashForfeitRow[];
  lines: SettlementLine[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Kuruşa yarım-sıfırdan-uzağa yuvarlama (SQL round() ile aynı). */
export function roundHalfAway(x: number): number {
  const r = Math.round(Math.abs(x));
  return x < 0 ? -r : r;
}

const toTry = (minor: number): number => round2(minor / 100);

function asIso(v: any): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
  }
  return String(v).slice(0, 10);
}

/** [start, end] → geçişten önceki ve sonraki parça (yoksa alan yok). Geçersiz/ters aralıkta ikisi de yok. */
export function splitPeriod(start: string, end: string, cutover: string): { legacy?: [string, string]; cash?: [string, string] } {
  if (!(start <= end)) return {};
  if (end < cutover) return { legacy: [start, end] };
  if (start >= cutover) return { cash: [start, end] };
  return { legacy: [start, addDays(cutover, -1)], cash: [cutover, end] };
}

export interface SuggestedTransfer { from: string; from_name: string; to: string; to_name: string; amount_try: number }

/** settlement.ts:317–356 greedy'nin kopyası (computeSettlement değişmesin diye ortak yardımcıya çıkarılmadı). */
export function suggestTransfers(partners: Array<{ partner_id: string; name: string; balance_try: number }>): SuggestedTransfer[] {
  const creditors = partners
    .filter((p) => p.balance_try > 0.01)
    .map((p) => ({ id: p.partner_id, name: p.name, remaining: p.balance_try }))
    .sort((a, b) => b.remaining - a.remaining);
  const debtors = partners
    .filter((p) => p.balance_try < -0.01)
    .map((p) => ({ id: p.partner_id, name: p.name, remaining: -p.balance_try }))
    .sort((a, b) => b.remaining - a.remaining);
  const out: SuggestedTransfer[] = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i]!;
    const c = creditors[j]!;
    const amt = Math.min(d.remaining, c.remaining);
    if (amt > 0.01) out.push({ from: d.id, from_name: d.name, to: c.id, to_name: c.name, amount_try: round2(amt) });
    d.remaining -= amt;
    c.remaining -= amt;
    if (d.remaining < 0.01) i++;
    if (c.remaining < 0.01) j++;
  }
  return out;
}

interface SegAcc {
  G: number; F: number; GAP: number; FX: number; CF: number; AC: number; CD: number; E: number; M: number;
  heldPool: number; paidPool: number; gave: Map<string, number>; recv: Map<string, number>;
  held: Map<string, number>; paid: Map<string, number>; forfeitHeld: Map<string, number>;
}
const newAcc = (): SegAcc => ({
  G: 0, F: 0, GAP: 0, FX: 0, CF: 0, AC: 0, CD: 0, E: 0, M: 0, heldPool: 0, paidPool: 0,
  gave: new Map(), recv: new Map(), held: new Map(), paid: new Map(), forfeitHeld: new Map(),
});
const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
const netOf = (a: SegAcc) => a.G + a.F - a.GAP + a.FX + a.CF + a.AC + a.CD - a.E - a.M;
const sumMap = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
const poolOf = (a: SegAcc) => a.paidPool - a.heldPool - sumMap(a.gave) + sumMap(a.recv);

/** Satır bu parçanın ortağına mı (pool=false ve tutan o günün ortağı) yoksa havuza mı. */
function ownerIn(seg: PartnershipSegment, l: SettlementLine): string | null {
  if (l.pool || !l.holder_id) return null;
  return seg.partners.some((p) => p.id === l.holder_id) ? l.holder_id : null;
}

/**
 * Satırları toplar. `track` iken (parça hesabı) cep/havuz ayrımı da; özet toplamı (track=false) yalnız tutarları toplar ama
 * ortak/havuz kararını aynı parçayla verir (ortağın kendi sayım farkı özette de yok). Parçasız (kapsam dışı) satır yalnız
 * özet toplamına girer.
 */
function accumulate(acc: SegAcc, l: SettlementLine, seg: PartnershipSegment | null, track: boolean): void {
  const amt = Number(l.amount_minor);
  const base = l.base_minor == null ? 0 : Number(l.base_minor);
  const who = seg ? ownerIn(seg, l) : null;
  const holdTo = (v: number) => { if (!track) return; if (who) add(acc.held, who, v); else acc.heldPool += v; };
  const payTo = (v: number) => { if (!track) return; if (who) add(acc.paid, who, v); else acc.paidPool += v; };
  switch (l.kind) {
    case 'rev':
      acc.FX += amt - base;
      holdTo(amt);
      if (track && who && (l.meta as any)?.booking_state === 'cancelled') add(acc.forfeitHeld, who, amt);
      break;
    case 'gap':
      if ((l.meta as any)?.booking_state === 'cancelled') acc.F += base; else acc.G += base;
      acc.GAP += amt;
      break;
    case 'agency_cash': acc.AC += amt; holdTo(amt); break;
    case 'card_fee': acc.CF += amt; holdTo(amt); break;
    case 'adjust':
      // ortağın kendi hesabındaki sayım farkı hesaplaşmaya girmez (ortak taşır; PARCA-F8 S-15)
      if (who) break;
      acc.CD += amt;
      if (track) acc.heldPool += amt;
      break;
    case 'exp': acc.E += amt; payTo(amt); break;
    case 'merkez': acc.M += amt; if (track) acc.paidPool += amt; break;
    case 'flow':
      // yalnız ortağın kişi hesabındaki teslim/transfer ortak↔havuz akışıdır; personelinki havuz içi
      if (!track || !who) break;
      if (amt > 0) add(acc.gave, who, amt); else if (amt < 0) add(acc.recv, who, -amt);
      break;
  }
}

/** §4.3 yanıt gövdesi (yeni parça). Anahtar sırası F6 gövdesiyle aynı, ekler sonda. */
export function computeCashSettlement(input: CashSettlementInput, cfg: SettlementConfig) {
  const { start, end, bookings, transactions, lines } = input;
  const segments = cfg.segments;
  const segOf = (d: string | null) => segmentOf(segments, d);

  const total = newAcc();
  const perSeg = segments.map(() => newAcc());
  let uncoveredLines = 0;
  for (const l of lines) {
    const d = asIso(l.line_date);
    const seg = segOf(d);
    accumulate(total, l, seg, false);
    if (seg) accumulate(perSeg[segments.indexOf(seg)]!, l, seg, true);
    else uncoveredLines++;
  }

  const partnerDefs: Array<{ id: string; name: string; pct: number }> = [];
  for (const s of segments) for (const p of s.partners) if (!partnerDefs.some((x) => x.id === p.id)) partnerDefs.push(p);
  const pctOf = (id: string): number | null => {
    let v: number | null = null;
    for (const s of segments) {
      const p = s.partners.find((x) => x.id === id);
      if (!p) return null;
      if (v === null) v = p.pct;
      else if (v !== p.pct) return null;
    }
    return v;
  };

  const minorOf = new Map<string, { profit: number; pool: number; held: number; paid: number; gave: number; recv: number; forfeit: number }>();
  for (const p of partnerDefs) minorOf.set(p.id, { profit: 0, pool: 0, held: 0, paid: 0, gave: 0, recv: 0, forfeit: 0 });
  segments.forEach((seg, i) => {
    const a = perSeg[i]!;
    const net = netOf(a);
    const pool = poolOf(a);
    for (const sp of seg.partners) {
      const m = minorOf.get(sp.id)!;
      m.profit += roundHalfAway((sp.pct / 100) * net);
      m.pool += roundHalfAway((sp.pct / 100) * pool);
      m.held += a.held.get(sp.id) ?? 0;
      m.paid += a.paid.get(sp.id) ?? 0;
      m.gave += a.gave.get(sp.id) ?? 0;
      m.recv += a.recv.get(sp.id) ?? 0;
      m.forfeit += a.forfeitHeld.get(sp.id) ?? 0;
    }
  });

  const profit_share = partnerDefs.map((p) => ({
    partner_id: p.id, name: p.name, pct: pctOf(p.id), amount_try: toTry(minorOf.get(p.id)!.profit),
  }));

  const partners = partnerDefs.map((p) => {
    const m = minorOf.get(p.id)!;
    const received = transactions.filter((t) => t.payee_id === p.id).reduce((s, t) => s + Number(t.amount_try || 0), 0);
    const paidTo = transactions.filter((t) => t.payer_id === p.id).reduce((s, t) => s + Number(t.amount_try || 0), 0);
    const balanceMinor = m.profit + m.pool + (m.paid - m.held + m.gave - m.recv);
    return {
      partner_id: p.id,
      name: p.name,
      pct: pctOf(p.id),
      profit_share_try: toTry(m.profit),
      expense_paid_from_pocket_try: toTry(m.paid),
      collected_to_pocket_try: toTry(m.held),
      forfeit_to_pocket_try: toTry(m.forfeit),
      earned_try: toTry(m.profit + m.paid),
      received_from_partners_try: round2(received),
      paid_to_partners_try: round2(paidTo),
      balance_try: round2(balanceMinor / 100 - received + paidTo),
      absorbs_unassigned: false,
      kasa_given_try: toTry(m.gave),
      kasa_received_try: toTry(m.recv),
      pool_share_try: toTry(m.pool),
    };
  });

  // F6 ile aynı rezervasyon sayıları / ajans hacmi / tahsil edilmeyenler (settlement.ts:356–388 kopyası)
  const ourBookings = bookings.filter((b) => b.payment_method !== 'agency_collected');
  const paidBookings = ourBookings.filter((b) => b.payment_status === 'paid');
  const agency_volume_try = bookings.filter((b) => b.payment_method === 'agency_collected')
    .reduce((s, b) => s + Number(b.total_price_try || 0), 0);
  const unpaid_bookings = ourBookings
    .filter((b) => b.payment_status !== 'paid')
    .map((b) => {
      const tot = Number(b.total_price_try || 0);
      const ourShare = Number(b.our_share_try || 0);
      const exch = Number(b.exchange_rate || 1);
      const depositOrig = Number(b.deposit_amount || 0);
      const depositTry = depositOrig * exch;
      const ratio = tot > 0 ? ourShare / tot : 1;
      const depositOurShareTry = b.deposit_method === 'agency_collected' ? 0 : depositTry * ratio;
      const remainingOurShareTry = Math.max(0, ourShare - depositOurShareTry);
      return {
        id: b.id,
        date: asIso(b.date),
        guest_name: b.guest_name,
        contact: b.contact,
        pax: Number(b.adult || 0) + Number(b.child || 0) + Number(b.infant || 0),
        currency: b.currency,
        total_original: Number(b.total_price || 0),
        total_try: round2(tot),
        our_share_try: round2(ourShare),
        deposit_amount_original: depositOrig,
        deposit_try: round2(depositTry),
        deposit_our_share_try: round2(depositOurShareTry),
        remaining_try: round2(remainingOurShareTry),
        payment_status: b.payment_status,
        payment_method: b.payment_method,
        deposit_method: b.deposit_method,
        remaining_due_date: asIso(b.remaining_due_date),
        remaining_method: b.remaining_method,
        notes: b.notes,
      };
    });

  const expenseCount = new Set(lines.filter((l) => l.kind === 'exp').map((l) => l.ref_id)).size;
  const forfeitCount = lines.filter((l) => l.kind === 'gap' && (l.meta as any)?.booking_state === 'cancelled' && Number(l.base_minor ?? 0) > 0).length;
  const net = netOf(total);
  const forfeitIn = input.forfeits ?? [];

  const body = {
    period: { start, end, boat: cfg.boatName },
    summary: {
      gross_revenue_try: toTry(total.G),
      expense_try: toTry(total.E),
      net_profit_try: toTry(net),
      agency_volume_try: round2(agency_volume_try),
      paid_booking_count: paidBookings.length,
      unpaid_booking_count: unpaid_bookings.length,
      total_booking_count: bookings.length,
      expense_count: expenseCount,
      forfeit_try: toTry(total.F),
      forfeit_count: forfeitCount,
      discount_gap_try: toTry(total.GAP),
      fx_diff_try: toTry(total.FX),
      card_fee_try: toTry(total.CF),
      agency_cash_try: toTry(total.AC),
      count_diff_try: toTry(total.CD),
      merkez_share_try: toTry(total.M),
      stock_try: 0,
      pool: (() => {
        let held = 0, paid = 0, from = 0, to = 0, pos = 0;
        perSeg.forEach((a) => { held += a.heldPool; paid += a.paidPool; from += sumMap(a.gave); to += sumMap(a.recv); pos += poolOf(a); });
        return { held_try: toTry(held), paid_try: toTry(paid), from_partners_try: toTry(from), to_partners_try: toTry(to), position_try: toTry(pos) };
      })(),
    },
    profit_share,
    partners,
    suggested_transfers: suggestTransfers(partners),
    unpaid_bookings,
    transactions: transactions.map((t) => ({
      id: t.id, payer_id: t.payer_id, payer_name: t.payer_name, payee_id: t.payee_id, payee_name: t.payee_name,
      amount_try: Number(t.amount_try), occurred_at: asIso(t.occurred_at), note: t.note,
    })),
    forfeits: forfeitIn.map((f) => {
      const tot = Number(f.total_price_try || 0);
      const ratio = tot > 0 ? Number(f.our_share_try || 0) / tot : 1;
      return { booking_id: f.booking_id, date: asIso(f.date), holder_id: f.holder_id, amount_try: round2(Number(f.amount_try || 0) * ratio), ratio };
    }),
    partnership: {
      boat_id: cfg.boatId,
      segments: segments.map((s) => ({ from: s.from, to: s.to, partners: s.partners.map((p) => ({ id: p.id, pct: p.pct })), absorb_to: null })),
      uncovered: uncoveredLines === 0 ? null : {
        line_count: uncoveredLines,
        booking_count: new Set(lines.filter((l) => l.booking_id && !segOf(asIso(l.line_date))).map((l) => l.booking_id)).size,
        expense_count: new Set(lines.filter((l) => l.kind === 'exp' && !segOf(asIso(l.line_date))).map((l) => l.ref_id)).size,
      },
    },
    cutover: { date: input.cutover, path: 'cash' as const, lines_count: lines.length, stock_pending: true },
  };
  return body;
}

export type CashSettlementBody = ReturnType<typeof computeCashSettlement>;

/** Sayısal alanları toplayan birleştirme (round2); sayı olmayan alanlarda önce `a`, yoksa `b`. Anahtar sırası: a, sonra b'nin yenileri. */
function sumObj(a: Record<string, any> | undefined, b: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  const keys = [...Object.keys(a ?? {}), ...Object.keys(b ?? {}).filter((k) => !(a && k in a))];
  for (const k of keys) {
    const x = a?.[k];
    const y = b?.[k];
    if ((typeof x === 'number' || x === undefined) && (typeof y === 'number' || y === undefined) && (x !== undefined || y !== undefined)) {
      out[k] = round2(Number(x ?? 0) + Number(y ?? 0));
    } else if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      out[k] = sumObj(x, y);
    } else {
      out[k] = x !== undefined ? x : y;
    }
  }
  return out;
}

const PARTNER_TEXT = new Set(['partner_id', 'name']);

/**
 * İki parçalı dönem (s < C ≤ e): eski kural parçası (F6 gövdesi) + yeni kural parçası (computeCashSettlement) toplamı.
 * Sayısal alanlar round2 toplanır; ortaklar kimliğe göre (önce eski parçadaki sıra); pct iki parçada eşitse o, değilse null;
 * suggested_transfers birleşik bakiyeden yeniden; listeler birleşim (tarih sırası korunur: eski parça önce).
 */
export function combineSettlementParts(
  legacy: Record<string, any>, cash: Record<string, any>,
  meta: { start: string; end: string; cutover: string; legacyRange: [string, string]; cashRange: [string, string] },
) {
  const mergeById = (xs: any[], ys: any[], idKey: string) => {
    const order: string[] = [];
    for (const r of [...xs, ...ys]) if (!order.includes(r[idKey])) order.push(r[idKey]);
    return order.map((id) => {
      const x = xs.find((r) => r[idKey] === id);
      const y = ys.find((r) => r[idKey] === id);
      const out: Record<string, any> = {};
      const keys = [...Object.keys(x ?? {}), ...Object.keys(y ?? {}).filter((k) => !(x && k in x))];
      for (const k of keys) {
        if (k === 'pct') out[k] = x && y && x.pct === y.pct ? x.pct : null;
        else if (PARTNER_TEXT.has(k)) out[k] = x?.[k] ?? y?.[k];
        else if (k === 'absorbs_unassigned') out[k] = !!(x?.[k]) || !!(y?.[k]);
        else if (typeof (x?.[k] ?? y?.[k]) === 'number') out[k] = round2(Number(x?.[k] ?? 0) + Number(y?.[k] ?? 0));
        else out[k] = x?.[k] ?? y?.[k];
      }
      return out;
    });
  };
  const partners = mergeById(legacy.partners ?? [], cash.partners ?? [], 'partner_id');
  const segs = [...(legacy.partnership?.segments ?? []), ...(cash.partnership?.segments ?? [])];
  const lu = legacy.partnership?.uncovered ?? null;
  const cu = cash.partnership?.uncovered ?? null;
  return {
    period: { start: meta.start, end: meta.end, boat: cash.period?.boat ?? legacy.period?.boat },
    summary: sumObj(legacy.summary, cash.summary),
    profit_share: mergeById(legacy.profit_share ?? [], cash.profit_share ?? [], 'partner_id'),
    partners,
    suggested_transfers: suggestTransfers(partners as any),
    unpaid_bookings: [...(legacy.unpaid_bookings ?? []), ...(cash.unpaid_bookings ?? [])],
    transactions: [...(legacy.transactions ?? []), ...(cash.transactions ?? [])],
    forfeits: [...(legacy.forfeits ?? []), ...(cash.forfeits ?? [])],
    partnership: {
      boat_id: cash.partnership?.boat_id ?? legacy.partnership?.boat_id ?? null,
      segments: segs,
      uncovered: lu === null && cu === null ? null : sumObj(lu ?? undefined, cu ?? undefined),
    },
    cutover: {
      date: meta.cutover, path: 'split' as const,
      parts: [
        { key: 'legacy' as const, start: meta.legacyRange[0], end: meta.legacyRange[1], body: legacy },
        { key: 'cash' as const, start: meta.cashRange[0], end: meta.cashRange[1], body: cash },
      ],
    },
  };
}
