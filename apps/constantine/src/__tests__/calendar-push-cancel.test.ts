import { describe, it, expect, vi } from 'vitest';

// google-calendar.ts db.js'i içe aktarır (DATABASE_URL ister); saf fonksiyon testi için sahte.
vi.mock('../db.js', () => ({ sql: () => Promise.reject(new Error('db yok')) }));

import { shouldDeleteCancelledOnPush } from '../google-calendar.js';

// v3 bulgusu: SA dışı "İptal et" sonrası push upsert, iptal edilmiş rezervasyonun Google etkinliğini
// silmiyor, yoksa yenisini açıyordu. Düzeltme CALENDAR_PUSH_CANCEL_DELETES=1 ile kapılı (api-vayo aynı kodu çalıştırır).
describe('shouldDeleteCancelledOnPush', () => {
  const on = { CALENDAR_PUSH_CANCEL_DELETES: '1' };

  it('env tanımsız (api-vayo / bugünkü Constantine) → her zaman false = bugünkü davranış', () => {
    expect(shouldDeleteCancelledOnPush('update', 'cancelled', 'approved', {})).toBe(false);
    expect(shouldDeleteCancelledOnPush('create', 'confirmed', 'rejected', {})).toBe(false);
    expect(shouldDeleteCancelledOnPush('update', 'cancelled', 'approved', { CALENDAR_PUSH_CANCEL_DELETES: 'true' })).toBe(false);
  });

  it('env=1: iptal ya da red edilmiş satırda create/update/upsert → sil', () => {
    expect(shouldDeleteCancelledOnPush('update', 'cancelled', 'approved', on)).toBe(true);
    expect(shouldDeleteCancelledOnPush('create', 'cancelled', 'approved', on)).toBe(true);
    expect(shouldDeleteCancelledOnPush('upsert', 'confirmed', 'rejected', on)).toBe(true);
  });

  it('env=1: aktif satır ve açık delete isteği değişmez', () => {
    expect(shouldDeleteCancelledOnPush('update', 'confirmed', 'approved', on)).toBe(false);
    expect(shouldDeleteCancelledOnPush('update', 'completed', 'approved', on)).toBe(false);
    expect(shouldDeleteCancelledOnPush('update', 'draft', 'pending', on)).toBe(false);
    expect(shouldDeleteCancelledOnPush('delete', 'cancelled', 'approved', on)).toBe(false);
  });
});
