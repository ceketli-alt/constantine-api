/**
 * PARCA-F4 §5.2 (S-18), §7.2 — owner/calendar.ts syncBookingCalendar: iptal / Geri al sonrası takvim işi (sahte ops; dış istek yok).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { syncBookingCalendar, _setCalendarOps } from '../owner/calendar.js';

const B = '11111111-1111-4111-8111-111111111111';
afterEach(() => _setCalendarOps(null));
const ops = (upsert: (id: string) => Promise<{ skipped?: string; event_removed?: boolean }>) =>
  _setCalendarOps({ deleteEvent: async () => {}, upsertBooking: upsert });

describe('syncBookingCalendar', () => {
  it('iptal edilmiş → etkinlik silindi', async () => {
    const seen: string[] = [];
    ops(async (id) => { seen.push(id); return { event_removed: true }; });
    expect(await syncBookingCalendar(B)).toEqual({ booking_id: B, action: 'upsert', ok: true, event_removed: true });
    expect(seen).toEqual([B]);
  });
  it('atlama nedeni korunur', async () => {
    ops(async () => ({ skipped: 'boat_not_connected' }));
    expect(await syncBookingCalendar(B)).toEqual({ booking_id: B, action: 'upsert', ok: true, skipped: 'boat_not_connected' });
  });
  it('hata yutulur: ok:false + kod (kişisel veri yok)', async () => {
    ops(async () => { throw new Error('Calendar delete failed: 410 gone'); });
    expect(await syncBookingCalendar(B)).toEqual({ booking_id: B, action: 'upsert', ok: false, error_code: 'google_410' });
    ops(async () => { throw new Error('Google bağlantısı yok'); });
    expect((await syncBookingCalendar(B)).error_code).toBe('boat_credentials_missing');
    ops(async () => { throw new Error('beklenmedik'); });
    expect((await syncBookingCalendar(B)).error_code).toBe('calendar_error');
  });
});
