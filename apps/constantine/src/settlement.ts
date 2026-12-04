/**
 * /functions/v1/settlement-snapshot — Hesaplaşma snapshot endpoint
 * /functions/v1/settlement-transfer — Ortak ↔ Ortak para hareketi insert
 *
 * CONSTANTINE teknesi için. Diğer tekneler dahil değil.
 *
 * Tahakkuk modeli: Gelir/gider, turun yapıldığı periyot üzerinden hesaplanır
 * (bookings.date / expenses.date). Ödeme/gider yapılma tarihi farklı periyotta
 * olsa bile.
 *
 * Sade ortaklık modeli (2026-05-31 revize):
 *   - Mert %40, Hasan %30, Caner %30
 *   - Şirket kasası kavramı YOK. Caner sıradan ortak.
 *   - Her ortak için: kişisel cebine giren (collector_id), cebinden harcadığı
 *     (expenses.created_by), kâr payı, alacak/borç bakiyesi.
 *   - Transferler: bir ortaktan diğerine doğrudan (payer → payee).
 *
 * Bizim Payımız hesabı:
 *   our_share_try → bookings tablosundaki bizim payımız (acente komisyonu hariç)
 *   "Kalan bizim pay" = our_share_try − (kapora cebimize girdiyse) deposit_try×ratio
 */
import type { Context } from 'hono';
import { sql, withRequestContext } from './db.js';
import { asUser } from './owner/origin.js';
import { requireAuth } from './middleware.js';
import { UUID_RE } from './owner/flag.js';
import {
  loadSettlementConfig, segmentOf, remapTo, type SettlementConfig, type PartnershipSegment,
} from './fin/partnership-config.js';
import { finCancelOn } from './fin/flags.js';

/** PARCA-F4 §5.4: FIN_CANCEL açık mı (süreç başına; server.ts FIN ile aynı çözüm). Kapalıyken iadesiz kapora sorgusu yok. */
const FIN_CANCEL_ON = finCancelOn();

const CONSTANTINE_BOAT_ID = '222a10f8-6d66-41ec-9162-198d26d84cde';
const MERT_ID    = '07fb3763-e2ce-4fde-ae29-398b586cdd6f';
const HASAN_ID   = '910ef3f9-c2e2-458f-a9b6-640191e599c8';
const CANER_ID   = 'da35626e-4fb6-4515-81be-777e2ea66b49';

interface PartnerDef {
  id: string;
  name: string;
  pct: number;
}

const SETTLEMENT_PARTNERS: PartnerDef[] = [
  { id: MERT_ID,  name: 'Mert Ödemiş', pct: 40 },
  { id: HASAN_ID, name: 'Hasan Erol',  pct: 30 },
  { id: CANER_ID, name: 'Caner Çetin', pct: 30 },
];

/**
 * Bugünkü sabit ortaklık (FIN_PARTNERSHIP kapalı yol; F6 öncesiyle birebir): tek, sınırsız parça.
 * 3 ortak dışında biri (Ali, Can, Umut, Serhat, Aziz, Mahir vb.) tarafından yapılmış collector veya gider girişleri
 * hesaplaşmada Caner'e remap edilir (absorbTo). Diğer sekmelerde (Expenses, Bookings) gerçek created_by/collector_id
 * korunur. Null değer (kim olduğu belirsiz) olduğu gibi null kalır.
 * FIN_PARTNERSHIP açıkken aynı veri fin.partnership + fin.settlement_rule'dan gelir (tohum: bu üç kimlik, 40/30/30,
 * absorb Caner, 2026-01-01'den; PARCA-F6 §3.1).
 */
export const LEGACY_SETTLEMENT_CONFIG: SettlementConfig = Object.freeze({
  boatId: null,
  boatName: 'CONSTANTINE',
  meta: false,
  segments: [{ from: null, to: null, partners: SETTLEMENT_PARTNERS, absorbTo: CANER_ID }],
});

