/**
 * /docs/v1 UÇTAN UCA — gerçek PG + gerçek parçalar (SPEC-DOCS §5, §6, §7, §8, §11). VARSAYILAN: ATLANIR.
 *
 *   RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" npx vitest run --no-file-parallelism docs-e2e-pg
 *
 * Sahte parça YOK (kimlik ara katmanı hariç): hazırlık `createReadiness` + `defaultDbProbe` (gerçek DB'de
 * 0021, guard 2, crm_rest USAGE yok) + gerçek anahtarlık dosyası + canary; enforce env (dört tablo +
 * DOCS_AUTHZ_EXTRA); gerçek temizleyici (sniff, jpeg-strip-v1, pdf-lint-v2); gerçek kovalar/semaforlar;
 * gerçek statfs; diskte gerçek şifreli dosyalar (geçici dizin).
 *
 * Akış: yükle (EXIF/GPS'li + ZIP kuyruklu JPEG, gerçek üretici PDF'i) → ret (JS'li PDF 422, HEIC 415) →
 * listele → indir (§8 başlıkları, temizlenmiş bayt) → gizle (SA dışı, gider) → SA çöp listesi →
 * SA restore → SA sil (admin) → purge (kripto-silme, dosya unlink) → 404 / 410; arıza fotoğrafı
 * (silme yalnız gizlemez). access_log ve `[docs]` log satırları denetlenir.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerDocsRoutes } from '../docs/routes.js';
import { createReadiness, defaultDbProbe } from '../docs/config.js';
import { pathFor, writeCanaryFile } from '../docs/blobstore.js';
import { exifApp1, JFIF, jpeg, png, chunk, zipFile, indexOf } from './fixtures/docs/build.js';
import { PDF_ATTACKS } from './fixtures/docs/pdf-attacks.js';
import { PG_ENABLED, dropExtraUsers, forceDown, loadPgFx, migrateUp, mkBreakdown, mkExpense, openPg, type PgFx, type Tag } from './docs-pg-helpers.js';

const REAL_PDF = path.join(__dirname, 'fixtures/docs/real-chrome-print.pdf');

describe.skipIf(!PG_ENABLED)('/docs/v1 uçtan uca gerçek PG (RLS_TEST_DATABASE_URL)', () => {
  let sql: postgres.Sql;
  let fx: PgFx;
  let app: Hono;
  let root = '';
  let keyDir = '';
  const lines: string[] = [];
  let eId = '';
  let bId = '';

  const call = async (t: Tag, url: string, method = 'GET', body?: FormData) => {
    const r = await app.request(url, { method, headers: { 'x-u': t, 'x-real-ip': '192.0.2.10' }, body });
    const buf = Buffer.from(await r.arrayBuffer());
    let b: any = buf;
    try { b = JSON.parse(buf.toString('utf8')); } catch { /* ikili */ }
    return { s: r.status, b, buf, h: r.headers };
  };
  const fd = (bytes: Uint8Array, name: string) => {
    const f = new FormData();
    f.append('file', new Blob([new Uint8Array(bytes)]), name);
    return f;
  };
  const up = (t: Tag, pk: string, pid: string, kind: string, bytes: Uint8Array, name: string) =>
    call(t, `/docs/v1/files?parent_kind=${pk}&parent_id=${pid}&kind=${kind}`, 'POST', fd(bytes, name));
  const list = (t: Tag, pk: string, pid: string, extra = '') => call(t, `/docs/v1/files?parent_kind=${pk}&parent_id=${pid}${extra}`);

  beforeAll(async () => {
    const cap = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(cap);
    vi.spyOn(console, 'warn').mockImplementation(cap);
    forceDown();
    migrateUp();
    sql = await openPg(4);
    fx = await loadPgFx(sql, 'e2e');
    eId = await mkExpense(sql, { boat: fx.boat.alpha, by: fx.u.captain.id, status: 'pending' });
    bId = await mkBreakdown(sql, { boat: fx.boat.alpha, by: fx.u.captain.id });

    // Üretimdeki düzen (§3.1), geçici dizinde: root/objects/tmp 0700, anahtarlık 0600, canary.
    root = await mkdtemp(path.join(tmpdir(), 'docs-e2e-'));
    keyDir = await mkdtemp(path.join(tmpdir(), 'docs-e2e-key-'));
    await chmod(root, 0o700);
    await mkdir(path.join(root, 'objects'), { mode: 0o700 });
    await mkdir(path.join(root, 'tmp'), { mode: 0o700 });
    const k1 = randomBytes(32);
    await writeFile(path.join(keyDir, 'keyring'), `1:${k1.toString('base64')}\n`, { mode: 0o600 });
    await writeCanaryFile(root, 1, k1);
    const env = {
      DOCS_STORE: 'on', DOCS_DIR: root, DOCS_KEYRING_FILE: path.join(keyDir, 'keyring'), DOCS_KEK_ID: '1',
      DOCS_MIN_FREE_MB: '1',
      RLS_MODE: 'enforce', RLS_ENFORCE_TABLES: 'expenses,breakdowns,boat_assignments,profiles,recurring_expense_templates',
    };
    app = new Hono();
    app.use('*', async (c, next) => {
      const t = c.req.header('x-u') as Tag | undefined;
      if (t && fx.u[t]) c.set('auth', { userId: fx.u[t].id, email: `${t}@test.invalid`, role: fx.u[t].role, raw: '' });
      await next();
    });
    const readiness = createReadiness({ env, dbProbe: defaultDbProbe(sql), expectedUid: process.getuid?.() ?? 0 });
    registerDocsRoutes(app, { env, sql, readiness });
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from public.expenses where id = ${eId || null}::uuid`.catch(() => {});
      await sql`delete from public.breakdowns where id = ${bId || null}::uuid`.catch(() => {});
      if (fx) await dropExtraUsers(sql, fx).catch(() => {});
      await sql.end();
    }
    forceDown();
    if (root) await rm(root, { recursive: true, force: true });
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('gider fişi: yükle → ret → listele → indir → gizle → SA çöp/restore → SA sil → purge', async () => {
    // hazırlık gerçek: status 200 (şartname alanları)
    const st = await call('captain', '/docs/v1/status');
    expect(st).toMatchObject({ s: 200, b: { enabled: true, version: 1, parents: ['expense', 'breakdown'], image_reencode: 'off', scanner: 'off' } });

    // 1. JPEG: EXIF (GPS + Orientation=6) + EOI sonrası ZIP → temizlenir
    const photo = jpeg({ pre: [JFIF, exifApp1(6)], trailer: zipFile() });
    const j = await up('captain', 'expense', eId, 'receipt', photo, '../../etc/IMG_‮gpj.HEIC');
    expect(j.s).toBe(201);
    expect(j.b).toMatchObject({ parent_kind: 'expense', parent_id: eId, kind: 'receipt', mime: 'image/jpeg', uploaded_by: fx.u.captain.id, can_delete: true });
    expect(j.b.display_name).toMatch(/\.jpg$/);
    expect(j.b.display_name).not.toMatch(/[/\\‮]/);
    for (const k of ['storage_key', 'wrapped_dek', 'content_mac', 'key_id', 'boat_id', 'parent_creator', 'sanitizer', 'scan_status']) expect(j.b).not.toHaveProperty(k);

    // 2. gerçek üretici PDF'i (Chrome "PDF olarak kaydet")
    const realPdf = new Uint8Array(await readFile(REAL_PDF));
    const p = await up('captain', 'expense', eId, 'document', realPdf, 'fatura-aralık.pdf');
    expect(p.s).toBe(201);
    expect(p.b.mime).toBe('application/pdf');

    // 3. retler: JS'li PDF 422, HEIC 415, tür çifti 400
    const js = await up('captain', 'expense', eId, 'document', PDF_ATTACKS.plain_javascript!(), 'x.pdf');
    expect(js).toMatchObject({ s: 422, b: { code: 'rejected_content', reason: 'pdf_active_content' } });
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
    expect((await up('captain', 'expense', eId, 'receipt', heic, 'a.heic')).b).toMatchObject({ code: 'unsupported_type', detected: 'heic' });
    expect((await up('captain', 'expense', eId, 'photo', photo, 'a.jpg')).s).toBe(400);

    // DB satırı ve disk: şifreli, düz JPEG/GPS/ZIP baytı yok
    const [row] = await sql`select mime, sanitizer, scan_status, key_id, boat_id::text as b, parent_creator::text as c, storage_key, byte_size, width, height
                            from docs.documents where id = ${j.b.id}::uuid`;
    expect(row).toMatchObject({ mime: 'image/jpeg', sanitizer: 'jpeg-strip-v1', scan_status: 'not_scanned', key_id: 1, b: fx.boat.alpha, c: fx.u.captain.id, width: 16, height: 8 });
    const disk = await readFile(pathFor(root, row!.storage_key));
    expect(disk.subarray(0, 4).toString('latin1')).toBe('CYD1');
    expect(indexOf(disk, 'TESTCAM')).toBe(-1);
    expect(indexOf(disk, Uint8Array.from([0xff, 0xd8, 0xff]))).toBe(-1);
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);

    // 4. liste: kaptan (yükleyen) ve ortak; tayfa başkasının giderini görmez
    const l = await list('captain', 'expense', eId);
    expect(l).toMatchObject({ s: 200, b: { can_upload: true, delete_hides: true } });
    expect(l.b.items.map((i: any) => i.id)).toEqual([j.b.id, p.b.id]);
    expect(l.h.get('cache-control')).toBe('no-store, private, max-age=0');
    expect((await list('partner', 'expense', eId)).b.items).toHaveLength(2);
    expect((await list('crew', 'expense', eId)).s).toBe(404);

    // 5. indir: §8 başlıkları + temizlenmiş içerik (GPS/Make yok, Orientation var, ZIP yok)
    const dl = await call('partner', `/docs/v1/files/${j.b.id}/content`);
    expect(dl.s).toBe(200);
    expect(dl.h.get('content-type')).toBe('image/jpeg');
    expect(dl.h.get('content-disposition')).toMatch(/^attachment; filename="[^"]+\.jpg"; filename\*=UTF-8''/);
    expect(dl.h.get('x-content-type-options')).toBe('nosniff');
    expect(dl.h.get('content-security-policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
    expect(Number(dl.h.get('content-length'))).toBe(dl.buf.length);
    expect(dl.buf.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(dl.buf.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
    expect(dl.buf.indexOf('TESTCAM')).toBe(-1);
    expect(dl.buf.indexOf('PK\x03\x04')).toBe(-1);
    expect(dl.buf.indexOf('Exif\0\0')).toBeGreaterThan(0);   // yalnız Orientation taşıyan yeni APP1
    const pdl = await call('captain', `/docs/v1/files/${p.b.id}/content`);
    expect(Buffer.compare(pdl.buf, Buffer.from(realPdf))).toBe(0);   // PDF değişmeden
    expect(pdl.h.get('content-disposition')).toContain("filename*=UTF-8''fatura-aral%C4%B1k.pdf");

    // 6. gizle (kaptan, gider → yalnız gizler; delete_reason user); kimse listede görmez
    expect((await call('captain', `/docs/v1/files/${j.b.id}`, 'DELETE')).s).toBe(204);
    expect((await sql`select delete_reason r from docs.documents where id = ${j.b.id}::uuid`)[0]!.r).toBe('user');
    expect((await list('partner', 'expense', eId)).b.items.map((i: any) => i.id)).toEqual([p.b.id]);
    expect((await call('partner', `/docs/v1/files/${j.b.id}/content`)).s).toBe(404);
    // SA dışı purge / çöp listesi yok
    expect((await call('partner', `/docs/v1/files/${j.b.id}/purge`, 'POST')).s).toBe(403);
    expect((await list('partner', 'expense', eId, '&deleted=1')).s).toBe(403);

    // 7. SA çöp listesi → restore → yeniden görünür
    const tr = await list('sa', 'expense', eId, '&deleted=1');
    expect(tr.b.items).toEqual([expect.objectContaining({ id: j.b.id, delete_reason: 'user', deleted_by: fx.u.captain.id })]);
    expect((await call('sa', `/docs/v1/files/${j.b.id}/restore`, 'POST')).s).toBe(200);
    expect((await list('captain', 'expense', eId)).b.items).toHaveLength(2);

    // 8. SA siler (admin) → silinmemiş belgede purge 409 → silinmişte purge 204
    expect((await call('sa', `/docs/v1/files/${p.b.id}/purge`, 'POST')).b.code).toBe('not_deleted');
    expect((await call('sa', `/docs/v1/files/${j.b.id}`, 'DELETE')).s).toBe(204);
    expect((await sql`select delete_reason r from docs.documents where id = ${j.b.id}::uuid`)[0]!.r).toBe('admin');
    expect((await call('sa', `/docs/v1/files/${j.b.id}/purge`, 'POST')).s).toBe(204);
    const [pr] = await sql`select wrapped_dek is null as k, purged_at is not null as p from docs.documents where id = ${j.b.id}::uuid`;
    expect(pr).toEqual({ k: true, p: true });
    await expect(readFile(pathFor(root, row!.storage_key))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await call('sa', `/docs/v1/files/${j.b.id}/content`)).s).toBe(404);
    expect((await call('sa', `/docs/v1/files/${j.b.id}/restore`, 'POST')).b.code).toBe('purged');

    // 9. stats (SA) gerçek statfs ile
    const stats = await call('sa', '/docs/v1/stats');
    expect(stats.s).toBe(200);
    expect(stats.b).toMatchObject({ count: 1, purged: 1 });
    expect(stats.b.free_mb).toBeGreaterThan(0);
    expect((await call('captain', '/docs/v1/stats')).s).toBe(403);

    // 10. denetim: access_log eylem dizisi (sırayla) ve IP kapalı
    const acts = (await sql`select action, reason from docs.access_log where document_id = ${j.b.id}::uuid order by at, action`).map((r) => `${r.action}${r.reason ? `:${r.reason}` : ''}`);
    expect(acts).toEqual([
      'upload', 'download', 'delete:user',
      'deny:not_found',            // ortak gizlenmiş belgeyi indiremez
      'deny:forbidden',            // ortak purge edemez
      'restore', 'delete:admin', 'purge',
      'deny:not_found',            // purge sonrası SA indirme
    ]);
    expect((await sql`select count(*)::int as n from docs.access_log where ip is not null`)[0]!.n).toBe(0);
    const rejects = (await sql`select reason from docs.access_log where action = 'reject' and parent_id = ${eId}::uuid order by at`).map((r) => r.reason);
    expect(rejects).toEqual(['pdf_active_content', 'type_heic']);

    // 11. §11: [docs] satırlarında dosya adı, parent_id, IP yok
    const docLines = lines.filter((x) => x.startsWith('[docs]'));
    expect(docLines.length).toBeGreaterThan(10);
    for (const x of docLines) {
      expect(x).not.toContain(eId);
      expect(x).not.toMatch(/fatura|IMG_|192\.0\.2\.10|\.pdf|\.jpg/);
    }
  }, 60_000);

  it('arıza fotoğrafı: kaptan yükler (PNG, tEXt atılır), tayfa listeler/indirir ama silemez; kaptan siler → delete_reason user (gizleme değil, purge edilebilir)', async () => {
    const pngIn = png({ before: [chunk('tEXt', Array.from(Buffer.from('Comment\0gizli not')))], trailer: Uint8Array.from(Buffer.from('<html>')) });
    const u = await up('captain', 'breakdown', bId, 'photo', pngIn, 'ariza.png');
    expect(u.s).toBe(201);
    const l = await list('crew', 'breakdown', bId);
    expect(l.b).toMatchObject({ can_upload: false, delete_hides: false, items: [{ id: u.b.id, can_delete: false }] });
    const dl = await call('crew', `/docs/v1/files/${u.b.id}/content`);
    expect(dl.s).toBe(200);
    expect(dl.buf.indexOf('gizli not')).toBe(-1);
    expect(dl.buf.indexOf('<html>')).toBe(-1);
    expect((await call('crew', `/docs/v1/files/${u.b.id}`, 'DELETE')).s).toBe(403);
    expect((await call('captain', `/docs/v1/files/${u.b.id}`, 'DELETE')).s).toBe(204);
    expect((await list('captain', 'breakdown', bId)).b.items).toEqual([]);
  });
});
