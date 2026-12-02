/**
 * POST /docs/v1/files?parent_kind=&parent_id=&kind= (§5.4 boru hattı).
 * Ortak ön adımlar (giriş, hazırlık, yükleme kovaları, UUID, parent_kind) routes.ts'te geçti.
 *
 *  1. RSS bekçisi (ucuz, ilk iş)                    → 503 busy
 *  2. kind tür çiftine uymuyor                       → 400
 *  3. kullanıcı yükleme kilidi (global semafordan önce; her çıkışta bırakılır) → 429 upload_in_progress
 *  4. Tx-1: G, V, W/C + canlı sayı + 24 saat kotası + kullanıcı çöpü + toplam (retler access_log deny)
 *  5. disk: boş alan tabanı, canlı + parent_gone tavanı → 507
 *  6. alım semaforu (3) → gövde (Content-Length/akış sınırı 413, 240 sn / 16 KiB/s → 408) → tek `file`
 *  7. işleme semaforu (1, ≤10 sn sıra) → 503 busy
 *  8–9. sanitize (sniff + temizleyici) → 415 / 422 (access_log reject)
 *  10. DOCS_IMAGE_REENCODE=im: görüntü ImageMagick kum havuzunda yeniden kodlanır (reencode.ts),
 *      çıktı yeniden sniff + §7.2'den geçer; kuyruk dolu → 503 busy, zaman aşımı → 422 sanitize_timeout
 *  11. DOCS_SCANNER=clamd: tarama (clamd.ts scanUpload; FOUND 422, hata closed → 503 / open → scan_status 'error')
 *  12. şifrele + atomik yaz; işleme semaforu bırakılır
 *  13. Tx-2: yoklama + sayı yeniden (TOCTOU), parmak izi V'den → INSERT + access_log upload;
 *      ret ya da hata → dosya unlink (23514 → 500 internal)
 *  14. 201 Doc
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createClamdScan, scanUpload } from '../clamd.js';
import { createReencoder, reencodeAndResanitize } from '../reencode.js';
import { measureParent, rules } from '../authz.js';
import { storeEncrypted, unlinkObject } from '../blobstore.js';
import { docsJson, toDocJson, DocsHttpError } from '../http.js';
import {
  BODY_EXTRA_BYTES, BUSY_RETRY_S, assertRssOk, readBodyGuarded, type Release,
} from '../limits.js';
import { cleanDisplayName } from '../names.js';
import {
  DOC_COLS, denyIn, err, unwrap, writeAccess, type DocsCtx, type DocsFullHandler,
} from '../routes-shared.js';
import {
  DOCS_LIMITS, PARENTS, isDocKind, kindAllowed, type DocRow, type DocsTx, type ParentKind, type SanitizeFail,
} from '../types.js';
import type { Context } from 'hono';

const MIB = 1024 * 1024;

interface Quotas { live: number; dayN: number; dayB: number; dayWaitS: number; trashB: number; totalB: number }

async function readQuotas(tx: DocsTx, pk: ParentKind, pid: string, uid: string): Promise<Quotas> {
  const r = (await tx`/* docs:quotas */ select
      (select count(*) from docs.documents where parent_kind = ${pk} and parent_id = ${pid}::uuid and deleted_at is null) as live,
      (select count(*) from docs.documents where uploaded_by = ${uid}::uuid and created_at > now() - interval '24 hours') as day_n,
      (select coalesce(sum(byte_size), 0) from docs.documents where uploaded_by = ${uid}::uuid and created_at > now() - interval '24 hours') as day_b,
      (select coalesce(ceil(extract(epoch from (min(created_at) + interval '24 hours' - now()))), 0)
         from docs.documents where uploaded_by = ${uid}::uuid and created_at > now() - interval '24 hours') as day_wait,
      (select coalesce(sum(byte_size), 0) from docs.documents where deleted_by = ${uid}::uuid and deleted_at is not null and purged_at is null) as trash_b,
      (select coalesce(sum(byte_size), 0) from docs.documents where purged_at is null and (deleted_at is null or delete_reason = 'parent_gone')) as total_b`)[0] ?? {};
  const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
  return { live: n(r.live), dayN: n(r.day_n), dayB: n(r.day_b), dayWaitS: n(r.day_wait), trashB: n(r.trash_b), totalB: n(r.total_b) };
}

async function liveCount(tx: DocsTx, pk: ParentKind, pid: string): Promise<number> {
  const r = await tx`/* docs:live_count */ select count(*) as n from docs.documents where parent_kind = ${pk} and parent_id = ${pid}::uuid and deleted_at is null`;
  return Number(r?.[0]?.n ?? 0);
}

/** Tam olarak tek `file` alanı (File), başka alan yok; değilse 400. */
async function singleFile(raw: Uint8Array, contentType: string): Promise<File> {
  let fd: FormData;
  try {
    fd = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
  } catch {
    throw err(400, 'bad_request');
  }
  let n = 0;
  let file: File | null = null;
  for (const [k, v] of fd.entries()) {
    n++;
    if (k === 'file' && typeof v !== 'string') file = v as File;
  }
  if (n !== 1 || !file) throw err(400, 'bad_request');
  return file;
}

/** 415/422 retini access_log'a `reject` yazar (ayrı kısa tx; yazılamazsa cevap yine ret). */
async function logReject(c: Context, ctx: DocsCtx, pk: ParentKind, pid: string, reason: string): Promise<void> {
  try {
    await ctx.deps.rt.withTx(ctx.auth, (tx) => writeAccess(tx, c, ctx, { action: 'reject', pk, parentId: pid, reason }));
  } catch { /* denetim satırı en iyi çaba; ret cevabı değişmez */ }
}

/** Temizleyici reddi → access_log `reject` yazar, 415/422 (boş dosya 400) hatasını DÖNER (çağıran fırlatır). */
async function rejectFrom(c: Context, ctx: DocsCtx, pk: ParentKind, pid: string, s: SanitizeFail): Promise<DocsHttpError> {
  if (s.status === 415) {
    await logReject(c, ctx, pk, pid, `type_${s.detected}`);
    return err(415, 'unsupported_type', { detected: s.detected });
  }
  if (s.status === 422) {
    await logReject(c, ctx, pk, pid, s.reason);
    return err(422, 'rejected_content', { reason: s.reason });
  }
  return err(400, 'bad_request');
}

export const handleUpload: DocsFullHandler = async (c, ctx) => {
  const rt = ctx.deps.rt;
  const { cfg, root, keyring } = ctx.ready;
  const pk = ctx.params.parentKind!;
  const pid = ctx.params.parentId!;
  const uid = ctx.auth.userId;
  const at = { pk, parentId: pid };

  // 1. RSS
  assertRssOk(rt.rss);
  // 2. kind
  const kind = c.req.query('kind');
  if (!isDocKind(kind) || !kindAllowed(pk, kind)) throw err(400, 'bad_request');
  // 3. kullanıcı kilidi
  const unlock = rt.limits.userUpload.tryLock(uid);
  if (!unlock) throw err(429, 'upload_in_progress', { retry_after: BUSY_RETRY_S });
  let relRecv: Release | null = null;
  let relProc: Release | null = null;
  try {
    // 4. Tx-1
    const t1 = unwrap(await rt.withTx(ctx.auth, async (tx) => {
      const pa = await measureParent(tx, pk, pid, { write: true }, rt.probes);
      if (!rules.visible(pa)) return denyIn(tx, c, ctx, at, err(404, 'not_found'));
      if (!rules.upload(pa)) return denyIn(tx, c, ctx, at, err(403, 'forbidden'));
      const q = await readQuotas(tx, pk, pid, uid);
      if (q.live >= PARENTS[pk].max) return denyIn(tx, c, ctx, at, err(409, 'too_many_files'));
      if (q.dayN >= DOCS_LIMITS.dailyFiles || q.dayB >= DOCS_LIMITS.dailyBytes) {
        return denyIn(tx, c, ctx, at, err(429, 'daily_quota', { retry_after: Math.max(1, q.dayWaitS) }));
      }
      if (q.trashB >= cfg.userTrashMb * MIB) return denyIn(tx, c, ctx, at, err(429, 'trash_quota', { retry_after: 3600 }));
      return q;
    }));

    // 5. disk
    if ((await rt.freeMb(root)) < cfg.minFreeMb) throw err(507, 'insufficient_storage');
    if (t1.totalB >= cfg.maxTotalMb * MIB) throw err(507, 'insufficient_storage');

    // 6. gövde
    const ct = c.req.header('content-type') ?? '';
    if (!/^multipart\/form-data\s*;/i.test(ct)) throw err(400, 'bad_request');
    relRecv = rt.limits.recv.tryAcquire();
    if (!relRecv) throw err(503, 'busy', { retry_after: BUSY_RETRY_S });
    const raw = await readBodyGuarded(c.req.raw, { maxBytes: cfg.maxBytes + BODY_EXTRA_BYTES, user: uid });
    const file = await singleFile(raw, ct);
    relRecv();
    relRecv = null;
    if (file.size > cfg.maxBytes) throw err(413, 'too_large');
    const input = new Uint8Array(await file.arrayBuffer());
    ctx.log.in = input.byteLength;

    // 7. işleme semaforu
    relProc = await rt.limits.process.acquire(DOCS_LIMITS.processQueueWaitMs);
    if (!relProc) throw err(503, 'busy', { retry_after: BUSY_RETRY_S });

    // 8–9. sniff + temizleyici
    const s0 = await rt.sanitize(input, kind);
    if (!s0.ok) throw await rejectFrom(c, ctx, pk, pid, s0);
    let s = s0;
    ctx.log.mime = s.mime;

    // 10. yeniden kodlama eklentisi (§7.4; PDF dokunulmaz)
    if (cfg.imageReencode === 'im' && s.mime !== 'application/pdf') {
      rt.reencoder ??= createReencoder({ workDir: path.join(root, 'work') });
      const r = await reencodeAndResanitize(s, kind, rt.reencoder, rt.sanitize);
      if (!r.ok) {
        if (r.status === 503) throw err(503, 'busy', { retry_after: r.retry_after });
        throw await rejectFrom(c, ctx, pk, pid, r);
      }
      s = r;
    }

    // 11. tarayıcı (§7.6; off → soket açılmaz)
    const sc = await scanUpload(s.bytes, cfg, rt.scan ?? createClamdScan(cfg.scannerSocket));
    if (!sc.ok) {
      if (sc.status === 422) {
        await logReject(c, ctx, pk, pid, sc.reason);
        throw err(422, 'rejected_content', { reason: sc.reason });
      }
      throw err(503, 'scanner_unavailable');
    }
    const scanStatus = sc.scanStatus;

    // 12. şifrele + atomik yaz
    const id = randomUUID();
    ctx.log.doc = id;
    const displayName = cleanDisplayName(file.name, s.mime);
    const obj = await storeEncrypted(root, keyring, id, s.mime, s.bytes);
    relProc();
    relProc = null;

    // 13. Tx-2
    let res: { row: DocRow; canDelete: boolean };
    try {
      res = unwrap(await rt.withTx(ctx.auth, async (tx) => {
        const pa = await measureParent(tx, pk, pid, { write: true }, rt.probes);
        if (!rules.visible(pa) || !pa.v) return denyIn(tx, c, ctx, at, err(404, 'not_found'));
        if (!rules.upload(pa)) return denyIn(tx, c, ctx, at, err(403, 'forbidden'));
        if ((await liveCount(tx, pk, pid)) >= PARENTS[pk].max) return denyIn(tx, c, ctx, at, err(409, 'too_many_files'));
        const ins = await tx.unsafe(
          `/* docs:insert */ insert into docs.documents
             (id, parent_kind, parent_id, kind, boat_id, parent_creator, mime, byte_size, width, height,
              display_name, storage_key, key_id, wrapped_dek, content_mac, sanitizer, scan_status, uploaded_by)
           values ($1::uuid, $2, $3::uuid, $4, $5::uuid, $6::uuid, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::uuid)
           returning ${DOC_COLS}`,
          [id, pk, pid, kind, pa.v.boat_id, pa.v.creator, s.mime, s.bytes.byteLength, s.width, s.height,
            displayName, obj.storageKey, obj.keyId, obj.wrappedDek, obj.contentMac, s.sanitizer, scanStatus, uid],
          { simple: false },
        );
        const row = ins?.[0] as DocRow;
        await writeAccess(tx, c, ctx, { action: 'upload', doc: id, pk, parentId: pid });
        return { row, canDelete: rules.del(pa, row) };
      }));
    } catch (e) {
      await unlinkObject(root, obj.storageKey).catch(() => {});
      if (e instanceof DocsHttpError) throw e;
      throw err(500, 'internal');   // 23514 dahil: kısıt ihlali → dosya silindi, [docs] satırı code=internal
    }
    return docsJson(c, 201, toDocJson(res.row, { canDelete: res.canDelete }));
  } finally {
    relRecv?.();
    relProc?.();
    unlock();
  }
};
