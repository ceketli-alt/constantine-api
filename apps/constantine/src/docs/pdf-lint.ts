/**
 * §7.3 PDF denetimi `pdf-lint-v2` (SPEC-DOCS Sürüm 2, SEC-4). Reddet ya da geçir; dosya değiştirilmez.
 * Kural: çözümleyici emin değilse reddeder (`pdf_unscannable`). Saf ve eşzamanlı (yalnız `node:zlib`).
 *
 * Adımlar (şartname numaralarıyla):
 *  1 başlık ofset 0'da          → pdf_header
 *  2 son %%EOF sonrası veri     → pdf_trailing_data
 *  3 sözcük çözümleyici (pdf-lexer.ts), baştan sona bir kez
 *  4 akış sınırı: /Length (doğrudan ya da `n g R`), veri + isteğe bağlı EOL + `endstream`
 *  5 ad karşılaştırması #xx çözülmüş adlarla; /Encrypt → pdf_encrypted
 *  6 nesne akışı adayları (+ xref akışı tip-2 kapları), 7 sınırlı Flate açma, 8 yasak adlar
 *
 * Şartnameye ek sıkılaştırmalar (hepsi yalnız ret üretir; pdf.js kanıtı __tests__/fixtures/docs/POZITIF-KONTROL.md):
 *  - Dosyadaki her metinsel `n g obj` (pdf.js kurtarma modu bunları dizinler) çözümleyicinin gerçek
 *    nesne başlığı olmalı: akış verisi, yorum ya da dizge içinde saklanmış "nesne" → pdf_unscannable.
 *  - Nesne akışı nesneleri hem doğrusal hem de pdf.js'in yaptığı gibi başlıktaki ofsetlerden ayrıştırılır.
 *  - Üst düzeyde yalnız nesne / xref / trailer / startxref; başka belirteç → pdf_unscannable.
 *  - Yorum ya da dizge içinde ZIP imzası (PK\3\4, PK\5\6) → pdf_trailing_data (poliglot).
 *  - xref akışı adayı: /Type /XRef, /W anahtarı ya da startxref / XRefStm / Prev ofsetindeki akış.
 *  - [Sürüm 3, SEC-1] Okuyucunun kullanacağı her ofset (startxref, trailer /XRefStm ve /Prev, klasik
 *    xref'in her `n` girişi, xref akışının tip-1 satırları ve /Prev'i) PDF boşluğu ve yorum atlandıktan
 *    sonra tam olarak çözümleyicinin tanıdığı bir nesne başlığına (xref göstericileri için ayrıca üst
 *    düzey `xref`'e) denk gelmeli; değilse pdf_unscannable. Gizli başlık taraması ikinci kez, PDF
 *    sözcük çözümleyicisinin gözüyle (NUL dahil PDF boşluğu, yorum atlanır, işaretli/ondalık sayı) yapılır.
 *  - [Sürüm 3, SEC-2] Doğrusal zaman: kap → akış eşlemesi Map ile; ileri /Length adayı ≤ 8; nesne,
 *    akış, kap ve xref girişi sayısı tavanlı (aşılırsa pdf_too_complex); geri/ileri tarama iş bütçeli.
 *    Ayrıca yükleme yolunda lint ayrı bir worker_thread'de, duvar saati sınırıyla koşar (pdf-lint-worker.ts).
 * Şartnameden sapma (§7.3 adım 6 i): yalnız `/N` taşıyan akış (ICCBased renk profili; PDF/A çıktı
 * amacında zorunlu) aday sayılmaz, çünkü pdf.js `fetchCompressed` /First ve /N'nin İKİSİNİ de ister
 * (pdf.worker.mjs fetchCompressed). /First taşıyan her akış, /Type /ObjStm ve xref tip-2 kabı aday kalır.
 * Ölçüm (1 Ara, yerel 977 PDF): harfiyen uygulamada 20 ek yanlış ret (%2, tümü ICC /N), bu kuralla 0.
 */
import { Buffer } from 'node:buffer';
import { inflateSync } from 'node:zlib';
import { DOCS_LIMITS } from './types.js';
import { pdfHeaderOk } from './sanitize-sniff.js';
import { IS_DELIM, IS_WS, Lexer, PdfLintError, parseValue, unscannable, type PdfVal, type Tok } from './pdf-lexer.js';

export const PDF_SANITIZER = 'pdf-lint-v2';

/** §7.3 adım 8. */
export const PDF_FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  'JavaScript', 'JS', 'Launch', 'SubmitForm', 'ImportData', 'GoToE', 'GoToR', 'EmbeddedFile', 'EmbeddedFiles',
  'RichMedia', 'RichMediaExecute', 'XFA', 'Sound', 'Movie', 'Rendition',
]);