function asIso(v: any): string | null {
  if (!v) return null;
  if (v instanceof Date) {
    const y = v.getUTCFullYear();
    const m = String(v.getUTCMonth() + 1).padStart(2, '0');
    const d = String(v.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

async function requireSettlementAccess(c: Context): Promise<{ userId: string } | { error: string; status: number }> {
  const auth = requireAuth(c);
  if (!auth?.userId) return { error: 'Auth required', status: 401 };
  const rows = await sql`
    SELECT settlement_view_access FROM profiles WHERE id = ${auth.userId}
  `;
  if (!rows[0]?.settlement_view_access) {
    return { error: 'Hesaplaşma sayfasına erişim yetkin yok', status: 403 };
  }
  return { userId: auth.userId };
}

/** F4 (S5): iptal edilmiş rezervasyonun iadesiz kapora satırı (TL; tutar hareketin TL karşılığı, pay oranı uygulanmamış). */
export interface ForfeitRow {
  booking_id: string;
  /** tur tarihi (rezervasyonun) */
  date: string;
  /** kaporayı tutan (hareketin tahsil edeni); boşsa kimsenin cebine yazılmaz (bugünkü boş tahsil eden kuralı) */
  holder_id: string | null;
  amount_try: number;
  total_price_try: number;
  our_share_try: number;
}

/** Hesaplaşma girdisi: handleSettlementSnapshot'un üç sorgusunun satırları (sıra sorgudaki gibi). */
export interface SettlementInput {
  start: string;
  end: string;
  bookings: any[];
  expenses: any[];
  transactions: any[];
  /** F4 (FIN_CANCEL açık + 0034 kurulu): iadesiz kapora satırları. Yoksa ya da boşsa çıktı bugünküyle birebir aynı. */
  forfeits?: ForfeitRow[];
}

/**
 * Hesaplaşma hesabı, saf (DB yok). SPEC-FIN §3 (F0): gövde handleSettlementSnapshot'tan birebir taşındı;
 * işleyici yalnız sorgu + bu çağrı. Dönüş, uç noktanın JSON gövdesidir. Altın test: settlement-golden.test.ts.
 *
 * F6 (PARCA-F6 §4.3): ortaklık yapılandırması parametreyle verilir; verilmezse bugünkü sabitler (LEGACY). Tek algoritma:
 *   - Her kalem (rezervasyon bookings.date, gider expenses.date) kendi gününün parçasına düşer; parça yoksa kapsam
 *     dışıdır (özet toplamlarında kalır, kâr payına ve cebe yazılmaz).
 *   - Kâr payı = Σ_{parça ∋ ortak} parça neti × (pct / 100); parça neti = parçadaki ödendi rezervasyon payları −
 *     parçadaki giderler (dizilerin kendi sırasıyla). Tek parçada bugünkü ifadeyle kayan noktada birebir.
 *   - Transferler bölünmez (kişiler arası nakit).
 */
export function computeSettlement(input: SettlementInput, cfg: SettlementConfig = LEGACY_SETTLEMENT_CONFIG) {
  const { start, end, bookings, expenses, transactions } = input;

  // ─────── ORTAKLIK PARÇALARI ───────
  const segments = cfg.segments;
  const segOf = (date: string | null): PartnershipSegment | null => segmentOf(segments, date);
  /** Eski normalizeToPartner'ın tarihli hali (partnership-config.ts remapTo). */
  const remap = (id: string | null | undefined, date: string | null): string | null => remapTo(segments, id, date);
  // Ortak listesi: parçaların ortaklarının birleşimi (ilk göründüğü parça sırası + parça içi sıra).
  const partnerDefs: PartnerDef[] = [];
  for (const s of segments) {
    for (const p of s.partners) if (!partnerDefs.some((x) => x.id === p.id)) partnerDefs.push(p);
  }
  /** Bütün parçalarda aynı yüzdeyle varsa o yüzde, değilse null (dönem içinde oran değişti). */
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

  // ─────── HESAPLAMA ───────

  // Acente-collected hariç bizim tahsil edebileceğimiz turlar
  const ourBookings = bookings.filter((b) => b.payment_method !== 'agency_collected');
  const paidBookings = ourBookings.filter((b) => b.payment_status === 'paid');

  const gross_revenue_try = paidBookings.reduce(
    (s, b) => s + Number(b.our_share_try || 0),
    0,
  );
  const expense_try = expenses.reduce(
    (s, e) => s + Number(e.amount_try || 0),
    0,
  );
  // F4 (S5, PARCA-F4 §5.4): iadesiz kapora ayrı satır, nete dahil; pay oranı (our_share / total_price) uygulanır.
  const forfeitIn = input.forfeits ?? [];
  const hasF = forfeitIn.length > 0;
  const forfeitShares = forfeitIn.map((f) => {
    const total = Number(f.total_price_try || 0);
    const ratio = total > 0 ? Number(f.our_share_try || 0) / total : 1;
    return { row: f, ratio, share: Number(f.amount_try || 0) * ratio };
  });
  const forfeit_try = forfeitShares.reduce((s, f) => s + f.share, 0);
  const net_profit_try = hasF ? gross_revenue_try - expense_try + forfeit_try : gross_revenue_try - expense_try;

  // Referans bilgi: acente kanalıyla giden hacim
  const agency_volume_try = bookings
    .filter((b) => b.payment_method === 'agency_collected')
    .reduce((s, b) => s + Number(b.total_price_try || 0), 0);

  // Kâr payı dağılımı (parça bazında; tek parçada net_profit_try × pct ile birebir)
  const segNet = segments.map((seg) => {
    const g = paidBookings.filter((b) => segOf(asIso(b.date)) === seg).reduce((s, b) => s + Number(b.our_share_try || 0), 0);
    const x = expenses.filter((e) => segOf(asIso(e.date)) === seg).reduce((s, e) => s + Number(e.amount_try || 0), 0);
    // F4: iadesiz kaporanın payı kendi tarihinin parçasının netine girer (parça dışıysa yalnız özette).
    const f = hasF ? forfeitShares.filter((r) => segOf(asIso(r.row.date)) === seg).reduce((t, r) => t + r.share, 0) : 0;
    return hasF ? g - x + f : g - x;
  });
  const profit_share = partnerDefs.map((p) => {
    let acc: number | null = null;
    segments.forEach((seg, i) => {
      const sp = seg.partners.find((x) => x.id === p.id);
      if (!sp) return;
      const v = segNet[i]! * (sp.pct / 100);
      acc = acc === null ? v : acc + v;
    });
    return {
      partner_id: p.id,
      name: p.name,
      pct: pctOf(p.id),
      amount_try: round2(acc ?? 0),
    };
  });

  // Cebine giren — sadece PAID bookings üzerinden
  type CollectorPart = { collector_id: string; amount: number; kind: string; booking_id: string };
  function collectorParts(b: any): CollectorPart[] {
    const total = Number(b.total_price_try || 0);
    const ourShare = Number(b.our_share_try || 0);
    const ratio = total > 0 ? ourShare / total : 1;  // total=0 → tüm tahsilat bizim payımız
    const exch = Number(b.exchange_rate || 1);
    const depositOrig = Number(b.deposit_amount || 0);
    const depositTry = depositOrig * exch;

    const parts: CollectorPart[] = [];

    // Kapora parçası (acente kapora değilse)
    if (
      depositTry > 0 &&
      b.deposit_collector_id &&
      b.deposit_method !== 'agency_collected'
    ) {
      const remapped = remap(b.deposit_collector_id, asIso(b.date));
      if (remapped) {
        parts.push({
          collector_id: remapped,
          amount: depositTry * ratio,
          kind: 'deposit',
          booking_id: b.id,
        });
      }
    }

    // Kalan / tam ödeme parçası
    const remainingOurShare = Math.max(0, ourShare - depositTry * ratio);
    if (remainingOurShare > 0) {
      const collector = b.remaining_collector || b.payment_collector_id;
      const method = b.remaining_method || b.payment_method;
      if (collector && method !== 'agency_collected') {
        const remapped = remap(collector, asIso(b.date));
        if (remapped) {
          parts.push({
            collector_id: remapped,
            amount: remainingOurShare,
            kind: 'remaining',
            booking_id: b.id,
          });
        }
      }
    }

    return parts;
  }

  const allCollectorParts = paidBookings.flatMap(collectorParts);
  // F4: iadesiz kapora payı kaporayı tutanın (o günün ortağına eşlenmiş) cebine giren; boş / eşlenemeyen → kimseye.
  const forfeitParts = forfeitShares.flatMap((f) => {
    const to = remap(f.row.holder_id, asIso(f.row.date));
    return to ? [{ collector_id: to, amount: f.share }] : [];
  });

  // Partner detayları — herkes aynı format, kasa kavramı yok
  const partners = partnerDefs.map((p) => {
    const partnerShare =
      profit_share.find((ps) => ps.partner_id === p.id)?.amount_try ?? 0;

    const forfeitPocket = hasF
      ? forfeitParts.filter((c) => c.collector_id === p.id).reduce((s, c) => s + c.amount, 0)
      : 0;
    const collected = hasF
      ? allCollectorParts.filter((c) => c.collector_id === p.id).reduce((s, c) => s + c.amount, 0) + forfeitPocket
      : allCollectorParts
        .filter((c) => c.collector_id === p.id)
        .reduce((s, c) => s + c.amount, 0);
    // expense: ortak dışındaki kullanıcıların kayıtları o günün absorb kişisine (sabit yolda Caner) remap edilir
    const expense_paid = expenses
      .filter((e) => remap(e.created_by, asIso(e.date)) === p.id)
      .reduce((s, e) => s + Number(e.amount_try || 0), 0);

    // Bu ortağın aldığı transferler (payee) ve verdiği transferler (payer)
    const received_from_partners = transactions
      .filter((t) => t.payee_id === p.id)
      .reduce((s, t) => s + Number(t.amount_try || 0), 0);
    const paid_to_partners = transactions
      .filter((t) => t.payer_id === p.id)
      .reduce((s, t) => s + Number(t.amount_try || 0), 0);

    const earned = partnerShare + expense_paid;
    // balance > 0 → ALACAK (bu ortağa ödeme yapılmalı)
    // balance < 0 → BORÇ (bu ortak başkasına ödeme yapmalı)
    const balance =
      earned
      - collected
      - received_from_partners
      + paid_to_partners;

    return {
      partner_id: p.id,
      name: p.name,
      pct: pctOf(p.id),
      profit_share_try: round2(partnerShare),
      expense_paid_from_pocket_try: round2(expense_paid),
      collected_to_pocket_try: round2(collected),
      ...(hasF ? { forfeit_to_pocket_try: round2(forfeitPocket) } : {}),
      earned_try: round2(earned),
      received_from_partners_try: round2(received_from_partners),
      paid_to_partners_try: round2(paid_to_partners),
      balance_try: round2(balance),
      // Ortak dışı (kaptan/crew) tahsilat ve giderler bu ortağa remap edilir (sabit yolda CANER_ID; tabloda absorb kişisi).
      // Frontend "Cebine giren"/"Cebinden harcadığı" linkinde remap grubunu Collections/Expenses'e taşımak için.
      absorbs_unassigned: segments.some((s) => s.absorbTo === p.id),
    };
  });

  // Önerilen transferler — greedy: borçluyu alacaklıya öde
  type SuggestedTransfer = {
    from: string;
    from_name: string;
    to: string;
    to_name: string;
    amount_try: number;
  };
  const suggested_transfers: SuggestedTransfer[] = (() => {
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
      // Guard üstte (i/j < length) garanti veriyor; TS noUncheckedIndexedAccess yine de
      // T|undefined dönüyor — non-null assertion ile narrow.
      const d = debtors[i]!;
      const c = creditors[j]!;
      const amt = Math.min(d.remaining, c.remaining);
      if (amt > 0.01) {
        out.push({
          from: d.id, from_name: d.name,
          to: c.id, to_name: c.name,
          amount_try: round2(amt),
        });
      }
      d.remaining -= amt;
      c.remaining -= amt;
      if (d.remaining < 0.01) i++;
      if (c.remaining < 0.01) j++;
    }
    return out;
  })();

  // Tahsil edilmeyenler — "kalan = bizim pay − kapora bizim payı"
  const unpaid_bookings = ourBookings
    .filter((b) => b.payment_status !== 'paid')
    .map((b) => {
      const total = Number(b.total_price_try || 0);
      const ourShare = Number(b.our_share_try || 0);
      const exch = Number(b.exchange_rate || 1);
      const depositOrig = Number(b.deposit_amount || 0);
      const depositTry = depositOrig * exch;
      // Kapora bizim payımıza ne kadar düştü
      const ratio = total > 0 ? ourShare / total : 1;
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
        total_try: round2(total),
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

  const body = {
    period: { start, end, boat: cfg.boatName },
    summary: {
      gross_revenue_try: round2(gross_revenue_try),
      expense_try: round2(expense_try),
      net_profit_try: round2(net_profit_try),
      agency_volume_try: round2(agency_volume_try),
      paid_booking_count: paidBookings.length,
      unpaid_booking_count: unpaid_bookings.length,
      total_booking_count: bookings.length,
      expense_count: expenses.length,
      ...(hasF ? { forfeit_try: round2(forfeit_try), forfeit_count: forfeitIn.length } : {}),
    },
    profit_share,
    partners,
    suggested_transfers,
    unpaid_bookings,
    transactions: transactions.map((t) => ({
      id: t.id,
      payer_id: t.payer_id,
      payer_name: t.payer_name,
      payee_id: t.payee_id,
      payee_name: t.payee_name,
      amount_try: Number(t.amount_try),
      occurred_at: asIso(t.occurred_at),
      note: t.note,
    })),
    ...(hasF ? {
      forfeits: forfeitShares.map((f) => ({
        booking_id: f.row.booking_id, date: asIso(f.row.date), holder_id: f.row.holder_id,
        amount_try: round2(f.share), ratio: f.ratio,
      })),
    } : {}),
  };
  if (!cfg.meta) return body;

  // Tablo yolu: yapılandırma ve kapsam dışı kalemler (yanıtın SONUNA tek ek anahtar).
  const upB = ourBookings.filter((b) => segOf(asIso(b.date)) === null);
  const upAll = bookings.filter((b) => segOf(asIso(b.date)) === null);
  const upE = expenses.filter((e) => segOf(asIso(e.date)) === null);
  const uncovered = upAll.length === 0 && upE.length === 0 ? null : {
    booking_count: upAll.length,
    expense_count: upE.length,
    gross_try: round2(upB.filter((b) => b.payment_status === 'paid').reduce((s, b) => s + Number(b.our_share_try || 0), 0)),
    expense_try: round2(upE.reduce((s, e) => s + Number(e.amount_try || 0), 0)),
  };
  return {
    ...body,
    partnership: {
      boat_id: cfg.boatId,
      segments: segments.map((s) => ({
        from: s.from, to: s.to, partners: s.partners.map((p) => ({ id: p.id, pct: p.pct })), absorb_to: s.absorbTo,
      })),
      uncovered,
    },
  };
}

export async function handleSettlementSnapshot(c: Context) {
  try {
    const access = await requireSettlementAccess(c);
    if ('error' in access) return c.json({ error: access.error }, access.status as 401 | 403);

    const body = await c.req.json().catch(() => ({}));
    let start = String(body.start || '');
    let end = String(body.end || '');
    const YMD = /^\d{4}-\d{2}-\d{2}$/;
    // Savunma: boş/geçersiz tarih gelirse 400 ile patlatma — içinde bulunulan aya düş.
    // (Frontend "Özel" preset'te boş kutu gönderebiliyordu → sayfa "Edge Function non-2xx" veriyordu.)
    if (!YMD.test(start) || !YMD.test(end)) {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const first = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-01`;
      const lastDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
      const last = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(lastDay)}`;
      start = first;
      end = last;
    }

    // 1. Periyot bookings (CONSTANTINE, tur tarihi aralıkta, iptal hariç)
    const bookings = await sql<any[]>`
      SELECT id, date, guest_name, contact, adult, child, infant,
             total_price, total_price_try, our_share, our_share_try,
             currency, exchange_rate,
             payment_status, payment_method, payment_date, payment_collector_id,
             deposit_amount, deposit_method, deposit_date, deposit_collector_id,
             remaining_due_date, remaining_method, remaining_collector,
             status, notes
      FROM bookings
      WHERE boat_id = ${CONSTANTINE_BOAT_ID}
        AND date BETWEEN ${start} AND ${end}
        AND status != 'cancelled'
      ORDER BY date ASC
    `;

    // 2. Periyot expenses (CONSTANTINE, onaylı)
    const expenses = await sql<any[]>`
      SELECT id, date, category, amount, amount_try, currency, description,
             status, created_by, approved_by, recurring_template_id
      FROM expenses
      WHERE boat_id = ${CONSTANTINE_BOAT_ID}
        AND date BETWEEN ${start} AND ${end}
        AND status = 'approved'
      ORDER BY date ASC
    `;

    // 3. Periyot içi partner transferleri (ortak ↔ ortak)
    const transactions = await sql<any[]>`
      SELECT pt.id, pt.payer_id, pt.payee_id, pt.amount_try,
             pt.occurred_at, pt.note, pt.created_by, pt.created_at,
             payer.full_name AS payer_name,
             payee.full_name AS payee_name
      FROM partner_transactions pt
      LEFT JOIN profiles payer ON payer.id = pt.payer_id
      LEFT JOIN profiles payee ON payee.id = pt.payee_id
      WHERE pt.occurred_at BETWEEN ${start} AND ${end}
      ORDER BY pt.occurred_at ASC
    `;

    // F4: FIN_CANCEL kapalıyken sorgu yok ve girdide forfeits anahtarı yok (gövde birebir bugünkü).
    const forfeits = FIN_CANCEL_ON ? await loadForfeits(CONSTANTINE_BOAT_ID, start, end) : undefined;
    return c.json(computeSettlement({ start, end, bookings, expenses, transactions, ...(forfeits ? { forfeits } : {}) }));
  } catch (e: any) {
    console.error('settlement-snapshot error:', e);
    return c.json({ error: e?.message || 'snapshot error' }, 500);
  }
}

export async function handleSettlementTransfer(c: Context) {
  try {
    const access = await requireSettlementAccess(c);
    if ('error' in access) return c.json({ error: access.error }, access.status as 401 | 403);

    const body = await c.req.json();
    const payer_id = String(body.payer_id || '');
    const payee_id = String(body.payee_id || '');
    const amount_try = Number(body.amount_try || 0);
    const occurred_at = String(body.occurred_at || new Date().toISOString().slice(0, 10));
    const note = body.note ? String(body.note) : null;

    if (!payer_id || !/^[0-9a-f-]{36}$/i.test(payer_id)) {
      return c.json({ error: 'payer_id geçersiz' }, 400);
    }
    if (!payee_id || !/^[0-9a-f-]{36}$/i.test(payee_id)) {
      return c.json({ error: 'payee_id geçersiz' }, 400);
    }
    if (payer_id === payee_id) {
      return c.json({ error: 'payer_id ve payee_id aynı olamaz' }, 400);
    }
    if (!(amount_try > 0)) {
      return c.json({ error: 'amount_try > 0 olmalı' }, 400);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(occurred_at)) {
      return c.json({ error: 'occurred_at YYYY-MM-DD bekleniyor' }, 400);
    }

    // SPEC-OWNER §4.4 Sınıf A: OWNER_LAYER=on iken istek bağlamında (claim + 'fn:settlement-transfer'); kapalıyken global sql.
    const [tx] = await asUser({ userId: access.userId, role: requireAuth(c)?.role }, 'fn:settlement-transfer', (db) => db<any[]>`
      INSERT INTO partner_transactions
        (payer_id, payee_id, amount_try, occurred_at, note, created_by)
      VALUES
        (${payer_id}, ${payee_id}, ${amount_try}, ${occurred_at}, ${note}, ${access.userId})
      RETURNING id, payer_id, payee_id, amount_try, occurred_at, note, created_by, created_at
    `) as any[];

    return c.json({
      ok: true,
      transaction: {
        ...tx,
        amount_try: Number(tx.amount_try),
        occurred_at: asIso(tx.occurred_at),
      },
    });
  } catch (e: any) {
    console.error('settlement-transfer error:', e);
    return c.json({ error: e?.message || 'transfer error' }, 500);
  }
}

export async function handleSettlementTransferDelete(c: Context) {
  try {
    const access = await requireSettlementAccess(c);
    if ('error' in access) return c.json({ error: access.error }, access.status as 401 | 403);

    const id = c.req.param('id') || '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      return c.json({ error: 'id geçersiz' }, 400);
    }
    // İstek bağlamıyla sil: arşiv tetikleyicisi (0016) silen kişiyi auth.uid()'den yazar.
    const result = await withRequestContext({ userId: access.userId, role: requireAuth(c)?.role }, (tx) =>
      tx`DELETE FROM partner_transactions WHERE id = ${id} RETURNING id`);
    if (!result.length) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true, deleted_id: id });
  } catch (e: any) {
    console.error('settlement-transfer-delete error:', e);
    return c.json({ error: e?.message || 'delete error' }, 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// F6 (FIN_PARTNERSHIP=on; PARCA-F6 §4.3): tekne parametreli hesaplaşma. Yukarıdaki eski işleyiciler DOKUNULMAZ
// (bayrak kapalıyken server.ts onları bağlar). Tekne ?boat= sorgu parametresinde (kapı gövde okumadan karar verir).
// ─────────────────────────────────────────────────────────────────────────────

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `?boat=` yoksa CONSTANTINE; varsa uuid (küçük harf). Geçersiz → null (400). */
export function parseBoatParam(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return CONSTANTINE_BOAT_ID;
  return UUID_RE.test(raw) ? raw.toLowerCase() : null;
}

/** İstanbul takviminde içinde bulunulan ay (YYYY-MM-01 .. son gün). Eski işleyicinin UTC varsayılanından farklı (S-13). */
export function istanbulMonth(now: Date = new Date()): { start: string; end: string } {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [y, m] = today.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

/**
 * Tekneli erişim: requireAuth → 401; settlement_view_access yoksa 403 (bugünkü mesaj); SA değil ve teknede ataması
 * yoksa 403 settlement_boat. Kapı (fn-authz) canlıda gölgede olduğu için işleyici de uygular (PARCA-F6 §10 S-4).
 */
export async function requireSettlementBoatAccess(c: Context, boatId: string):
  Promise<{ userId: string } | { error: string; status: 401 | 403; code?: string }> {
  const auth = requireAuth(c);
  if (!auth?.userId) return { error: 'Auth required', status: 401 };
  const rows = await sql`
    SELECT p.settlement_view_access AS sva, (p.role = 'super_admin') AS sa,
           EXISTS (SELECT 1 FROM boat_assignments a WHERE a.user_id = p.id AND a.boat_id = ${boatId}::uuid) AS asg
    FROM profiles p WHERE p.id = ${auth.userId}
  `;
  const r = rows[0] as { sva?: boolean; sa?: boolean; asg?: boolean } | undefined;
  if (!r?.sva) return { error: 'Hesaplaşma sayfasına erişim yetkin yok', status: 403 };
  if (!(r.sa || r.asg)) return { error: 'Bu teknenin hesaplaşmasına erişim yetkin yok', status: 403, code: 'settlement_boat' };
  return { userId: auth.userId };
}

/** handleSettlementSnapshot sorgularının tekneli kopyası. Transferler: boat_id = tekne; null = CONSTANTINE (eski satırlar). */
export async function loadSettlementInput(boatId: string, start: string, end: string): Promise<SettlementInput> {
  const bookings = await sql<any[]>`
    SELECT id, date, guest_name, contact, adult, child, infant,
           total_price, total_price_try, our_share, our_share_try,
           currency, exchange_rate,
           payment_status, payment_method, payment_date, payment_collector_id,
           deposit_amount, deposit_method, deposit_date, deposit_collector_id,
           remaining_due_date, remaining_method, remaining_collector,
           status, notes
    FROM bookings
    WHERE boat_id = ${boatId}
      AND date BETWEEN ${start} AND ${end}
      AND status != 'cancelled'
    ORDER BY date ASC
  `;
  const expenses = await sql<any[]>`
    SELECT id, date, category, amount, amount_try, currency, description,
           status, created_by, approved_by, recurring_template_id
    FROM expenses
    WHERE boat_id = ${boatId}
      AND date BETWEEN ${start} AND ${end}
      AND status = 'approved'
    ORDER BY date ASC
  `;
  const transactions = await sql<any[]>`
    SELECT pt.id, pt.payer_id, pt.payee_id, pt.amount_try,
           pt.occurred_at, pt.note, pt.created_by, pt.created_at,
           payer.full_name AS payer_name,
           payee.full_name AS payee_name
    FROM partner_transactions pt
    LEFT JOIN profiles payer ON payer.id = pt.payer_id
    LEFT JOIN profiles payee ON payee.id = pt.payee_id
    WHERE pt.occurred_at BETWEEN ${start} AND ${end}
      AND (pt.boat_id = ${boatId}::uuid OR (pt.boat_id IS NULL AND ${boatId}::uuid = ${CONSTANTINE_BOAT_ID}::uuid))
    ORDER BY pt.occurred_at ASC
  `;
  const forfeits = FIN_CANCEL_ON ? await loadForfeits(boatId, start, end) : undefined;
  return { start, end, bookings, expenses, transactions, ...(forfeits ? { forfeits } : {}) };
}

/**
 * PARCA-F4 §5.4 — iadesiz kapora satırları: yalnız iptal edilmiş rezervasyon, tekne, tur tarihi aralıkta ve milat sonrası,
 * ters kaydı olmayan forfeit. TL karşılığı hareketin amount_try_minor'undan (çevirme SQL'de yapılmış; TS yalnız payı çarpar).
 */
export const FORFEITS_SQL = `
  SELECT m.booking_id::text AS booking_id, bk.date::text AS date, m.holder_profile_id::text AS holder_id,
         (m.amount_try_minor::numeric / 100) AS amount_try, bk.total_price_try, bk.our_share_try
    FROM fin.movement m JOIN public.bookings bk ON bk.id = m.booking_id
   WHERE m.kind = 'forfeit' AND NOT EXISTS (SELECT 1 FROM fin.movement r WHERE r.reverses_id = m.id)
     AND bk.status = 'cancelled' AND bk.boat_id = $1::uuid AND bk.date BETWEEN $2::date AND $3::date
     AND bk.date >= fin._cx_milat()
   ORDER BY bk.date, m.created_at, m.id`;

/** 0034 kurulu mu (süreç başına; yalnız `true` önbelleğe yazılır). */
let cancelInstalled = false;
let cancelMissingLogged = false;
export async function loadForfeits(boatId: string, start: string, end: string): Promise<ForfeitRow[] | undefined> {
  if (!cancelInstalled) {
    const [r] = await sql`SELECT to_regclass('fin.cancel_request') IS NOT NULL AS ok`;
    if (r?.ok !== true) {
      if (!cancelMissingLogged) {
        cancelMissingLogged = true;
        console.error('[fin] FIN_CANCEL=on ama 0034 uygulanmamış → iadesiz kapora okunmaz');
      }
      return undefined;
    }
    cancelInstalled = true;
  }
  const rows = await sql.unsafe(FORFEITS_SQL, [boatId, start, end]);
  return (rows as any[]).map((r) => ({
    booking_id: String(r.booking_id), date: String(r.date).slice(0, 10), holder_id: r.holder_id ?? null,
    amount_try: Number(r.amount_try), total_price_try: Number(r.total_price_try || 0), our_share_try: Number(r.our_share_try || 0),
  }));
}
/** Yalnız testler için. */
export function _resetCancelReady(): void { cancelInstalled = false; cancelMissingLogged = false; }

/** 0037 kurulu mu (süreç başına; yalnız `true` önbelleğe yazılır). */
let partnershipInstalled = false;
let partnershipMissingLogged = false;
export async function partnershipTablesReady(): Promise<boolean> {
  if (partnershipInstalled) return true;
  const [r] = await sql`SELECT to_regclass('fin.partnership') IS NOT NULL AS ok`;
  if (r?.ok === true) { partnershipInstalled = true; return true; }
  if (!partnershipMissingLogged) {
    partnershipMissingLogged = true;
    console.error('[fin] FIN_PARTNERSHIP=on ama 0037 uygulanmamış → sabit kod yolu');
  }
  return false;
}
/** Yalnız testler için. */
export function _resetPartnershipReady(): void { partnershipInstalled = false; partnershipMissingLogged = false; }

/** POST /functions/v1/settlement-snapshot?boat=<uuid> (FIN_PARTNERSHIP=on). */
export async function handlePartnershipSnapshot(c: Context) {
  try {
    if (!(await partnershipTablesReady())) return handleSettlementSnapshot(c);
    const boatId = parseBoatParam(new URL(c.req.url).searchParams.get('boat'));
    if (!boatId) return c.json({ error: 'boat geçersiz', code: 'bad_request', field: 'boat' }, 400);
    const access = await requireSettlementBoatAccess(c, boatId);
    if ('error' in access) return c.json({ error: access.error, ...(access.code ? { code: access.code } : {}) }, access.status);

    const body = await c.req.json().catch(() => ({}));
    let start = String(body?.start || '');
    let end = String(body?.end || '');
    if (!YMD_RE.test(start) || !YMD_RE.test(end)) ({ start, end } = istanbulMonth());

    const cfg = await loadSettlementConfig(sql, boatId, start, end);
    if (!cfg) return c.json({ error: 'Bu tekne için ortaklık tanımlı değil', code: 'no_partnership' }, 404);
    const input = await loadSettlementInput(boatId, start, end);
    return c.json(computeSettlement(input, { ...cfg, meta: true }));
  } catch (e: any) {
    console.error('settlement-snapshot error:', e);
    return c.json({ error: e?.message || 'snapshot error' }, 500);
  }
}

/** POST /functions/v1/settlement-transfer?boat=<uuid> (FIN_PARTNERSHIP=on): satıra boat_id yazılır (CONSTANTINE dahil). */
export async function handlePartnershipTransfer(c: Context) {
  try {
    if (!(await partnershipTablesReady())) return handleSettlementTransfer(c);
    const boatId = parseBoatParam(new URL(c.req.url).searchParams.get('boat'));
    if (!boatId) return c.json({ error: 'boat geçersiz', code: 'bad_request', field: 'boat' }, 400);
    const access = await requireSettlementBoatAccess(c, boatId);
    if ('error' in access) return c.json({ error: access.error, ...(access.code ? { code: access.code } : {}) }, access.status);

    const body = await c.req.json();
    const payer_id = String(body.payer_id || '');
    const payee_id = String(body.payee_id || '');
    const amount_try = Number(body.amount_try || 0);
    const occurred_at = String(body.occurred_at || new Date().toISOString().slice(0, 10));
    const note = body.note ? String(body.note) : null;

    if (!payer_id || !/^[0-9a-f-]{36}$/i.test(payer_id)) {
      return c.json({ error: 'payer_id geçersiz' }, 400);
    }
    if (!payee_id || !/^[0-9a-f-]{36}$/i.test(payee_id)) {
      return c.json({ error: 'payee_id geçersiz' }, 400);
    }
    if (payer_id === payee_id) {
      return c.json({ error: 'payer_id ve payee_id aynı olamaz' }, 400);
    }
    if (!(amount_try > 0)) {
      return c.json({ error: 'amount_try > 0 olmalı' }, 400);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(occurred_at)) {
      return c.json({ error: 'occurred_at YYYY-MM-DD bekleniyor' }, 400);
    }

    const [tx] = await asUser({ userId: access.userId, role: requireAuth(c)?.role }, 'fn:settlement-transfer', (db) => db<any[]>`
      INSERT INTO partner_transactions
        (payer_id, payee_id, amount_try, occurred_at, note, created_by, boat_id)
      VALUES
        (${payer_id}, ${payee_id}, ${amount_try}, ${occurred_at}, ${note}, ${access.userId}, ${boatId}::uuid)
      RETURNING id, payer_id, payee_id, amount_try, occurred_at, note, created_by, created_at, boat_id
    `) as any[];

    return c.json({
      ok: true,
      transaction: {
        ...tx,
        amount_try: Number(tx.amount_try),
        occurred_at: asIso(tx.occurred_at),
      },
    });
  } catch (e: any) {
    console.error('settlement-transfer error:', e);
    return c.json({ error: e?.message || 'transfer error' }, 500);
  }
}
