/**
 * GET /docs/v1/files/:id/content (§5.5 indirme, §8 başlıklar).
 *
 * tx: belge satırı (canlı) → G → [crm_rest] V, SA → (F ya da SA) → access_log download → COMMIT.
 * Tx dışında: RSS bekçisi → [Sürüm 3, SEC-3] kullanıcı indirme kilidi (1) → indirme semaforu (2) → dosya oku + DEK çöz + içerik çöz + MAC doğrula
 * (doğrulanmadan tek bayt gönderilmez) → akış. Semafor akış bitince/kapanınca ya da en geç
 * 120 sn'de bırakılır. Görünmeyen, silinmiş ve olmayan belge AYNI 404'ü alır.
 * HEAD bu işleyiciye hiç ulaşmaz (routes.ts: 405).
 */
import { measureParent, rules } from '../authz.js';
import { PurgedError, loadDecrypted } from '../blobstore.js';
import { IntegrityError } from '../crypto.js';
import { contentHeaders } from '../http.js';
import { BUSY_RETRY_S, assertRssOk, streamWithRelease } from '../limits.js';
import { logDocsEvent } from '../log.js';
import { denyIn, err, selectDoc, unwrap, writeAccess, type DocsFullHandler } from '../routes-shared.js';

export const handleContent: DocsFullHandler = async (c, ctx) => {
  const id = ctx.params.id!;
  const rt = ctx.deps.rt;

  const row = unwrap(await rt.withTx(ctx.auth, async (tx) => {
    const doc = await selectDoc(tx, id, { live: true, lock: false });
    if (!doc) return denyIn(tx, c, ctx, { doc: id }, err(404, 'not_found'));
    const at = { doc: id, pk: doc.parent_kind, parentId: doc.parent_id };
    ctx.log.pk = doc.parent_kind;
    const pa = await measureParent(tx, doc.parent_kind, doc.parent_id, { write: false }, rt.probes);
    if (!rules.rowVisible(pa, doc)) return denyIn(tx, c, ctx, at, err(404, 'not_found'));
    await writeAccess(tx, c, ctx, { action: 'download', ...at });
    return doc;
  }));
  ctx.log.mime = row.mime;

  assertRssOk(rt.rss);
  const relUser = rt.limits.userDownload.tryLock(ctx.auth.userId);
  if (!relUser) throw err(503, 'busy', { retry_after: BUSY_RETRY_S });
  const relGlobal = rt.limits.download.tryAcquire();
  if (!relGlobal) { relUser(); throw err(503, 'busy', { retry_after: BUSY_RETRY_S }); }
  const release = () => { relGlobal(); relUser(); };
  let plain: Buffer;
  try {
    plain = await loadDecrypted(ctx.ready.root, ctx.ready.keyring, row);
  } catch (e) {
    release();
    if (e instanceof PurgedError) throw err(404, 'not_found');
    if (e instanceof IntegrityError) {
      logDocsEvent('integrity_error', { doc: id, user: ctx.auth.userId });
      throw err(500, 'integrity_error');
    }
    throw e;
  }
  ctx.log.out = plain.byteLength;
  const body = streamWithRelease(plain, release);
  return new Response(body, { status: 200, headers: contentHeaders(row.mime, plain.byteLength, row.display_name) });
};