export type PdfRejectReason =
  | 'pdf_header' | 'pdf_trailing_data' | 'pdf_unscannable' | 'pdf_encrypted' | 'pdf_too_complex' | 'pdf_active_content';
export type PdfLintResult = { ok: true } | { ok: false; reason: PdfRejectReason; detail?: string };

export interface PdfLintOptions {
  /** Akış başına açma sınırı (varsayılan 8 MiB). */
  perStreamLimit?: number;
  /** Toplam açma bütçesi (varsayılan 16 MiB). */
  totalBudget?: number;
}

/** Nesne akışındaki nesne sayısı üst sınırı (aşılırsa pdf_too_complex). */
const MAX_OBJSTM_N = 1_000_000;
const TRAILING_MAX = 1024;
/**
 * [Sürüm 3, SEC-2] Yapı tavanları (aşılırsa pdf_too_complex). Ölçüm (1 Ara, yerel 1812 PDF, metinsel
 * sayım): en çok ~3 600 nesne başlığı / ~1 850 akış; fiş, fatura, dekont bunun çok altında.
 */
export const PDF_MAX_OBJECTS = 20_000;
export const PDF_MAX_STREAMS = 20_000;
export const PDF_MAX_CONTAINERS = 20_000;
/** Klasik xref `n` girişi + xref akışı tip-1/tip-2 satırı toplamı. */
export const PDF_MAX_XREF_ENTRIES = 100_000;
/** İleri /Length için bir anahtarın metinsel aday değeri en çok bu kadar olabilir (fazlası belirsiz). */
const MAX_LENGTH_CANDS = 8;
/** Ofset → başlık: atlanabilecek boşluk/yorum en çok bu kadar bayt. */
const MAX_LANDING_SKIP = 4096;

interface StreamDef {
  n: number;
  g: number;
  headerPos: number;
  dict: Map<string, PdfVal>;
  dataStart: number;
  dataEnd: number;
}

const isUint = (t: Tok): t is Extract<Tok, { t: 'num' }> => t.t === 'num' && t.int && t.v >= 0;
const nameOf = (v: PdfVal | undefined): string | null => (v && v.t === 'name' ? v.v : null);
const uintOf = (v: PdfVal | undefined): number | null => (v && v.t === 'num' && v.int && v.v >= 0 ? v.v : null);

function lastIndexOfAscii(b: Uint8Array, s: string): number {
  outer: for (let i = b.length - s.length; i >= 0; i--) {
    for (let j = 0; j < s.length; j++) if (b[i + j] !== s.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

function hasZipSignature(b: Uint8Array, s: number, e: number): boolean {
  for (let i = s; i + 3 < e; i++) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && ((b[i + 2] === 3 && b[i + 3] === 4) || (b[i + 2] === 5 && b[i + 3] === 6))) return true;
  }
  return false;
}

/** EOL: CRLF, LF ya da (hoşgörü) yalnız CR. Uzunluğu döner. */
function eolLen(b: Uint8Array, p: number): number {
  if (b[p] === 0x0d) return b[p + 1] === 0x0a ? 2 : 1;
  if (b[p] === 0x0a) return 1;
  return 0;
}

/** dataEnd'de (isteğe bağlı EOL ardından) `endstream` + ayraç/boşluk/EOF var mı; varsa endstream'in sonu. */
function endstreamAt(b: Uint8Array, dataEnd: number): number {
  if (dataEnd > b.length) return -1;
  const q = dataEnd + eolLen(b, dataEnd);
  const kw = 'endstream';
  if (q + kw.length > b.length) return -1;
  for (let j = 0; j < kw.length; j++) if (b[q + j] !== kw.charCodeAt(j)) return -1;
  const after = q + kw.length;
  if (after < b.length && !IS_WS[b[after]!] && !IS_DELIM[b[after]!]) return -1;
  return after;
}

/** PNG öngörücüsünü (10–15) bpp=1 ile geri alır (xref akışı, §7.3 adım 6 iii). */
export function unPredictPng(d: Uint8Array, columns: number): Uint8Array {
  const rowIn = columns + 1;
  if (columns < 1 || d.length % rowIn !== 0) unscannable('predictor rows');
  const rows = d.length / rowIn;
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const ft = d[r * rowIn];
    const src = r * rowIn + 1;
    const dst = r * columns;
    for (let c = 0; c < columns; c++) {
      const x = d[src + c]!;
      const a = c > 0 ? out[dst + c - 1]! : 0;
      const up = r > 0 ? out[dst - columns + c]! : 0;
      const ul = r > 0 && c > 0 ? out[dst - columns + c - 1]! : 0;
      let v: number;
      switch (ft) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + up; break;
        case 3: v = x + ((a + up) >> 1); break;
        case 4: {
          const p = a + up - ul;
          const pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - ul);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? up : ul);
          break;
        }
        default: return unscannable('predictor type');
      }
      out[dst + c] = v & 0xff;
    }
  }
  return out;
}

