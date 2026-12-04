/**
 * SPEC-OWNER Sürüm 2 §6.3 (R4) — geri almadan SONRA takvim işleri. Kaynak yalnız audit.undo_batch.side_effects
 * (geri alma ÖNCESİ etkinlik id'leri); istemciden etkinlik id'si alınmaz. İdempotent: önceki denemelerde başarılı
 * olan işler tekrar edilmez. Sonuç audit.undo_calendar'a yazılır (çağıran).
 */
import { sql } from '../db.js';
import { getAccessTokenForBoat, deleteCalendarEvent, createCalendarEvent, updateCalendarEvent } from '../google.js';
import { buildBookingCalendarEvent } from '../google-calendar.js';

export interface CalendarResult { booking_id: string; action: 'delete' | 'upsert'; ok: boolean; error_code?: string; skipped?: string; event_removed?: boolean }

export interface CalendarOps {
  deleteEvent(boatId: string, calendarId: string | null, eventId: string): Promise<void>;
  upsertBooking(bookingId: string): Promise<{ skipped?: string; event_removed?: boolean }>;
}

/**
 * Sürüm 3 (F2) + Sürüm 4 (CAL-F2-1): geri almadan sonra rezervasyonun takvim durumu. Saf.
 *   - iptal edilmiş ya da reddedilmiş (normal akışta etkinliği silinen durumlar; shouldDeleteCancelledOnPush ile aynı
 *     anlam): etkinliği varsa silinir ve damgalar boşaltılır, yoksa atlanır.
 *   - onay bekleyen: normal düzenleme akışı (Bookings / BookingModal → pushBookingToCalendar('upsert'), sunucu onay
 *     durumuna bakmaz) etkinliği tutar ve günceller; geri alma da aynısını yapar (etkinlik varsa güncelle, yoksa
 *     yenisini AÇMA: yeni rezervasyonda FE yalnız onaylıyı push eder).
 *   - onaylı: aç ya da güncelle.
 */
export function calendarUndoDecision(bk: { status?: string | null; approval_status?: string | null; google_event_id?: string | null; boat_connected?: boolean | null }):
  { kind: 'remove' } | { kind: 'skip'; reason: string } | { kind: 'push' } {
  if (bk.status === 'cancelled' || bk.approval_status === 'rejected') {
    if (!bk.google_event_id) return { kind: 'skip', reason: 'booking_cancelled' };
    if (!bk.boat_connected) return { kind: 'skip', reason: 'boat_not_connected' };
    return { kind: 'remove' };
  }
  if (bk.approval_status !== 'approved' && !bk.google_event_id) return { kind: 'skip', reason: 'booking_not_approved' };
  if (!bk.boat_connected) return { kind: 'skip', reason: 'boat_not_connected' };
  return { kind: 'push' };
}

function errCode(e: unknown): string {
  const m = String((e as { message?: unknown } | null)?.message ?? '');
  if (/Google bağlantısı yok/.test(m)) return 'boat_credentials_missing';
  if (/refresh failed|invalid_grant/.test(m)) return 'boat_oauth_expired';
  const s = m.match(/failed: (\d{3})/);
  return s ? `google_${s[1]}` : 'calendar_error';
}

