/**
 * §12.5 T-F-06/T-F-07 PDF saldırı fikstürleri (programla üretilir). Hepsi "JS'li eylem" taşır ve
 * pdf.js'in bu eylemi gerçekten gördüğü POZITIF-KONTROL.md'de kayıtlıdır (pdfjs-dist 5.4.530).
 * Katalog 1, sayfalar 2, sayfa 3, içerik 4; eylem nesnesi 5.
 */
import { deflateSync } from 'node:zlib';
import { cat, enc, PdfBuilder, simplePdf } from './build.js';

const JS_ACTION = '<< /S /JavaScript /JS (app.alert\\(1\\)) >>';

function base(p: PdfBuilder, catalogExtra: string): void {
  p.obj(1, `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`);
  p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>');
  p.stream(4, '', 'BT ET');
}

/** Eylem nesnesi 5 bir nesne akışında (kap 6), xref akışı 7 tip-2 girişiyle gösterir. */
function inObjStm(dict: (first: number) => string, action = JS_ACTION): Uint8Array {
  const p = new PdfBuilder('1.7');
  base(p, '/OpenAction 5 0 R');
  const header = '5 0 ';
  const plain = enc(`${header}${action}\n`);
  p.stream(6, dict(header.length), deflateSync(plain));
  p.compressed.set(5, [6, 0]);
  return p.finishXrefStream(7, '/Root 1 0 R', { predictor: true });
}

/**
 * SEC-1 (Sürüm 3): eylem nesnesi 5 ham akış verisinde (nesne 4), başlığı PDF sözcük çözümleyicisinin
 * boşluk saydığı bir ayraçla bölünmüş; klasik xref'in `n` girişi doğrudan oraya gösterir (normal kip,
 * kurtarma gerekmez). pdf.js bu ofsetten okurken yorumu ve NUL'u atlar ve `5 0 obj`yi görür.
 */
function hiddenInStream(hdr: string): Uint8Array {
  const p = new PdfBuilder('1.7');
  p.obj(1, '<< /Type /Catalog /Pages 2 0 R /OpenAction 5 0 R >>');
  p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>');
  const hidden = enc(`${hdr}\n${JS_ACTION}\nendobj\n`);
  const at = p.size + enc(`4 0 obj\n<<  /Length ${hidden.length} >>\nstream\n`).length;
  p.stream(4, '', hidden);
  p.offsets.set(5, at);
  return p.finishTable('/Root 1 0 R');
}

