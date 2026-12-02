/**
 * /docs/v1/* rota tablosu ve ortak ön adımlar (SPEC-DOCS §5).
 *
 * Import YAN ETKİSİZDİR (§2.2): yalnız fonksiyon/sabit tanımlar. server.ts yalnız
 * `if (docsFlagOn(process.env)) registerDocsRoutes(app);` çağırır; bayrak kapalıyken bu
 * dosyadaki hiçbir kod çalışmaz.
 *
 * Kayıt app.use KULLANMAZ: app.routes'a tam 8 satır eklenir (T-OFF-01). Ortak ön adımlar her
 * uçta aynı sırada, işleyiciden önce çalışır:
 *   1. requireAuth → yoksa 401; rol anon/service_role ya da userId UUID değil → 403
 *   2. hazırlık (§2.3) → değilse 503 docs_unavailable
 *   3. hız kovası (limits bağlıysa) → 429 + Retry-After + gövdede retry_after
 *   4. :id / parent_id UUID değil → sorgu atılmadan 404; parent_id/parent_kind eksik → 400;
 *      parent_kind haritada yok → 400 parent_kind_disabled
 * İşleyici fırlatırsa: DocsHttpError → kendi gövdesi; başka her şey → 500 internal (app.onError'a
 * düşmez; err.message dışarı çıkmaz).
 */
import type { Context, Hono } from 'hono';
import { sql as globalSql } from '../db.js';
import { requireAuth } from '../middleware.js';
import { createReadiness, defaultDbProbe } from './config.js';
// server.ts tek import satırıyla hem bayrağı hem kaydı alsın diye (§2.2).
export { docsFlagOn } from './config.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { probes as defaultProbes, withDocsTx } from './authz.js';
import { freeMb as defaultFreeMb } from './blobstore.js';
import { DocsHttpError, docsError, docsErrorFrom, normUuid } from './http.js';
import { createDocsLimits, defaultRss } from './limits.js';
import { logDocsEvent, logDocsOp } from './log.js';
import type { DocsCtx, DocsDepsFull, DocsFullHandler, DocsRuntime } from './routes-shared.js';
import { sanitizeIsolated as defaultSanitize } from './sanitize.js';
import { DOCS_LIMITS, isParentKind, type DocsAuth, type DocsDeps, type DocsLogFields, type DocsOp, type RateBucket } from './types.js';
import { handleStatus } from './handlers/status.js';
import { handleList } from './handlers/files-list.js';
import { handleUpload } from './handlers/files-upload.js';
import { handleContent } from './handlers/content.js';
import { handleDelete } from './handlers/delete.js';
import { handleRestore } from './handlers/restore.js';
import { handlePurge } from './handlers/purge.js';
import { handleStats } from './handlers/stats.js';

export interface DocsRoute {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  /** §11 işlem satırının op'u; null = işlem satırı yazılmaz (status, stats). */
  op: DocsOp | null;
  /** §5.6 kovası; null = kova yok (uç 429 dönmez). */
  bucket: RateBucket | null;
  /** :id yol parametresi UUID olmalı. */
  idParam?: true;
  /** parent_kind + parent_id sorgu alanları zorunlu. */
  parentQuery?: true;
  handler: DocsFullHandler;
}

/** §5.1 uç tablosu (8 rota; çöp listesi files GET'in deleted=1 kipidir). */
export const DOCS_ROUTES: readonly DocsRoute[] = [
  { method: 'GET', path: '/docs/v1/status', op: null, bucket: null, handler: handleStatus },
  { method: 'GET', path: '/docs/v1/files', op: 'list', bucket: 'read', parentQuery: true, handler: handleList },
  { method: 'POST', path: '/docs/v1/files', op: 'upload', bucket: 'upload', parentQuery: true, handler: handleUpload },
  { method: 'GET', path: '/docs/v1/files/:id/content', op: 'download', bucket: 'read', idParam: true, handler: handleContent },
  { method: 'DELETE', path: '/docs/v1/files/:id', op: 'delete', bucket: 'read', idParam: true, handler: handleDelete },
  { method: 'POST', path: '/docs/v1/files/:id/restore', op: 'restore', bucket: null, idParam: true, handler: handleRestore },
  { method: 'POST', path: '/docs/v1/files/:id/purge', op: 'purge', bucket: null, idParam: true, handler: handlePurge },
  { method: 'GET', path: '/docs/v1/stats', op: null, bucket: null, handler: handleStats },
];