const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isWord = (c: number): boolean => isDigit(c) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
/** JS `\s`'in latin1 karşılığı (pdf.js kurtarma regex'i): HT LF VT FF CR SP NBSP. */
const JS_WS = new Uint8Array(256);
for (const c of [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0]) JS_WS[c] = 1;

function matchAscii(b: Uint8Array, at: number, s: string): boolean {
  if (at + s.length > b.length) return false;
  for (let k = 0; k < s.length; k++) if (b[at + k] !== s.charCodeAt(k)) return false;
  return true;
}

/** Rakam dizisinin değeri; boş ya da 15 haneden uzun → null. */
function digitsValue(b: Uint8Array, s: number, e: number): number | null {
  if (e <= s || e - s > 15) return null;
  let v = 0;
  for (let k = s; k < e; k++) v = v * 10 + (b[k]! - 0x30);
  return v;
}

/** Dosyadaki her `obj` baytlarının ofseti (yerel indexOf; doğrusal). */
function* objOccurrences(b: Uint8Array): Generator<number> {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.length);
  for (let i = buf.indexOf('obj', 0, 'latin1'); i >= 0; i = buf.indexOf('obj', i + 3, 'latin1')) yield i;
}

/**
 * `obj` (ofset o) önünde `\d+ ws+ \d+ ws+` varsa başlığın başı (en uzun rakam dizisi = regex'in en soldaki
 * eşleşmesi) ve n, g. Her geri tarama yalnız kendi önündeki dizileri yürür → toplam doğrusal.
 */
function headerBefore(b: Uint8Array, o: number, ws: Uint8Array): { start: number; n: number | null; g: number | null } | null {
  let k = o - 1;
  const w1 = k;
  while (k >= 0 && ws[b[k]!]) k--;
  if (k === w1) return null;
  const gE = k + 1;
  while (k >= 0 && isDigit(b[k]!)) k--;
  if (k + 1 === gE) return null;
  const gS = k + 1;
  const w2 = k;
  while (k >= 0 && ws[b[k]!]) k--;
  if (k === w2) return null;
  const nE = k + 1;
  while (k >= 0 && isDigit(b[k]!)) k--;
  if (k + 1 === nE) return null;
  return { start: k + 1, n: digitsValue(b, k + 1, nE), g: digitsValue(b, gS, gE) };
}

/** PDF boşluğu ∪ JS `\s` (SEC-1: NUL dahil her iki okuyucu görüşü). */
const WS_ANY = new Uint8Array(256);
for (let c = 0; c < 256; c++) WS_ANY[c] = IS_WS[c]! | JS_WS[c]!;
/** Sayı belirteci karakterleri (pdf.js getNumber: işaret, rakam, nokta). */
const NUM_CH = new Uint8Array(256);
for (const c of '0123456789+-.') NUM_CH[c.charCodeAt(0)] = 1;
const isEol = (c: number | undefined): boolean => c === 0x0a || c === 0x0d;

/** Tarama iş bütçesi (geri/ileri atlama baytları); aşılırsa pdf_too_complex. */
class Work {
  private left: number;
  constructor(n: number) { this.left = n; }
  spend(n: number): void {
    this.left -= n;
    if (this.left < 0) throw new PdfLintError('pdf_too_complex', 'scan work');
  }
}

/**
 * k'dan geriye "dolgu" atlar: boşluk ve yorum (yorum `%` ile başlar, EOL'de biter). k = belirtecin
 * hemen önündeki bayt. Döner: dolgunun önündeki ilk dolgu-dışı baytın indeksi (dolgu yoksa k).
 * Bir yorum ancak ardındaki dolguda EOL varsa bitmiş olabilir; satırdaki en soldaki `%` yorumun başıdır
 * (dizge bağlamı yok sayılır: yalnız ret yönünde yanılır).
 */
