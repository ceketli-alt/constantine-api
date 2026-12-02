/**
 * SPEC-DOCS §12.6 kripto / disk (T-C-01…06, T-D-01…03) + §3.2 dosya adı + §11 log biçimi.
 * Geçici dizin (mkdtemp); /var altında hiçbir şey oluşturulmaz.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  canaryPath, freeMb, hasFreeSpace, loadDecrypted, newStorageKey, pathFor, PurgedError, readObject,
  storeEncrypted, storeThenCommit, STORAGE_KEY_RE, verifyAllCanaries, writeCanaryFile, writeObjectAtomic,
} from '../docs/blobstore.js';
import { IntegrityError, kekFingerprint, openObject, sealObject, WRAPPED_DEK_LEN } from '../docs/crypto.js';
import type { Keyring } from '../docs/keyring.js';
import { cleanDisplayName } from '../docs/names.js';
import { formatDocsEvent, formatDocsLine, sanitizeLogFields } from '../docs/log.js';
import { toDocJson } from '../docs/http.js';
import type { DocRow } from '../docs/types.js';

const dirs: string[] = [];
async function root(): Promise<string> {
  const r = await mkdtemp(path.join(tmpdir(), 'docs-blob-'));
  dirs.push(r);
  await mkdir(path.join(r, 'objects'), { mode: 0o700 });
  await mkdir(path.join(r, 'tmp'), { mode: 0o700 });
  return r;
}
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

const ring = (active: number, ...ids: number[]): Keyring => {
  const keys = new Map<number, Buffer>();
  for (const i of ids) keys.set(i, randomBytes(32));
  return { keys, activeId: active };
};
const PDF = Buffer.from('%PDF-1.4\n% sentetik içerik\n%%EOF\n');

async function stored(r: string, k: Keyring, mime: 'application/pdf' | 'image/png' = 'application/pdf', plain: Buffer = PDF) {
  const id = randomUUID();
  const o = await storeEncrypted(r, k, id, mime, plain);
  return { id, mime, storage_key: o.storageKey, key_id: o.keyId, wrapped_dek: o.wrappedDek as Uint8Array | null, content_mac: o.contentMac };
}

describe('T-C kripto', () => {
  it('T-C-01 gidiş-dönüş; diskte düz metin yok; biçim CYD1|01; wrapped_dek 60, mac 32', async () => {
    const r = await root();
    const k = ring(1, 1);
    const row = await stored(r, k);
    expect(await loadDecrypted(r, k, row)).toEqual(PDF);
    const disk = await readObject(r, row.storage_key);
    expect(disk.subarray(0, 5)).toEqual(Buffer.from([0x43, 0x59, 0x44, 0x31, 0x01]));
    expect(disk.includes(Buffer.from('%PDF'))).toBe(false);
    expect(disk.includes(Buffer.from('sentetik'))).toBe(false);
    expect(disk.length).toBe(5 + 12 + PDF.length + 16);
    expect(row.wrapped_dek!.length).toBe(WRAPPED_DEK_LEN);
    expect(row.content_mac.length).toBe(32);
    expect(row.key_id).toBe(1);
  });

  it('T-C-02 iki satırın storage_key takası → IntegrityError, bayt dönmez', async () => {
    const r = await root();
    const k = ring(1, 1);
    const a = await stored(r, k);
    const b = await stored(r, k, 'application/pdf', Buffer.from('%PDF-1.7\nbaşka\n%%EOF'));
    await expect(loadDecrypted(r, k, { ...a, storage_key: b.storage_key })).rejects.toBeInstanceOf(IntegrityError);
    await expect(loadDecrypted(r, k, { ...b, storage_key: a.storage_key })).rejects.toBeInstanceOf(IntegrityError);
    // wrapped_dek + storage_key birlikte taşınsa da id AAD'de → yakalanır
    await expect(loadDecrypted(r, k, { ...a, storage_key: b.storage_key, wrapped_dek: b.wrapped_dek, content_mac: b.content_mac })).rejects.toBeInstanceOf(IntegrityError);
    // mime AAD'de: DB'deki mime değiştirilirse yakalanır
    await expect(loadDecrypted(r, k, { ...a, mime: 'image/png' })).rejects.toBeInstanceOf(IntegrityError);
  });

  it('T-C-03 tek bit (dosyada, wrapped_dek\'te, mac\'te) → IntegrityError', async () => {
    const r = await root();
    const k = ring(1, 1);
    const row = await stored(r, k);
    const p = pathFor(r, row.storage_key);
    const orig = await readFile(p);
    for (const off of [0, 4, 5, 17, orig.length - 1]) {
      const bad = Buffer.from(orig); bad[off]! ^= 0x01;
      await writeFile(p, bad);
      await expect(loadDecrypted(r, k, row), `ofset ${off}`).rejects.toBeInstanceOf(IntegrityError);
    }
    await writeFile(p, orig);
    const w = Buffer.from(row.wrapped_dek!); w[30]! ^= 0x80;
    await expect(loadDecrypted(r, k, { ...row, wrapped_dek: w })).rejects.toBeInstanceOf(IntegrityError);
    const m = Buffer.from(row.content_mac); m[0]! ^= 0x01;
    await expect(loadDecrypted(r, k, { ...row, content_mac: m })).rejects.toBeInstanceOf(IntegrityError);
    await writeFile(p, orig.subarray(0, 10));
    await expect(loadDecrypted(r, k, row)).rejects.toBeInstanceOf(IntegrityError);
    await rm(p);
    await expect(loadDecrypted(r, k, row)).rejects.toBeInstanceOf(IntegrityError);   // eksik dosya
  });

  it('T-C-04 wrapped_dek=NULL → PurgedError (işleyici 404 döner)', async () => {
    const r = await root();
    const k = ring(1, 1);
    const row = await stored(r, k);
    await expect(loadDecrypted(r, k, { ...row, wrapped_dek: null })).rejects.toBeInstanceOf(PurgedError);
  });

  it('T-C-05 eski key_id ile yazılan dosya yeni aktif anahtarla okunur; yeni yazımlar yeni id', async () => {
    const r = await root();
    const k = ring(1, 1, 2);
    const old = await stored(r, k);
    expect(old.key_id).toBe(1);
    const k2: Keyring = { keys: k.keys, activeId: 2 };
    expect(await loadDecrypted(r, k2, old)).toEqual(PDF);
    const neu = await stored(r, k2);
    expect(neu.key_id).toBe(2);
    expect(await loadDecrypted(r, k2, neu)).toEqual(PDF);
    // anahtarlıkta olmayan key_id → IntegrityError
    await expect(loadDecrypted(r, { keys: new Map([[2, k.keys.get(2)!]]), activeId: 2 }, old)).rejects.toBeInstanceOf(IntegrityError);
  });

  it('T-C-06 canary: var olanın üzerine yazmaz; başka anahtarla yazılmış canary çözülmez', async () => {
    const r = await root();
    const k = ring(1, 1);
    await writeCanaryFile(r, 1, k.keys.get(1)!);
    const before = await readFile(canaryPath(r, 1));
    await expect(writeCanaryFile(r, 1, randomBytes(32))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(canaryPath(r, 1))).toEqual(before);
    expect(await verifyAllCanaries(r, k)).toBe(true);
    expect((await stat(canaryPath(r, 1))).mode & 0o777).toBe(0o600);
    expect(before.subarray(0, 6)).toEqual(Buffer.from([0x43, 0x59, 0x43, 0x31, 0x00, 0x01]));
    const other = ring(1, 1);
    expect(await verifyAllCanaries(r, other)).toBe(false);
    expect(() => canaryPath(r, 0)).toThrow();
    expect(() => canaryPath(r, 32768)).toThrow();
  });

  it('parmak izi sha256(KEK) ilk 8 hex; aynı düz metin iki kez farklı şifreli bayt', () => {
    const kek = Buffer.alloc(32, 7);
    expect(kekFingerprint(kek)).toMatch(/^[0-9a-f]{8}$/);
    const id = randomUUID();
    const a = sealObject(kek, id, 'application/pdf', PDF);
    const b = sealObject(kek, id, 'application/pdf', PDF);
    expect(a.blob.equals(b.blob)).toBe(false);
    expect(a.wrappedDek.equals(b.wrappedDek)).toBe(false);
    expect(a.contentMac.equals(b.contentMac)).toBe(true);    // MAC düzden, anahtarlı
    expect(openObject(kek, id, 'application/pdf', a.blob, a.wrappedDek, a.contentMac)).toEqual(PDF);
    expect(() => openObject(Buffer.alloc(32, 8), id, 'application/pdf', a.blob, a.wrappedDek, a.contentMac)).toThrow(IntegrityError);
  });
});

describe('T-D disk', () => {
  it('T-D-01 pathFor: kaçış ve regex dışı anahtar → throw', async () => {
    const r = await root();
    for (const bad of ['../x', '../../etc/passwd', 'ab/cd/../../../x.cyd', '/abs/x.cyd', 'AB/cd/' + 'a'.repeat(32) + '.cyd',
      'ab/cd/' + 'a'.repeat(31) + '.cyd', 'ab/cd/' + 'a'.repeat(32) + '.cyd\n', 'ab\\cd\\' + 'a'.repeat(32) + '.cyd', '']) {
      expect(() => pathFor(r, bad), JSON.stringify(bad)).toThrow();
    }
    const k = newStorageKey();
    expect(k).toMatch(STORAGE_KEY_RE);
    expect(pathFor(r, k)).toBe(path.join(r, 'objects', k));
    expect(k.slice(0, 2)).toBe(k.slice(6, 8));
    expect(k.slice(3, 5)).toBe(k.slice(8, 10));
  });

  it('T-D-02 boş alan tabanı (statfs sahte)', async () => {
    const r = await root();
    const sf = async () => ({ bavail: 1000, bsize: 1024 * 1024 });   // 1000 MB boş
    expect(await freeMb(r, sf)).toBe(1000);
    expect(await hasFreeSpace(r, 4096, sf)).toBe(false);
    expect(await hasFreeSpace(r, 1000, sf)).toBe(true);
    expect(await freeMb(r, async () => ({ bavail: 3n, bsize: 4096n }))).toBe(0);
    expect(await freeMb(r)).toBeGreaterThan(0);   // gerçek statfs
  });

  it('T-D-03 Tx-2 hatası → dosya unlink, hata yeniden fırlar; başarıda dosya kalır', async () => {
    const r = await root();
    const k = ring(1, 1);
    let key = '';
    await expect(storeThenCommit(r, k, randomUUID(), 'application/pdf', PDF, async (o) => {
      key = o.storageKey;
      await stat(pathFor(r, key));                // commit anında dosya diskte
      throw new Error('tx2 reddetti');
    })).rejects.toThrow('tx2 reddetti');
    await expect(stat(pathFor(r, key))).rejects.toMatchObject({ code: 'ENOENT' });
    const ok = await storeThenCommit(r, k, randomUUID(), 'application/pdf', PDF, async (o) => o.storageKey);
    expect((await stat(pathFor(r, ok))).isFile()).toBe(true);
  });

  it('§3.3 atomik yazım: 0600 dosya, 0700 alt dizin, tmp boş kalır, aynı anahtar ikinci kez yazılmaz', async () => {
    const r = await root();
    const key = newStorageKey();
    await writeObjectAtomic(r, key, Buffer.from('x'));
    const p = pathFor(r, key);
    expect((await stat(p)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(p))).mode & 0o777).toBe(0o700);
    expect((await stat(path.dirname(path.dirname(p)))).mode & 0o777).toBe(0o700);
    expect(await readdir(path.join(r, 'tmp'))).toEqual([]);
    // Yarıda kalmış ara dosya varsa O_EXCL yazımı reddeder; final dosya değişmez.
    await writeFile(path.join(r, 'tmp', `${path.basename(key, '.cyd')}.part`), 'yarım');
    await expect(writeObjectAtomic(r, key, Buffer.from('y'))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(p, 'utf8')).toBe('x');
  });
});

describe('§3.2 display_name', () => {
  it('temizler, uzantıyı türe göre yeniden yazar, ≤120', () => {
    expect(cleanDisplayName('fiş Aralık.PDF', 'application/pdf')).toBe('fiş Aralık.pdf');
    expect(cleanDisplayName('IMG_1234.HEIC', 'image/jpeg')).toBe('IMG_1234.jpg');
    expect(cleanDisplayName('../../etc/passwd', 'application/pdf')).toBe('etcpasswd.pdf');
    expect(cleanDisplayName('a\u0000b.pdf', 'application/pdf')).toBe('ab.pdf');
    expect(cleanDisplayName('fatura\u202Egpj.exe', 'application/pdf')).toBe('faturagpj.pdf');
    expect(cleanDisplayName('C:\\x\\y.png', 'image/png')).toBe('Cxy.png');
    expect(cleanDisplayName('...gizli', 'image/png')).toBe('gizli.png');
    expect(cleanDisplayName('', 'image/png')).toBe('belge.png');
    expect(cleanDisplayName('...', 'image/png')).toBe('belge.png');
    expect(cleanDisplayName(undefined, 'application/pdf')).toBe('belge.pdf');
    expect(cleanDisplayName('e\u0301', 'application/pdf')).toBe('\u00e9.pdf');   // NFC
    const long = cleanDisplayName('ş'.repeat(500) + '.pdf', 'application/pdf');
    expect(Array.from(long).length).toBe(120);
    expect(long.endsWith('.pdf')).toBe(true);
    const emoji = cleanDisplayName('😀'.repeat(200), 'image/jpeg');
    expect(Array.from(emoji).length).toBe(120);
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);   // yarım vekil çift yok
    // DB kısıtı: display_name !~ '[/\\:[:cntrl:]]'
    for (const s of [long, emoji, cleanDisplayName('a/b\\c:d\u0085e\u007f', 'image/png')]) expect(s).not.toMatch(/[/\\:\p{Cc}]/u);
  });
});

describe('§11 log biçimi', () => {
  it('işlem satırı sabit alan sırası; bilinmeyen alan ve UUID olmayan kimlik düşer', () => {
    const line = formatDocsLine({
      op: 'upload', st: 201, code: 'ok', doc: 'ABCDEF00-0000-4000-8000-000000000001', user: 'not-uuid', pk: 'expense',
      mime: 'application/pdf', in: 10, out: 0, ms: 12.6,
      ...({ display_name: 'gizli.pdf', parent_id: 'x', ip: '1.2.3.4' } as object),
    } as any, new Date('2026-12-01T00:00:00.000Z'));
    expect(line).toBe('[docs] {"ts":"2026-12-01T00:00:00.000Z","op":"upload","st":201,"code":"ok","doc":"abcdef00-0000-4000-8000-000000000001","user":"?","pk":"expense","mime":"application/pdf","in":10,"out":0,"ms":13}');
    expect(sanitizeLogFields({ pk: 'staff', mime: 'text/html', code: 'Bad Code!' }, 't')).toEqual({ ts: 't', code: '?', pk: '?', mime: '?' });
    expect(formatDocsEvent('integrity_error', { doc: 'x' }, new Date(0))).toBe('[docs] integrity_error {"ts":"1970-01-01T00:00:00.000Z","doc":"?"}');
  });

  it('toDocJson gizli alanları taşımaz; parent_changed yalnız true iken', () => {
    const row: DocRow = {
      id: randomUUID(), parent_kind: 'expense', parent_id: randomUUID(), kind: 'receipt', sensitivity: 'normal',
      boat_id: randomUUID(), parent_creator: randomUUID(), mime: 'application/pdf', byte_size: 5, width: null, height: null,
      display_name: 'a.pdf', storage_key: newStorageKey(), key_id: 1, wrapped_dek: Buffer.alloc(60), content_mac: Buffer.alloc(32),
      sanitizer: 'pdf-lint-v2', scan_status: 'not_scanned', uploaded_by: randomUUID(), created_at: new Date('2026-12-01T10:00:00Z'),
      deleted_at: null, deleted_by: null, delete_reason: null, purged_at: null,
    };
    const j = toDocJson(row, { canDelete: true, parentChanged: false });
    expect(Object.keys(j)).toEqual(['id', 'parent_kind', 'parent_id', 'kind', 'mime', 'byte_size', 'width', 'height', 'display_name', 'created_at', 'uploaded_by', 'can_delete']);
    expect(j.created_at).toBe('2026-12-01T10:00:00.000Z');
    expect(toDocJson(row, { canDelete: false, parentChanged: true }).parent_changed).toBe(true);
  });
});