/** Ortak ön adımlar; geçemezse DocsHttpError fırlatır. */
async function preflight(c: Context, r: DocsRoute, deps: DocsDepsFull, log: Partial<DocsLogFields>): Promise<DocsCtx> {
  // 1. Giriş
  const a = requireAuth(c);
  if (!a) throw new DocsHttpError(401, 'unauthorized');
  if (a.role === 'anon' || a.role === 'service_role') throw new DocsHttpError(403, 'forbidden');
  const uid = normUuid(a.userId);
  if (!uid) throw new DocsHttpError(403, 'forbidden');
  const auth: DocsAuth = { ...a, userId: uid };
  log.user = uid;

  // 2. Hazırlık
  const rd = await deps.readiness.get();
  if (!rd.ok) throw new DocsHttpError(503, 'docs_unavailable');

  // 3. Hız kovası
  if (r.bucket && deps.rate) {
    const d = deps.rate(r.bucket, auth, c);
    if (d) throw new DocsHttpError(429, d.code, { retry_after: d.retryAfter });
  }

  // 4. UUID / sorgu alanları
  const params: DocsCtx['params'] = {};
  if (r.idParam) {
    const id = normUuid(c.req.param('id'));
    if (!id) throw new DocsHttpError(404, 'not_found');
    params.id = id;
    log.doc = id;
  }
  if (r.parentQuery) {
    const rawId = c.req.query('parent_id');
    const rawKind = c.req.query('parent_kind');
    if (!rawId || !rawKind) throw new DocsHttpError(400, 'bad_request');
    const pid = normUuid(rawId);
    if (!pid) throw new DocsHttpError(404, 'not_found');
    if (!isParentKind(rawKind)) throw new DocsHttpError(400, 'parent_kind_disabled');
    params.parentId = pid;
    params.parentKind = rawKind;
    log.pk = rawKind;
  }
  return { auth, ready: rd.state, params, log, deps };
}

function opFor(r: DocsRoute, status: number, log: Partial<DocsLogFields>): DocsOp | null {
  if (log.op) return log.op;
  if (!r.op) return null;
  if (status === 403 || status === 404) return 'deny';
  if (status === 415 || status === 422) return 'reject';
  return r.op;
}

async function runDocsRoute(c: Context, r: DocsRoute, deps: DocsDepsFull): Promise<Response> {
  // [Sürüm 3, SEC-3/REG-1] Hono HEAD'i GET işleyicisiyle cevaplar ve gövde akışını okumadan atar: indirme
  // semaforu 120 sn tutulur, belge çözülür, yanıltıcı `download` satırı yazılır. HEAD hiçbir işe girmeden
  // (giriş, tx, semafor, çözme, log) 405 alır.
  if (c.req.method === 'HEAD') {
    c.header('Allow', r.method);
    return docsError(c, 405, 'method_not_allowed');
  }
  const t0 = deps.now();
  const log: Partial<DocsLogFields> = {};
  let res: Response;
  try {
    const ctx = await preflight(c, r, deps, log);
    res = await r.handler(c, ctx);
  } catch (e) {
    if (e instanceof DocsHttpError) {
      res = docsErrorFrom(c, e);
      log.code ??= e.code;
    } else {
      res = docsError(c, 500, 'internal');
      log.code = 'internal';
    }
  }
  // §5.6 ret kovası: kimliği bilinen her 403/404 sayılır (sınırda tek [docs] deny_burst).
  if (log.user && (res.status === 403 || res.status === 404)) deps.rt.limits.noteDeny(log.user);
  const ms = deps.now() - t0;
  // §11: kimliği bilinmeyen (401) ya da hazır olmayan (503 docs_unavailable) istek satır yazmaz;
  // hazırlık kendi tek satırını 60 sn'de bir yazar.
  const op = log.user && log.code !== 'docs_unavailable' ? opFor(r, res.status, log) : null;
  if (op) logDocsOp({ ...log, op, st: res.status, ms });
  if (ms > DOCS_LIMITS.slowOpMs) logDocsEvent('slow', { op: op ?? undefined, st: res.status, ms, user: log.user });
  return res;
}

/** `LAST_MAINT` (bakım betiğinin JSON durumu; kişisel veri yok). En çok 64 KiB; yoksa null. */
export async function readLastMaintFile(root: string): Promise<unknown> {
  let txt: string;
  try { txt = await readFile(path.join(root, 'LAST_MAINT'), 'utf8'); } catch { return null; }
  if (txt.length > 65536) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

export interface RegisterOpts extends Partial<DocsDeps> {
  /** Çalışma zamanı parçaları (testte sahtelenir). */
  rt?: Partial<DocsRuntime>;
}

/**
 * Uçları kaydeder. Testte bağımlılıklar enjekte edilir; üretimde env = process.env,
 * sql = db.ts global istemcisi, hazırlık ilk istekte tembel. Limit durumu (kovalar,
 * semaforlar) burada, yani yalnız bayrak açıkken oluşur.
 */
export function registerDocsRoutes(app: Hono<any, any, any>, opts: RegisterOpts = {}): DocsDepsFull {
  const env = opts.env ?? process.env;
  const sql = opts.sql ?? globalSql;
  const now = opts.now ?? Date.now;
  const readiness = opts.readiness ?? createReadiness({ env, dbProbe: defaultDbProbe(sql), now });
  const o = opts.rt ?? {};
  const limits = o.limits ?? createDocsLimits({ now });
  const rt: DocsRuntime = {
    withTx: o.withTx ?? (<T>(auth: DocsAuth, fn: Parameters<typeof withDocsTx<T>>[2]) => withDocsTx<T>(sql, auth, fn)),
    probes: o.probes ?? defaultProbes,
    limits,
    sanitize: o.sanitize ?? defaultSanitize,
    freeMb: o.freeMb ?? ((root: string) => defaultFreeMb(root)),
    rss: o.rss ?? defaultRss,
    scan: o.scan,
    reencoder: o.reencoder,
    readLastMaint: o.readLastMaint ?? readLastMaintFile,
  };
  const deps: DocsDepsFull = { env, sql, now, readiness, rate: opts.rate ?? limits.rate, rt };
  for (const r of DOCS_ROUTES) app.on(r.method, r.path, (c) => runDocsRoute(c, r, deps));
  return deps;
}
