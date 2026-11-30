/**
 * Giriş denemesi koruması (Karar 10): 5 yanlış deneme → hesap 15 dk kilit,
 * aynı IP'den 30 yanlış deneme → IP 15 dk bekler, başarılı giriş hesap sayacını sıfırlar.
 * Deneme şifre kontrolünden önce sayılır (eşzamanlı istekler kapıyı aşamaz).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  beginAttempt, recordInvalidInput, recordSuccess, unlockAccount, clientIp, isValidLoginInput,
  _resetLoginGuard, ACCOUNT_MAX_FAILS, IP_MAX_FAILS, WINDOW_MS, LOCK_MS,
} from '../login-guard.js';

const T0 = 1_800_000_000_000;
const fail = (email: string, ip: string, t: number) => beginAttempt(email, ip, t);

beforeEach(() => _resetLoginGuard());

describe('hesap sayacı', () => {
  it('5 deneme yapılabilir, 6.sı reddedilir', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) {
      expect(fail('a@x.com', `10.0.0.${i}`, T0 + i).ok, `deneme ${i + 1}`).toBe(true);
    }
    const r = beginAttempt('a@x.com', '10.0.1.1', T0 + 10);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.scope).toBe('account');
      expect(r.retryAfterSec).toBe(Math.ceil((LOCK_MS - 6) / 1000));
    }
  });

  it('eşzamanlı istekler: sonuç beklenmeden de 6. istek reddedilir', () => {
    // Hiçbiri sonuçlanmadan (recordSuccess/başarısızlık yok) art arda 50 istek
    const results = Array.from({ length: 50 }, (_, i) => beginAttempt('a@x.com', `10.1.0.${i}`, T0));
    expect(results.filter((r) => r.ok).length).toBe(ACCOUNT_MAX_FAILS);
  });

  it('farklı IPlerden gelen denemeler de hesabı kilitler', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) fail('a@x.com', `192.168.${i}.1`, T0 + i);
    expect(beginAttempt('a@x.com', '8.8.8.8', T0 + 100).ok).toBe(false);
  });

  it('büyük/küçük harf ve kenar boşluğu farkı aynı hesap sayılır', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) fail(i % 2 ? ' A@X.com ' : 'a@x.COM', '1.1.1.1', T0 + i);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + 100).ok).toBe(false);
  });

  it('kilit 15 dakika sonra kendiliğinden açılır', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) fail('a@x.com', '1.1.1.1', T0);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + LOCK_MS - 1).ok).toBe(false);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + LOCK_MS).ok).toBe(true);
  });

  it('pencere dışına düşen eski denemeler sayılmaz', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS - 1; i++) fail('a@x.com', '1.1.1.1', T0);
    expect(fail('a@x.com', '1.1.1.1', T0 + WINDOW_MS + 1).ok).toBe(true);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + WINDOW_MS + 2).ok).toBe(true);
  });

  it('başarılı giriş hesap sayacını sıfırlar', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS - 1; i++) fail('a@x.com', '1.1.1.1', T0 + i);
    const ok = beginAttempt('A@x.com', '1.1.1.1', T0 + 5);
    expect(ok.ok).toBe(true);
    if (ok.ok) recordSuccess(ok.attempt);
    for (let i = 0; i < ACCOUNT_MAX_FAILS - 1; i++) fail('a@x.com', '1.1.1.1', T0 + 10 + i);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + 20).ok).toBe(true);
  });

  it('yönetici kilidi açabilir', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) fail('a@x.com', '1.1.1.1', T0);
    expect(unlockAccount('A@X.COM', T0 + 1)).toBe(true);
    expect(beginAttempt('a@x.com', '2.2.2.2', T0 + 2).ok).toBe(true);
  });

  it('bir hesabın kilidi başka hesabı etkilemez', () => {
    for (let i = 0; i < ACCOUNT_MAX_FAILS; i++) fail('a@x.com', `9.9.9.${i}`, T0);
    expect(beginAttempt('b@x.com', '2.2.2.2', T0 + 1).ok).toBe(true);
  });
});

describe('IP sınırı', () => {
  it('aynı IPden 30 yanlış deneme o IPyi bekletir, başka IP etkilenmez', () => {
    for (let i = 0; i < IP_MAX_FAILS; i++) fail(`u${i}@x.com`, '5.5.5.5', T0 + i);
    const r = beginAttempt('yeni@x.com', '5.5.5.5', T0 + 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.scope).toBe('ip');
    expect(beginAttempt('yeni@x.com', '6.6.6.6', T0 + 100).ok).toBe(true);
  });

  it('başarılı girişler IP sayacını doldurmaz', () => {
    for (let i = 0; i < IP_MAX_FAILS + 10; i++) {
      const r = beginAttempt(`u${i}@x.com`, '7.7.7.7', T0 + i);
      expect(r.ok, `giriş ${i}`).toBe(true);
      if (r.ok) recordSuccess(r.attempt);
    }
  });

  it('kilidi koyan deneme başarılıysa IP kilidi geri alınır', () => {
    for (let i = 0; i < IP_MAX_FAILS - 1; i++) fail(`u${i}@x.com`, '5.5.5.5', T0 + i);
    const last = beginAttempt('dogru@x.com', '5.5.5.5', T0 + 100);
    expect(last.ok).toBe(true);
    if (last.ok) recordSuccess(last.attempt);
    expect(beginAttempt('baska@x.com', '5.5.5.5', T0 + 101).ok).toBe(true);
  });

  it('yönetici kilit açınca IP kilitleri de kalkar', () => {
    for (let i = 0; i < IP_MAX_FAILS; i++) fail(`u${i}@x.com`, '5.5.5.5', T0 + i);
    expect(beginAttempt('kisi@x.com', '5.5.5.5', T0 + 100).ok).toBe(false);
    expect(unlockAccount('kisi@x.com', T0 + 101)).toBe(true);
    expect(beginAttempt('kisi@x.com', '5.5.5.5', T0 + 102).ok).toBe(true);
  });

  it('geçersiz girdi yalnız IP sayacına yazılır', () => {
    for (let i = 0; i < IP_MAX_FAILS; i++) expect(recordInvalidInput('4.4.4.4', T0 + i).ok).toBe(true);
    expect(recordInvalidInput('4.4.4.4', T0 + 100).ok).toBe(false);
    expect(beginAttempt('a@x.com', '4.4.4.4', T0 + 100).ok).toBe(false);
    expect(beginAttempt('a@x.com', '3.3.3.3', T0 + 100).ok).toBe(true);
  });
});

describe('isValidLoginInput', () => {
  it('normal girdi geçer', () => {
    expect(isValidLoginInput('info@x.com', 'abc123')).toBe(true);
    expect(isValidLoginInput(' Info@X.com ', 'abc123')).toBe(true);
  });
  it('Türkçe İ ve ASCII dışı harfler reddedilir (DB lower() ile JS anahtarı ayrışmasın)', () => {
    expect(isValidLoginInput('İnfo@x.com', 'abc')).toBe(false);
    expect(isValidLoginInput('ınfo@x.com', 'abc')).toBe(false);
    expect(isValidLoginInput('a b@x.com', 'abc')).toBe(false);
  });
  it('çok uzun e-posta ve şifre reddedilir', () => {
    expect(isValidLoginInput('a'.repeat(250) + '@x.com', 'abc')).toBe(false);
    expect(isValidLoginInput('a@x.com', 'p'.repeat(1025))).toBe(false);
  });
  it('tür ve biçim', () => {
    expect(isValidLoginInput('ax.com', 'abc')).toBe(false);
    expect(isValidLoginInput(123, 'abc')).toBe(false);
    expect(isValidLoginInput('a@x.com', '')).toBe(false);
  });
});

describe('clientIp', () => {
  const h = (m: Record<string, string>) => (n: string) => m[n];
  it('X-Real-IP öncelikli', () => {
    expect(clientIp(h({ 'x-real-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' }))).toBe('1.2.3.4');
  });
  it('X-Real-IP yoksa X-Forwarded-For son değer (nginx ekledi)', () => {
    expect(clientIp(h({ 'x-forwarded-for': 'sahte, 5.6.7.8' }))).toBe('5.6.7.8');
  });
  it('başlık yoksa unknown', () => {
    expect(clientIp(h({}))).toBe('unknown');
  });
});
