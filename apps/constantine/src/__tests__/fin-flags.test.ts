/**
 * SPEC-FIN §2.2, PARCA-1 §3.1 — fin/flags.ts. Saf (DB yok).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseFinFlags, finAny, finConflictOn, finPartnership, finCancelOn, finFx, finKasaOn, finCutover, resolveFinSlices, FIN_SLICES, type FinSliceDef } from '../fin/flags.js';

afterEach(() => { vi.restoreAllMocks(); });

const quiet = () => ({ warn: vi.fn(), error: vi.fn() });

describe('FIN_LEDGER ayrıştırma', () => {
  it('tanımsız / off → kapalı; on → açık', () => {
    expect(parseFinFlags({}, null)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(parseFinFlags({ FIN_LEDGER: 'off' }, null)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(parseFinFlags({ FIN_LEDGER: 'on' }, null)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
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
    expect(parseFinFlags({ OWNER_LAYER: 'on', RLS_MODE: 'shadow', PATH: '/bin' }, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('bilinmeyen FIN_* anahtarı', () => {
  it('uyarı yazılır, yok sayılır (değeri ne olursa olsun throw etmez)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_WWW: 'on', FIN_X: 'bozuk' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(log.warn.mock.calls.map((c) => c[0])).toEqual(['[fin] bilinmeyen anahtar FIN_WWW', '[fin] bilinmeyen anahtar FIN_X']);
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

  it('gerçek grafik (F1 + F3 + F4 + F5 + F6 + F7 + F8): FIN_CANCEL ve FIN_FX → FIN_LEDGER, FIN_KASA → FIN_LEDGER + FIN_FX, FIN_CUTOVER_DATE → FIN_KASA + FIN_PARTNERSHIP + FIN_CANCEL; her bağımlılık grafikte önce tanımlı', () => {
    expect(FIN_SLICES.map((d) => d.env)).toEqual(['FIN_LEDGER', 'FIN_CONFLICT', 'FIN_CANCEL', 'FIN_FX', 'FIN_KASA', 'FIN_PARTNERSHIP', 'FIN_CUTOVER_DATE']);
    expect(Object.fromEntries(FIN_SLICES.map((d) => [d.env, d.deps]))).toEqual({
      FIN_LEDGER: [], FIN_CONFLICT: [], FIN_CANCEL: ['FIN_LEDGER'], FIN_FX: ['FIN_LEDGER'], FIN_KASA: ['FIN_LEDGER', 'FIN_FX'],
      FIN_PARTNERSHIP: [], FIN_CUTOVER_DATE: ['FIN_KASA', 'FIN_PARTNERSHIP', 'FIN_CANCEL'],
    });
    for (const g of [FIN_SLICES, G]) {
      const seen = new Set<string>();
      for (const d of g) {
        for (const dep of d.deps) expect(seen.has(dep), `${d.env} → ${dep}`).toBe(true);
        seen.add(d.env);
      }
    }
  });
});

describe('FIN_CONFLICT (F3, PARCA-F3 §5.1)', () => {
  it('on → conflict açık (F1 kapalıyken de: bağımlılık yok); any açık', () => {
    expect(parseFinFlags({ FIN_CONFLICT: 'on' }, null)).toEqual({ ledger: false, conflict: true, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_CONFLICT: 'on', FIN_LEDGER: 'on' }, null)).toEqual({ ledger: true, conflict: true, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_CONFLICT: 'off', FIN_LEDGER: 'on' }, null)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(finAny({ FIN_CONFLICT: 'on' })).toBe(true);
    expect(finConflictOn({ FIN_CONFLICT: 'on' })).toBe(true);
    expect(finConflictOn({})).toBe(false);
  });

  it.each(['', 'ON', '1', 'true'])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_CONFLICT: v }, null)).toThrow('[fin] FIN_CONFLICT yalnız on|off olabilir');
    expect(() => finConflictOn({ FIN_CONFLICT: v })).toThrow('[fin] FIN_CONFLICT yalnız on|off olabilir');
  });

  it('FIN_CONFLICT artık bilinmeyen anahtar uyarısı vermez; finConflictOn log yazmaz', () => {
    const log = quiet();
    parseFinFlags({ FIN_CONFLICT: 'on' }, log);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    finConflictOn({ FIN_CONFLICT: 'on', FIN_ZZZ: 'on' });
    expect(w).not.toHaveBeenCalled();
  });
});

describe('FIN_PARTNERSHIP ayrıştırma (F6, PARCA-F6 §4.1, T-1)', () => {
  it('tanımsız / off → kapalı (uyarı yok); on → açık, FIN_LEDGER\'a bağlı değil; any', () => {
    const log = quiet();
    expect(parseFinFlags({}, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(parseFinFlags({ FIN_PARTNERSHIP: 'off' }, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(parseFinFlags({ FIN_PARTNERSHIP: 'on' }, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: true, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_PARTNERSHIP: 'on' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: true, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_PARTNERSHIP: 'off' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each(['', 'ON', '1', 'true', 'On '])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_PARTNERSHIP: v }, null)).toThrow('[fin] FIN_PARTNERSHIP yalnız on|off olabilir');
    expect(() => finPartnership({ FIN_PARTNERSHIP: v })).toThrow('[fin] FIN_PARTNERSHIP yalnız on|off olabilir');
  });

  it('finPartnership log yazmaz; varsayılan process.env', () => {
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(finPartnership({ FIN_PARTNERSHIP: 'on', FIN_ZZZ: 'on' })).toBe(true);
    expect(finPartnership({ FIN_LEDGER: 'on' })).toBe(false);
    expect(finAny({ FIN_PARTNERSHIP: 'on' })).toBe(true);
    const saved = process.env.FIN_PARTNERSHIP;
    try {
      delete process.env.FIN_PARTNERSHIP;
      expect(finPartnership()).toBe(false);
      process.env.FIN_PARTNERSHIP = 'on';
      expect(finPartnership()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.FIN_PARTNERSHIP; else process.env.FIN_PARTNERSHIP = saved;
    }
    expect(w).not.toHaveBeenCalled();
    expect(e).not.toHaveBeenCalled();
  });
});

describe('FIN_CANCEL ayrıştırma (F4, PARCA-F4 §5.1)', () => {
  it('FIN_LEDGER kapalıyken → kapalı + tek satır hata (süreç durmaz)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_CANCEL: 'on' }, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(log.error.mock.calls.map((c) => c[0])).toEqual(['[fin] FIN_CANCEL=on ama FIN_LEDGER kapalı → FIN_CANCEL kapalı sayıldı']);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('FIN_LEDGER açık → açık; off / tanımsız → kapalı, log yok', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_CANCEL: 'on', FIN_LEDGER: 'on' }, log)).toEqual({ ledger: true, conflict: false, cancel: true, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_CANCEL: 'off', FIN_LEDGER: 'on' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_CANCEL: 'on', FIN_LEDGER: 'on', FIN_CONFLICT: 'on', FIN_PARTNERSHIP: 'on' }, log))
      .toEqual({ ledger: true, conflict: true, cancel: true, partnership: true, fx: false, kasa: false, cutover: null, any: true });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each(['', 'ON', '1', 'true'])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_LEDGER: 'on', FIN_CANCEL: v }, null)).toThrow('[fin] FIN_CANCEL yalnız on|off olabilir');
    expect(() => finCancelOn({ FIN_LEDGER: 'on', FIN_CANCEL: v })).toThrow('[fin] FIN_CANCEL yalnız on|off olabilir');
  });

  it('finCancelOn log yazmaz; bağımlılığı çözer; varsayılan process.env', () => {
    const w = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(finCancelOn({ FIN_CANCEL: 'on' })).toBe(false);
    expect(finCancelOn({ FIN_CANCEL: 'on', FIN_LEDGER: 'on' })).toBe(true);
    expect(finCancelOn({})).toBe(false);
    const saved = [process.env.FIN_CANCEL, process.env.FIN_LEDGER] as const;
    try {
      delete process.env.FIN_CANCEL;
      expect(finCancelOn()).toBe(false);
      process.env.FIN_CANCEL = 'on'; process.env.FIN_LEDGER = 'on';
      expect(finCancelOn()).toBe(true);
    } finally {
      if (saved[0] === undefined) delete process.env.FIN_CANCEL; else process.env.FIN_CANCEL = saved[0];
      if (saved[1] === undefined) delete process.env.FIN_LEDGER; else process.env.FIN_LEDGER = saved[1];
    }
    expect(w).not.toHaveBeenCalled();
    expect(e).not.toHaveBeenCalled();
  });
});

describe('FIN_FX ayrıştırma (F5, PARCA-F5 §5.1, §8.1)', () => {
  it('FIN_FX=on + FIN_LEDGER yok → fx kapalı ve tek console.error satırı', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_FX: 'on' }, log)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(log.error.mock.calls.map((c) => c[0])).toEqual(['[fin] FIN_FX=on ama FIN_LEDGER kapalı → FIN_FX kapalı sayıldı']);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('FIN_LEDGER ile açık; any; finFx log yazmaz', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: true, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'off' }, log)).toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_CONFLICT: 'on', FIN_PARTNERSHIP: 'on' }, log))
      .toEqual({ ledger: true, conflict: true, cancel: false, partnership: true, fx: true, kasa: false, cutover: null, any: true });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(finFx({ FIN_FX: 'on' })).toBe(false);
    expect(finFx({ FIN_FX: 'on', FIN_LEDGER: 'on' })).toBe(true);
    expect(finFx({})).toBe(false);
    expect(e).not.toHaveBeenCalled();
  });

  it.each(['', 'ON', '1', 'true', 'on '])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: v }, null)).toThrow('[fin] FIN_FX yalnız on|off olabilir');
    expect(() => finFx({ FIN_FX: v })).toThrow('[fin] FIN_FX yalnız on|off olabilir');
  });
});

describe('FIN_CANCEL × FIN_FX (F4 + F5 birleşik)', () => {
  const base = { FIN_LEDGER: 'on', FIN_CONFLICT: 'on', FIN_PARTNERSHIP: 'on' };
  it.each([
    ['off', 'off', false, false],
    ['on', 'off', true, false],
    ['off', 'on', false, true],
    ['on', 'on', true, true],
  ] as const)('FIN_CANCEL=%s FIN_FX=%s → cancel=%s fx=%s; diğerleri açık, log yok', (c, f, cancel, fx) => {
    const log = quiet();
    expect(parseFinFlags({ ...base, FIN_CANCEL: c, FIN_FX: f }, log))
      .toEqual({ ledger: true, conflict: true, cancel, partnership: true, fx, kasa: false, cutover: null, any: true });
    expect(finCancelOn({ ...base, FIN_CANCEL: c, FIN_FX: f })).toBe(cancel);
    expect(finFx({ ...base, FIN_CANCEL: c, FIN_FX: f })).toBe(fx);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('FIN_LEDGER yokken ikisi de kapalı; grafik sırasıyla iki hata satırı (süreç durmaz)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_CANCEL: 'on', FIN_FX: 'on', FIN_CONFLICT: 'on' }, log))
      .toEqual({ ledger: false, conflict: true, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: true });
    expect(log.error.mock.calls.map((x) => x[0])).toEqual([
      '[fin] FIN_CANCEL=on ama FIN_LEDGER kapalı → FIN_CANCEL kapalı sayıldı',
      '[fin] FIN_FX=on ama FIN_LEDGER kapalı → FIN_FX kapalı sayıldı',
    ]);
  });
});

describe('FIN_KASA ayrıştırma (F7, PARCA-F7 §5.1)', () => {
  it('LEDGER + FX + KASA → kasa açık; any; finKasaOn log yazmaz', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_KASA: 'on' }, log))
      .toEqual({ ledger: true, conflict: false, cancel: false, partnership: false, fx: true, kasa: true, cutover: null, any: true });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    const e = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(finKasaOn({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_KASA: 'on' })).toBe(true);
    expect(finKasaOn({ FIN_LEDGER: 'on', FIN_KASA: 'on' })).toBe(false);
    expect(finKasaOn({})).toBe(false);
    expect(e).not.toHaveBeenCalled();
  });

  it('FIN_FX kapalı → kasa kapalı ve tek console.error satırı (tam metin)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_KASA: 'on' }, log).kasa).toBe(false);
    expect(log.error.mock.calls.map((c) => c[0])).toEqual(['[fin] FIN_KASA=on ama FIN_FX kapalı → FIN_KASA kapalı sayıldı']);
  });

  it('FIN_LEDGER kapalı → FX de kapalı (zincir) → KASA kapalı; iki satır, sırayla', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_FX: 'on', FIN_KASA: 'on' }, log)).toEqual(
      { ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(log.error.mock.calls.map((c) => c[0])).toEqual([
      '[fin] FIN_FX=on ama FIN_LEDGER kapalı → FIN_FX kapalı sayıldı',
      '[fin] FIN_KASA=on ama FIN_LEDGER, FIN_FX kapalı → FIN_KASA kapalı sayıldı',
    ]);
  });

  it('tanımsız / off → kapalı, log yok; FIN_KASA artık bilinen anahtar (uyarı yok)', () => {
    const log = quiet();
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on' }, log).kasa).toBe(false);
    expect(parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_KASA: 'off' }, log).kasa).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it.each(['', 'ON', '1', 'true', 'on ', 'On'])('%j → süreç başlamaz', (v) => {
    expect(() => parseFinFlags({ FIN_LEDGER: 'on', FIN_FX: 'on', FIN_KASA: v }, null)).toThrow('[fin] FIN_KASA yalnız on|off olabilir');
    expect(() => finKasaOn({ FIN_KASA: v })).toThrow('[fin] FIN_KASA yalnız on|off olabilir');
  });
});

describe('FIN_CUTOVER_DATE (F8, PARCA-F8 §5.1)', () => {
  const ALL = { FIN_LEDGER: 'on', FIN_FX: 'on', FIN_KASA: 'on', FIN_CANCEL: 'on', FIN_PARTNERSHIP: 'on' } as const;


  it('geçerli tarih + bütün bağımlılıklar → cutover tarih, any açık; log yok', () => {
    const log = quiet();
    const f = parseFinFlags({ ...ALL, FIN_CUTOVER_DATE: '2026-12-01' }, log);
    expect(f.cutover).toBe('2026-12-01');
    expect(f.any).toBe(true);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(finCutover({ ...ALL, FIN_CUTOVER_DATE: '2026-12-01' })).toBe('2026-12-01');
  });

  it('tanımsız / off → null (diğer bayraklar aynen)', () => {
    expect(parseFinFlags({ ...ALL }, null).cutover).toBeNull();
    expect(parseFinFlags({ ...ALL, FIN_CUTOVER_DATE: 'off' }, null).cutover).toBeNull();
    expect(parseFinFlags({}, null)).toEqual({ ledger: false, conflict: false, cancel: false, partnership: false, fx: false, kasa: false, cutover: null, any: false });
    expect(parseFinFlags({ FIN_CUTOVER_DATE: 'off' }, null).any).toBe(false);
  });

  it.each(['2026-13-01', '2026-02-30', '', ' 2026-12-01', '2026-12-01 ', '01.12.2026', 'on', 'ON', '2026-1-01', '20261201'])(
    'bozuk değer %j → throw (süreç başlamaz)', (v) => {
      expect(() => parseFinFlags({ ...ALL, FIN_CUTOVER_DATE: v }, null)).toThrow('[fin] FIN_CUTOVER_DATE YYYY-AA-GG olmalı');
      // bağımlılıklar kapalıyken de (biçim bağımlılıktan önce)
      expect(() => parseFinFlags({ FIN_CUTOVER_DATE: v }, null)).toThrow('[fin] FIN_CUTOVER_DATE YYYY-AA-GG olmalı');
    });

  it('artık günü: 2028-02-29 geçerli, 2026-02-29 değil', () => {
    expect(parseFinFlags({ ...ALL, FIN_CUTOVER_DATE: '2028-02-29' }, null).cutover).toBe('2028-02-29');
    expect(() => parseFinFlags({ ...ALL, FIN_CUTOVER_DATE: '2026-02-29' }, null)).toThrow('YYYY-AA-GG');
  });

  it.each([
    ['FIN_KASA', '[fin] FIN_CUTOVER_DATE=on ama FIN_KASA kapalı → FIN_CUTOVER_DATE kapalı sayıldı'],
    ['FIN_PARTNERSHIP', '[fin] FIN_CUTOVER_DATE=on ama FIN_PARTNERSHIP kapalı → FIN_CUTOVER_DATE kapalı sayıldı'],
    ['FIN_CANCEL', '[fin] FIN_CUTOVER_DATE=on ama FIN_CANCEL kapalı → FIN_CUTOVER_DATE kapalı sayıldı'],
  ])('%s kapalı → cutover null + tek hata satırı', (dep, line) => {
    const log = quiet();
    const env: Record<string, string> = { ...ALL, FIN_CUTOVER_DATE: '2026-12-01' };
    delete env[dep];
    const f = parseFinFlags(env, log);
    expect(f.cutover).toBeNull();
    expect(log.error.mock.calls.map((c) => c[0])).toEqual([line]);
  });

  it('FIN_FX kapalı → KASA kapalı → cutover kapalı (zincir); iki satır', () => {
    const log = quiet();
    const f = parseFinFlags({ FIN_LEDGER: 'on', FIN_KASA: 'on', FIN_CANCEL: 'on', FIN_PARTNERSHIP: 'on', FIN_CUTOVER_DATE: '2026-12-01' }, log);
    expect(f.kasa).toBe(false);
    expect(f.cutover).toBeNull();
    expect(log.error.mock.calls.map((c) => c[0])).toEqual([
      '[fin] FIN_KASA=on ama FIN_FX kapalı → FIN_KASA kapalı sayıldı',
      '[fin] FIN_CUTOVER_DATE=on ama FIN_KASA kapalı → FIN_CUTOVER_DATE kapalı sayıldı',
    ]);
  });

  it('FIN_CUTOVER_DATE artık bilinmeyen anahtar uyarısı vermez', () => {
    const log = quiet();
    parseFinFlags({ FIN_CUTOVER_DATE: 'off' }, log);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
