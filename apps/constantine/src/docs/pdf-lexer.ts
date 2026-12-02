/**
 * §7.3 adım 3: PDF sözcük çözümleyici + küçük nesne ayrıştırıcı (saf TS, yan etkisiz).
 *
 * - Yorum (`%` … satır sonu), literal dizge (iç içe parantez, `\` kaçışı), hex dizge, `<<` `>>`,
 *   `[` `]`, `{` `}`, ad (`#xx` HEMEN çözülür), sayı, anahtar sözcük.
 * - Akış verisi bu çözümleyiciyle hiçbir zaman taranmaz: `stream` görüldüğünde çağıran (pdf-lint)
 *   veriyi `/Length` ile atlar ve `seek` eder.
 * - Her ad belirteci `onName` kancasına, her yorum ve literal dizge `onOpaque` kancasına verilir.
 * Emin olunamayan her durumda `PdfLintError('pdf_unscannable')` fırlatılır.
 */

import { Buffer } from 'node:buffer';

export type PdfReason = 'pdf_unscannable' | 'pdf_too_complex';

export class PdfLintError extends Error {
  readonly reason: PdfReason;
  constructor(reason: PdfReason, detail: string) { super(detail); this.name = 'PdfLintError'; this.reason = reason; }
}

export const unscannable = (detail: string): never => { throw new PdfLintError('pdf_unscannable', detail); };

/** PDF beyaz boşluk: NUL, HT, LF, FF, CR, SP. */
export const IS_WS = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) IS_WS[c] = 1;
/** Ayraçlar: ( ) < > [ ] { } / % */
export const IS_DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') IS_DELIM[c.charCodeAt(0)] = 1;

const HEX = (c: number): number => {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
};

export type Tok =
  | { t: 'name'; v: string; s: number; e: number }
  | { t: 'num'; v: number; int: boolean; s: number; e: number }
  | { t: 'str'; s: number; e: number }
  | { t: 'kw'; v: string; s: number; e: number }
  | { t: '<<' | '>>' | '[' | ']' | '{' | '}'; s: number; e: number }
  | { t: 'eof'; s: number; e: number };

export interface LexerHooks {
  onName?: (name: string) => void;
  /** Yorum ve literal/hex dizge gövdesi [s, e). */
  onOpaque?: (s: number, e: number, kind: 'comment' | 'string') => void;
}

/**
 * `[+-]?(\d+\.?\d*|\.\d+)` denetimi (regex değil: uzun rakam dizisinde geri izleme olmasın).
 * 0 = sayı değil, 1 = tamsayı, 2 = ondalık.
 */
function numKind(b: Uint8Array, s: number, e: number): 0 | 1 | 2 {
  let i = s;
  if (i < e && (b[i] === 0x2b || b[i] === 0x2d)) i++;
  let digits = 0, dots = 0;
  for (; i < e; i++) {
    const c = b[i]!;
    if (c >= 0x30 && c <= 0x39) digits++;
    else if (c === 0x2e && dots === 0) dots++;
    else return 0;
  }
  if (digits === 0) return 0;
  return dots ? 2 : 1;
}

export class Lexer {
  pos: number;
  private readonly buf: Uint8Array;
  private readonly view: Buffer;
  private readonly end: number;
  private readonly hooks: LexerHooks;
  private la: Tok[] = [];

  constructor(buf: Uint8Array, start = 0, end = buf.length, hooks: LexerHooks = {}) {
    this.buf = buf;
    this.view = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
    this.pos = start;
    this.end = end;
    this.hooks = hooks;
  }

  /** latin1 [s, e): kısa belirteçte döngü (Buffer dilimi kısa dizgede pahalı), uzunda Buffer. */
  private str(s: number, e: number): string {
    if (e - s > 24) return this.view.toString('latin1', s, e);
    let out = '';
    for (let k = s; k < e; k++) out += String.fromCharCode(this.buf[k]!);
    return out;
  }

  /** İleri bakış tamponu boş mu (akış verisine geçmeden önce şart). */
  get lookaheadEmpty(): boolean { return this.la.length === 0; }

  seek(p: number): void {
    if (this.la.length) unscannable('seek with lookahead');
    this.pos = p;
  }

  peek(k = 0): Tok {
    while (this.la.length <= k) this.la.push(this.lex());
    return this.la[k]!;
  }

  next(): Tok {
    return this.la.length ? this.la.shift()! : this.lex();
  }

