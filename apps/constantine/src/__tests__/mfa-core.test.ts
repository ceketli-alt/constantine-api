/**
 * SPEC-2FA §4, §5, §10 — saf çekirdek: T-TOTP-01..04, T-CRY-01, T-RC-01 (saf kısım), T-OFF-04, base32.
 */
import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { hotp, matchTotp, otpauthUri, stepAt, totpAt, normalizeTotpInput } from '../mfa/totp.js';
import { base32Decode, base32Encode } from '../mfa/base32.js';
import { decryptSecret, encryptSecret } from '../mfa/crypto.js';
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode, RC_ALPHABET } from '../mfa/recovery.js';
import { mfaFlagOn } from '../mfa/flag.js';

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('T-TOTP-01 RFC 4226 Ek D HOTP', () => {
  const exp = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  for (let i = 0; i < 10; i++) it(`sayaç ${i}`, () => expect(hotp(RFC_SECRET, i)).toBe(exp[i]));
});

describe('T-TOTP-02 RFC 6238 Ek B SHA1, 8 hane', () => {
  const v: Array<[number, string]> = [
    [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
    [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
  ];
  for (const [t, code] of v) it(`T=${t}`, () => expect(totpAt(RFC_SECRET, t * 1000, 8)).toBe(code));
});

describe('T-TOTP-03 RFC 4648 base32', () => {
  const v: Array<[string, string]> = [
    ['', ''], ['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI'],
  ];
  for (const [plain, enc] of v) {
    it(`"${plain}"`, () => {
      expect(base32Encode(Buffer.from(plain))).toBe(enc);
      expect(base32Decode(enc).toString()).toBe(plain);
    });
  }
  it('küçük harf, boşluk, dolgu kabul; alfabe dışı red', () => {
    expect(base32Decode('mzxw 6ytb oi======').toString()).toBe('foobar');
    expect(() => base32Decode('MZXW1')).toThrow();
    const s = randomBytes(20);
    const e = base32Encode(s);
    expect(e).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(e).equals(s)).toBe(true);
  });
});

describe('T-TOTP-04 pencere ve biçim', () => {
  const s = randomBytes(20);
  const t = 1_764_547_200_000; // 30'un katı saniye
  const step = stepAt(t);
  it('±1 kabul, ±2 red, en büyük adım seçilir', () => {
    expect(matchTotp(s, hotp(s, step), t).step).toBe(step);
    expect(matchTotp(s, hotp(s, step - 1), t).step).toBe(step - 1);
    expect(matchTotp(s, hotp(s, step + 1), t).step).toBe(step + 1);
    expect(matchTotp(s, hotp(s, step + 2), t)).toEqual({ step: null, skew: 2 });
    expect(matchTotp(s, hotp(s, step - 2), t)).toEqual({ step: null, skew: -2 });
    expect(matchTotp(s, hotp(s, step + 11), t).skew).toBeNull();
  });
  it('aynı kod iki adımda eşleşirse en büyük adım', () => {
    // Çakışma üretmek için sahte sır arama yerine: aynı kodu veren iki adımlı bir sırrı ara (kısa döngü).
    let found = false;
    for (let i = 0; i < 400000 && !found; i++) {
      const k = Buffer.alloc(20); k.writeUInt32BE(i);
      const a = hotp(k, step - 1); const b = hotp(k, step); const c = hotp(k, step + 1);
      if (a === c || a === b || b === c) {
        const code = a === c ? a : a === b ? a : b;
        const want = code === c ? step + 1 : step;
        expect(matchTotp(k, code, t).step).toBe(want);
        found = true;
      }
    }
    expect(found).toBe(true);
  });
  it('6 hane dışı red; boşluk atılır', () => {
    const code = hotp(s, step);
    expect(matchTotp(s, `${code.slice(0, 3)} ${code.slice(3)}`, t).step).toBe(step);
    for (const bad of [code.slice(0, 5), code + '1', 'abcdef', '１２３４５６', 123456 as unknown, null, undefined]) {
      expect(matchTotp(s, bad, t).step).toBeNull();
    }
    expect(normalizeTotpInput(' 12 34 56 ')).toBe('123456');
  });
  it('otpauth etiketi e-posta değil', () => {
    const u = otpauthUri('JBSWY3DPEHPK3PXP', '1A2B3C4D-0000-4000-8000-000000000000');
    expect(u).toBe('otpauth://totp/Constantine%20CRM:crm-1a2b3c4d?secret=JBSWY3DPEHPK3PXP&issuer=Constantine%20CRM&algorithm=SHA1&digits=6&period=30');
  });
});

describe('T-CRY-01 AES-GCM', () => {
  const key = randomBytes(32);
  const uid = 'a0000000-0000-4000-8000-000000000001';
  it('gidiş-dönüş, 48 bayt; AAD (uid, key_id) değişince ve bozuk tag\'de hata', () => {
    const s = randomBytes(20);
    const ct = encryptSecret(key, 1, uid, s);
    expect(ct.length).toBe(48);
    expect(decryptSecret(key, 1, uid, ct).equals(s)).toBe(true);
    expect(() => decryptSecret(key, 1, 'a0000000-0000-4000-8000-000000000002', ct)).toThrow();
    expect(() => decryptSecret(key, 2, uid, ct)).toThrow();
    const bad = Buffer.from(ct); bad[47] = bad[47]! ^ 1;
    expect(() => decryptSecret(key, 1, uid, bad)).toThrow();
    expect(() => decryptSecret(randomBytes(32), 1, uid, ct)).toThrow();
    expect(() => decryptSecret(key, 1, uid, ct.subarray(0, 47))).toThrow();
  });
});

describe('T-RC-01 kurtarma kodları (saf)', () => {
  it('10 kod, XXXX-XXXX-XXXX-XXXX, alfabe 32 sembol (80 bit), tekil', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(RC_ALPHABET).toHaveLength(32);
    expect(RC_ALPHABET).not.toMatch(/[IO01]/);
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
  });
  it('normalize: küçük harf, tire, boşluk; alfabe dışı red', () => {
    const [c] = generateRecoveryCodes(1);
    expect(normalizeRecoveryCode(c!.toLowerCase().replace(/-/g, ' '))).toBe(c!.replace(/-/g, ''));
    expect(normalizeRecoveryCode('ABCD-EFGH-JKLM-NPQ0')).toBeNull();
    expect(normalizeRecoveryCode('ABCD-EFGH-JKLM-NPQ')).toBeNull();
    expect(normalizeRecoveryCode(5)).toBeNull();
  });
  it('hash: kullanıcıya bağlı, 32 bayt, biçimsiz girdi de hash\'lenir', () => {
    const a = hashRecoveryCode('u1', 'ABCDEFGHJKLMNPQR');
    expect(a.length).toBe(32);
    expect(a.equals(hashRecoveryCode('u2', 'ABCDEFGHJKLMNPQR'))).toBe(false);
    expect(hashRecoveryCode('u1', null).length).toBe(32);
  });
});

describe('T-OFF-04 AUTH_2FA bayrağı', () => {
  it('tanımsız ve off → false, log yok; on → true; başka her değer throw', () => {
    const log = vi.spyOn(console, 'log');
    const warn = vi.spyOn(console, 'warn');
    expect(mfaFlagOn({})).toBe(false);
    expect(mfaFlagOn({ AUTH_2FA: 'off' })).toBe(false);
    expect(mfaFlagOn({ AUTH_2FA: 'on' })).toBe(true);
    for (const v of ['ON', '1', ' on', '', 'yes', 'Off', 'true']) {
      expect(() => mfaFlagOn({ AUTH_2FA: v }), v).toThrow('[mfa] AUTH_2FA yalnız on|off olabilir');
    }
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