function skipFillerBack(b: Uint8Array, k: number, work: Work): number {
  for (;;) {
    let eol = false;
    const k0 = k;
    while (k >= 0 && WS_ANY[b[k]!]) { if (isEol(b[k])) eol = true; k--; }
    work.spend(k0 - k);
    if (k < 0 || !eol) return k;
    let j = k, pct = -1;
    while (j >= 0 && !isEol(b[j])) { if (b[j] === 0x25) pct = j; j--; }
    work.spend(k - j);
    if (pct < 0) return k;
    k = pct - 1;
  }
}

/**
 * SEC-1: `obj` (ofset o) önünde PDF sözcük çözümleyicisinin göreceği `<sayı> dolgu <sayı> dolgu`
 * varsa ilk sayının başı. pdf.js/Acrobat ofsetle okurken NUL ve yorumu boşluk sayar.
 */
function lexHeaderBefore(b: Uint8Array, o: number, work: Work): number | null {
  let k = skipFillerBack(b, o - 1, work);
  if (k === o - 1) return null;
  const gE = k;
  let dg = false;
  while (k >= 0 && NUM_CH[b[k]!]) { if (isDigit(b[k]!)) dg = true; k--; }
  work.spend(gE - k);
  if (k === gE || !dg) return null;
  const k2 = skipFillerBack(b, k, work);
  if (k2 === k) return null;
  k = k2;
  const nE = k;
  dg = false;
  while (k >= 0 && NUM_CH[b[k]!]) { if (isDigit(b[k]!)) dg = true; k--; }
  work.spend(nE - k);
  if (k === nE || !dg) return null;
  return k + 1;
}

class PdfLint {
  private readonly b: Uint8Array;
  private readonly perStream: number;
  private readonly budget: number;
  private used = 0;
  encrypted = false;
  active = false;
  zip = false;
  private readonly headers = new Set<number>();
  private readonly defs = new Map<string, { ints: Set<number>; other: boolean }>();
  private readonly usedLen = new Map<string, number>();
  private readonly streams: StreamDef[] = [];
  /** Üst düzey `xref` anahtar sözcüklerinin ofsetleri (SEC-1). */
  private readonly xrefKw = new Set<number>();
  /** Okuyucunun xref bölümü arayacağı ofsetler: startxref, trailer /XRefStm ve /Prev (ham). */
  private readonly xrefPtrs: number[] = [];
  /** Klasik xref tablolarındaki `n` girişlerinin ofsetleri (ham). */
  private readonly tableOffsets: number[] = [];
  private xrefEntries = 0;
  private intObjIndex: Map<string, Set<number>> | null = null;
  private readonly work: Work;
  private readonly landingMemo = new Map<number, number>();

  constructor(b: Uint8Array, opts: PdfLintOptions) {
    this.b = b;
    this.perStream = opts.perStreamLimit ?? DOCS_LIMITS.pdfInflatePerStream;
    this.budget = opts.totalBudget ?? DOCS_LIMITS.pdfInflateBudget;
    this.work = new Work(16 * b.length + (1 << 20));
  }

  private countXrefEntry(): void {
    if (++this.xrefEntries > PDF_MAX_XREF_ENTRIES) throw new PdfLintError('pdf_too_complex', 'xref entries');
  }

  /**
   * SEC-1: okuyucu ofset o'dan sözcük okumaya başlarsa ilk belirtecin ofseti (PDF boşluğu ve yorum
   * atlanır, pdf.js Lexer.getObj gibi). Dosya dışı ya da MAX_LANDING_SKIP'ten uzun dolgu → -1.
   */
  private landing(o: number): number {
    const hit = this.landingMemo.get(o);
    if (hit !== undefined) return hit;
    const b = this.b;
    let p = o;
    let res = -1;
    if (Number.isSafeInteger(o) && o >= 0 && o < b.length) {
      for (;;) {
        while (p < b.length && IS_WS[b[p]!]) p++;
        if (p < b.length && b[p] === 0x25) { while (p < b.length && !isEol(b[p])) p++; continue; }
        break;
      }
      this.work.spend(p - o);
      res = p < b.length && p - o <= MAX_LANDING_SKIP ? p : -1;
    }
    this.landingMemo.set(o, res);
    return res;
  }

  /** Ofset bir nesne başlığına (ya da allowXref ise üst düzey `xref`'e) denk gelmeli. */
  private checkOffset(o: number, allowXref: boolean, what: string): number {
    const p = this.landing(o);
    if (p < 0 || !(this.headers.has(p) || (allowXref && this.xrefKw.has(p)))) unscannable(`${what} offset`);
    return p;
  }