  private lex(): Tok {
    const b = this.buf;
    const end = this.end;
    let i = this.pos;
    // boşluk + yorum
    for (;;) {
      while (i < end && IS_WS[b[i]!]) i++;
      if (i < end && b[i] === 0x25) {
        const s = i + 1;
        while (i < end && b[i] !== 0x0a && b[i] !== 0x0d) i++;
        this.hooks.onOpaque?.(s, i, 'comment');
        continue;
      }
      break;
    }
    if (i >= end) { this.pos = i; return { t: 'eof', s: i, e: i }; }
    const s = i;
    const c = b[i];
    if (c === 0x28) { // (
      let depth = 1;
      i++;
      while (i < end) {
        const d = b[i];
        if (d === 0x5c) { i += 2; continue; }
        if (d === 0x28) depth++;
        else if (d === 0x29 && --depth === 0) break;
        i++;
      }
      if (i >= end) unscannable('unterminated string');
      this.hooks.onOpaque?.(s + 1, i, 'string');
      this.pos = i + 1;
      return { t: 'str', s, e: this.pos };
    }
    if (c === 0x3c) { // <
      if (b[i + 1] === 0x3c && i + 1 < end) { this.pos = i + 2; return { t: '<<', s, e: this.pos }; }
      i++;
      while (i < end && b[i] !== 0x3e) i++;
      if (i >= end) unscannable('unterminated hex string');
      this.hooks.onOpaque?.(s + 1, i, 'string');
      this.pos = i + 1;
      return { t: 'str', s, e: this.pos };
    }
    if (c === 0x3e) { // >
      if (b[i + 1] === 0x3e && i + 1 < end) { this.pos = i + 2; return { t: '>>', s, e: this.pos }; }
      return unscannable('stray >');
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) {
      this.pos = i + 1;
      return { t: String.fromCharCode(c) as '[' | ']' | '{' | '}', s, e: this.pos };
    }
    if (c === 0x29) return unscannable('stray )');
    if (c === 0x2f) { // /ad
      i++;
      let name = '';
      const ns = i;
      let hash = false;
      while (i < end && !IS_WS[b[i]!] && !IS_DELIM[b[i]!]) { if (b[i] === 0x23) hash = true; i++; }
      const ne = i;
      if (!hash) name = this.str(ns, ne);
      i = hash ? ns : ne;
      while (hash && i < ne) {
        const d = b[i]!;
        if (d === 0x23 && i + 2 < end && HEX(b[i + 1]!) >= 0 && HEX(b[i + 2]!) >= 0) {
          name += String.fromCharCode(HEX(b[i + 1]!) * 16 + HEX(b[i + 2]!));
          i += 3;
          continue;
        }
        name += String.fromCharCode(d);
        i++;
      }
      this.pos = i;
      this.hooks.onName?.(name);
      return { t: 'name', v: name, s, e: i };
    }
    // düzenli karakter dizisi: sayı ya da anahtar sözcük
    while (i < end && !IS_WS[b[i]!] && !IS_DELIM[b[i]!]) i++;
    this.pos = i;
    const word = this.str(s, i);
    const nk = numKind(b, s, i);
    if (nk !== 0) return { t: 'num', v: Number(word.endsWith('.') ? word.slice(0, -1) : word), int: nk === 1, s, e: i };
    return { t: 'kw', v: word, s, e: i };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Nesne ayrıştırıcı (yalnız akış sözlüklerini değerlendirmek için gereken kadar)
// ─────────────────────────────────────────────────────────────────────────────

export type PdfVal =
  | { t: 'dict'; m: Map<string, PdfVal> }
  | { t: 'arr'; a: PdfVal[] }
  | { t: 'name'; v: string }
  | { t: 'num'; v: number; int: boolean }
  | { t: 'ref'; n: number; g: number }
  | { t: 'str' }
  | { t: 'kw'; v: string };

/** Sözlük/dizi içinde görülürse yapı bozuk sayılan anahtar sözcükler. */
const STRUCTURAL = new Set(['obj', 'endobj', 'stream', 'endstream', 'xref', 'trailer', 'startxref']);
export const MAX_DEPTH = 100;

function isUint(t: Tok): t is Extract<Tok, { t: 'num' }> { return t.t === 'num' && t.int && t.v >= 0; }

/** Bir değer ayrıştırır. `n g R` başvurusu 2 belirteç ileri bakışla tanınır. */
export function parseValue(lx: Lexer, depth = 0): PdfVal {
  if (depth > MAX_DEPTH) unscannable('nesting');
  const t = lx.next();
  switch (t.t) {
    case 'eof': return unscannable('eof in value');
    case 'name': return { t: 'name', v: t.v };
    case 'str': return { t: 'str' };
    case 'num': {
      if (isUint(t)) {
        const a = lx.peek(0);
        if (isUint(a)) {
          const r = lx.peek(1);
          if (r.t === 'kw' && r.v === 'R') { lx.next(); lx.next(); return { t: 'ref', n: t.v, g: a.v }; }
        }
      }
      return { t: 'num', v: t.v, int: t.int };
    }
    case '<<': {
      const m = new Map<string, PdfVal>();
      for (;;) {
        const k = lx.peek(0);
        if (k.t === '>>') { lx.next(); return { t: 'dict', m }; }
        if (k.t === 'eof') return unscannable('eof in dict');
        if (k.t === 'kw' && STRUCTURAL.has(k.v)) return unscannable('keyword in dict');
        if (k.t !== 'name') { parseValue(lx, depth + 1); continue; } // tolerans: anahtar olmayan değer atlanır
        lx.next();
        const nx = lx.peek(0);
        if (nx.t === '>>') { m.set(k.v, { t: 'kw', v: 'null' }); continue; }
        if (nx.t === 'kw' && STRUCTURAL.has(nx.v)) return unscannable('keyword in dict');
        m.set(k.v, parseValue(lx, depth + 1));
      }
    }
    case '[': {
      const a: PdfVal[] = [];
      for (;;) {
        const k = lx.peek(0);
        if (k.t === ']') { lx.next(); return { t: 'arr', a }; }
        if (k.t === 'eof') return unscannable('eof in array');
        if (k.t === 'kw' && STRUCTURAL.has(k.v)) return unscannable('keyword in array');
        a.push(parseValue(lx, depth + 1));
      }
    }
    case '{': case '}': case ']': case '>>':
      return { t: 'kw', v: t.t };
    case 'kw':
      return { t: 'kw', v: t.v };
  }
}
