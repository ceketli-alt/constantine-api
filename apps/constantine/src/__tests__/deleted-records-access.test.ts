/**
 * Silinen kayıt arşivi (migrations 0016/0017) REST erişimi.
 *
 * deleted_records silinmiş rezervasyon/gider/mutabakat satırlarının tamamını taşır ve
 * denetim izi olarak kullanılır. Yazma yalnız DB tetikleyicisinden olur; REST'ten sahte
 * satır eklenirse denetim izi kirlenir, yönetici yanlış kaydı "geri alabilir".
 */
import { describe, it, expect } from 'vitest';
import { checkTableAccess } from '../middleware.js';

const as = (role: string) => ({ userId: 'u1', role, email: 'x@y.z' }) as never;

describe('deleted_records REST erişimi', () => {
  it('yönetici okuyabilir', () => {
    expect(checkTableAccess('deleted_records', 'read', as('super_admin')).ok).toBe(true);
  });

  it('yönetici dışı roller okuyamaz', () => {
    for (const r of ['partner', 'accountant', 'captain', 'crew']) {
      expect(checkTableAccess('deleted_records', 'read', as(r)).ok, r).toBe(false);
    }
  });

  it('hiç kimse REST ile yazamaz (yönetici ve service_role dahil)', () => {
    for (const r of ['super_admin', 'partner', 'captain', 'service_role']) {
      expect(checkTableAccess('deleted_records', 'write', as(r)).ok, r).toBe(false);
    }
  });

  it('anonim erişemez', () => {
    expect(checkTableAccess('deleted_records', 'read').ok).toBe(false);
    expect(checkTableAccess('deleted_records', 'write').ok).toBe(false);
  });

  it('diğer tablolarda mevcut davranış değişmedi', () => {
    expect(checkTableAccess('bookings', 'write', as('captain')).ok).toBe(true);
    expect(checkTableAccess('expenses', 'read', as('partner')).ok).toBe(true);
  });
});