  private readonly hooks = {
    onName: (n: string) => {
      if (n === 'Encrypt') this.encrypted = true;
      if (PDF_FORBIDDEN_NAMES.has(n)) this.active = true;
    },
    onOpaque: (s: number, e: number) => { if (!this.zip && hasZipSignature(this.b, s, e)) this.zip = true; },
  };

  private recordDef(n: number, g: number, v: PdfVal | null): void {
    const key = `${n} ${g}`;
    let d = this.defs.get(key);
    if (!d) { d = { ints: new Set(), other: false }; this.defs.set(key, d); }
    const iv = v ? uintOf(v) : null;
    if (iv !== null) d.ints.add(iv); else d.other = true;
  }

  /** §7.3 adım 4: /Length doğrudan ya da `n g R` (ileri başvuru dahil; sonda gerçek tanımla doğrulanır). */
  private resolveLength(v: PdfVal | undefined, dataStart: number): number {
    const direct = uintOf(v);
    if (direct !== null) return direct;
    if (!v || v.t !== 'ref') return unscannable('length type');
    const key = `${v.n} ${v.g}`;
    const known = this.defs.get(key);
    if (known) {
      if (known.other || known.ints.size !== 1) return unscannable('length def');
      const L = [...known.ints][0]!;
      this.noteLen(key, L);
      return L;
    }
    // İleri başvuru: metinsel `n g obj <int> endobj` adayları; endstream'e denk gelen tek değer kabul.
    const cands = this.intIndex().get(key);
    if (!cands) return unscannable('length unresolved');
    if (cands.size > MAX_LENGTH_CANDS) return unscannable('length ambiguous');
    const fits = [...cands].filter((L) => endstreamAt(this.b, dataStart + L) >= 0);
    if (fits.length !== 1) return unscannable('length ambiguous');
    this.noteLen(key, fits[0]!);
    return fits[0]!;
  }

  private noteLen(key: string, L: number): void {
    const prev = this.usedLen.get(key);
    if (prev !== undefined && prev !== L) unscannable('length conflict');
    this.usedLen.set(key, L);
  }

  /** Metinsel `n g obj <int> endobj` adayları (ileri /Length için; sonda gerçek tanımla doğrulanır). */
  private intIndex(): Map<string, Set<number>> {
    if (!this.intObjIndex) {
      const m = new Map<string, Set<number>>();
      const b = this.b;
      for (const o of objOccurrences(b)) {
        const h = headerBefore(b, o, IS_WS);
        if (!h || h.n === null || h.g === null) continue;
        let j = o + 3;
        while (j < b.length && IS_WS[b[j]!]) j++;
        const vs = j;
        while (j < b.length && isDigit(b[j]!)) j++;
        const v = digitsValue(b, vs, j);
        if (v === null) continue;
        const we = j;
        while (j < b.length && IS_WS[b[j]!]) j++;
        if (j === we || !matchAscii(b, j, 'endobj')) continue;
        const key = `${h.n} ${h.g}`;
        let s = m.get(key);
        if (!s) { s = new Set(); m.set(key, s); }
        s.add(v);
      }
      this.intObjIndex = m;
    }
    return this.intObjIndex;
  }

  private handleStream(lx: Lexer, streamTok: Tok, n: number, g: number, headerPos: number, dict: Map<string, PdfVal>): void {
    if (!lx.lookaheadEmpty) unscannable('lookahead at stream');
    const b = this.b;
    const eol = eolLen(b, streamTok.e);
    if (eol === 0) unscannable('stream eol');
    const dataStart = streamTok.e + eol;
    const L = this.resolveLength(dict.get('Length'), dataStart);
    const dataEnd = dataStart + L;
    const after = endstreamAt(b, dataEnd);
    if (after < 0) unscannable('endstream mismatch');
    this.streams.push({ n, g, headerPos, dict, dataStart, dataEnd });
    if (this.streams.length > PDF_MAX_STREAMS) throw new PdfLintError('pdf_too_complex', 'streams');
    lx.seek(after);
  }

  /** trailer / xref akışı sözlüğündeki /Prev ve /XRefStm (pdf.js `/Prev n g R`'de n'yi ofset sayar). */
  private noteXrefPtrs(m: Map<string, PdfVal>): number[] {
    const out: number[] = [];
    for (const k of ['Prev', 'XRefStm']) {
      const v = m.get(k);
      const o = uintOf(v) ?? (k === 'Prev' && v && v.t === 'ref' ? v.n : null);
      if (o !== null) out.push(o);
    }
    this.xrefPtrs.push(...out);
    return out;
  }