export const PDF_ATTACKS: Record<string, () => Uint8Array> = {
  /** T-F-06 düz /JavaScript (OpenAction → dolaylı eylem). */
  plain_javascript: () => simplePdf({ extraCatalog: '/OpenAction 5 0 R', extraObjs: [[5, JS_ACTION]] }),
  /** T-F-06 `/J#61vaScript` + `/J#53`. */
  hex_escaped_names: () => simplePdf({ extraCatalog: '/OpenAction 5 0 R', extraObjs: [[5, '<< /S /J#61vaScript /J#53 (app.alert\\(1\\)) >>']] }),
  /** T-F-06 /OpenAction içinde doğrudan JS sözlüğü. */
  openaction_js: () => simplePdf({ extraCatalog: `/OpenAction ${JS_ACTION}` }),
  /** T-F-06 Names ağacında belge düzeyi JS. */
  names_javascript: () => simplePdf({ extraCatalog: '/Names << /JavaScript << /Names [(a) 5 0 R] >> >>', extraObjs: [[5, JS_ACTION]] }),
  /** T-F-06 ObjStm (/Type /ObjStm) içinde sıkıştırılmış /JS. */
  objstm_js: () => inObjStm((f) => `/Type /ObjStm /N 1 /First ${f} /Filter /FlateDecode`),
  /** SEC-4 (a) /Type'sız nesne akışı (/N, /First var). */
  objstm_untyped: () => inObjStm((f) => `/N 1 /First ${f} /Filter /FlateDecode`),
  /** SEC-4 (b) /Type /XObject yazılmış nesne akışı. */
  objstm_as_xobject: () => inObjStm((f) => `/Type /XObject /Subtype /Form /BBox [0 0 1 1] /N 1 /First ${f} /Filter /FlateDecode`),
  /** SEC-4 (c) /Type /Obj#53tm. */
  objstm_hex_type: () => inObjStm((f) => `/Type /Obj#53tm /N 1 /First ${f} /Filter /FlateDecode`),
  /** SEC-4 (e) yorumda sahte `<<>>stream`, ardından JS'li eylem nesnesi. */
  fake_stream_in_comment: () => {
    const p = new PdfBuilder('1.7');
    base(p, '/OpenAction 5 0 R');
    p.raw('% <<>>stream\n');
    p.obj(5, JS_ACTION);
    p.raw('% endstream\n');
    return p.finishTable('/Root 1 0 R');
  },
  /** SEC-4 (f) literal dizgelerde sahte `stream` / `endstream` arasında JS'li eylem. */
  fake_endstream_in_string: () => {
    const p = new PdfBuilder('1.7');
    base(p, '/OpenAction 5 0 R');
    p.obj(8, '<< /T (x) /V (stream) >>');
    p.obj(5, JS_ACTION);
    p.obj(9, '<< /T (endstream) >>');
    return p.finishTable('/Root 1 0 R');
  },
  /** Ofset ayrıştırma: doğrusal görünümde yorum, pdf.js'in başlık ofsetinden okuduğu yerde JS sözlüğü. */
  objstm_offset_into_comment: () => {
    const p = new PdfBuilder('1.7');
    base(p, '/OpenAction 5 0 R');
    const body = `%${JS_ACTION}\n`;
    const header = '5 1 ';
    p.stream(6, `/Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode`, deflateSync(enc(header + body)));
    p.compressed.set(5, [6, 0]);
    return p.finishXrefStream(7, '/Root 1 0 R', { predictor: true });
  },
  /** Kurtarma modu: sıkıştırılmamış akış verisinde saklanmış nesne + bozuk xref (pdf.js dizinler). */
  hidden_object_in_stream: () => {
    const p = new PdfBuilder('1.7');
    p.obj(1, '<< /Type /Catalog /Pages 2 0 R /OpenAction 5 0 R >>');
    p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>');
    p.stream(4, '', `BT ET\n5 0 obj\n${JS_ACTION}\nendobj\n`);
    p.raw('xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n999999\n%%EOF\n');
    return p.build();
  },
  /** SEC-1 başlık yorumla bölünmüş: `5 0 %x⏎obj`, xref `n` girişi akış verisine gösterir. */
  hidden_object_comment: () => hiddenInStream('5 0 %x\nobj'),
  /** SEC-1 başlık NUL ile bölünmüş: `5\0 0\0obj`. */
  hidden_object_nul: () => hiddenInStream('5\x000\x00obj'),
  /** T-F-06 /Launch. */
  launch: () => simplePdf({ extraCatalog: '/OpenAction << /S /Launch /F (calc.exe) >>' }),
  /** T-F-06 /EmbeddedFile(s). */
  embedded_file: () => {
    const p = new PdfBuilder('1.7');
    base(p, '/Names << /EmbeddedFiles << /Names [(a.exe) 5 0 R] >> >>');
    p.obj(5, '<< /Type /Filespec /F (a.exe) /EF << /F 6 0 R >> >>');
    p.stream(6, '/Type /EmbeddedFile', 'MZ');
    return p.finishTable('/Root 1 0 R');
  },
  /** T-F-06 /XFA. */
  xfa: () => simplePdf({ extraCatalog: '/AcroForm << /Fields [] /XFA 5 0 R >>', extraObjs: [[5, '[(template) 6 0 R]'], [6, '<< >>']] }),
  /** T-F-06 /SubmitForm, /ImportData, /GoToR, /GoToE, /RichMedia, /Sound, /Movie, /Rendition. */
  submit_form: () => simplePdf({ extraCatalog: '/OpenAction << /S /SubmitForm /F (https://example.invalid/) >>' }),
  goto_remote: () => simplePdf({ extraCatalog: '/OpenAction << /S /GoToR /F (other.pdf) /D [0 /Fit] >>' }),
  /** T-F-07 şifreli. */
  encrypted: () => simplePdf({
    extraObjs: [[9, '<< /Filter /Standard /V 1 /R 2 /O (0123456789abcdef0123456789abcdef) /U (0123456789abcdef0123456789abcdef) /P -4 >>']],
    trailerExtra: '/Encrypt 9 0 R /ID [<00> <00>]',
  }),
  /** T-F-07 `/Encr#79pt`. */
  encrypted_hex: () => simplePdf({
    extraObjs: [[9, '<< /Filter /Standard /V 1 /R 2 /O (0123456789abcdef0123456789abcdef) /U (0123456789abcdef0123456789abcdef) /P -4 >>']],
    trailerExtra: '/Encr#79pt 9 0 R /ID [<00> <00>]',
  }),
};

