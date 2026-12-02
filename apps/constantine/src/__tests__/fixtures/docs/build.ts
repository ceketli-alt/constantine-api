/**
 * SPEC-DOCS §12.5 fikstürleri programla üretilir (kişisel veri yok; adresler @test.invalid).
 * Bu dosya test değildir (vitest yalnız *.test.ts çalıştırır); docs-*.test.ts dosyaları import eder.
 */
import { crc32, deflateSync } from 'node:zlib';

export const enc = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'latin1'));
export const cat = (...parts: Array<Uint8Array | string | number[]>): Uint8Array => {
  const bufs = parts.map((p) => (typeof p === 'string' ? enc(p) : Array.isArray(p) ? Uint8Array.from(p) : p));
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
};
export const indexOf = (hay: Uint8Array, needle: Uint8Array | string): number => Buffer.from(hay).indexOf(Buffer.from(typeof needle === 'string' ? enc(needle) : needle));

// ─────────────────────────────────────────────────────────────────────────────
// JPEG
// ─────────────────────────────────────────────────────────────────────────────

const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
export const seg = (marker: number, payload: Uint8Array | number[]): Uint8Array =>
  cat([0xff, marker, ...be16((payload.length) + 2)], Uint8Array.from(payload));

export const JFIF = seg(0xe0, [...enc('JFIF\0'), 1, 1, 0, 0, 72, 0, 72, 2, 1, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]); // 2×1 küçük resim
export const DQT = seg(0xdb, [0, ...new Array(64).fill(1)]);
export const DHT = seg(0xc4, [0x00, 0, 1, ...new Array(14).fill(0), 0]);
export const sof = (w: number, h: number, marker = 0xc0) => seg(marker, [8, ...be16(h), ...be16(w), 1, 1, 0x11, 0]);
export const SOS = seg(0xda, [1, 1, 0, 0, 63, 0]);
/** Entropi verisi: FF 00 doldurma ve RST işaretleri içerir. */
export const ENTROPY = Uint8Array.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78, 0x9a]);

/** EXIF (II) IFD0: Make, Orientation, GPS IFD işaretçisi; GPS IFD: enlem referansı + enlem. */
export function exifApp1(orientation: number, withGps = true): Uint8Array {
  const tiff: number[] = [];
  const le16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
  const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
  const ifd0Count = withGps ? 3 : 2;
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const makeOff = 8 + ifd0Size;            // "TESTCAM\0" (8 bayt)
  const gpsOff = makeOff + 8;
  tiff.push(...enc('II'), ...le16(42), ...le32(8));
  tiff.push(...le16(ifd0Count));
  tiff.push(...le16(0x010f), ...le16(2), ...le32(8), ...le32(makeOff));         // Make
  tiff.push(...le16(0x0112), ...le16(3), ...le32(1), ...le16(orientation), 0, 0); // Orientation
  if (withGps) tiff.push(...le16(0x8825), ...le16(4), ...le32(1), ...le32(gpsOff)); // GPS IFD
  tiff.push(...le32(0));
  tiff.push(...enc('TESTCAM\0'));
  if (withGps) {
    const ratOff = gpsOff + 2 + 2 * 12 + 4;
    tiff.push(...le16(2));
    tiff.push(...le16(0x0001), ...le16(2), ...le32(2), ...enc('N\0'), 0, 0);       // GPSLatitudeRef
    tiff.push(...le16(0x0002), ...le16(5), ...le32(3), ...le32(ratOff));           // GPSLatitude
    tiff.push(...le32(0));
    tiff.push(...le32(41), ...le32(1), ...le32(1), ...le32(1), ...le32(30), ...le32(1));
  }
  return seg(0xe1, [...enc('Exif\0\0'), ...tiff]);
}

export interface JpegOpts {
  w?: number; h?: number; sofMarker?: number;
  pre?: Uint8Array[];      // SOI'den sonra, DQT'den önce
  mid?: Uint8Array[];      // SOF'tan sonra, SOS'tan önce
  eoi?: boolean;
  trailer?: Uint8Array;    // EOI sonrası
}
export function jpeg(o: JpegOpts = {}): Uint8Array {
  return cat([0xff, 0xd8], ...(o.pre ?? [JFIF]), DQT, sof(o.w ?? 16, o.h ?? 8, o.sofMarker), DHT, ...(o.mid ?? []), SOS, ENTROPY,
    o.eoi === false ? [] : [0xff, 0xd9], o.trailer ?? []);
}

