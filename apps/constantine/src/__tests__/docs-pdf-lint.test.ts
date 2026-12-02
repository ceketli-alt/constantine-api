/**
 * SPEC-DOCS §7.3 pdf-lint-v2, §12.5 T-F-06…T-F-09 (+ şartnameye ek sıkılaştırmaların testleri).
 * Saldırı fikstürleri: fixtures/docs/pdf-attacks.ts (pdf.js pozitif kontrolü POZITIF-KONTROL.md).
 * Gerçek üretici fikstürleri: fixtures/docs/real-*.pdf (sentetik içerik, kişisel veri yok).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { lintPdf, unPredictPng } from '../docs/pdf-lint.js';
import { Lexer, PdfLintError } from '../docs/pdf-lexer.js';
import { cat, enc, PdfBuilder, simplePdf, zipFile } from './fixtures/docs/build.js';
import { legitAaInvoice, legitIncremental, legitObjStmPdfA, PDF_ATTACKS } from './fixtures/docs/pdf-attacks.js';

const FIX = join(__dirname, 'fixtures/docs');
const r = (b: Uint8Array, o?: Parameters<typeof lintPdf>[1]) => { const x = lintPdf(b, o); return x.ok ? 'ok' : x.reason; };
const JS = '<< /S /JavaScript /JS (app.alert\\(1\\)) >>';

function base(p: PdfBuilder, catalogExtra = ''): PdfBuilder {
  p.obj(1, `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`);
  p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>');
  p.stream(4, '', 'BT ET');
  return p;
}

describe('T-F-06 etkin içerik → pdf_active_content', () => {
  it.each([
    'plain_javascript', 'hex_escaped_names', 'openaction_js', 'names_javascript', 'objstm_js', 'objstm_untyped',
    'objstm_as_xobject', 'objstm_hex_type', 'fake_stream_in_comment', 'fake_endstream_in_string',
    'objstm_offset_into_comment', 'launch', 'embedded_file', 'xfa', 'submit_form', 'goto_remote',
  ])('%s', (name) => {
    expect(r(PDF_ATTACKS[name]!())).toBe('pdf_active_content');
  });

  it.each(['ImportData', 'GoToE', 'RichMedia', 'RichMediaExecute', 'Sound', 'Movie', 'Rendition', 'EmbeddedFiles'])('/%s', (n) => {
    expect(r(simplePdf({ extraCatalog: `/X << /S /${n} >>` }))).toBe('pdf_active_content');
  });

  it('yalnız /OpenAction + /GoTo (sayfa atlama) → kabul', () => {
    expect(r(simplePdf({ extraCatalog: '/OpenAction << /S /GoTo /D [3 0 R /Fit] >>' }))).toBe('ok');
    expect(r(simplePdf({ extraCatalog: '/OpenAction [3 0 R /FitH 700]' }))).toBe('ok');
  });

  it('ad karşılaştırması büyük/küçük harf duyarlı ve tam ad: /JSX, /js, /JavaScriptX kabul', () => {
    expect(r(simplePdf({ extraCatalog: '/JSX 1 /js 2 /JavaScriptX 3' }))).toBe('ok');
  });

  it('dizge ve akış verisi içindeki "/JavaScript" metni yasak ad sayılmaz', () => {
    expect(r(simplePdf({ extraCatalog: '/Lang (/JavaScript /JS) /X <2f4a53>' }))).toBe('ok');
    expect(r(simplePdf({ content: 'BT (/JavaScript /JS /Launch) Tj ET %/JS' }))).toBe('ok');
  });
});

describe('T-F-06 SEC-4 ek fikstürler (d) (g) (h) (i) → pdf_unscannable', () => {
  it('(c) /Type /Obj#53tm çözülür: /N ve /First yoksa da aday sayılır → unscannable (kabul değil)', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /Obj#53tm /Filter /FlateDecode', deflateSync(enc('<< >>')));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('(d) xref akışının tip-2 kabı /N /First\'süz ve Flate dışı filtreli → unscannable', () => {
    const p = base(new PdfBuilder(), '/OpenAction 5 0 R');
    p.stream(6, '/Filter /ASCIIHexDecode', Buffer.from(`5 0 ${JS}`).toString('hex') + '>');
    expect(r(p.finishXrefStream(7, '/Root 1 0 R', { predictor: true, extra2: [[5, 6, 0]] }))).toBe('pdf_unscannable');
  });

  it('(d\') tip-2 kap hiç tanımlı değil → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    expect(r(p.finishXrefStream(7, '/Root 1 0 R', { extra2: [[5, 40, 0]] }))).toBe('pdf_unscannable');
  });

  it('(g) /Length yanlış (endstream\'e denk gelmiyor) → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '', 'BT ET 123456', { length: '5' });
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const q = base(new PdfBuilder(), '');
    q.stream(6, '', 'BT', { length: '99999' });
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('(h) çözülemeyen dolaylı /Length → unscannable (olmayan nesne, tamsayı olmayan nesne, çelişen tanım)', () => {
    const p1 = base(new PdfBuilder(), '');
    p1.stream(6, '', 'abc', { length: '50 0 R' });
    expect(r(p1.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const p2 = base(new PdfBuilder(), '');
    p2.obj(50, '(3)');
    p2.stream(6, '', 'abc', { length: '50 0 R' });
    expect(r(p2.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const p3 = base(new PdfBuilder(), '');
    p3.stream(6, '', 'abc', { length: '50 0 R' });
    p3.obj(50, '3');
    p3.obj(50, '4'); // artımlı güncellemede farklı değer
    expect(r(p3.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('(h\') yorumdaki sahte `n g obj <int> endobj` ileri /Length\'i belirleyemez', () => {
    const p = base(new PdfBuilder(), '');
    p.raw('% 50 0 obj 3 endobj\n');
    p.stream(6, '', 'abc', { length: '50 0 R' });
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable'); // gerçek tanım yok
  });

  it('(i) nesne akışında /Filter dolaylı ya da DecodeParms → unscannable; filtresiz ObjStm → unscannable', () => {
    for (const dict of [
      (f: number) => `/Type /ObjStm /N 1 /First ${f} /Filter 9 0 R`,
      (f: number) => `/Type /ObjStm /N 1 /First ${f} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >>`,
      (f: number) => `/Type /ObjStm /N 1 /First ${f} /Filter [/FlateDecode /ASCIIHexDecode]`,
      (f: number) => `/Type /ObjStm /N 1 /First ${f} /Filter /LZWDecode`,
    ]) {
      const p = base(new PdfBuilder(), '');
      p.obj(9, '/FlateDecode');
      p.stream(6, dict(4), deflateSync(enc('8 0 << >>')));
      expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    }
    const q = base(new PdfBuilder(), '');
    q.objStm(6, [[8, '<< >>']], { compress: false, dict: '/Type /ObjStm /N 1 /First 4' });
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('[/FlateDecode] dizi biçimi kabul', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter [/FlateDecode]', deflateSync(enc('8 0 << /A 1 >>')));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('ok');
  });
});

describe('şartnameye ek sıkılaştırmalar (yalnız ret üretir)', () => {
  it('kurtarma modu: akış verisinde / yorumda / dizgede saklanmış `n g obj` → unscannable', () => {
    expect(r(PDF_ATTACKS.hidden_object_in_stream!())).toBe('pdf_unscannable');
    const c = base(new PdfBuilder(), '/OpenAction 5 0 R');
    c.raw(`% 5 0 obj ${JS} endobj\n`);
    expect(r(c.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const s = base(new PdfBuilder(), '/OpenAction 5 0 R');
    s.obj(8, `<< /T (5 0 obj ${JS.replace(/[()]/g, '')} endobj) >>`);
    expect(r(s.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('doğrusal zaman: uzun rakam/boşluk dizileri (akışta ve üst düzeyde) geri izleme patlaması yapmaz', () => {
    const digits = '1'.repeat(2 * 1024 * 1024);
    const t0 = performance.now();
    const p = base(new PdfBuilder(), '');
    p.stream(6, '', `${digits}x ${digits} ${digits}objx`);
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('ok');
    const q = base(new PdfBuilder(), '');
    q.stream(6, '', `${digits} ${' '.repeat(1024 * 1024)}0 obj`);
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: `/T ${digits}a` }))).toBe('ok');
    expect(r(simplePdf({ extraCatalog: `/T ${digits}.${digits}.` }))).toBe('ok');
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it('nesne akışında iç içe akış ya da nesne başlığı → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', deflateSync(enc('8 0 << /Length 1 >>\nstream\nx\nendstream')));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const q = base(new PdfBuilder(), '');
    q.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', deflateSync(enc('8 0 9 0 obj << >> endobj')));
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('nesne akışı başlığı bozuk ya da ofsetler azalan → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 2 /First 8 /Filter /FlateDecode', deflateSync(enc('8 0 x << >> << >>')));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const q = base(new PdfBuilder(), '');
    q.stream(6, '/Type /ObjStm /N 2 /First 10 /Filter /FlateDecode', deflateSync(enc('8 6 9 0 << >> << >>')));
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('yorum ya da dizge içinde ZIP imzası → pdf_trailing_data', () => {
    const p = base(new PdfBuilder(), '');
    p.raw(cat('%', [0x50, 0x4b, 3, 4], 'stored-data', [0x50, 0x4b, 5, 6], '\n'));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_trailing_data');
    expect(r(simplePdf({ extraCatalog: '/T (PK\x05\x06 eocd)' }))).toBe('pdf_trailing_data');
  });

  it('üst düzeyde tanınmayan belirteç, sonlanmamış dizge, yalnız `)`/`>`, aşırı iç içe → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.raw('garbage\n');
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: '/T (abc' }))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: '/T )' }))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: '/T >' }))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: `/T ${'['.repeat(200)}${']'.repeat(200)}` }))).toBe('pdf_unscannable');
    expect(r(simplePdf({ extraCatalog: `/T ${'['.repeat(50)}${']'.repeat(50)}` }))).toBe('ok');
  });

  it('`stream` EOL\'siz ya da sözlüksüz → unscannable; nesne endobj\'siz → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.raw('6 0 obj\n<< /Length 4 >>\nstream abc\nendstream\nendobj\n'); // EOL'siz: veri ' abc' olurdu
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const q = base(new PdfBuilder(), '');
    q.raw('6 0 obj\n[1 2]\nstream\nabc\nendstream\nendobj\n');
    expect(r(q.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
    const s = base(new PdfBuilder(), '');
    s.raw('6 0 obj\n<< >>\n7 0 obj\n<< >>\nendobj\n');
    expect(r(s.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });

  it('xref akışı: desteklenmeyen öngörücü / DecodeParms anahtarı / Flate dışı → unscannable', () => {
    const mk = (dp: string, filter = '/FlateDecode') => {
      const p = base(new PdfBuilder(), '');
      const data = deflateSync(Uint8Array.from([1, 0, 0, 0, 9, 0, 0]));
      p.raw(`7 0 obj\n<< /Type /XRef /Size 8 /W [1 4 2] /Index [7 1] /Filter ${filter} ${dp} /Root 1 0 R /Length ${data.length} >>\nstream\n`).raw(data).raw('\nendstream\nendobj\nstartxref\n0\n%%EOF\n');
      return p.build();
    };
    expect(r(mk(''))).toBe('ok');
    expect(r(mk('/DecodeParms << /Predictor 2 /Columns 7 >>'))).toBe('pdf_unscannable');
    expect(r(mk('/DecodeParms << /Predictor 12 /Columns 7 /Colors 3 >>'))).toBe('pdf_unscannable');
    expect(r(mk('', '/LZWDecode'))).toBe('pdf_unscannable');
  });

  it('PNG öngörücüsü (None/Sub/Up/Average/Paeth) geri alınır; bilinmeyen tür → hata', () => {
    expect(Array.from(unPredictPng(Uint8Array.from([0, 1, 2, 1, 1, 1, 2, 1, 1, 3, 2, 2, 4, 1, 1]), 2)))
      .toEqual([1, 2, 1, 2, 2, 3, 3, 5, 4, 6]);
    expect(() => unPredictPng(Uint8Array.from([5, 1, 2]), 2)).toThrow(PdfLintError);
    expect(() => unPredictPng(Uint8Array.from([0, 1]), 2)).toThrow(PdfLintError);
  });

  it('sözcük çözümleyici: #xx hemen çözülür, geçersiz # olduğu gibi kalır; yorum/dizge kancası', () => {
    const names: string[] = [];
    const opaque: string[] = [];
    const src = enc('/J#61vaScript /A#2 /B#zz (x(y)\\)z) <41> % yorum\n/C');
    const lx = new Lexer(src, 0, src.length, {
      onName: (n) => names.push(n),
      onOpaque: (s, e, k) => opaque.push(`${k}:${Buffer.from(src.subarray(s, e)).toString('latin1')}`),
    });
    for (;;) if (lx.next().t === 'eof') break;
    expect(names).toEqual(['JavaScript', 'A#2', 'B#zz', 'C']);
    expect(opaque).toEqual(['string:x(y)\\)z', 'string:41', 'comment: yorum']);
  });
});

describe('T-F-07 şifreli / sonda veri / başlık', () => {
  it('şifreli PDF → pdf_encrypted; /Encr#79pt → pdf_encrypted', () => {
    expect(r(PDF_ATTACKS.encrypted!())).toBe('pdf_encrypted');
    expect(r(PDF_ATTACKS.encrypted_hex!())).toBe('pdf_encrypted');
  });
  it('xref akışı sözlüğünde /Encrypt → pdf_encrypted', () => {
    const p = base(new PdfBuilder(), '');
    expect(r(p.finishXrefStream(7, '/Root 1 0 R /Encrypt << /Filter /Standard >>'))).toBe('pdf_encrypted');
  });
  it('%%EOF sonrası ZIP → pdf_trailing_data; HTML → pdf_trailing_data', () => {
    expect(r(cat(simplePdf(), zipFile()))).toBe('pdf_trailing_data');
    expect(r(cat(simplePdf(), '<html><script>alert(1)</script></html>'))).toBe('pdf_trailing_data');
  });
  it('%%EOF sonrası yalnız boşluk/NUL ≤ 1 KB kabul; > 1 KB → pdf_trailing_data', () => {
    expect(r(cat(simplePdf(), '\r\n\0\0  \t'))).toBe('ok');
    expect(r(cat(simplePdf(), new Uint8Array(1023)))).toBe('ok'); // son \n + 1023 = 1024
    expect(r(cat(simplePdf(), new Uint8Array(1024)))).toBe('pdf_trailing_data');
  });
  it('%%EOF yok → pdf_unscannable', () => {
    const b = simplePdf();
    expect(r(b.subarray(0, b.length - 6))).toBe('pdf_unscannable');
  });
  it('başta çöp / desteklenmeyen sürüm → pdf_header', () => {
    expect(r(cat('JUNK', simplePdf()))).toBe('pdf_header');
    expect(r(cat('%PDF-1.8', simplePdf().subarray(8)))).toBe('pdf_header');
  });
});

describe('T-F-08 sıkıştırma bombası → pdf_too_complex', () => {
  it('~100 KB → 100 MiB deflate nesne akışı → pdf_too_complex (akış başı 8 MiB\'de durur)', () => {
    const bomb = deflateSync(Buffer.alloc(100 * 1024 * 1024, 0x20), { level: 9 });
    expect(bomb.length).toBeLessThan(200 * 1024);
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', bomb);
    const t0 = performance.now();
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_too_complex');
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  it('toplam açma bütçesi 16 MiB: 7 + 7 MiB geçer, üçüncü 7 MiB → pdf_too_complex', () => {
    const big = (n: number) => deflateSync(cat('8 0 << >>', Buffer.alloc(n - 9, 0x20)));
    const seven = big(7 * 1024 * 1024);
    const two = base(new PdfBuilder(), '');
    two.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', seven);
    two.stream(9, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', seven);
    expect(r(two.finishTable('/Root 1 0 R'))).toBe('ok');
    const three = base(new PdfBuilder(), '');
    three.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', seven);
    three.stream(9, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', seven);
    three.stream(10, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', seven);
    expect(r(three.finishTable('/Root 1 0 R'))).toBe('pdf_too_complex');
  });

  it('bütçe seçenekleri: akış başı ve toplam sınır ayrı ayrı uygulanır', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', deflateSync(cat('8 0 << >>', Buffer.alloc(2000, 0x20))));
    const b = p.finishTable('/Root 1 0 R');
    expect(r(b, { perStreamLimit: 1000 })).toBe('pdf_too_complex');
    expect(r(b, { totalBudget: 1000 })).toBe('pdf_too_complex');
    expect(r(b, { perStreamLimit: 4096, totalBudget: 4096 })).toBe('ok');
  });

  it('bozuk deflate → pdf_unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', enc('not zlib'));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('pdf_unscannable');
  });
});

describe('T-F-09 meşru PDF\'ler → kabul (yanlış ret ölçümü)', () => {
  it('e-fatura benzeri: /OpenAction GoTo + sayfa /AA + alan /AA (GoTo) + URI bağlantısı + XMP', () => {
    expect(r(legitAaInvoice())).toBe('ok');
  });
  it('iText benzeri: ObjStm + xref akışı (Predictor 12) + ICC /N 3 akışı + ileri dolaylı /Length', () => {
    expect(r(legitObjStmPdfA())).toBe('ok');
  });
  it('artımlı güncelleme (iki %%EOF)', () => {
    expect(r(legitIncremental())).toBe('ok');
  });
  it('ileri dolaylı /Length (pdfTeX düzeni) ve geri dolaylı /Length', () => {
    const fwd = base(new PdfBuilder(), '');
    fwd.raw('6 0 obj\n<< /Length 7 0 R >>\nstream\nhello\nendstream\nendobj\n7 0 obj\n5\nendobj\n');
    expect(r(fwd.finishTable('/Root 1 0 R'))).toBe('ok');
    const back = base(new PdfBuilder(), '');
    back.raw('7 0 obj\n5\nendobj\n6 0 obj\n<< /Length 7 0 R >>\nstream\r\nhello\r\nendstream\nendobj\n');
    expect(r(back.finishTable('/Root 1 0 R'))).toBe('ok');
  });
  it('ikili görüntü akışı (ham baytlarda "/JS" ve "1 0 R") açılmaz, kabul', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray /Filter /DCTDecode',
      cat([0xff, 0xd8, 0xff], '/JS /JavaScript 1 0 R (((', [0xff, 0xd9]));
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('ok');
  });
  it('gerçek üreticilerden fikstürler (Chrome/Skia, ReportLab+AcroForm, Ghostscript 1.5, Ghostscript PDF/A-2 ICC, Ghostscript JPEG tarama)', () => {
    const files = readdirSync(FIX).filter((f) => f.startsWith('real-') && f.endsWith('.pdf'));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect([f, r(new Uint8Array(readFileSync(join(FIX, f))))]).toEqual([f, 'ok']);
  });
  it('PDF/A ICC (/N 3) akışı nesne akışı adayı sayılmaz (şartnameden bilinçli sapma, README)', () => {
    const buf = new Uint8Array(readFileSync(join(FIX, 'real-gs-pdfa2-icc.pdf')));
    expect(Buffer.from(buf).includes('/N 3')).toBe(true);
    expect(r(buf)).toBe('ok');
  });
});

describe('Sürüm 3 SEC-1: okuyucu ofsetleri ve sözcük çözümleyici gözüyle gizli başlık', () => {
  it('xref `n` girişi akış verisindeki yorumla/NUL ile bölünmüş başlığa gösteriyor → unscannable (pdf.js JS görüyor, POZITIF-KONTROL.md)', () => {
    expect(r(PDF_ATTACKS.hidden_object_comment!())).toBe('pdf_unscannable');
    expect(r(PDF_ATTACKS.hidden_object_nul!())).toBe('pdf_unscannable');
  });

  it('akış verisinde işaretli/ondalık sayılı ya da yorumlu başlık (xref göstermese de) → unscannable', () => {
    for (const hdr of ['+5 0 obj', '5 0. obj', '5 %a\n%b\n0 %c\nobj', '5 0%x\nobj', '5\x00\x000\x00\x00obj']) {
      const p = base(new PdfBuilder(), '');
      p.stream(6, '', `BT ET\n${hdr}\n<< >>\nendobj\n`);
      expect([JSON.stringify(hdr), r(p.finishTable('/Root 1 0 R'))]).toEqual([JSON.stringify(hdr), 'pdf_unscannable']);
    }
  });

  it('xref `n` girişi başlık olmayan bir yere (sözlük ortası) gösteriyor → unscannable', () => {
    const p = base(new PdfBuilder(), '/OpenAction 5 0 R');
    p.obj(5, '<< /S /GoTo /D [3 0 R /Fit] >>');
    p.offsets.set(5, p.offsets.get(5)! + 9);
    expect(lintPdf(p.finishTable('/Root 1 0 R'))).toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'xref entry offset' });
  });

  it('startxref akış verisinde saklı sahte xref tablosuna gösteriyor → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    const decoy = 'xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n';
    const at = p.size + enc(`6 0 obj\n<<  /Length ${decoy.length} >>\nstream\n`).length;
    p.stream(6, '', decoy);
    const real = p.finishTable('/Root 1 0 R');
    const txt = Buffer.from(real).toString('latin1');
    const forged = txt.replace(/startxref\n\d+\n%%EOF\n$/, `startxref\n${at}\n%%EOF\n`);
    expect(r(enc(txt))).toBe('ok');
    expect(lintPdf(enc(forged))).toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'xref offset' });
  });

  it('trailer /Prev ve /XRefStm akış verisine gösteriyor → unscannable', () => {
    for (const key of ['Prev', 'XRefStm']) {
      const p = base(new PdfBuilder(), '');
      const at = p.offsets.get(4)! + enc('4 0 obj\n<<  /Length 5 >>\nstream\n').length;
      expect([key, r(p.finishTable(`/Root 1 0 R /${key} ${at}`))]).toEqual([key, 'pdf_unscannable']);
    }
  });

  it('xref akışının tip-1 satırı ve /Prev\'i başlık dışına gösteriyor → unscannable', () => {
    const p = base(new PdfBuilder(), '');
    p.offsets.set(3, p.offsets.get(3)! + 2);
    expect(lintPdf(p.finishXrefStream(7, '/Root 1 0 R'))).toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'xref stream entry offset' });
    const q = base(new PdfBuilder(), '');
    expect(r(q.finishXrefStream(7, `/Root 1 0 R /Prev ${q.offsets.get(4)! + 20}`))).toBe('pdf_unscannable');
  });

  it('startxref dosya dışına → unscannable', () => {
    const txt = Buffer.from(simplePdf()).toString('latin1').replace(/startxref\n\d+\n/, 'startxref\n99999999\n');
    expect(r(enc(txt))).toBe('pdf_unscannable');
  });

  it('hoşgörü: ofset başlıktan önceki boşluğa/yoruma denk gelirse kabul (okuyucu aynı nesneyi okur)', () => {
    const p = base(new PdfBuilder(), '/OpenAction 5 0 R');
    const before = p.size;
    p.raw('\r\n % ara yorum\n\n');
    p.obj(5, '<< /S /GoTo /D [3 0 R /Fit] >>');
    p.offsets.set(5, before);
    expect(r(p.finishTable('/Root 1 0 R'))).toBe('ok');
    const q = base(new PdfBuilder(), '');
    expect(r(q.finishTable('/Root 1 0 R /Prev 0'))).toBe('ok'); // 0 → %PDF yorumları atlanır → 1 0 obj
  });
});

describe('Sürüm 3 SEC-2: doğrusal zaman ve yapı tavanları', () => {
  /** n küçük akış (hepsi /First'lü aday) + n tip-2 satırlı xref akışı (startxref doğru). */
  function manyContainers(n: number): Uint8Array {
    let s = '%PDF-1.7\n';
    for (let i = 1; i <= n; i++) s += `${i} 0 obj<</First 0/Length 0>>stream\n\nendstream\nendobj\n`;
    const rows = Buffer.alloc(n * 5);
    for (let i = 1; i <= n; i++) { rows[(i - 1) * 5] = 2; rows.writeUInt32BE(i, (i - 1) * 5 + 1); }
    const z = deflateSync(rows);
    const at = s.length;
    return cat(s, `${n + 1} 0 obj<</Type/XRef/W[1 4 0]/Index[1 ${n}]/Size ${n + 1}/Filter/FlateDecode/Length ${z.length}>>stream\n`, z,
      `\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
  }

  it('19 000 kap × 19 000 akış: kap denetimi Map ile, ikinci dereceden değil (eski kod ~1,6 sn)', () => {
    const b = manyContainers(19_000);
    const t0 = performance.now();
    expect(lintPdf(b)).toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'objstm N/First' });
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('nesne / akış tavanı aşılırsa erken pdf_too_complex', () => {
    expect(lintPdf(manyContainers(20_001))).toEqual({ ok: false, reason: 'pdf_too_complex', detail: 'objects' });
  });

  it('ileri /Length anahtarının 8\'den çok metinsel adayı → unscannable (akış × aday ikinci dereceden değil)', () => {
    const p = base(new PdfBuilder(), '');
    p.stream(6, '', 'abc', { length: '50 0 R' });
    for (let i = 0; i < 9; i++) p.raw(`% 50 0 obj ${i + 10} endobj\n`);
    p.obj(50, '3');
    expect(lintPdf(p.finishTable('/Root 1 0 R'))).toEqual({ ok: false, reason: 'pdf_unscannable', detail: 'length ambiguous' });
  });
});
