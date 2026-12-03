/**
 * RLS geçiş katmanı (0019): mod ayrıştırma, kimin shadow/enforce'a girdiği, HEAD = okuma,
 * log için değersiz sorgu biçimi. DB gerekmez.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  parseRlsMode, parseEnforceTables, parseShadowSample, getRlsConfig, decideRls, restOpFor, isEnforcedTable,
  queryShape, shapeFilterValue, compareRows, sanitizeError, sampleShadow, guardsReady, guardState, GuardStateUnknownError, resolveRlsDecision,
  resetGuardCache, GUARDED_TABLES, REQUIRED_GUARD_VERSION, GUARD_MIN_VERSION, restCrudOps, mapRestError, isPkOnlyFilter,
} from '../rls.js';
import { parseQuery } from '../pgrst-parser.js';
import { checkTableAccess } from '../middleware.js';

const as = (role: string) => ({ userId: '00000000-0000-0000-0000-0000000000c1', role, email: 'x@y.z', raw: 'jwt' });

describe('RLS_MODE ayrıştırma', () => {
  it('tanımsız / boş → off (api-vayo ve bugünkü Constantine)', () => {
    expect(parseRlsMode(undefined)).toBe('off');
    expect(parseRlsMode('')).toBe('off');
    expect(parseRlsMode('  ')).toBe('off');
  });

  it('geçerli değerler, büyük/küçük harf ve boşluk duyarsız', () => {
    expect(parseRlsMode('off')).toBe('off');
    expect(parseRlsMode('shadow')).toBe('shadow');
    expect(parseRlsMode(' Shadow ')).toBe('shadow');
    expect(parseRlsMode('ENFORCE')).toBe('enforce');
  });

  it('bilinmeyen değer güvenli tarafa (off) düşer ve bir kez uyarır', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseRlsMode('on')).toBe('off');
    expect(parseRlsMode('on')).toBe('off');
    expect(parseRlsMode('true')).toBe('off');
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('RLS_ENFORCE_TABLES: tanımsız → hiçbiri, * → hepsi, boş → hiçbiri, liste → yalnız onlar', () => {
    expect(parseEnforceTables(undefined)).toEqual(new Set());
    expect(parseEnforceTables('*')).toBe('all');
    expect(parseEnforceTables('')).toEqual(new Set());
    expect(parseEnforceTables(' bookings, expenses ,,tasks ')).toEqual(new Set(['bookings', 'expenses', 'tasks']));
  });

  it('getRlsConfig env okur; shadow zaman aşımı varsayılanı 500 ms, örnekleme 1', () => {
    expect(getRlsConfig({})).toEqual({ mode: 'off', enforceTables: new Set(), shadowTimeoutMs: 500, shadowSample: 1 });
    const c = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings', RLS_SHADOW_TIMEOUT_MS: '500' });
    expect(c.mode).toBe('enforce');
    expect(isEnforcedTable(c, 'bookings')).toBe(true);
    expect(isEnforcedTable(c, 'expenses')).toBe(false);
    expect(c.shadowTimeoutMs).toBe(500);
    expect(getRlsConfig({ RLS_SHADOW_TIMEOUT_MS: 'abc' }).shadowTimeoutMs).toBe(500);
  });

  it('RLS_SHADOW_SAMPLE: 0..1 arası, geçersiz → 1', () => {
    expect(parseShadowSample(undefined)).toBe(1);
    expect(parseShadowSample('')).toBe(1);
    expect(parseShadowSample('0.25')).toBe(0.25);
    expect(parseShadowSample('0')).toBe(0);
    expect(parseShadowSample('5')).toBe(1);
    expect(parseShadowSample('-1')).toBe(0);
    expect(parseShadowSample('abc')).toBe(1);
    const half = getRlsConfig({ RLS_SHADOW_SAMPLE: '0.5' });
    expect(sampleShadow(half, () => 0.49)).toBe(true);
    expect(sampleShadow(half, () => 0.5)).toBe(false);
    expect(sampleShadow(getRlsConfig({ RLS_SHADOW_SAMPLE: '0' }), () => 0)).toBe(false);
    expect(sampleShadow(getRlsConfig({}), () => 0.999)).toBe(true);
  });
});

describe('decideRls: kim shadow / enforce yoluna girer', () => {
  const off = getRlsConfig({});
  const shadow = getRlsConfig({ RLS_MODE: 'shadow' });
  const enforceAll = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' });
  const enforceUnset = getRlsConfig({ RLS_MODE: 'enforce' });
  const enforceSome = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'bookings' });
  const enforceNone = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '' });

  it('off modda herkes bugünkü yolda', () => {
    for (const r of ['super_admin', 'partner', 'accountant', 'captain', 'crew', 'member', 'authenticated', 'service_role']) {
      expect(decideRls(off, 'bookings', as(r)), r).toBe('off');
    }
    expect(decideRls(off, 'public_boats', undefined)).toBe('off');
  });

  it('shadow: super_admin ve service_role atlanır, anonim atlanır, diğer herkes shadow', () => {
    expect(decideRls(shadow, 'bookings', as('super_admin'))).toBe('off');
    expect(decideRls(shadow, 'bookings', as('service_role'))).toBe('off');
    expect(decideRls(shadow, 'public_boats', undefined)).toBe('off');
    for (const r of ['partner', 'accountant', 'captain', 'crew', 'member', 'authenticated']) {
      expect(decideRls(shadow, 'bookings', as(r)), r).toBe('shadow');
    }
  });

  it('enforce: listedeki tabloda enforce (super_admin de; rolü DB doğrular), service_role asla', () => {
    expect(decideRls(enforceAll, 'expenses', as('captain'))).toBe('enforce');
    expect(decideRls(enforceAll, 'expenses', as('super_admin'))).toBe('enforce');
    expect(decideRls(enforceAll, 'expenses', as('service_role'))).toBe('off');
    expect(decideRls(enforceAll, 'public_boats', undefined)).toBe('off');
  });

  it('enforce: listede olmayan tablo shadow\'da kalır (super_admin yine atlanır)', () => {
    expect(decideRls(enforceSome, 'bookings', as('crew'))).toBe('enforce');
    expect(decideRls(enforceSome, 'expenses', as('crew'))).toBe('shadow');
    expect(decideRls(enforceSome, 'expenses', as('super_admin'))).toBe('off');
    expect(decideRls(enforceNone, 'bookings', as('crew'))).toBe('shadow');
  });

  it('enforce + RLS_ENFORCE_TABLES tanımsız → hiçbir tablo enforce edilmez (shadow)', () => {
    expect(decideRls(enforceUnset, 'bookings', as('crew'))).toBe('shadow');
    expect(decideRls(enforceUnset, 'extras', as('partner'))).toBe('shadow');
    expect(decideRls(enforceUnset, 'extras', as('super_admin'))).toBe('off');
  });
});

describe('guard kapısı (app_guard_version) ve örnekleme', () => {
  const enforceAll = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' });

  it('guard tabloları listesi', () => {
    // 0020 (guard v2): agency_requests + time_off eklendi → 9 tablo
    // 0023 (guard v3): activity_events eklendi → 10 tablo; temel sürüm 2 kalır, activity_events 3 ister
    for (const t of ['bookings', 'expenses', 'tasks', 'profiles', 'notifications', 'breakdowns', 'boat_assignments', 'agency_requests', 'time_off', 'activity_events']) {
      expect(GUARDED_TABLES.has(t), t).toBe(true);
    }
    expect(GUARDED_TABLES.has('extras')).toBe(false);
    expect(GUARDED_TABLES.size).toBe(10);
    expect(REQUIRED_GUARD_VERSION).toBe(2);
    expect(GUARD_MIN_VERSION).toEqual({ activity_events: 3 });
    for (const t of Object.keys(GUARD_MIN_VERSION)) expect(GUARDED_TABLES.has(t), t).toBe(true);
  });

  it('0019 DB (guard sürümü 1) guard v2 isteyen kod için hazır DEĞİL → guard tabloları shadow', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetGuardCache();
    expect(await guardsReady(async () => 1, 1000)).toBe(false);
    resetGuardCache();
    expect(await resolveRlsDecision(getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' }), 'time_off', as('crew'), async () => 1)).toBe('shadow');
    resetGuardCache();
    expect(await resolveRlsDecision(getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' }), 'agency_requests', as('partner'), async () => 2)).toBe('enforce');
    resetGuardCache();
    warn.mockRestore();
  });

  it('0023: activity_events tablo başına guard 3 ister; guard 2 DB\'de yalnız o tablo shadow, diğerleri enforce (SA → off)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' });
    resetGuardCache();
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 2)).toBe('shadow');
    expect(await resolveRlsDecision(cfg, 'bookings', as('partner'), async () => 2)).toBe('enforce');      // önbellek: aynı sürüm
    expect(await resolveRlsDecision(cfg, 'activity_events', as('super_admin'), async () => 2)).toBe('off');
    expect(warn.mock.calls.some((c) => /activity_events HAZIR DEĞİL \(app_guard_version < 3\)/.test(String(c[0])))).toBe(true);
    resetGuardCache();
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 3)).toBe('enforce');
    expect(await resolveRlsDecision(cfg, 'time_off', as('crew'), async () => 3)).toBe('enforce');
    resetGuardCache();
    // guard 1: hepsi shadow
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 1)).toBe('shadow');
    expect(await resolveRlsDecision(cfg, 'bookings', as('partner'), async () => 1)).toBe('shadow');
    resetGuardCache();
    // varsayılan required = REQUIRED_GUARD_VERSION (belge deposu ve 9 tablo için 2 yeter)
    expect(await guardsReady(async () => 2, 1000)).toBe(true);
    expect(await guardsReady(async () => 2, 1000, 3)).toBe(false);   // aynı önbellek, daha yüksek istek
    // geçici hata, hiç bilinmiyorsa: her sürüm isteği için enforce sürer
    resetGuardCache();
    const transient = async () => { throw Object.assign(new Error('timeout'), { code: '57014' }); };
    expect(await guardsReady(transient, 1000, 3)).toBe(true);
    resetGuardCache();
    warn.mockRestore();
  });

  it('REG-2: sürüm hiç okunamadıysa (soğuk başlangıç + geçici hata) activity_events YAZMASI GuardStateUnknownError; okuma ve diğer tablolar enforce', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cfg = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' });
    const transient = async () => { throw Object.assign(new Error('timeout'), { code: '57014' }); };
    const rnd = () => 0;
    resetGuardCache();
    await expect(resolveRlsDecision(cfg, 'activity_events', as('partner'), transient, rnd, 'write')).rejects.toBeInstanceOf(GuardStateUnknownError);
    // 5 sn penceresinde (önbellekte "bilinmiyor") de aynı
    await expect(resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 2, rnd, 'write')).rejects.toBeInstanceOf(GuardStateUnknownError);
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), transient, rnd, 'read')).toBe('enforce');
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), transient)).toBe('enforce');           // varsayılan op = read
    expect(await resolveRlsDecision(cfg, 'bookings', as('crew'), transient, rnd, 'write')).toBe('enforce');      // temel sürüm: kapalı başarısızlık aynen
    expect(await resolveRlsDecision(cfg, 'activity_events', as('super_admin'), transient, rnd, 'write')).toBe('enforce');
    expect(await guardState(transient, Date.now())).toBe('unknown');
    expect(await guardsReady(transient, Date.now(), 3)).toBe(true);                                              // docs/config uyumu
    // sürüm okununca karar netleşir: 2 → shadow, 3 → enforce
    resetGuardCache();
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 2, rnd, 'write')).toBe('shadow');
    resetGuardCache();
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), async () => 3, rnd, 'write')).toBe('enforce');
    // bilinen durumda geçici hata: son durum korunur (bilinmiyor DEĞİL)
    expect(await resolveRlsDecision(cfg, 'activity_events', as('partner'), transient, rnd, 'write')).toBe('enforce');
    expect(await guardState(transient, Date.now() + 61_000, 3)).toBe('ready');
    resetGuardCache();
    // shadow kipinde hiç sorulmaz
    expect(await resolveRlsDecision(getRlsConfig({ RLS_MODE: 'shadow' }), 'activity_events', as('partner'), transient, rnd, 'write')).toBe('shadow');
    resetGuardCache();
    warn.mockRestore();
  });

  it('guardsReady: sürüm >= 2 → true; yok/küçük/hata → false; 60 sn önbellek', async () => {
    resetGuardCache();
    expect(await guardsReady(async () => 2, 1000)).toBe(true);
    expect(await guardsReady(async () => 0, 2000)).toBe(true);          // önbellekte
    expect(await guardsReady(async () => 0, 1000 + 61_000)).toBe(false); // süre doldu
    resetGuardCache();
    // Fonksiyon gerçekten yok (42883) → hazır değil
    expect(await guardsReady(async () => { throw Object.assign(new Error('function app_guard_version() does not exist'), { code: '42883' }); })).toBe(false);
    resetGuardCache();
    expect(await guardsReady(async () => null)).toBe(false);
    resetGuardCache();
  });

  it('guardsReady kapalı başarısızlık: geçici hata kısıtları kaldırmaz', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetGuardCache();
    const transient = async () => { throw Object.assign(new Error('timeout'), { code: '57014' }); };
    // Hiç bilinmiyorsa: enforce sürer
    expect(await guardsReady(transient, 1000)).toBe(true);
    // Hazır bilinen durumda geçici hata: hazır kalır
    resetGuardCache();
    expect(await guardsReady(async () => 2, 1000)).toBe(true);
    expect(await guardsReady(transient, 1000 + 61_000)).toBe(true);
    // 5 sn sonra yeniden dener; sürüm gerçekten küçükse shadow'a düşer
    expect(await guardsReady(async () => 0, 1000 + 61_000 + 6_000)).toBe(false);
    // Hazır değil bilinirken geçici hata: hazır değil kalır
    expect(await guardsReady(transient, 1000 + 61_000 + 6_000 + 61_000)).toBe(false);
    // Durum değişimi loglanır
    expect(warn.mock.calls.some((c) => String(c[0]).includes('HAZIR DEĞİL'))).toBe(true);
    resetGuardCache();
    warn.mockRestore();
  });

  it('guard yoksa guard tabloları shadow\'a düşer (SA → off), diğer tablolar enforce', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetGuardCache();
    const none = async () => null;
    expect(await resolveRlsDecision(enforceAll, 'bookings', as('captain'), none)).toBe('shadow');
    expect(await resolveRlsDecision(enforceAll, 'profiles', as('super_admin'), none)).toBe('off');
    expect(await resolveRlsDecision(enforceAll, 'extras', as('captain'), none)).toBe('enforce');
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('HAZIR DEĞİL')).length).toBe(1);
    resetGuardCache();
    expect(await resolveRlsDecision(enforceAll, 'bookings', as('captain'), async () => 2)).toBe('enforce');
    resetGuardCache();
    warn.mockRestore();
  });

  it('örnekleme yalnız shadow kararını etkiler', async () => {
    resetGuardCache();
    const sh = getRlsConfig({ RLS_MODE: 'shadow', RLS_SHADOW_SAMPLE: '0.1' });
    expect(await resolveRlsDecision(sh, 'bookings', as('crew'), async () => 2, () => 0.05)).toBe('shadow');
    expect(await resolveRlsDecision(sh, 'bookings', as('crew'), async () => 2, () => 0.5)).toBe('off');
    const en = getRlsConfig({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'extras', RLS_SHADOW_SAMPLE: '0' });
    expect(await resolveRlsDecision(en, 'extras', as('crew'), async () => 2, () => 0.5)).toBe('enforce');
    expect(await resolveRlsDecision(en, 'bookings', as('crew'), async () => 2, () => 0.5)).toBe('off');
    resetGuardCache();
  });
});

describe('HEAD = okuma (rest.ts kapı işlemi)', () => {
  it('restOpFor', () => {
    expect(restOpFor('GET')).toBe('read');
    expect(restOpFor('HEAD')).toBe('read');
    for (const m of ['POST', 'PATCH', 'DELETE', 'PUT']) expect(restOpFor(m), m).toBe('write');
  });

  it('anonim HEAD public_boats artık izinli; yönetici HEAD deleted_records izinli; yazma yine kapalı', () => {
    expect(checkTableAccess('public_boats', restOpFor('HEAD')).ok).toBe(true);
    expect(checkTableAccess('deleted_records', restOpFor('HEAD'), as('super_admin') as never).ok).toBe(true);
    expect(checkTableAccess('deleted_records', restOpFor('HEAD'), as('captain') as never).ok).toBe(false);
    expect(checkTableAccess('deleted_records', restOpFor('POST'), as('super_admin') as never).ok).toBe(false);
    expect(checkTableAccess('bookings', restOpFor('HEAD')).ok).toBe(false);
  });
});

describe('restCrudOps (SPEC-P7 §2.4)', () => {
  it('yöntem + Prefer → kapı işlemleri', () => {
    expect(restCrudOps('GET', '')).toEqual(['select']);
    expect(restCrudOps('HEAD', 'count=exact')).toEqual(['select']);
    expect(restCrudOps('PATCH', 'return=representation')).toEqual(['update']);
    expect(restCrudOps('DELETE', '')).toEqual(['delete']);
    expect(restCrudOps('POST', '')).toEqual(['insert']);
    expect(restCrudOps('POST', 'return=representation,resolution=merge-duplicates')).toEqual(['insert', 'update']);
    expect(restCrudOps('POST', 'resolution=ignore-duplicates')).toEqual(['insert']);
    for (const m of ['PUT', 'OPTIONS', 'TRACE', 'get']) expect(restCrudOps(m, ''), m).toBeNull();
  });
});

describe('mapRestError (SPEC-P7 §5.2)', () => {
  const enforce = { mode: 'enforce' as const };
  it('off / shadow: bugünkü 400 rest_error (42501 dahil, mesaj aynen)', () => {
    const e = Object.assign(new Error('permission denied for table bookings'), { code: '42501' });
    for (const mode of ['off', 'shadow'] as const) {
      expect(mapRestError(e, { mode })).toEqual({ status: 400, body: { message: 'permission denied for table bookings', code: 'rest_error' } });
    }
    expect(mapRestError(Object.assign(new Error('dup'), { code: '23505' }), enforce)).toEqual({ status: 400, body: { message: 'dup', code: 'rest_error' } });
  });

  it('enforce + 42501: exec_stmt_raise mesajı geçer; kısıt yalnız crm_(guard|rpc|gate)_*; column yalnız tanımlayıcı', () => {
    expect(mapRestError({ code: '42501', routine: 'exec_stmt_raise', message: 'Tayfa fiyat değiştiremez.', constraint_name: 'crm_guard_bookings_q2_columns', column_name: 'price' }, enforce))
      .toEqual({ status: 403, body: { code: 'forbidden', message: 'Tayfa fiyat değiştiremez.', constraint: 'crm_guard_bookings_q2_columns', column: 'price' } });
    expect(mapRestError({ code: '42501', routine: 'exec_stmt_raise', message: 'm', constraint_name: 'crm_guard_x', column_name: 'a b' }, enforce).body)
      .toEqual({ code: 'forbidden', message: 'm', constraint: 'crm_guard_x' });
    expect(mapRestError({ code: '42501', routine: 'exec_stmt_raise', message: 'm', constraint_name: 'bookings_pkey', column_name: 'id' }, enforce).body)
      .toEqual({ code: 'forbidden', message: 'm' });
  });

  it('enforce + 42501 çekirdek: RLS → "Bu kayıt için yetkin yok.", grant → "Yetki yok."; iç ad sızmaz', () => {
    const rls = mapRestError({ code: '42501', routine: 'ExecWithCheckOptions', message: 'new row violates row-level security policy for table "bookings"' }, enforce);
    expect(rls).toEqual({ status: 403, body: { code: 'forbidden', message: 'Bu kayıt için yetkin yok.' } });
    const grant = mapRestError({ code: '42501', routine: 'aclcheck_error', message: 'permission denied for table boat_google_credentials' }, enforce);
    expect(grant).toEqual({ status: 403, body: { code: 'forbidden', message: 'Yetki yok.' } });
    expect(JSON.stringify([rls, grant])).not.toMatch(/bookings|boat_google|çağrılamaz/);
  });
});

describe('isPkOnlyFilter (SPEC-P7 §5.3)', () => {
  const pk = (q: string) => isPkOnlyFilter(parseQuery(new URL(`http://x/rest/v1/t?${q}`)));
  it('yalnız tek id eq/in filtresi', () => {
    expect(pk('id=eq.a')).toBe(true);
    expect(pk('id=in.(a,b)')).toBe(true);
    expect(pk('select=*&id=eq.a')).toBe(true);
    expect(pk('id=eq.a&guest_name=eq.Y')).toBe(false);
    expect(pk('id=neq.a')).toBe(false);
    expect(pk('id=not.eq.a')).toBe(false);
    expect(pk('boat_id=eq.a')).toBe(false);
    expect(pk('id=eq.a&or=(x.eq.1,y.eq.2)')).toBe(false);
    expect(pk('and=(id.eq.a)')).toBe(true);    // and grubu düz filtreye açılır: tek id filtresi
    expect(pk('')).toBe(false);
  });
});

describe('queryShape: log için değersiz sorgu', () => {
  it('filtre değerleri ? olur, sütun ve operatör kalır', () => {
    const sp = new URLSearchParams('select=id,guest_name&guest_name=ilike.*Ahmet Yılmaz*&boat_id=eq.000000b0-0000-0000-0000-00000000000a&order=date.desc&limit=50&offset=10');
    const s = queryShape(sp);
    expect(s).toBe('select=id,guest_name&guest_name=ilike.?&boat_id=eq.?&order=date.desc&limit=50&offset=10');
    expect(s).not.toContain('Ahmet');
    expect(s).not.toContain('000000b0');
  });

  it('or/and grupları, in, is, not', () => {
    const sp = new URLSearchParams();
    sp.set('or', '(company_name.ilike.%jolly%,primary_contact_email.ilike.%a@b.c%)');
    sp.set('status', 'in.(new,contacted,won)');
    sp.set('deleted_at', 'is.null');
    sp.set('phone', 'not.eq.+90555');
    const s = queryShape(sp);
    expect(s).toBe('or=(company_name.ilike.?,primary_contact_email.ilike.?)&status=in.(?x3)&deleted_at=is.null&phone=not.eq.?');
    expect(s).not.toMatch(/jolly|a@b|555|contacted/);
  });

  it('virgüllü değer gruptan taşsa bile değer sızmaz', () => {
    const sp = new URLSearchParams();
    sp.set('or', '(guest_name.ilike.*Ali, Veli*,contact.eq.secret)');
    const s = queryShape(sp);
    expect(s).not.toMatch(/Ali|Veli|secret/);
  });

  it('shapeFilterValue kenar durumları', () => {
    expect(shapeFilterValue('Ahmet')).toBe('?');
    expect(shapeFilterValue('is.drop table')).toBe('is.?');
    expect(shapeFilterValue('in.()')).toBe('in.(?x0)');
    expect(shapeFilterValue('EQ.x')).toBe('?');
  });

  it('yalnız bilinen PostgREST operatörleri kalır; değer parçası operatör sanılmaz', () => {
    expect(shapeFilterValue('ahmet.yilmaz')).toBe('?');            // "ahmet" operatör değil
    expect(shapeFilterValue('not.mehmet.x')).toBe('not.?');
    expect(shapeFilterValue('eq(any).{a,b}')).toBe('eq(any).?');
    expect(shapeFilterValue('ilike(all).{a}')).toBe('ilike(all).?');
    expect(shapeFilterValue('foo(any).x')).toBe('?');
    for (const op of ['neq', 'gte', 'lte', 'like', 'match', 'imatch', 'fts', 'cs', 'cd', 'ov', 'isdistinct']) {
      expect(shapeFilterValue(`${op}.secret`), op).toBe(`${op}.?`);
    }
    const sp = new URLSearchParams();
    sp.set('or', '(guest_name.ilike.*a*,ali.veli.x,contact.zz.secret)');
    sp.set('boats.name', 'eq.Gizli');
    const s = queryShape(sp);
    expect(s).toBe('or=(guest_name.ilike.?,?,?)&boats.name=eq.?');
    expect(s).not.toMatch(/ali|veli|secret|Gizli|zz/);
  });
});

describe('compareRows ve sanitizeError', () => {
  it('id çoklu kümesi: eksik ve fazla sayılır', () => {
    expect(compareRows([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }, { id: 'b' }])).toEqual({ same: true, by: 'id', missing: 0, extra: 0 });
    expect(compareRows([{ id: 'a' }, { id: 'b' }], [{ id: 'a' }])).toEqual({ same: false, by: 'id', missing: 1, extra: 0 });
    expect(compareRows([{ id: 'a' }], [{ id: 'c' }])).toEqual({ same: false, by: 'id', missing: 1, extra: 1 });
    expect(compareRows([{ id: 'a' }, { id: 'a' }], [{ id: 'a' }])).toEqual({ same: false, by: 'id', missing: 1, extra: 0 });
  });

  it('id yoksa satır özetleri (çoklu küme) karşılaştırılır; aynı sayı farklı içerik = fark', () => {
    expect(compareRows([{ n: 1 }, { n: 2 }], [{ n: 2 }, { n: 1 }])).toEqual({ same: true, by: 'hash', missing: 0, extra: 0 });
    expect(compareRows([{ n: 1 }, { n: 2 }], [{ n: 3 }, { n: 4 }])).toEqual({ same: false, by: 'hash', missing: 2, extra: 2 });
    expect(compareRows([{ n: 1 }, { n: 1 }], [{ n: 1 }])).toEqual({ same: false, by: 'hash', missing: 1, extra: 0 });
    expect(compareRows([{ n: 1 }], [])).toEqual({ same: false, by: 'hash', missing: 1, extra: 0 });
    // anahtar sırası ve Date
    const d = new Date('2026-12-01T10:00:00Z');
    expect(compareRows([{ a: 1, t: d }], [{ t: new Date(d.getTime()), a: 1 }]).same).toBe(true);
  });

  it('hata: yalnız SQLSTATE + ad alanları; mesaj/RAISE metni hiç taşınmaz', () => {
    const e = sanitizeError({ code: '23505', message: 'duplicate key value violates unique constraint "x" Key (email)=(a@b.c) already exists', constraint_name: 'profiles_email_key', table_name: 'profiles', detail: 'Key (email)=(a@b.c)' });
    expect(e).toEqual({ code: '23505', kind: 'other', table: 'profiles', constraint: 'profiles_email_key' });
    expect(JSON.stringify(e)).not.toContain('a@b.c');
    const rls = sanitizeError({ code: '42501', message: 'new row violates row-level security policy for table "bookings"' });
    expect(rls).toEqual({ code: '42501', kind: 'rls_policy' });
    const guard = sanitizeError({ code: '42501', message: 'Yetki yok: Ahmet Bey fiyatı 999', constraint_name: 'crm_guard_bookings_q2_columns', column_name: 'total_price' });
    expect(guard).toEqual({ code: '42501', kind: 'guard', constraint: 'crm_guard_bookings_q2_columns', column: 'total_price' });
    expect(JSON.stringify(guard)).not.toMatch(/Ahmet|999/);
    expect(sanitizeError({ code: '42501', message: 'permission denied for table deleted_records' })).toEqual({ code: '42501', kind: 'permission' });
    expect(sanitizeError({ code: '57014', message: 'canceling statement due to statement timeout' }).kind).toBe('timeout');
    expect(sanitizeError({ code: '22P02', message: 'invalid input syntax for type uuid: "Ahmet"' })).toEqual({ code: '22P02', kind: 'other' });
    // ad alanı değer gibi görünüyorsa (boşluk, @, tırnak) atılır
    expect(sanitizeError({ code: '23514', constraint_name: 'a b@c', table_name: "x'y" })).toEqual({ code: '23514', kind: 'other' });
    expect(sanitizeError(new Error("x 'gizli' y")).code).toBe('unknown');
    expect(JSON.stringify(sanitizeError(new Error("x 'gizli' y")))).not.toContain('gizli');
    expect(sanitizeError('çıplak').code).toBe('unknown');
    expect(sanitizeError({ code: 'DROP TABLE' }).code).toBe('unknown');
  });
});