/** Yalnız /OpenAction /GoTo + sayfa /AA (GoTo) + AcroForm alanı /AA (ResetForm yok, GoTo): e-fatura benzeri meşru PDF. */
export function legitAaInvoice(): Uint8Array {
  const p = new PdfBuilder('1.4');
  p.obj(1, '<< /Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /FitH 800] /AcroForm << /Fields [6 0 R] /NeedAppearances true >> /Metadata 7 0 R >>');
  p.obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  p.obj(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Annots [6 0 R 8 0 R] /AA << /O << /S /GoTo /D [3 0 R /Fit] >> >> /Resources << /Font << /F1 5 0 R >> >> >>');
  p.stream(4, '/Filter /FlateDecode', deflateSync(enc('BT /F1 10 Tf 50 800 Td (e-ARSIV FATURA - SENTETIK) Tj 0 -14 Td (fatura@test.invalid) Tj ET\n% /JavaScript /JS metin icinde\n')));
  p.obj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  p.obj(6, '<< /Type /Annot /Subtype /Widget /FT /Tx /T (not) /Rect [50 700 250 720] /P 3 0 R /AA << /Fo << /S /GoTo /D [3 0 R /Fit] >> >> >>');
  p.stream(7, '/Type /Metadata /Subtype /XML', '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"/><?xpacket end="w"?>');
  p.obj(8, '<< /Type /Annot /Subtype /Link /Rect [50 650 250 670] /A << /S /URI /URI (https://example.invalid/fatura) >> >>');
  return p.finishTable('/Root 1 0 R /ID [<0011> <0011>]');
}

/** iText benzeri: ObjStm + xref akışı (Predictor 12), ICC (/N 3) çıktı amacı, ileri dolaylı /Length. */
export function legitObjStmPdfA(): Uint8Array {
  const p = new PdfBuilder('1.7');
  p.obj(1, '<< /Type /Catalog /Pages 2 0 R /OutputIntents [<< /Type /OutputIntent /S /GTS_PDFA1 /DestOutputProfile 8 0 R >>] >>');
  const content = deflateSync(enc('BT /F1 10 Tf 50 800 Td (Banka dekontu - sentetik) Tj ET'));
  // 4: içerik, /Length ileri dolaylı (9 0 R, akıştan SONRA tanımlı)
  p.offsets.set(4, p.size);
  p.raw(`4 0 obj\n<< /Filter /FlateDecode /Length 9 0 R >>\nstream\n`).raw(content).raw('\nendstream\nendobj\n');
  p.obj(9, String(content.length));
  // ICC benzeri akış: yalnız /N 3 (ikili veri; nesne akışı DEĞİL)
  const icc = deflateSync(Uint8Array.from({ length: 3000 }, (_, i) => (i * 131 + 7) & 0xff));
  p.stream(8, '/N 3 /Alternate /DeviceRGB /Filter /FlateDecode', icc);
  // 2, 3, 5 nesne akışında
  const objs: Array<[number, string]> = [
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'],
    [5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  ];
  p.objStm(6, objs);
  return p.finishXrefStream(7, '/Root 1 0 R /ID [<aa> <aa>]', { predictor: true });
}

/** Artımlı güncelleme: iki %%EOF, ikinci bölüm katalogu yeniden tanımlar (GoTo). */
export function legitIncremental(): Uint8Array {
  const first = simplePdf();
  const off = first.length;
  const upd = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction [3 0 R /Fit] >>\nendobj\n`;
  const xrefAt = off + upd.length;
  const tail = `xref\n1 1\n${String(off).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 5 /Root 1 0 R /Prev 0 >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return cat(first, upd, tail);
}
