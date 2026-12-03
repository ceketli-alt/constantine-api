import { describe, it, expect } from 'vitest';
import { duraklatmaKarari, frenBounceSayilirMi, MIN_ORAN_HACMI, MUTLAK_BOUNCE_SINIRI } from '../warmup-guard.js';

describe('warmup duraklatma karari', () => {
  it('asgari hacmin ALTINDA tek bounce durdurmaz (26 Agu: 1C 5 gonderimde 1 bounce ile duruyordu)', () => {
    expect(duraklatmaKarari(5, 1, 0)).toEqual({ durdur: false });
  });

  it('asgari hacmin altinda 2 bounce da durdurmaz', () => {
    expect(duraklatmaKarari(8, 2, 0)).toEqual({ durdur: false });
  });

  it('asgari hacmin altinda 3 bounce MUTLAK sinir — durdurur', () => {
    const k = duraklatmaKarari(8, MUTLAK_BOUNCE_SINIRI, 0);
    expect(k.durdur).toBe(true);
    expect(k.durdur && k.sebep).toBe('bounce_threshold');
    expect(k.durdur && k.saat).toBe(24);
  });

  it('hicbir sey gonderilmediyse ve bounce yoksa durdurmaz', () => {
    expect(duraklatmaKarari(0, 0, 0)).toEqual({ durdur: false });
  });

  it('esik hacimde %5 TAM SINIR durdurmaz (1/20)', () => {
    expect(duraklatmaKarari(MIN_ORAN_HACMI, 1, 0)).toEqual({ durdur: false });
  });

  it('esik hacimde %5 ustu durdurur (2/20)', () => {
    const k = duraklatmaKarari(20, 2, 0);
    expect(k.durdur).toBe(true);
    expect(k.durdur && k.sebep).toBe('bounce_threshold');
  });

  it('yeni tavanda (25/gun) tek bounce durdurmaz, iki bounce durdurur', () => {
    expect(duraklatmaKarari(25, 1, 0).durdur).toBe(false);
    expect(duraklatmaKarari(25, 2, 0).durdur).toBe(true);
  });

  it('tek sikayet artik DURDURMAZ (Mert 21 Eki) — gunde 100 gonderimde de, dusuk hacimde de', () => {
    expect(duraklatmaKarari(100, 0, 1).durdur).toBe(false);
    expect(duraklatmaKarari(5, 0, 1).durdur).toBe(false);
  });

  it('24 saatte 2 sikayet + oran > %0,3 → 24 saat durdurur (Mert: 1 gun)', () => {
    const k = duraklatmaKarari(100, 0, 2);
    expect(k.durdur).toBe(true);
    expect(k.durdur && k.sebep).toBe('complaint_threshold');
    expect(k.durdur && k.saat).toBe(24);
  });

  it('yuksek hacimde 2 sikayet oran esiginin altindaysa durdurmaz (1000 gonderim → %0,2)', () => {
    expect(duraklatmaKarari(1000, 0, 2).durdur).toBe(false);
    expect(duraklatmaKarari(1000, 0, 4).durdur).toBe(true);
  });

  it('bounce ve sikayet birlikteyse bounce once degerlendirilir', () => {
    const k = duraklatmaKarari(40, 5, 1);
    expect(k.durdur && k.sebep).toBe('bounce_threshold');
  });
});

describe('frene sayilan bounce (Mert 2 Ara 2026: yalniz kalici)', () => {
  const resend = (type: unknown) => ({ type: 'email.bounced', data: { bounce: { type, message: 'x' } } });

  it('Transient sayilmaz (kutu dolu, icerik reddi, gecici hata)', () => {
    expect(frenBounceSayilirMi(resend('Transient'))).toBe(false);
    expect(frenBounceSayilirMi(resend(' transient '))).toBe(false);
  });

  it('Permanent ve Undetermined sayilir', () => {
    expect(frenBounceSayilirMi(resend('Permanent'))).toBe(true);
    expect(frenBounceSayilirMi(resend('Undetermined'))).toBe(true);
  });

  it('tur bilgisi yoksa / okunamiyorsa temkinli davranip sayar', () => {
    expect(frenBounceSayilirMi(null)).toBe(true);
    expect(frenBounceSayilirMi(undefined)).toBe(true);
    expect(frenBounceSayilirMi({})).toBe(true);
    expect(frenBounceSayilirMi({ data: {} })).toBe(true);
    expect(frenBounceSayilirMi(resend(42))).toBe(true);
    expect(frenBounceSayilirMi('{bozuk')).toBe(true);
  });

  it('metin olarak saklanmis govdeyi de okur', () => {
    expect(frenBounceSayilirMi(JSON.stringify(resend('Transient')))).toBe(false);
    expect(frenBounceSayilirMi(JSON.stringify(resend('Permanent')))).toBe(true);
  });

  it('1 Ara vakasi: 88 gonderim, 1 kalici + 5 gecici → artik durdurmaz; eskiden 6/88 durdururdu', () => {
    const olaylar = [resend('Permanent'), ...Array.from({ length: 5 }, () => resend('Transient'))];
    const sayilan = olaylar.filter(frenBounceSayilirMi).length;
    expect(sayilan).toBe(1);
    expect(duraklatmaKarari(88, sayilan, 0)).toEqual({ durdur: false });
    expect(duraklatmaKarari(88, olaylar.length, 0).durdur).toBe(true);
  });

  it('kalici bounce sayisi esigi asarsa fren yine calisir (5/88)', () => {
    expect(duraklatmaKarari(88, 5, 0).durdur).toBe(true);
  });
});