  /** Adım 3–5: tüm dosya, üst düzey yapı. */
  private scanTop(): void {
    const lx = new Lexer(this.b, 0, this.b.length, this.hooks);
    for (;;) {
      const t = lx.peek(0);
      if (t.t === 'eof') break;
      if (isUint(t)) {
        const g = lx.peek(1);
        const o = lx.peek(2);
        if (isUint(g) && o.t === 'kw' && o.v === 'obj') {
          lx.next(); lx.next(); lx.next();
          this.headers.add(t.s);
          if (this.headers.size > PDF_MAX_OBJECTS) throw new PdfLintError('pdf_too_complex', 'objects');
          const first = lx.peek(0);
          if (first.t === 'kw' && first.v === 'endobj') { lx.next(); this.recordDef(t.v, g.v, null); continue; }
          const val = parseValue(lx);
          if (val.t === 'kw' && ['obj', 'stream', 'endstream', 'xref', 'trailer', 'startxref'].includes(val.v)) unscannable('bad object');
          const nt = lx.next();
          if (nt.t === 'kw' && nt.v === 'endobj') { this.recordDef(t.v, g.v, val); continue; }
          if (nt.t === 'kw' && nt.v === 'stream') {
            if (val.t !== 'dict') unscannable('stream without dict');
            this.recordDef(t.v, g.v, null);
            this.handleStream(lx, nt, t.v, g.v, t.s, (val as Extract<PdfVal, { t: 'dict' }>).m);
            const e = lx.next();
            if (!(e.t === 'kw' && e.v === 'endobj')) unscannable('endobj after stream');
            continue;
          }
          unscannable('object end');
        }
        unscannable('top-level number');
      }
      if (t.t === 'kw' && t.v === 'xref') {
        lx.next();
        this.xrefKw.add(t.s);
        // SEC-1: her `<ofset> <kuşak> n` girişinin ofseti sonda başlıkla doğrulanır.
        let p1: Tok | null = null, p2: Tok | null = null;
        for (;;) {
          const x = lx.peek(0);
          if (isUint(x)) { lx.next(); p2 = p1; p1 = x; continue; }
          if (x.t === 'kw' && (x.v === 'f' || x.v === 'n')) {
            lx.next();
            if (!p1 || !p2 || !isUint(p1) || !isUint(p2)) unscannable('xref entry');
            if (x.v === 'n') { this.countXrefEntry(); this.tableOffsets.push((p2 as Extract<Tok, { t: 'num' }>).v); }
            p1 = p2 = null;
            continue;
          }
          break;
        }
        continue;
      }
      if (t.t === 'kw' && t.v === 'trailer') {
        lx.next();
        const d = parseValue(lx);
        if (d.t !== 'dict') unscannable('trailer');
        this.noteXrefPtrs((d as Extract<PdfVal, { t: 'dict' }>).m);
        continue;
      }
      if (t.t === 'kw' && t.v === 'startxref') {
        lx.next();
        const n = lx.next();
        if (!isUint(n)) unscannable('startxref');
        this.xrefPtrs.push((n as Extract<Tok, { t: 'num' }>).v);
        continue;
      }
      unscannable('top-level token');
    }
  }

