/**
 * SPEC-DOCS §12.2 yapılandırma / hazırlık (T-CFG-01…04) + bayrak ayrıştırma (T-OFF-04 birim).
 * Geçici dizinler (mkdtemp); /var, /etc altında hiçbir şey oluşturulmaz. DB yoklaması sahte.
 * Zaman göreli (sahte now); gerçek saate bağlı bekleme yok.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  authzInputsEnforced, checkReadiness, createReadiness, docsFlagOn, parseDocsConfig, resetDocsFlagWarning,
  DOCS_AUTHZ_EXTRA,
  READINESS_RETRY_MS, type DbProbe, type DbProbeResult,
} from '../docs/config.js';
import { writeCanaryFile } from '../docs/blobstore.js';
import { parseKeyring } from '../docs/keyring.js';
import { DOCS_ROUTES, registerDocsRoutes } from '../docs/routes.js';

const UID = process.getuid?.() ?? 0;
const SA = '00000000-0000-4000-8000-0000000000a1';
const ENFORCE4 = 'expenses,breakdowns,boat_assignments,profiles';
/** Dört yetki girdisi tablosu + DOCS_AUTHZ_EXTRA (T-AZ-14 envanteri: recurring_expense_templates). */
const ENFORCE_OK = `${ENFORCE4},recurring_expense_templates`;
const DB_OK: DbProbeResult = { docsTable: true, guardVersion: 2, crmRestUsage: false };
const probeOf = (r: Partial<DbProbeResult> = {}): DbProbe => async () => ({ ...DB_OK, ...r });

const b64 = (b: Buffer) => b.toString('base64');

interface Fx { root: string; keyDir: string; keyringFile: string; k1: Buffer; env: Record<string, string | undefined> }
const cleanup: string[] = [];

async function fixture(): Promise<Fx> {
  const root = await mkdtemp(path.join(tmpdir(), 'docs-cfg-'));
  const keyDir = await mkdtemp(path.join(tmpdir(), 'docs-key-'));
  cleanup.push(root, keyDir);
  await chmod(root, 0o700);
  await mkdir(path.join(root, 'objects'), { mode: 0o700 });
  await mkdir(path.join(root, 'tmp'), { mode: 0o700 });
  const k1 = randomBytes(32);
  const keyringFile = path.join(keyDir, 'keyring');
  await writeFile(keyringFile, `1:${b64(k1)}\n`, { mode: 0o600 });
  await writeCanaryFile(root, 1, k1);
  return {
    root, keyDir, keyringFile, k1,
    env: {
      DOCS_STORE: 'on', DOCS_DIR: root, DOCS_KEYRING_FILE: keyringFile, DOCS_KEK_ID: '1',
      RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE_OK,
    },
  };
}

let logs: string[] = [];
beforeEach(() => {
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of cleanup.splice(0)) await rm(d, { recursive: true, force: true });
});

async function stepOf(env: Fx['env'], probe: DbProbe = probeOf()) {
  const r = await checkReadiness({ env, dbProbe: probe, expectedUid: UID });
  return r.ok ? 'ok' : r.step;
}

/** Sahte kimlikle küçük bir app: tüm 8 uç + API'nin "ayakta" olduğunu gösteren /health. */
function mkApp(env: Fx['env'], probe: DbProbe = probeOf(), clock = { t: 1_000_000 }) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const role = c.req.header('x-test-role');
    if (role) c.set('auth', { userId: c.req.header('x-test-uid') ?? SA, email: 'sa@test.invalid', role, raw: '' });
    await next();
  });
  const readiness = createReadiness({ env, dbProbe: probe, now: () => clock.t, expectedUid: UID });
  registerDocsRoutes(app, { env, sql: () => { throw new Error('sql çağrılmamalı'); }, now: () => clock.t, readiness });
  app.get('/health', (c) => c.json({ status: 'ok' }));
  return { app, clock };
}