/** handleCalendarPush'un upsert dalıyla aynı: rezervasyonu okur, etkinliği açar ya da günceller, damgaları yazar. */
export const defaultCalendarOps: CalendarOps = {
  async deleteEvent(boatId, calendarId, eventId) {
    const accessToken = await getAccessTokenForBoat(boatId);
    await deleteCalendarEvent({ accessToken, calendarId: calendarId || 'primary', eventId });
  },
  async upsertBooking(bookingId) {
    const rows = await sql`
      SELECT b.id, b.boat_id, b.date, b.start_time, b.duration_hours, b.guest_name, b.contact,
             b.adult, b.child, b.infant, b.notes, b.google_event_id, b.google_calendar_id,
             b.status::text AS status, b.approval_status,
             bo.google_calendar_id AS boat_cal_id, bo.google_calendar_connected AS boat_connected,
             ch.name AS channel_name
      FROM bookings b
      JOIN boats bo ON bo.id = b.boat_id
      LEFT JOIN channels ch ON ch.id = b.channel_id
      WHERE b.id = ${bookingId}`;
    const bk = rows[0];
    if (!bk) return { skipped: 'booking_not_found' };
    const d = calendarUndoDecision(bk);
    if (d.kind === 'skip') return { skipped: d.reason };
    if (d.kind === 'remove') {
      const accessToken = await getAccessTokenForBoat(bk.boat_id);
      await deleteCalendarEvent({ accessToken, calendarId: bk.google_calendar_id || bk.boat_cal_id || 'primary', eventId: bk.google_event_id });
      await sql`UPDATE bookings SET google_event_id = NULL, google_calendar_id = NULL, google_synced_at = NULL WHERE id = ${bookingId}`;
      return { event_removed: true };
    }
    const event = buildBookingCalendarEvent(bk);
    if (!event) return { skipped: 'invalid_date' };
    const calId = bk.boat_cal_id || 'primary';
    const accessToken = await getAccessTokenForBoat(bk.boat_id);
    if (!bk.google_event_id) {
      const { id } = await createCalendarEvent({ accessToken, calendarId: calId, event });
      await sql`UPDATE bookings SET google_event_id = ${id}, google_calendar_id = ${calId}, google_synced_at = now(), google_sync_source = 'pushed' WHERE id = ${bookingId}`;
      return {};
    }
    await updateCalendarEvent({ accessToken, calendarId: calId, eventId: bk.google_event_id, event });
    await sql`UPDATE bookings SET google_synced_at = now() WHERE id = ${bookingId}`;
    return {};
  },
};

let ops: CalendarOps = defaultCalendarOps;
/** Test için: null → varsayılan. */
export function _setCalendarOps(o: CalendarOps | null): void { ops = o ?? defaultCalendarOps; }

/**
 * PARCA-F4 §5.2 (S-18): iptal / Geri al işlemi COMMIT edildikten SONRA rezervasyonun takvim durumu (owner undo ile aynı
 * karar: iptal edilmiş → etkinlik silinir + damgalar boşalır; onaylı → açılır / güncellenir; tekne bağlı değil → atlanır).
 * Hata yutulur: dönüş ok:false + error_code (kişisel veri yok). Testte _setCalendarOps ile sahte.
 */
export async function syncBookingCalendar(bookingId: string): Promise<CalendarResult> {
  try {
    const r = await ops.upsertBooking(bookingId);
    return { booking_id: bookingId, action: 'upsert', ok: true, ...(r.skipped ? { skipped: r.skipped } : {}), ...(r.event_removed ? { event_removed: true } : {}) };
  } catch (e) {
    return { booking_id: bookingId, action: 'upsert', ok: false, error_code: errCode(e) };
  }
}

interface BatchSide {
  side_effects?: { calendar?: { delete?: Array<Record<string, unknown>>; upsert?: unknown[] } };
  calendar?: Array<{ results?: CalendarResult[] }>;
}

export async function runUndoCalendar(batch: BatchSide): Promise<CalendarResult[]> {
  const done = new Set<string>();
  for (const attempt of batch.calendar ?? []) {
    for (const r of attempt.results ?? []) if (r && r.ok) done.add(`${r.action}|${r.booking_id}`);
  }
  const out: CalendarResult[] = [];
  const cal = batch.side_effects?.calendar ?? {};
  for (const d of cal.delete ?? []) {
    const bookingId = String(d.booking_id ?? '');
    if (done.has(`delete|${bookingId}`)) { out.push({ booking_id: bookingId, action: 'delete', ok: true, skipped: 'already_done' }); continue; }
    try {
      await ops.deleteEvent(String(d.boat_id ?? ''), d.google_calendar_id ? String(d.google_calendar_id) : null, String(d.google_event_id ?? ''));
      out.push({ booking_id: bookingId, action: 'delete', ok: true });
    } catch (e) {
      out.push({ booking_id: bookingId, action: 'delete', ok: false, error_code: errCode(e) });
    }
  }
  for (const u of cal.upsert ?? []) {
    const bookingId = String(u);
    if (done.has(`upsert|${bookingId}`)) { out.push({ booking_id: bookingId, action: 'upsert', ok: true, skipped: 'already_done' }); continue; }
    try {
      const r = await ops.upsertBooking(bookingId);
      out.push({ booking_id: bookingId, action: 'upsert', ok: true, ...(r.skipped ? { skipped: r.skipped } : {}), ...(r.event_removed ? { event_removed: true } : {}) });
    } catch (e) {
      out.push({ booking_id: bookingId, action: 'upsert', ok: false, error_code: errCode(e) });
    }
  }
  return out;
}