  /** Adım 7: filtre tam olarak /FlateDecode, dolaylı değil; DecodeParms yok (xref için izinli öngörücü). */
  private inflate(sd: StreamDef, allowPredictor: boolean): Uint8Array {
    const f = sd.dict.get('Filter');
    const flate = (nameOf(f) === 'FlateDecode')
      || (f !== undefined && f.t === 'arr' && f.a.length === 1 && nameOf(f.a[0]) === 'FlateDecode');
    if (!flate) unscannable('filter');
    let columns = 0;
    const dp = sd.dict.get('DecodeParms');
    if (dp !== undefined) {
      if (!allowPredictor) unscannable('decodeparms');
      const dd = dp.t === 'dict' ? dp : (dp.t === 'arr' && dp.a.length === 1 && dp.a[0]!.t === 'dict' ? dp.a[0] : null);
      if (!dd) return unscannable('decodeparms type');
      for (const k of dd.m.keys()) if (k !== 'Predictor' && k !== 'Columns') unscannable('decodeparms key');
      const pred = uintOf(dd.m.get('Predictor'));
      const col = uintOf(dd.m.get('Columns'));
      if (pred === null || pred < 10 || pred > 15 || col === null || col < 1) unscannable('predictor');
      columns = col!;
    }
    const remaining = this.budget - this.used;
    if (remaining <= 0) throw new PdfLintError('pdf_too_complex', 'budget');
    let out: Buffer;
    try {
      out = inflateSync(this.b.subarray(sd.dataStart, sd.dataEnd), { maxOutputLength: Math.min(this.perStream, remaining) });
    } catch (e) {
      if ((e as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError) {
        throw new PdfLintError('pdf_too_complex', 'inflate limit');
      }
      return unscannable('inflate');
    }
    this.used += out.length;
    const u8 = new Uint8Array(out.buffer, out.byteOffset, out.length);
    return columns ? unPredictPng(u8, columns) : u8;
  }

  /** Adım 6 (iii): xref akışındaki tip-2 girişlerin kap numaraları + (SEC-1) tip-1 ofsetleri. */
  private xrefRows(sd: StreamDef): { containers: Set<number>; offsets: number[] } {
    const w = sd.dict.get('W');
    if (!w || w.t !== 'arr' || w.a.length !== 3) return unscannable('xref W');
    const W = w.a.map((x) => uintOf(x));
    if (W.some((x) => x === null || x > 8)) unscannable('xref W value');
    const [w0, w1, w2] = W as [number, number, number];
    const rowW = w0 + w1 + w2;
    if (rowW === 0) unscannable('xref W zero');
    const size = uintOf(sd.dict.get('Size'));
    if (size === null) unscannable('xref Size');
    let index: number[] = [0, size!];
    const iv = sd.dict.get('Index');
    if (iv !== undefined) {
      if (iv.t !== 'arr' || iv.a.length % 2 !== 0) return unscannable('xref Index');
      index = iv.a.map((x) => { const u = uintOf(x); if (u === null) unscannable('xref Index value'); return u!; });
    }
    let count = 0;
    for (let k = 1; k < index.length; k += 2) count += index[k]!;
    const d = this.inflate(sd, true);
    if (count * rowW > d.length) unscannable('xref short');
    const read = (p: number, n: number) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + d[p + k]!; return v; };
    const containers = new Set<number>();
    const offsets: number[] = [];
    for (let r = 0; r < count; r++) {
      const p = r * rowW;
      const type = w0 ? read(p, w0) : 1;
      if (type === 2) { this.countXrefEntry(); containers.add(read(p + w0, w1)); }
      else if (type === 1) { this.countXrefEntry(); offsets.push(read(p + w0, w1)); }
    }
    return { containers, offsets };
  }

  /** Adım 7–8: açılmış nesne akışı: doğrusal tarama + pdf.js gibi başlık ofsetlerinden ayrıştırma. */
  private scanObjStm(sd: StreamDef): void {
    const N = uintOf(sd.dict.get('N'));
    const First = uintOf(sd.dict.get('First'));
    if (N === null || First === null) unscannable('objstm N/First');
    if (N! > MAX_OBJSTM_N) throw new PdfLintError('pdf_too_complex', 'objstm N');
    const d = this.inflate(sd, false);
    if (First! > d.length) unscannable('objstm First');
    const banned = new Set(['obj', 'endobj', 'stream', 'endstream', 'xref', 'trailer', 'startxref']);
    // Doğrusal: tüm içerik bir kez; iç içe akış / nesne başlığı yok.
    const lin = new Lexer(d, 0, d.length, this.hooks);
    for (;;) {
      const t = lin.next();
      if (t.t === 'eof') break;
      if (t.t === 'kw' && banned.has(t.v)) unscannable('objstm keyword');
    }
    // Başlık: N çift (nesne no, ofset). pdf.js gibi akış başından okunur.
    const hl = new Lexer(d, 0, d.length, this.hooks);
    const offs: number[] = [];
    for (let i = 0; i < N!; i++) {
      const a = hl.next();
      const o = hl.next();
      if (!isUint(a) || !isUint(o)) unscannable('objstm header');
      offs.push((o as Extract<Tok, { t: 'num' }>).v);
    }
    for (let i = 0; i < offs.length; i++) {
      if (i + 1 < offs.length && offs[i + 1]! < offs[i]!) unscannable('objstm offsets');
      const s = First! + offs[i]!;
      const e = i + 1 < offs.length ? First! + offs[i + 1]! : d.length;
      if (s > d.length || e > d.length) unscannable('objstm offset range');
      const ol = new Lexer(d, s, e, this.hooks);
      const v = parseValue(ol);
      if (v.t === 'kw' && banned.has(v.v)) unscannable('objstm object');
      const nx = ol.peek(0);
      if (nx.t === 'kw' && banned.has(nx.v)) unscannable('objstm nested stream');
    }
  }