const ID = '00000000-0000-4000-8000-0000000000d1';
function routeUrl(path: string): string {
  return path.replace(':id', ID) + (path === '/docs/v1/files' ? `?parent_kind=expense&parent_id=${ID}&kind=receipt` : '');
}
async function all8(app: Hono, role = 'super_admin') {
  const out: Array<{ s: number; b: any }> = [];
  for (const r of DOCS_ROUTES) {
    const res = await app.request(routeUrl(r.path), { method: r.method, headers: { 'x-test-role': role } });
    out.push({ s: res.status, b: await res.json() });
  }
  return out;
}
async function expectAll503(app: Hono) {
  for (const x of await all8(app)) {
    expect(x.s).toBe(503);
    expect(x.b).toEqual({ code: 'docs_unavailable', message: 'Belge deposu şu an kullanılamıyor.' });
  }
  const h = await app.request('/health');
  expect(h.status).toBe(200);
}
const notReadyLines = () => logs.filter((l) => l.startsWith('[docs] hazır değil:'));

// ─────────────────────────────────────────────────────────────────────────────

describe('docsFlagOn (T-OFF-04 birim)', () => {
  beforeEach(() => resetDocsFlagWarning());
  it("yalnız tam 'on' açar", () => {
    expect(docsFlagOn({ DOCS_STORE: 'on' })).toBe(true);
    for (const v of [undefined, '', 'ON', ' on', 'on ', 'yes', '1', 'off', 'true']) expect(docsFlagOn({ DOCS_STORE: v })).toBe(false);
  });
  it('tanımsız ve off → log yok; bilinmeyen değer → aynı değer için tek satır', () => {
    docsFlagOn({});
    docsFlagOn({ DOCS_STORE: 'off' });
    expect(logs).toEqual([]);
    docsFlagOn({ DOCS_STORE: 'yes' });
    docsFlagOn({ DOCS_STORE: 'yes' });
    expect(logs).toEqual(['[docs] bilinmeyen DOCS_STORE değeri → kapalı']);
  });
});

