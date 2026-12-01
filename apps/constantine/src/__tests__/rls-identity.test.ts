/**
 * SPEC-P7 §3 + §11: DB kimliği ve önbellek (rls-identity.ts). Gerçek DB yok: yükleyici
 * _setIdentityLoader ile sahte; global `sql` mock'u yalnız varsayılan yükleyicinin sorgu
 * biçimini doğrulamak için.
 *
 * Not: "temizlik commit'ten sonra" sırası rest.ts'te (withRequestContext döndükten sonra
 * invalidateIdentityCache). Burada modülün o sözleşmeye dayanan kısmı sınanıyor: temizlikten
 * ÖNCE başlamış okuma bayat sonucu önbelleğe geri koyamaz (nesil sayacı).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sqlCalls: Array<{ text: string; values: unknown[] }> = [];
vi.mock('../db.js', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    sqlCalls.push({ text: strings.join('$?'), values });
    return Promise.resolve([{ role: 'crew', active: true, sva: false, asg: [{ boat_id: 'b1', role: 'crew' }] }]);
  },
}));

import {
  getIdentity, invalidateIdentityCache, invalidateIdentityUsers, resetIdentityCache, _setIdentityLoader, buildIdentity,
  IdentityUnavailableError, identityErrorOutcome, reportIdentityError, getIdentityStats,
  IDENTITY_TTL_MS, IDENTITY_MAX, FRESH_EVERY_MS, LAST_KNOWN_MAX_AGE_MS, MISMATCH_EVERY_MS,
  ROLE_UNAVAILABLE_BODY, type IdentityRow,
} from '../rls-identity.js';

const U1 = '00000000-0000-0000-0000-0000000000a1';
const U2 = '00000000-0000-0000-0000-0000000000a2';
const T0 = Date.parse('2026-12-01T10:00:00Z');

const row = (role: string | null, extra: Partial<IdentityRow> = {}): IdentityRow =>
  ({ role, active: true, sva: false, asg: [], ...extra });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let loads: string[];
function useRows(map: Record<string, IdentityRow | null | Error>) {
  _setIdentityLoader(async (id) => {
    loads.push(id);
    const v = map[id];
    if (v instanceof Error) throw v;
    return v ?? null;
  });
}
const pgErr = (code: string) => Object.assign(new Error('x'), { code });

let logSpy: { mock: { calls: unknown[][] } };
const tagged = (tag: string): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith(tag + ' '));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetIdentityCache();
  _setIdentityLoader(null);
  loads = [];
  sqlCalls.length = 0;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  _setIdentityLoader(null);
});

describe('buildIdentity: türetilen alanlar', () => {
  it('aktif partner + atamalar', () => {
    const id = buildIdentity(U1, row('partner', { sva: true, asg: [{ boat_id: 'b1', role: 'partner' }, { boat_id: 'b2', role: 'crew' }] }), T0);
    expect(id).toMatchObject({ userId: U1, profileRole: 'partner', active: true, known: true, isSA: false, sva: true, at: T0 });
    expect([...id.roleSetP]).toEqual(['partner']);
    expect([...id.roleSetB].sort()).toEqual(['crew', 'partner']);
    expect(id.assignments).toEqual([{ boat_id: 'b1', role: 'partner' }, { boat_id: 'b2', role: 'crew' }]);
  });

  it('SA', () => {
    const id = buildIdentity(U1, row('super_admin'), T0);
    expect(id.isSA).toBe(true);
    expect(id.known).toBe(true);
  });

  it.each([
    ['pasif', row('partner', { active: false })],
    ['active NULL', row('partner', { active: null })],
    ['member', row('member')],
    ['bilinmeyen rol', row('wizard')],
    ['rol NULL', row(null)],
    ['satır yok', null],
  ])('%s → "diğer": known=false, isSA=false, kümeler boş', (_n, r) => {
    const id = buildIdentity(U1, r, T0);
    expect(id.known).toBe(false);
    expect(id.isSA).toBe(false);
    expect(id.roleSetP.size).toBe(0);
    expect(id.roleSetB.size).toBe(0);
  });

  it('pasif SA SA sayılmaz', () => {
    expect(buildIdentity(U1, row('super_admin', { active: false }), T0).isSA).toBe(false);
  });

  it('asg dize JSON gelirse ayrıştırılır; bozuk/eksik alanlar atlanır', () => {
    expect(buildIdentity(U1, row('crew', { asg: '[{"boat_id":"b1","role":"captain"}]' }), T0).assignments)
      .toEqual([{ boat_id: 'b1', role: 'captain' }]);
    expect(buildIdentity(U1, row('crew', { asg: '{bozuk' }), T0).assignments).toEqual([]);
    expect(buildIdentity(U1, row('crew', { asg: [{ boat_id: 1, role: 'x' }, null, { boat_id: 'b', role: 'crew' }] }), T0).assignments)
      .toEqual([{ boat_id: 'b', role: 'crew' }]);
  });
});

describe('varsayılan yükleyici', () => {
  it('modül yüklenmesi ve önbellek fonksiyonları global sql çağırmaz (off yolu)', () => {
    invalidateIdentityCache();
    resetIdentityCache();
    buildIdentity(U1, null, T0);
    identityErrorOutcome('shadow', undefined);
    expect(sqlCalls).toHaveLength(0);
  });

  it('§3 sorgusu: global sql, tek parametre (uuid cast), profiles ⟕ boat_assignments', async () => {
    const id = await getIdentity(U1);
    expect(sqlCalls).toHaveLength(1);
    const q = sqlCalls[0]!;
    expect(q.values).toEqual([U1]);
    expect(q.text.replace(/\s+/g, ' ')).toContain('WHERE p.id = $?::uuid GROUP BY p.id');
    expect(q.text).toMatch(/FROM profiles p LEFT JOIN boat_assignments ba ON ba.user_id = p.id/);
    expect(q.text).toMatch(/p\.settlement_view_access AS sva/);
    expect(q.text).toMatch(/FILTER \(WHERE ba\.id IS NOT NULL\), '\[\]'\) AS asg/);
    expect(id).toMatchObject({ profileRole: 'crew', known: true });
  });
});

describe('önbellek', () => {
  it('TTL 30 sn: süre içinde tek okuma, sonra yeniden okur', async () => {
    useRows({ [U1]: row('partner') });
    await getIdentity(U1);
    vi.setSystemTime(T0 + IDENTITY_TTL_MS - 1);
    await getIdentity(U1);
    expect(loads).toHaveLength(1);
    vi.setSystemTime(T0 + IDENTITY_TTL_MS);
    await getIdentity(U1);
    expect(loads).toHaveLength(2);
  });

  it('in-flight: eşzamanlı istekler aynı sorguyu bekler', async () => {
    const d = deferred<IdentityRow | null>();
    _setIdentityLoader((id) => { loads.push(id); return d.promise; });
    const ps = [getIdentity(U1), getIdentity(U1), getIdentity(U1)];
    expect(loads).toHaveLength(1);
    d.resolve(row('captain'));
    const ids = await Promise.all(ps);
    expect(ids.every((i) => i === ids[0])).toBe(true);
    expect(loads).toHaveLength(1);
  });

  it('in-flight hata tüm bekleyenlere düşer, sonra yeni okuma yapılır', async () => {
    let n = 0;
    _setIdentityLoader(async (id) => { loads.push(id); if (n++ === 0) throw pgErr('08006'); return row('crew'); });
    const rs = await Promise.allSettled([getIdentity(U1), getIdentity(U1)]);
    expect(rs.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(loads).toHaveLength(1);
    expect((await getIdentity(U1)).profileRole).toBe('crew');
    expect(loads).toHaveLength(2);
  });

  it(`en çok ${IDENTITY_MAX} kayıt: en eski düşer`, async () => {
    _setIdentityLoader(async (id) => { loads.push(id); return row('crew'); });
    const ids = Array.from({ length: IDENTITY_MAX + 1 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`);
    for (const id of ids) await getIdentity(id);
    expect(getIdentityStats().cached).toBe(IDENTITY_MAX);
    loads = [];
    await getIdentity(ids[IDENTITY_MAX]!);  // en yeni: önbellekte
    await getIdentity(ids[1]!);             // ikinci en eski: önbellekte
    expect(loads).toHaveLength(0);
    await getIdentity(ids[0]!);             // en eski: düştü
    expect(loads).toEqual([ids[0]]);
    expect(getIdentityStats().cached).toBe(IDENTITY_MAX);
  });

  it('invalidate: tüm önbellek silinir, sonraki istek DB\'den okur', async () => {
    useRows({ [U1]: row('crew'), [U2]: row('partner') });
    await getIdentity(U1);
    await getIdentity(U2);
    invalidateIdentityCache();
    await getIdentity(U1);
    await getIdentity(U2);
    expect(loads).toEqual([U1, U2, U1, U2]);
  });

  it('nesil: temizlikten önce başlamış okuma sonucunu döner ama önbelleğe yazamaz', async () => {
    const stale = deferred<IdentityRow | null>();
    let call = 0;
    _setIdentityLoader((id) => { loads.push(id); return call++ === 0 ? stale.promise : Promise.resolve(row('partner')); });
    const pOld = getIdentity(U1);               // eski okuma başladı (rol: crew)
    invalidateIdentityCache();                  // commit sonrası temizlik (ör. rol partner yapıldı)
    const pNew = getIdentity(U1);               // temizlikten sonra başlayan okuma eskiyi beklemez
    expect(loads).toHaveLength(2);
    stale.resolve(row('crew'));
    expect((await pOld).profileRole).toBe('crew');      // kendi isteğine döner
    expect((await pNew).profileRole).toBe('partner');
    loads = [];
    expect((await getIdentity(U1)).profileRole).toBe('partner'); // önbellekte yeni değer
    expect(loads).toHaveLength(0);
  });

  it('nesil: eski okuma yeni okumadan SONRA bitse de önbelleği ezmez', async () => {
    const stale = deferred<IdentityRow | null>();
    let call = 0;
    _setIdentityLoader((id) => { loads.push(id); return call++ === 0 ? stale.promise : Promise.resolve(row('partner')); });
    const pOld = getIdentity(U1);
    invalidateIdentityCache();
    await getIdentity(U1);
    stale.resolve(row('crew'));
    await pOld;
    expect((await getIdentity(U1)).profileRole).toBe('partner');
    expect(loads).toHaveLength(2);
  });

  it('satır yok → "diğer" ve önbelleğe girer', async () => {
    useRows({});
    const id = await getIdentity(U1);
    expect(id.known).toBe(false);
    await getIdentity(U1);
    expect(loads).toHaveLength(1);
  });

  it('uuid olmayan sub (22P02) → "diğer", hata değil', async () => {
    useRows({ 'not-a-uuid': pgErr('22P02') });
    const id = await getIdentity('not-a-uuid', { mode: 'enforce' });
    expect(id).toMatchObject({ known: false, isSA: false, profileRole: null });
    expect(getIdentityStats().identity_errors).toBe(0);
  });
});

describe('taze okuma (red öncesi)', () => {
  it('önbelleği atlar ve sonucu önbelleğe yazar', async () => {
    let role = 'crew';
    _setIdentityLoader(async (id) => { loads.push(id); return row(role); });
    await getIdentity(U1);
    role = 'partner';
    expect((await getIdentity(U1)).profileRole).toBe('crew');          // önbellek
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('partner');
    expect((await getIdentity(U1)).profileRole).toBe('partner');       // taze sonuç önbellekte
    expect(loads).toHaveLength(2);
  });

  it('kullanıcı başına 5 sn\'de en çok 1 okuma; aradakiler son taze sonucu alır', async () => {
    let role = 'crew';
    _setIdentityLoader(async (id) => { loads.push(id); return row(role); });
    await getIdentity(U1, { fresh: true });
    role = 'partner';
    vi.setSystemTime(T0 + FRESH_EVERY_MS - 1);
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('crew');
    expect(loads).toHaveLength(1);
    vi.setSystemTime(T0 + FRESH_EVERY_MS);
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('partner');
    expect(loads).toHaveLength(2);
  });

  it('sınır kullanıcı başına: başka kullanıcının taze okuması etkilenmez', async () => {
    useRows({ [U1]: row('crew'), [U2]: row('crew') });
    await getIdentity(U1, { fresh: true });
    await getIdentity(U2, { fresh: true });
    expect(loads).toEqual([U1, U2]);
  });

  it('eşzamanlı taze okumalar tek sorgu', async () => {
    const d = deferred<IdentityRow | null>();
    _setIdentityLoader((id) => { loads.push(id); return d.promise; });
    const ps = Array.from({ length: 5 }, () => getIdentity(U1, { fresh: true }));
    d.resolve(row('crew'));
    await Promise.all(ps);
    expect(loads).toHaveLength(1);
  });
});

describe('P7-SEC-3 / SEC-4: temizlik taze okumayı, son bileneni ve in-flight\'ı da kapsar; hedefli temizlik', () => {
  it('invalidate sonrası taze okuma DB\'ye gider (5 sn içindeki eski taze söz paylaşılmaz)', async () => {
    let role = 'partner';
    _setIdentityLoader(async (id) => { loads.push(id); return row(role); });
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('partner');
    role = 'crew';                                   // SA kişiyi düşürdü
    invalidateIdentityCache();
    vi.setSystemTime(T0 + 1000);                     // 5 sn penceresi içinde
    expect((await getIdentity(U1)).profileRole).toBe('crew');
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('crew');   // eskiden 'partner'
    expect(loads).toHaveLength(3);
  });

  it('hedefli temizlik de taze okuma durumunu siler', async () => {
    let role = 'partner';
    _setIdentityLoader(async (id) => { loads.push(id); return row(role); });
    await getIdentity(U1, { fresh: true });
    role = 'crew';
    invalidateIdentityUsers([U1]);
    vi.setSystemTime(T0 + 1000);
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('crew');
  });

  it('temizlikten önce başlamış taze okuma sonradan bitse de önbelleğe / son bilinene yazamaz', async () => {
    const stale = deferred<IdentityRow | null>();
    let call = 0;
    _setIdentityLoader((id) => { loads.push(id); return call++ === 0 ? stale.promise : Promise.resolve(row('crew')); });
    const pOld = getIdentity(U1, { fresh: true });
    invalidateIdentityUsers([U1]);
    stale.resolve(row('partner'));
    expect((await pOld).profileRole).toBe('partner');   // kendi isteğine döner
    expect((await getIdentity(U1)).profileRole).toBe('crew');
    expect((await getIdentity(U1, { fresh: true })).profileRole).toBe('crew');
  });

  it('temizlenen kullanıcının son bilineni yok: enforce\'ta okuma hatası bayat kimlikle karar vermez', async () => {
    let fail = false;
    _setIdentityLoader(async (id) => { loads.push(id); if (fail) throw pgErr('57P01'); return row('partner'); });
    await getIdentity(U1);
    await getIdentity(U2);
    invalidateIdentityUsers([U1]);
    fail = true;
    await expect(getIdentity(U1, { mode: 'enforce' })).rejects.toBeInstanceOf(IdentityUnavailableError);
    vi.setSystemTime(T0 + IDENTITY_TTL_MS);
    expect((await getIdentity(U2, { mode: 'enforce' })).profileRole).toBe('partner');  // U2'nin son bilineni duruyor
    invalidateIdentityCache();
    await expect(getIdentity(U2, { mode: 'enforce' })).rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it('hedefli temizlik yalnız o kullanıcıyı düşürür (büyük/küçük harf duyarsız); diğerleri önbellekte kalır', async () => {
    useRows({ [U1]: row('crew'), [U2]: row('partner') });
    await getIdentity(U1);
    await getIdentity(U2);
    invalidateIdentityUsers([U1.toUpperCase()]);
    expect(getIdentityStats().cached).toBe(1);
    await getIdentity(U1);
    await getIdentity(U2);
    expect(loads).toEqual([U1, U2, U1]);
    invalidateIdentityUsers([]);                     // boş liste: hiçbir şey
    expect(getIdentityStats().cached).toBe(2);
  });

  it('hedefli temizlik: önce başlamış in-flight okuma önbelleğe yazamaz; başka kullanıcının okuması yazar', async () => {
    const s1 = deferred<IdentityRow | null>();
    const s2 = deferred<IdentityRow | null>();
    let n1 = 0;
    _setIdentityLoader((id) => {
      loads.push(id);
      if (id === U1) return n1++ === 0 ? s1.promise : Promise.resolve(row('crew'));
      return s2.promise;
    });
    const p1 = getIdentity(U1);
    const p2 = getIdentity(U2);
    invalidateIdentityUsers([U1]);
    const p1b = getIdentity(U1);                     // eski in-flight'a katılmaz
    s1.resolve(row('partner'));
    s2.resolve(row('captain'));
    expect((await p1).profileRole).toBe('partner');
    expect((await p1b).profileRole).toBe('crew');
    await p2;
    loads = [];
    expect((await getIdentity(U1)).profileRole).toBe('crew');
    expect((await getIdentity(U2)).profileRole).toBe('captain');   // U2 okuması önbelleğe yazıldı
    expect(loads).toHaveLength(0);
  });

  it('1000\'den fazla hedefli kullanıcı izi tutulmaz; düşen iz eski okumaları yine engeller', async () => {
    const stale = deferred<IdentityRow | null>();
    let first = true;
    _setIdentityLoader((id) => { loads.push(id); if (id === U1 && first) { first = false; return stale.promise; } return Promise.resolve(row('crew')); });
    const pOld = getIdentity(U1);
    invalidateIdentityUsers([U1]);
    for (let i = 0; i < IDENTITY_MAX + 5; i++) invalidateIdentityUsers([`u-${i}`]);   // U1'in izi düşer
    stale.resolve(row('partner'));
    await pOld;
    expect((await getIdentity(U1)).profileRole).toBe('crew');      // bayat 'partner' önbelleğe girmedi
  });
});

describe('okuma hatası', () => {
  it('shadow: IdentityUnavailableError fırlatır (son bilinen kullanılmaz); çağıran kapıyı atlar', async () => {
    let fail = false;
    _setIdentityLoader(async (id) => { loads.push(id); if (fail) throw pgErr('57P01'); return row('crew'); });
    await getIdentity(U1);
    vi.setSystemTime(T0 + IDENTITY_TTL_MS);
    fail = true;
    const e = await getIdentity(U1, { mode: 'shadow' }).catch((x) => x);
    expect(e).toBeInstanceOf(IdentityUnavailableError);
    expect(e.code).toBe('57P01');
    expect(identityErrorOutcome('shadow', 'super_admin')).toBe('skip');
    expect(identityErrorOutcome('shadow', 'crew')).toBe('skip');
    expect(getIdentityStats().identity_errors).toBe(1);
  });

  it('enforce: son bilinen ≤5 dk ise o döner, değilse fırlatır', async () => {
    let fail = false;
    _setIdentityLoader(async (id) => { loads.push(id); if (fail) throw pgErr('53300'); return row('captain'); });
    await getIdentity(U1);
    fail = true;
    vi.setSystemTime(T0 + LAST_KNOWN_MAX_AGE_MS);
    expect((await getIdentity(U1, { mode: 'enforce' })).profileRole).toBe('captain');
    vi.setSystemTime(T0 + LAST_KNOWN_MAX_AGE_MS + 1);
    await expect(getIdentity(U1, { mode: 'enforce' })).rejects.toBeInstanceOf(IdentityUnavailableError);
  });

  it('enforce taze okuma da hata verirse son bilinen kullanılır', async () => {
    let fail = false;
    _setIdentityLoader(async (id) => { loads.push(id); if (fail) throw pgErr('08006'); return row('crew'); });
    await getIdentity(U1);
    fail = true;
    expect((await getIdentity(U1, { fresh: true, mode: 'enforce' })).profileRole).toBe('crew');
  });

  it('enforce, son bilinen yok: JWT SA → allow_sa, diğerleri → unavailable (503)', async () => {
    useRows({ [U1]: pgErr('08006') });
    await expect(getIdentity(U1, { mode: 'enforce', jwtRole: 'super_admin' })).rejects.toBeInstanceOf(IdentityUnavailableError);
    expect(identityErrorOutcome('enforce', 'super_admin')).toBe('allow_sa');
    expect(identityErrorOutcome('enforce', 'partner')).toBe('unavailable');
    expect(identityErrorOutcome('enforce', undefined)).toBe('unavailable');
    expect(ROLE_UNAVAILABLE_BODY).toEqual({ code: 'role_unavailable', message: 'Yetki şu an doğrulanamıyor, tekrar dene.' });
  });

  it('hata kodu güvenli: SQLSTATE değilse unknown; mesaj taşınmaz', async () => {
    useRows({ [U1]: new Error('bağlantı koptu: parola=gizli') });
    const e = await getIdentity(U1).catch((x) => x);
    expect(e).toBeInstanceOf(IdentityUnavailableError);
    expect(e.code).toBe('unknown');
    expect(e.message).not.toMatch(/gizli/);
  });

  it('[rls-gate-error] dakikada en çok 1 satır', () => {
    const err = new IdentityUnavailableError('08006');
    expect(reportIdentityError('rest', err)).toBe(true);
    expect(reportIdentityError('rpc', err)).toBe(false);
    vi.setSystemTime(T0 + 59_999);
    expect(reportIdentityError('fn', err)).toBe(false);
    vi.setSystemTime(T0 + 60_000);
    expect(reportIdentityError('fn', err)).toBe(true);
    const lines = tagged('[rls-gate-error]');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!.slice('[rls-gate-error] '.length))).toEqual({ ts: new Date(T0).toISOString(), where: 'rest', code: '08006' });
  });
});

describe('[rls-role-mismatch]', () => {
  it('JWT rolü DB rolünden farklı → log; aynı kullanıcı 10 dk içinde tekrar yazılmaz', async () => {
    useRows({ [U1]: row('partner') });
    await getIdentity(U1, { jwtRole: 'crew' });
    await getIdentity(U1, { jwtRole: 'crew' });
    vi.setSystemTime(T0 + MISMATCH_EVERY_MS - 1);
    await getIdentity(U1, { jwtRole: 'crew' });
    expect(tagged('[rls-role-mismatch]')).toHaveLength(1);
    vi.setSystemTime(T0 + MISMATCH_EVERY_MS);
    await getIdentity(U1, { jwtRole: 'crew' });
    expect(tagged('[rls-role-mismatch]')).toHaveLength(2);
    expect(getIdentityStats().role_mismatches).toBe(2);
    const line = JSON.parse(tagged('[rls-role-mismatch]')[0]!.slice('[rls-role-mismatch] '.length));
    expect(line).toEqual({ ts: new Date(T0).toISOString(), user: U1, jwt_role: 'crew', db_role: 'partner', active: true, assign_roles: [] });
  });

  it('atama rolü profil rolünden farklı → log (jwtRole verilmese de)', async () => {
    useRows({ [U1]: row('crew', { asg: [{ boat_id: 'b1', role: 'captain' }, { boat_id: 'b2', role: 'crew' }] }) });
    await getIdentity(U1);
    const l = tagged('[rls-role-mismatch]');
    expect(l).toHaveLength(1);
    expect(JSON.parse(l[0]!.slice(20))).toMatchObject({ jwt_role: null, db_role: 'crew', assign_roles: ['captain', 'crew'] });
  });

  it('SA\'nın partner atamaları log üretmez; uyumlu kullanıcı log üretmez', async () => {
    useRows({
      [U1]: row('super_admin', { asg: [{ boat_id: 'b1', role: 'partner' }] }),
      [U2]: row('captain', { asg: [{ boat_id: 'b1', role: 'captain' }] }),
    });
    await getIdentity(U1, { jwtRole: 'super_admin' });
    await getIdentity(U2, { jwtRole: 'captain' });
    expect(tagged('[rls-role-mismatch]')).toHaveLength(0);
  });

  it('pasif kullanıcı: JWT partner, DB partner ama pasif → jwt farkı yok, atama farkı yoksa log yok', async () => {
    useRows({ [U1]: row('partner', { active: false }) });
    await getIdentity(U1, { jwtRole: 'partner' });
    expect(tagged('[rls-role-mismatch]')).toHaveLength(0);
  });

  it('log satırında e-posta/isim yok; rol olmayan JWT değeri yazılmaz', async () => {
    useRows({ [U1]: row('partner') });
    await getIdentity(U1, { jwtRole: 'Foo Bar <x@y.z>' });
    const l = tagged('[rls-role-mismatch]');
    expect(l).toHaveLength(1);
    expect(l[0]).not.toMatch(/@|Foo/);
  });
});