  run(): void {
    this.scanTop();
    for (const [key, L] of this.usedLen) {
      const d = this.defs.get(key);
      if (!d || d.other || d.ints.size !== 1 || !d.ints.has(L)) unscannable('length verify');
    }
    // Metinsel nesne başlıkları gerçek olmalı (kurtarma modu saklanmış nesneleri dizinler).
    // pdf.js kurtarma regex'i /\d+\s+\d+\s+obj\b/ (JS \s) ile aynı küme; elle, doğrusal zamanda.
    const b = this.b;
    for (const o of objOccurrences(b)) {
      if (o + 3 < b.length && isWord(b[o + 3]!)) continue;
      const h = headerBefore(b, o, JS_WS);
      if (h && !this.headers.has(h.start)) unscannable('hidden object header');
      // SEC-1: aynı denetim PDF sözcük çözümleyicisinin gözüyle (NUL, yorum, işaretli sayı).
      const s = lexHeaderBefore(b, o, this.work);
      if (s !== null && !this.headers.has(s)) unscannable('hidden object header');
    }
    // SEC-1: okuyucunun kullanacağı her ofset gerçek bir başlığa denk gelmeli.
    const xrefTargets = new Set<number>();
    for (const o of this.xrefPtrs) xrefTargets.add(this.checkOffset(o, true, 'xref'));
    for (const o of this.tableOffsets) this.checkOffset(o, false, 'xref entry');
    const isCand = (sd: StreamDef) => sd.dict.has('First') || nameOf(sd.dict.get('Type')) === 'ObjStm';
    const byN = new Map<number, StreamDef[]>();
    const byHeader = new Map<number, StreamDef>();
    for (const sd of this.streams) {
      const l = byN.get(sd.n);
      if (l) l.push(sd); else byN.set(sd.n, [sd]);
      byHeader.set(sd.headerPos, sd);
    }
    // xref akışları: tür/anahtarla tanınanlar + xref göstericisinin gösterdiği akışlar (/Prev zinciri dahil).
    const containers = new Set<number>();
    const done = new Set<StreamDef>();
    const queue: StreamDef[] = [];
    const enqueue = (sd: StreamDef | undefined) => { if (sd && !done.has(sd)) { done.add(sd); queue.push(sd); } };
    for (const sd of this.streams) if (nameOf(sd.dict.get('Type')) === 'XRef' || sd.dict.has('W')) enqueue(sd);
    for (const p of xrefTargets) enqueue(byHeader.get(p));
    for (let qi = 0; qi < queue.length; qi++) {
      const sd = queue[qi]!;
      const rows = this.xrefRows(sd);
      for (const c of rows.containers) containers.add(c);
      if (containers.size > PDF_MAX_CONTAINERS) throw new PdfLintError('pdf_too_complex', 'containers');
      for (const o of rows.offsets) this.checkOffset(o, false, 'xref stream entry');
      for (const o of this.noteXrefPtrs(sd.dict)) enqueue(byHeader.get(this.checkOffset(o, true, 'xref')));
    }
    for (const c of containers) {
      const defs = byN.get(c);
      if (!defs || defs.some((sd) => !isCand(sd))) unscannable('container not objstm');
    }
    for (const sd of this.streams) if (isCand(sd)) this.scanObjStm(sd);
  }
}

export function lintPdf(b: Uint8Array, opts: PdfLintOptions = {}): PdfLintResult {
  // 1
  if (!pdfHeaderOk(b)) return { ok: false, reason: 'pdf_header' };
  // 2
  const eof = lastIndexOfAscii(b, '%%EOF');
  if (eof < 0) return { ok: false, reason: 'pdf_unscannable', detail: 'no %%EOF' };
  const tail = b.length - (eof + 5);
  if (tail > TRAILING_MAX) return { ok: false, reason: 'pdf_trailing_data' };
  for (let i = eof + 5; i < b.length; i++) if (!IS_WS[b[i]!]) return { ok: false, reason: 'pdf_trailing_data' };
  // 3–8
  const lint = new PdfLint(b, opts);
  let err: PdfLintError | null = null;
  try {
    lint.run();
  } catch (e) {
    // Beklenmeyen her hata da kapalı başarısızlıktır (emin değilsen reddet).
    err = e instanceof PdfLintError ? e : new PdfLintError('pdf_unscannable', 'internal');
  }
  if (lint.encrypted) return { ok: false, reason: 'pdf_encrypted' };
  if (lint.active) return { ok: false, reason: 'pdf_active_content' };
  if (err) return { ok: false, reason: err.reason, detail: err.message };
  if (lint.zip) return { ok: false, reason: 'pdf_trailing_data', detail: 'zip signature' };
  return { ok: true };
}