describe('T-CFG-01 anahtarlık', () => {
  it('geçerli kurulum → hazır; status 200 şartname alanlarıyla', async () => {
    const fx = await fixture();
    expect(await stepOf(fx.env)).toBe('ok');
    const { app } = mkApp(fx.env);
    const res = await app.request('/docs/v1/status', { headers: { 'x-test-role': 'crew', 'x-test-uid': '00000000-0000-4000-8000-0000000000c1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, private, max-age=0');
    expect(await res.json()).toEqual({
      enabled: true, version: 1, max_bytes: 15728640,
      types: ['image/jpeg', 'image/png', 'application/pdf'], parents: ['expense', 'breakdown'],
      max_files: { expense: 10, breakdown: 5 }, image_reencode: 'off', scanner: 'off',
    });
    expect(notReadyLines()).toEqual([]);
  });

  const cases: Array<[string, (fx: Fx) => Promise<void>, string]> = [
    ['anahtarlık yok', async (fx) => { await rm(fx.keyringFile); }, 'keyring'],
    ['mod 0644', async (fx) => { await chmod(fx.keyringFile, 0o644); }, 'keyring'],
    ['mod 0640', async (fx) => { await chmod(fx.keyringFile, 0o640); }, 'keyring'],
    ['kısa anahtar (16 bayt)', async (fx) => { await writeFile(fx.keyringFile, `1:${b64(randomBytes(16))}\n`); }, 'keyring'],
    ['bozuk base64', async (fx) => { await writeFile(fx.keyringFile, `1:${'!'.repeat(43)}=\n`); }, 'keyring'],
    ['boş dosya', async (fx) => { await writeFile(fx.keyringFile, '\n'); }, 'keyring'],
    ['tekrarlanan id', async (fx) => { await writeFile(fx.keyringFile, `1:${b64(fx.k1)}\n1:${b64(fx.k1)}\n`); }, 'keyring'],
    ['DOCS_KEK_ID tanımsız (varsayılan yok)', async (fx) => { delete fx.env.DOCS_KEK_ID; }, 'kek_id'],
    ['DOCS_KEK_ID boş', async (fx) => { fx.env.DOCS_KEK_ID = ''; }, 'kek_id'],
    ['DOCS_KEK_ID anahtarlıkta yok', async (fx) => { fx.env.DOCS_KEK_ID = '5'; }, 'kek_id'],
  ];
  for (const [name, mutate, step] of cases) {
    it(`${name} → tüm uçlar 503, API ayakta, log '${step}'`, async () => {
      const fx = await fixture();
      await mutate(fx);
      expect(await stepOf(fx.env)).toBe(step);
      logs = [];
      const { app } = mkApp(fx.env);
      await expectAll503(app);
      expect(notReadyLines()).toEqual([`[docs] hazır değil: ${step}`]);   // 8 istek, tek satır
      expect(logs.join('\n')).not.toContain(fx.keyringFile);
    });
  }

  it('parseKeyring: biçim dışı satırlar reddedilir, boş satırlar yok sayılır', () => {
    const k = b64(randomBytes(32));
    expect([...parseKeyring(`\n1:${k}\n\n2:${k}\r\n`).keys()]).toEqual([1, 2]);
    for (const bad of [`01:${k}`, `0:${k}`, `32768:${k}`, ` 1:${k}`, `1: ${k}`, `x:${k}`, `1${k}`, `# yorum\n1:${k}`]) {
      expect(() => parseKeyring(bad), bad).toThrow();
    }
  });
});

describe('T-CFG-02 dizin ve boyut', () => {
  for (const [name, dir] of [['/var/www altı', '/var/www/storage/x'], ['kök', '/'], ['göreli', 'docs-rel/x'], ['/var/www kendisi', '/var/www']] as const) {
    it(`DOCS_DIR ${name} → 503 'dir'`, async () => {
      const fx = await fixture();
      fx.env.DOCS_DIR = dir;
      expect(await stepOf(fx.env)).toBe('dir');
      await expectAll503(mkApp(fx.env).app);
    });
  }
  it("DOCS_DIR mod 0755 / objects yok / tmp yok → 'dir'", async () => {
    const fx = await fixture();
    await chmod(fx.root, 0o755);
    expect(await stepOf(fx.env)).toBe('dir');
    await chmod(fx.root, 0o700);
    await rmdir(path.join(fx.root, 'tmp'));
    expect(await stepOf(fx.env)).toBe('dir');
    await mkdir(path.join(fx.root, 'tmp'), { mode: 0o700 });
    await chmod(path.join(fx.root, 'objects'), 0o750);
    expect(await stepOf(fx.env)).toBe('dir');
  });
  it("DOCS_MAX_BYTES=20971520 → 503 'max_bytes'; 15728640 ve altı geçer", async () => {
    const fx = await fixture();
    fx.env.DOCS_MAX_BYTES = '20971520';
    expect(await stepOf(fx.env)).toBe('max_bytes');
    logs = [];
    await expectAll503(mkApp(fx.env).app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: max_bytes']);
    fx.env.DOCS_MAX_BYTES = '15728641';
    expect(await stepOf(fx.env)).toBe('max_bytes');
    fx.env.DOCS_MAX_BYTES = 'abc';
    expect(await stepOf(fx.env)).toBe('max_bytes');
    fx.env.DOCS_MAX_BYTES = '15728640';
    expect(await stepOf(fx.env)).toBe('ok');
    fx.env.DOCS_MAX_BYTES = '1048576';
    expect(await stepOf(fx.env)).toBe('ok');
  });
  it("DOCS_IMAGE_REENCODE=im: work/ yok, mod 0755 ya da sahibi yanlış → 'dir'; nobody 0700 → hazır (§3.1)", async () => {
    const fx = await fixture();
    const env = { ...fx.env, DOCS_IMAGE_REENCODE: 'im' };
    const step = async (workUid: number) => {
      const r = await checkReadiness({ env, dbProbe: probeOf(), expectedUid: UID, workUid });
      return r.ok ? 'ok' : r.step;
    };
    expect(await step(UID)).toBe('dir');                         // work/ yok
    await mkdir(path.join(fx.root, 'work'), { mode: 0o755 });
    expect(await step(UID)).toBe('dir');                         // mod
    await chmod(path.join(fx.root, 'work'), 0o700);
    expect(await step(UID + 1)).toBe('dir');                     // sahibi
    expect(await step(UID)).toBe('ok');
    expect(await stepOf(fx.env)).toBe('ok');                     // eklenti kapalıyken work/ aranmaz
  });
  it("geçersiz sayısal/seçenekli env → 'config'", async () => {
    const fx = await fixture();
    for (const [k, v] of [['DOCS_MIN_FREE_MB', '-1'], ['DOCS_SCANNER', 'yes'], ['DOCS_IMAGE_REENCODE', 'on'], ['DOCS_SCANNER_FAIL', 'x'], ['DOCS_AUDIT_IP', '1']] as const) {
      const env = { ...fx.env, [k]: v };
      expect(await stepOf(env), k).toBe('config');
    }
  });
  it('parseDocsConfig varsayılanları (§2.1)', () => {
    const c = parseDocsConfig({});
    expect(c).toMatchObject({
      dir: '/var/lib/constantine-docs', keyringFile: '/etc/constantine-docs/keyring', kekIdRaw: undefined,
      maxBytes: 15728640, minFreeMb: 4096, maxTotalMb: 3072, userTrashMb: 256, maxTrashMb: 1024,
      retentionDays: 30, mirrorDir: '/var/backups/constantine-docs/mirror', mirrorKeepDays: 14,
      imageReencode: 'off', scanner: 'off', scannerSocket: '/run/clamav/clamd.ctl', scannerFail: 'closed', auditIp: false,
    });
  });
});

describe('T-CFG-03 canary ve yeniden deneme', () => {
  it('canary bozuk → 503; 60 sn memo, sonra yeniden ölçülür', async () => {
    const fx = await fixture();
    const cp = path.join(fx.root, 'canary.1.cyd');
    const good = await import('node:fs/promises').then((m) => m.readFile(cp));
    const bad = Buffer.from(good); bad[bad.length - 1]! ^= 0x01;
    await writeFile(cp, bad);
    const { app, clock } = mkApp(fx.env);
    await expectAll503(app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: canary']);
    await writeFile(cp, good);                                        // düzeltildi
    clock.t += READINESS_RETRY_MS - 1;
    expect((await app.request('/docs/v1/status', { headers: { 'x-test-role': 'super_admin' } })).status).toBe(503);
    expect(notReadyLines()).toHaveLength(1);                         // memo: yeniden ölçülmedi, log yok
    clock.t += 1;
    expect((await app.request('/docs/v1/status', { headers: { 'x-test-role': 'super_admin' } })).status).toBe(200);
    expect(notReadyLines()).toHaveLength(1);
  });

  it('canary yok → 503', async () => {
    const fx = await fixture();
    await rm(path.join(fx.root, 'canary.1.cyd'));
    expect(await stepOf(fx.env)).toBe('canary');
  });

  it('canary\'siz ikinci anahtar → 503; --init sonrası hazır ve aktif anahtar hâlâ 1; DOCS_KEK_ID=2 → aktif 2', async () => {
    const fx = await fixture();
    const k2 = randomBytes(32);
    await writeFile(fx.keyringFile, `1:${b64(fx.k1)}\n2:${b64(k2)}\n`);
    expect(await stepOf(fx.env)).toBe('canary');
    await writeCanaryFile(fx.root, 2, k2);
    const r1 = await checkReadiness({ env: fx.env, dbProbe: probeOf(), expectedUid: UID });
    expect(r1.ok && r1.state.keyring.activeId).toBe(1);
    const r2 = await checkReadiness({ env: { ...fx.env, DOCS_KEK_ID: '2' }, dbProbe: probeOf(), expectedUid: UID });
    expect(r2.ok && r2.state.keyring.activeId).toBe(2);
  });

  it('canary başlığındaki key_id dosya adıyla uyuşmuyor → 503', async () => {
    const fx = await fixture();
    // Aynı KEK iki id altında: içerik çözülebilir olsa bile başlık 1, ad 2 → ret.
    await writeFile(fx.keyringFile, `1:${b64(fx.k1)}\n2:${b64(fx.k1)}\n`);
    await copyFile(path.join(fx.root, 'canary.1.cyd'), path.join(fx.root, 'canary.2.cyd'));
    expect(await stepOf(fx.env)).toBe('canary');
  });

  it('başka anahtarla yazılmış canary → 503', async () => {
    const fx = await fixture();
    await rm(path.join(fx.root, 'canary.1.cyd'));
    await writeCanaryFile(fx.root, 1, randomBytes(32));
    expect(await stepOf(fx.env)).toBe('canary');
  });

  it('eşzamanlı ilk istekler tek ölçümü paylaşır', async () => {
    const fx = await fixture();
    let n = 0;
    const probe: DbProbe = async () => { n++; return DB_OK; };
    const rd = createReadiness({ env: fx.env, dbProbe: probe, expectedUid: UID });
    const rs = await Promise.all([rd.get(), rd.get(), rd.get()]);
    expect(rs.every((r) => r.ok)).toBe(true);
    await rd.get();
    expect(n).toBe(1);
  });
});

describe('T-CFG-04 yetki girdileri zorlanıyor mu (SEC-1)', () => {
  const bad: Array<[string, Record<string, string | undefined>, Partial<DbProbeResult>]> = [
    ['RLS_MODE tanımsız', { RLS_MODE: undefined }, {}],
    ['RLS_MODE=shadow', { RLS_MODE: 'shadow' }, {}],
    ['RLS_MODE=off', { RLS_MODE: 'off' }, {}],
    ['enforce + RLS_ENFORCE_TABLES tanımsız', { RLS_ENFORCE_TABLES: undefined }, {}],
    ['enforce + boş liste', { RLS_ENFORCE_TABLES: '' }, {}],
    ['enforce + profiles eksik', { RLS_ENFORCE_TABLES: 'expenses,breakdowns,boat_assignments' }, {}],
    ['enforce + boat_assignments eksik', { RLS_ENFORCE_TABLES: 'expenses,breakdowns,profiles,bookings' }, {}],
  ];
  for (const [name, envPatch, db] of bad) {
    it(`${name} → 503, log authz_inputs_not_enforced`, async () => {
      const fx = await fixture();
      const env = { ...fx.env, ...envPatch };
      for (const k of Object.keys(envPatch)) if (envPatch[k] === undefined) delete env[k];
      expect(await stepOf(env, probeOf(db))).toBe('authz_inputs_not_enforced');
      logs = [];
      await expectAll503(mkApp(env, probeOf(db)).app);
      expect(notReadyLines()).toEqual(['[docs] hazır değil: authz_inputs_not_enforced']);
    });
  }
  it('app_guard_version()=1 → 503, log authz_inputs_not_enforced (Sürüm 3 CONF-2: §12.2 T-CFG-04 ile aynı)', async () => {
    const fx = await fixture();
    expect(await stepOf(fx.env, probeOf({ guardVersion: 1 }))).toBe('authz_inputs_not_enforced');
    expect(authzInputsEnforced(fx.env, 1)).toBe(false);
    logs = [];
    await expectAll503(mkApp(fx.env, probeOf({ guardVersion: 1 })).app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: authz_inputs_not_enforced']);
  });
  it('app_guard_version() ölçülemiyor (null) → 503 (adım 4 db)', async () => {
    const fx = await fixture();
    expect(await stepOf(fx.env, probeOf({ guardVersion: null }))).toBe('db');
    expect(authzInputsEnforced(fx.env, null)).toBe(false);
  });
  it('DOCS_AUTHZ_EXTRA (T-AZ-14): dört tablo enforce ama recurring_expense_templates shadow → 503 authz_inputs_not_enforced', async () => {
    const fx = await fixture();
    expect(await stepOf({ ...fx.env, RLS_ENFORCE_TABLES: ENFORCE4 })).toBe('authz_inputs_not_enforced');
    expect(authzInputsEnforced({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE4 }, 2)).toBe(false);
    expect(authzInputsEnforced({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE_OK }, 2)).toBe(true);
    expect(DOCS_AUTHZ_EXTRA.map((x) => (x.kind === 'table' ? x.table : x.key))).toEqual(['recurring_expense_templates']);
    // RLS_RPC_CHECKS=enforce bu yolu kapatmaz (app_rpc_check generate_* için rol şartı koymaz): şart değil
    expect(authzInputsEnforced({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE_OK, RLS_RPC_CHECKS: 'shadow', RLS_FN_CHECKS: 'shadow' }, 2)).toBe(true);
  });
  it("enforce + dördü (+ DOCS_AUTHZ_EXTRA) ya da '*' + guard 2 → hazır", async () => {
    const fx = await fixture();
    expect(await stepOf(fx.env)).toBe('ok');
    expect(await stepOf({ ...fx.env, RLS_ENFORCE_TABLES: '*' })).toBe('ok');
    expect(await stepOf({ ...fx.env, RLS_ENFORCE_TABLES: ` ${ENFORCE_OK.split(',').join(' , ')} ,leads` })).toBe('ok');
    expect(await stepOf({ ...fx.env, RLS_MODE: 'ENFORCE' })).toBe('ok');   // rls.ts parseRlsMode küçük harfe çevirir
    expect(authzInputsEnforced({ RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: '*' }, 3)).toBe(true);
  });
});

describe('§2.3 adım 5 bugünkü canlı env ile (1 Ara 2026: RLS_MODE=shadow) → kapalı', () => {
  /**
   * /var/www/api/apps/constantine/.env'deki RLS_* satırlarının 1 Ara 2026 değerleri (SPEC-DOCS O16;
   * salt okumayla doğrulandı): RLS_ENFORCE_TABLES tanımsız. Depo bu env'le AÇILMAMALI: diğer her
   * hazırlık adımı (dizin, anahtarlık, canary, DB 0021 + guard 2) geçse bile adım 5 düşer.
   */
  const LIVE_RLS_ENV = {
    RLS_MODE: 'shadow',
    RLS_SHADOW_SAMPLE: '1',
    RLS_SHADOW_TIMEOUT_MS: '500',
    RLS_RPC_CHECKS: 'shadow',
    RLS_FN_CHECKS: 'shadow',
  } as const;

  async function liveLikeEnv() {
    const fx = await fixture();
    const env: Record<string, string | undefined> = { ...fx.env, ...LIVE_RLS_ENV };
    delete env.RLS_ENFORCE_TABLES;
    return env;
  }

  it('her şey hazır + canlı RLS env → adım authz_inputs_not_enforced (başka adım değil)', async () => {
    const env = await liveLikeEnv();
    expect(env.RLS_ENFORCE_TABLES).toBeUndefined();
    const r = await checkReadiness({ env, dbProbe: probeOf(), expectedUid: UID });
    expect(r).toEqual({ ok: false, step: 'authz_inputs_not_enforced' });
    expect(authzInputsEnforced(env, 2)).toBe(false);
    // kontrol: aynı fikstür yalnız RLS satırları enforce'a alınınca hazır (fark gerçekten adım 5)
    expect(await stepOf({ ...env, RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE_OK })).toBe('ok');
  });

  it('tüm 8 uç 503 docs_unavailable, API ayakta, tek satır `[docs] hazır değil: authz_inputs_not_enforced`; 60 sn içinde yeniden ölçülmez', async () => {
    const env = await liveLikeEnv();
    let probes = 0;
    const probe: DbProbe = async () => { probes++; return DB_OK; };
    const { app, clock } = mkApp(env, probe);
    await expectAll503(app);
    await expectAll503(app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: authz_inputs_not_enforced']);
    expect(probes).toBe(1);
    clock.t += READINESS_RETRY_MS;
    await expectAll503(app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: authz_inputs_not_enforced', '[docs] hazır değil: authz_inputs_not_enforced']);
    expect(probes).toBe(2);
  });

  it('canlıya yakın ara durumlar da kapalı: enforce ama tablo listesi yok / yalnız boat_assignments,profiles (P7 W3) / dört tablo (şablon tablosu yok)', async () => {
    const env = await liveLikeEnv();
    for (const patch of [
      { RLS_MODE: 'enforce' },
      { RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'boat_assignments,profiles' },
      { RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: ENFORCE4 },
      { RLS_MODE: 'shadow', RLS_ENFORCE_TABLES: '*' },
    ]) {
      expect(await stepOf({ ...env, ...patch })).toBe('authz_inputs_not_enforced');
    }
  });
});

describe('T-CFG adım 4 DB', () => {
  for (const [name, db] of [
    ['docs.documents yok', { docsTable: false }],
    ['crm_rest docs USAGE almış', { crmRestUsage: true }],
    ['şema yok (USAGE ölçülemedi)', { crmRestUsage: null }],
    ['app_guard_version yok', { guardVersion: null }],
  ] as const) {
    it(`${name} → 'db'`, async () => {
      const fx = await fixture();
      expect(await stepOf(fx.env, probeOf(db as Partial<DbProbeResult>))).toBe('db');
    });
  }
  it("yoklama hata verir → 'db', hata metni loga düşmez", async () => {
    const fx = await fixture();
    const probe: DbProbe = async () => { throw new Error('relation "docs.documents" gizli-ayrinti'); };
    const { app } = mkApp(fx.env, probe);
    await expectAll503(app);
    expect(notReadyLines()).toEqual(['[docs] hazır değil: db']);
    expect(logs.join('\n')).not.toContain('gizli-ayrinti');
  });
});

describe('ortak ön adımlar (§5 1–4) hazır depoda', () => {
  it('girişsiz 401; anon/service_role 403; UUID olmayan :id / parent_id 404; eksik alan 400; parent_kind_disabled 400', async () => {
    const fx = await fixture();
    const { app } = mkApp(fx.env);
    const get = async (p: string, h: Record<string, string> = { 'x-test-role': 'crew', 'x-test-uid': '00000000-0000-4000-8000-0000000000c1' }, m = 'GET') => {
      const r = await app.request(p, { method: m, headers: h });
      return { s: r.status, b: await r.json() };
    };
    expect(await get('/docs/v1/status', {})).toEqual({ s: 401, b: { code: 'unauthorized', message: 'Giriş gerekli.' } });
    expect((await get('/docs/v1/status', { 'x-test-role': 'service_role' })).s).toBe(403);
    expect((await get('/docs/v1/status', { 'x-test-role': 'anon' })).s).toBe(403);
    expect((await get('/docs/v1/status', { 'x-test-role': 'crew', 'x-test-uid': 'not-a-uuid' })).s).toBe(403);
    expect(await get('/docs/v1/files/abc/content')).toEqual({ s: 404, b: { code: 'not_found', message: 'Bulunamadı.' } });
    expect((await get("/docs/v1/files/1'%20or%201=1/content")).s).toBe(404);
    expect((await get('/docs/v1/files/abc', undefined, 'DELETE')).s).toBe(404);
    expect((await get(`/docs/v1/files?parent_kind=expense&parent_id=nope`)).s).toBe(404);
    expect((await get(`/docs/v1/files?parent_kind=expense`)).s).toBe(400);
    expect((await get(`/docs/v1/files?parent_id=${ID}`)).s).toBe(400);
    expect(await get(`/docs/v1/files?parent_kind=staff&parent_id=${ID}`)).toEqual({ s: 400, b: { code: 'parent_kind_disabled', message: 'Bu kayıt türüne belge eklenemez.' } });
    expect((await get(`/docs/v1/files?parent_kind=purchase&parent_id=${ID}`)).s).toBe(400);
    expect((await get(`/docs/v1/files?parent_kind=__proto__&parent_id=${ID}`)).s).toBe(400);
  });

  it('hız kovası bağlıysa 429 + Retry-After + gövdede retry_after', async () => {
    const fx = await fixture();
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', { userId: SA, email: '', role: 'super_admin', raw: '' }); await next(); });
    const readiness = createReadiness({ env: fx.env, dbProbe: probeOf(), expectedUid: UID });
    registerDocsRoutes(app, { env: fx.env, sql: null, readiness, rate: (b) => (b === 'read' ? { code: 'rate_limited', retryAfter: 7.2 } : null) });
    const r = await app.request(`/docs/v1/files/${ID}/content`);
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('8');
    expect(await r.json()).toEqual({ code: 'rate_limited', message: 'Çok fazla istek. Biraz sonra yeniden deneyin.', retry_after: 8 });
    expect((await app.request('/docs/v1/status')).status).toBe(200);   // status kovasız
  });

  it('[docs] işlem satırı: ret 404 → op deny, dosya adı/parent_id/sorgu yok', async () => {
    const fx = await fixture();
    const { app } = mkApp(fx.env);
    await app.request(`/docs/v1/files?parent_kind=expense&parent_id=zz-${ID}`, { headers: { 'x-test-role': 'crew', 'x-test-uid': '00000000-0000-4000-8000-0000000000c1' } });
    const lines = logs.filter((l) => l.startsWith('[docs] {'));
    expect(lines).toHaveLength(1);
    const j = JSON.parse(lines[0]!.slice('[docs] '.length));
    expect(Object.keys(j)).toEqual(['ts', 'op', 'st', 'code', 'user', 'ms']);
    expect(j).toMatchObject({ op: 'deny', st: 404, code: 'not_found', user: '00000000-0000-4000-8000-0000000000c1' });
    expect(lines[0]).not.toContain(ID);
  });
});
