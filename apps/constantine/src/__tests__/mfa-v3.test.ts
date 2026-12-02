/**
 * SPEC-2FA Sürüm 3 (§16) — inceleme bulgularının PG'siz testleri:
 *   SEC-06 mfa_token deposu kişi başı sınır (tek hesapla başkalarının ikinci adımı düşürülemez)
 *   CONF-05 R-FULL'deki DB hatası "anahtar yok" sayılmaz → 503 temporarily_unavailable
 *   REG-06 0022 down metni ölçülen davranışı anlatır
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';

vi.mock('../load-env.js', () => ({}));

const { createChallengeStore } = await import('../mfa/challenges.js');
const { createMfa } = await import('../mfa/service.js');
const { MIG } = await import('./docs-pg-helpers.js');

describe('SEC-06: mfa_token deposu', () => {
  it('tek hesabın 600 doğru şifreli girişi başka kullanıcının bekleyen ikinci adımını düşürmez', () => {
    let t = 0;
    const s = createChallengeStore(() => t);
    const victim = s.issue('00000000-0000-0000-0000-0000000000v1', 'v@test.invalid');
    t = 1000;
    const atk: string[] = [];
    for (let i = 0; i < 600; i++) atk.push(s.issue('00000000-0000-0000-0000-0000000000a1', 'a@test.invalid'));
    expect(s.take(victim)).not.toBeNull();
    // saldırganın yalnız son birkaç token'ı yaşar (kişi başı sınır)
    expect(s.size()).toBeLessThanOrEqual(3);
    expect(s.take(atk[0])).toBeNull();
    expect(s.take(atk[599])).not.toBeNull();
  });

  it('kişi başı sınır aynı kullanıcının son 3 token\'ını tutar; genel sınır (500) yine geçerli', () => {
    let t = 0;
    const s = createChallengeStore(() => t);
    const mine = [1, 2, 3, 4].map(() => s.issue('00000000-0000-0000-0000-0000000000b1', 'b@test.invalid'));
    expect(s.take(mine[0])).toBeNull();
    for (const k of mine.slice(1)) expect(s.take(k)).not.toBeNull();
    for (let i = 0; i < 520; i++) s.issue(`00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, 'x@test.invalid');
    expect(s.size()).toBe(500);
  });
});

describe('CONF-05: R-FULL DB hatası', () => {
  const UID = '00000000-0000-0000-0000-0000000000c5';
  function harness() {
    const sql: any = (strings: TemplateStringsArray) => {
      const text = strings.join('$?');
      if (/AS mfa_on/.test(text)) return Promise.resolve([{ mfa_on: true, gen: 0 }]);
      if (/SELECT key_id, secret_ct FROM mfa\.factors/.test(text)) return Promise.resolve([{ key_id: 1, secret_ct: Buffer.alloc(48) }]);
      if (/FROM auth\.users u LEFT JOIN public\.profiles/.test(text)) {
        return Promise.resolve([{ id: UID, email: 'c5@test.invalid', password_hash: null, role: 'crew', active: true }]);
      }
      return Promise.resolve([]);
    };
    sql.json = (v: unknown) => v;
    sql.begin = async (fn: (tx: unknown) => unknown) => fn(sql);
    const readiness = {
      db: async () => 'present' as const,
      full: async () => ({ ok: false as const, step: 'db' as const }),
      keys: async () => null,
      invalidate: () => {},
    };
    const lines: string[] = [];
    const m = createMfa({ env: {}, sql, buildUser: (r) => r, readiness, log: (l) => lines.push(l) });
    const app = new Hono();
    app.post('/pw', async (c) => {
      const r = await m.afterPassword(c, { id: UID, email: 'c5@test.invalid' });
      return 'response' in r ? r.response : c.json({ passed: true });
    });
    app.post('/mfa', async (c) => m.mfaGrant(c, await c.req.json()));
    return { m, app, lines };
  }

  it('password grant: 2FA\'lı kullanıcıya methods=[recovery_code] DEĞİL, 503 temporarily_unavailable', async () => {
    const { app } = harness();
    const r = await app.request('/pw', { method: 'POST' });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('mfa grant (code): 503 temporarily_unavailable (mfa_unavailable değil), challenge geri konur', async () => {
    const { m, app } = harness();
    const token = m._challenges.issue(UID, 'c5@test.invalid');
    const r = await app.request('/mfa', { method: 'POST', body: JSON.stringify({ mfa_token: token, code: '123456' }), headers: { 'Content-Type': 'application/json', 'x-real-ip': '192.0.2.55' } });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(m._challenges.size()).toBe(1);
  });
});

describe('REG-06: 0022 down metni', () => {
  it('"bayrak açıkken herkesin girişi 503 olur" demez; ölçülen davranışı (2FA sessizce kapanır) anlatır', () => {
    const text = readFileSync(path.join(MIG, '0022_auth_mfa.down.sql'), 'utf8');
    expect(text).not.toMatch(/herkesin girişi 503/);
    expect(text).not.toMatch(/2FA kontrolü\s*(--\s*)?503'e düşer/);
    expect(text).toMatch(/sessizce kapanır/);
  });
});