/** Basit bir ZIP (tek kayıtlı, stored): poliglot eki. */
export function zipFile(name = 'x.txt', content = 'polyglot'): Uint8Array {
  const n = enc(name), c = enc(content);
  const le16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const le32 = (v: number) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
  const crc = crc32(c) >>> 0;
  const local = cat([0x50, 0x4b, 3, 4, ...le16(10), 0, 0, 0, 0, 0, 0, 0, 0, ...le32(crc), ...le32(c.length), ...le32(c.length), ...le16(n.length), 0, 0], n, c);
  const central = cat([0x50, 0x4b, 1, 2, ...le16(10), ...le16(10), 0, 0, 0, 0, 0, 0, 0, 0, ...le32(crc), ...le32(c.length), ...le32(c.length), ...le16(n.length), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...le32(0)], n);
  const eocd = cat([0x50, 0x4b, 5, 6, 0, 0, 0, 0, 1, 0, 1, 0, ...le32(central.length), ...le32(local.length), 0, 0]);
  return cat(local, central, eocd);
}

// ─────────────────────────────────────────────────────────────────────────────
// PNG
// ─────────────────────────────────────────────────────────────────────────────

export const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
export function chunk(type: string, data: Uint8Array | number[] = [], badCrc = false): Uint8Array {
  const td = cat(type, Uint8Array.from(data));
  const crc = (crc32(td) >>> 0) ^ (badCrc ? 1 : 0);
  return cat(be32(data.length), td, be32(crc));
}
export const ihdr = (w: number, h: number, depth = 8, color = 2, interlace = 0) => chunk('IHDR', [...be32(w), ...be32(h), depth, color, 0, 0, interlace]);
/** Gerçek (çözülebilir) RGB IDAT: w×h gri piksel. */
export function idatRgb(w: number, h: number): Uint8Array {
  const raw = new Uint8Array(h * (1 + w * 3));
  for (let y = 0; y < h; y++) raw.fill(0x80, y * (1 + w * 3) + 1, (y + 1) * (1 + w * 3));
  return chunk('IDAT', deflateSync(raw));
}
export interface PngOpts { w?: number; h?: number; before?: Uint8Array[]; after?: Uint8Array[]; trailer?: Uint8Array; idat?: Uint8Array[] }
export function png(o: PngOpts = {}): Uint8Array {
  const w = o.w ?? 4, h = o.h ?? 3;
  return cat(PNG_SIG, ihdr(w, h), ...(o.before ?? []), ...(o.idat ?? [idatRgb(Math.min(w, 64), Math.min(h, 64))]), ...(o.after ?? []), chunk('IEND'), o.trailer ?? []);
}

