/**
 * SPEC-FIN §2.2, PARCA-1 §3.1 — fin/flags.ts. Saf (DB yok).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseFinFlags, finAny, resolveFinSlices, FIN_SLICES, type FinSliceDef } from '../fin/flags.js';

afterEach(() => { vi.restoreAllMocks(); });

const quiet = () => ({ warn: vi.fn(), error: vi.fn() });

describe('FIN_LEDGER ayrıştırma', () => {
  it('tanımsız / off → kapalı; on → açık', () => {
    expect(parseFinFlags({}, null)).toEqual({ ledger: false, any: false });
    expect(parseFinFlags({ FIN_LEDGER: 'off' }, null)).toEqual({ ledger: false, any: false });
    expect(parseFinFlags({ FIN_LEDGER: 'on' }, null)).toEqual({ ledger: true, any: true });
  });

  it.each(['', 'ON', '1', 'true', ' on', 'Off', 'yes'])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_LEDGER: v }, null)).toThrow('[fin] FIN_LEDGER yalnız on|off olabilir');
    expect(() => finAny({ FIN_LEDGER: v })).toThrow('[fin] FIN_LEDGER yalnız on|off olabilir');
  });

  it('varsayılan argüman process.env', () => {
    const saved = process.env.FIN_LEDGER;
    try {
      delete process.env.FIN_LEDGER;
      expect(parseFinFlags(undefined, null).ledger).toBe(false);
      process.env.FIN_LEDGER = 'on';
      expect(parseFinFlags(undefined, null).ledger).toBe(true);
      expect(finAny()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.FIN_LEDGER; else process.env.FIN_LEDGER = saved;
    }
  });

  it('diğer süreç (anahtar yok) ve ilgisiz anahtarlar: kapalı, log yok', () => {
    const log = quiet();
    expect(parseFinFlags({ OWNER_LAYER: 'on', RLS_MODE: 'shadow', PATH: '/bin' }, log)).toEqual({ ledger: false, any: false });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('bilinmeyen FIN_* anahtarı', () => {
  it('uyarı yazılır, yok sayılır (değeri ne olursa olsun throw etmez)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_CANCEL: 'on', FIN_X: 'bozuk' }, log)).toEqual({ ledger: true, any: true });
    expect(log.warn.mock.calls.map((c) => c[0])).toEqual(['[fin] bilinmeyen anahtar FIN_CANCEL', '[fin] bilinmeyen anahtar FIN_X']);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('finAny log yazmaz', () => {
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(finAny({ FIN_LEDGER: 'on', FIN_ZZZ: 'on' })).toBe(true);
    expect(finAny({})).toBe(false);
    expect(w).not.toHaveBeenCalled();
    expect(e).not.toHaveBeenCalled();
  });

  it('parseFinFlags varsayılan log console', () => {
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    parseFinFlags({ FIN_QQ: 'on' });
    expect(w).toHaveBeenCalledWith('[fin] bilinmeyen anahtar FIN_QQ');
  });
});

describe('bağımlılık grafiği (§2.2: eksik bağımlılık → dilim kapalı + tek satır hata, süreç durmaz)', () => {
  // Gerçek grafiğin ileriki hali; mekanizma F1'de test edilir, dilimler eklendikçe FIN_SLICES'a girer.
  const G: FinSliceDef[] = [
    { env: 'FIN_LEDGER', slice: 'ledger', deps: [] },
    { env: 'FIN_FX', slice: 'fx', deps: ['FIN_LEDGER'] },
    { env: 'FIN_CANCEL', slice: 'cancel', deps: ['FIN_LEDGER'] },
    { env: 'FIN_KASA', slice: 'kasa', deps: ['FIN_LEDGER', 'FIN_FX'] },
  ];

  it('bütün bağımlılıklar açık → açık', () => {
    const log = quiet();
    expect(resolveFinSlices({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_CANCEL: 'on', FIN_KASA: 'on' }, G, log))
      .toEqual({ FIN_LEDGER: true, FIN_FX: true, FIN_CANCEL: true, FIN_KASA: true });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('bağımlılık kapalı → dilim kapalı, hata satırı; zincirleme (FX kapalı sayılınca KASA da)', () => {
    const log = quiet();
    expect(resolveFinSlices({ FIN_FX: 'on', FIN_CANCEL: 'on', FIN_KASA: 'on' }, G, log))
      .toEqual({ FIN_LEDGER: false, FIN_FX: false, FIN_CANCEL: false, FIN_KASA: false });
    expect(log.error.mock.calls.map((c) => c[0])).toEqual([
      '[fin] FIN_FX=on ama FIN_LEDGER kapalı → FIN_FX kapalı sayıldı',
      '[fin] FIN_CANCEL=on ama FIN_LEDGER kapalı → FIN_CANCEL kapalı sayıldı',
      '[fin] FIN_KASA=on ama FIN_LEDGER, FIN_FX kapalı → FIN_KASA kapalı sayıldı',
    ]);
  });

  it('kapalı dilim için bağımlılık hatası yazılmaz', () => {
    const log = quiet();
    expect(resolveFinSlices({ FIN_KASA: 'off' }, G, log).FIN_KASA).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('bozuk değer bağımlılık kontrolünden önce throw eder', () => {
    expect(() => resolveFinSlices({ FIN_LEDGER: 'on', FIN_KASA: 'On' }, G, null)).toThrow('[fin] FIN_KASA yalnız on|off olabilir');
  });

  it('gerçek grafik (F1): yalnız FIN_LEDGER, bağımlılığı yok; her bağımlılık grafikte önce tanımlı', () => {
    expect(FIN_SLICES.map((d) => d.env)).toEqual(['FIN_LEDGER']);
    for (const g of [FIN_SLICES, G]) {
      const seen = new Set<string>();
      for (const d of g) {
        for (const dep of d.deps) expect(seen.has(dep), `${d.env} → ${dep}`).toBe(true);
        seen.add(d.env);
      }
    }
  });
});