/** Çıktıdaki chunk türleri (sırayla). */
export function pngChunkTypes(b: Uint8Array): string[] {
  const out: string[] = [];
  let i = 8;
  while (i + 8 <= b.length) {
    const len = Buffer.from(b).readUInt32BE(i);
    out.push(Buffer.from(b.subarray(i + 4, i + 8)).toString('latin1'));
    i += 12 + len;
  }
  return out;
}
/** Çıktıdaki JPEG işaretleri (SOS'a kadar ve sonrası; entropi atlanır). */
export function jpegMarkers(b: Uint8Array): number[] {
  const out: number[] = [];
  let i = 2;
  while (i + 2 <= b.length) {
    if (b[i] !== 0xff) break;
    const m = b[i + 1]!;
    out.push(m);
    if (m === 0xd9) break;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    i += 2 + len;
    if (m === 0xda) {
      while (i + 1 < b.length && !(b[i] === 0xff && b[i + 1] !== 0 && !(b[i + 1]! >= 0xd0 && b[i + 1]! <= 0xd7))) i++;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// PDF
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Küçük PDF yazıcı: nesneleri sırayla ekler, ofsetleri tutar, xref tablosu / xref akışı yazar.
 * `raw` ile istenen her bayt (saldırı parçası) eklenebilir.
 */
export class PdfBuilder {
  private parts: Uint8Array[] = [];
  private len = 0;
  readonly offsets = new Map<number, number>();
  /** Nesne akışına konmuş nesneler: no → [kap, sıra]. */
  readonly compressed = new Map<number, [number, number]>();

  constructor(version = '1.7') { this.raw(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`); }

  get size(): number { return this.len; }

  raw(x: string | Uint8Array): this {
    const b = typeof x === 'string' ? enc(x) : x;
    this.parts.push(b);
    this.len += b.length;
    return this;
  }

  obj(n: number, body: string): this {
    this.offsets.set(n, this.len);
    return this.raw(`${n} 0 obj\n${body}\nendobj\n`);
  }

  /** dict: `<< … >>` içeriği (Length hariç). length: verilmezse doğru doğrudan uzunluk yazılır. */
  stream(n: number, dict: string, data: Uint8Array | string, o: { length?: string; eolAfter?: string } = {}): this {
    const d = typeof data === 'string' ? enc(data) : data;
    this.offsets.set(n, this.len);
    return this.raw(`${n} 0 obj\n<< ${dict} /Length ${o.length ?? d.length} >>\nstream\n`).raw(d).raw(`${o.eolAfter ?? '\n'}endstream\nendobj\n`);
  }

  /** Nesne akışı: objs = [no, gövde]. dictExtra ile /Type, /Filter vb. değiştirilebilir. */
  objStm(n: number, objs: Array<[number, string]>, o: { dict?: string; compress?: boolean } = {}): this {
    let header = '';
    let body = '';
    objs.forEach(([num, b], i) => {
      header += `${num} ${body.length} `;
      body += `${b}\n`;
      this.compressed.set(num, [n, i]);
    });
    const first = header.length;
    const plain = enc(header + body);
    const data = o.compress === false ? plain : deflateSync(plain);
    const dict = o.dict ?? `/Type /ObjStm /N ${objs.length} /First ${first} /Filter /FlateDecode`;
    return this.stream(n, dict, data);
  }

  /** Klasik xref tablosu + trailer + startxref + %%EOF. */
  finishTable(trailer: string, size?: number): Uint8Array {
    const max = Math.max(0, ...this.offsets.keys());
    const sz = size ?? max + 1;
    const xrefAt = this.len;
    let t = `xref\n0 ${sz}\n0000000000 65535 f \n`;
    for (let i = 1; i < sz; i++) {
      const off = this.offsets.get(i);
      t += off === undefined ? '0000000000 65535 f \n' : `${String(off).padStart(10, '0')} 00000 n \n`;
    }
    this.raw(t).raw(`trailer\n<< /Size ${sz} ${trailer} >>\nstartxref\n${xrefAt}\n%%EOF\n`);
    return this.build();
  }

  /**
   * Xref akışı (W [1 4 2], Flate, isteğe bağlı PNG Up öngörücüsü, Columns 7) + startxref + %%EOF.
   * extra2: kayıtlarda ek tip-2 girişleri ([no, kap, sıra]).
   */
  finishXrefStream(n: number, trailer: string, o: { predictor?: boolean; extra2?: Array<[number, number, number]>; dict?: string } = {}): Uint8Array {
    const entries = new Map<number, [number, number, number]>();
    for (const [k, off] of this.offsets) entries.set(k, [1, off, 0]);
    for (const [k, [c, i]] of this.compressed) entries.set(k, [2, c, i]);
    for (const [k, c, i] of o.extra2 ?? []) entries.set(k, [2, c, i]);
    const xrefAt = this.len;
    entries.set(n, [1, xrefAt, 0]);
    const size = Math.max(...entries.keys()) + 1;
    const rows: number[][] = [];
    for (let k = 0; k < size; k++) {
      const [t, f2, f3] = entries.get(k) ?? [0, 0, k === 0 ? 0xffff : 0];
      rows.push([t, ...be32(f2), (f3 >> 8) & 0xff, f3 & 0xff]);
    }
    let raw: number[];
    let parms = '';
    if (o.predictor) {
      raw = [];
      let prev = new Array(7).fill(0);
      for (const r of rows) { raw.push(2, ...r.map((v, i) => (v - prev[i] + 256) & 0xff)); prev = r; }
      parms = ' /DecodeParms << /Predictor 12 /Columns 7 >>';
    } else {
      raw = rows.flat();
    }
    const data = deflateSync(Uint8Array.from(raw));
    this.offsets.set(n, xrefAt);
    this.raw(`${n} 0 obj\n<< ${o.dict ?? '/Type /XRef'} /Size ${size} /W [1 4 2] /Filter /FlateDecode${parms} ${trailer} /Length ${data.length} >>\nstream\n`)
      .raw(data).raw(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`);
    return this.build();
  }

  build(): Uint8Array { return cat(...this.parts); }
}

/** Basit tek sayfalı belge (1 katalog, 2 sayfalar, 3 sayfa, 4 içerik). extraCatalog: katalog sözlüğüne ek. */
export function simplePdf(o: { extraCatalog?: string; extraObjs?: Array<[number, string]>; content?: string; version?: string; trailerExtra?: string } = {}): Uint8Array {
  const p = new PdfBuilder(o.version);
  p.obj(1, `<< /Type /Catalog /Pages 2 0 R ${o.extraCatalog ?? ''} >>`);
  p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>');
  p.stream(4, '', o.content ?? 'BT /F1 12 Tf 20 100 Td (Ornek) Tj ET');
  for (const [n, b] of o.extraObjs ?? []) p.obj(n, b);
  return p.finishTable(`/Root 1 0 R ${o.trailerExtra ?? ''}`);
}
