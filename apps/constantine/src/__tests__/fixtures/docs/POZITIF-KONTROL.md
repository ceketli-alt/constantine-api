# Belge deposu fikstürleri: kaynak ve pdf.js pozitif kontrolü

SPEC-DOCS §12.5 T-F-06 bu notu istiyor: her etkin içerik fikstüründe, gerçek bir okuyucunun içeriği gerçekten gördüğü burada kayıtlı olmalı.

Fikstürlerde kişisel veri yoktur. Metinler sentetiktir, adresler `@test.invalid` uzantılıdır.

## Programla üretilenler

- `build.ts`: JPEG, PNG ve ZIP üreticileri ile `PdfBuilder`.
- `pdf-attacks.ts`: PDF saldırı fikstürleri (`PDF_ATTACKS`) ve meşru örnekler (`legit*`).

Testler bu dosyaları doğrudan import eder. Diske ikili dosya yazılmaz.

## Gerçek üreticilerle oluşturulanlar (`real-*.pdf`)

İçerikleri sentetiktir. 1 Ara 2026'da sunucudaki araçlarla bir kez üretildiler.

| Dosya | Üretici | Yapı |
|---|---|---|
| `real-chrome-print.pdf` | Chromium headless_shell 1228, `--print-to-pdf` (Skia/PDF) | PDF 1.4; StructTreeRoot; iç bağlantı |
| `real-reportlab-acroform.pdf` | ReportLab 5.0.1 | PDF 1.3; AcroForm metin alanı; Link |
| `real-gs-pdf15.pdf` | Ghostscript 9.55 pdfwrite, `-dCompatibilityLevel=1.5` | XMP; Link |
| `real-gs-pdfa2-icc.pdf` | Ghostscript 9.55, `-dPDFA=2` | OutputIntent ICC akışı (`/N 3`), XMP |
| `real-gs-scan-jpeg.pdf` | Ghostscript 9.55, `viewjpeg.ps` | tarayıcı benzeri, DCTDecode görüntü |

## pdf.js pozitif kontrolü

Ortam: pdfjs-dist 5.4.530 (`build/pdf.mjs`), Node 22. Kullanılan çağrılar:

- `getDocument({data})`
- `doc.getJSActions()`, `doc.getOpenAction()`, `doc.getAttachments()`
- `page.getAnnotations()`

Betik testlerin dışında bir kez koşuldu. pdfjs-dist API'ye bağımlılık olarak eklenmedi.

### Etkin içerik fikstürleri (`PDF_ATTACKS`)

| Fikstür | pdf.js'in gördüğü | lintPdf |
|---|---|---|
| `plain_javascript` | `getJSActions` → `{OpenAction:["app.alert(1)"]}` | `pdf_active_content` |
| `hex_escaped_names` (`/J#61vaScript`, `/J#53`) | aynı | `pdf_active_content` |
| `openaction_js` | aynı | `pdf_active_content` |
| `names_javascript` | `{a:["app.alert(1)"]}` | `pdf_active_content` |
| `objstm_js` (`/Type /ObjStm`) | `{OpenAction:[…]}` | `pdf_active_content` |
| `objstm_untyped`, SEC-4 (a) | `{OpenAction:[…]}` | `pdf_active_content` |
| `objstm_as_xobject`, SEC-4 (b) | `{OpenAction:[…]}` | `pdf_active_content` |
| `objstm_hex_type` (`/Obj#53tm`), SEC-4 (c) | `{OpenAction:[…]}` | `pdf_active_content` |
| `fake_stream_in_comment`, SEC-4 (e) | `{OpenAction:[…]}` | `pdf_active_content` |
| `fake_endstream_in_string`, SEC-4 (f) | `{OpenAction:[…]}` | `pdf_active_content` |
| `objstm_offset_into_comment` (ek) | `{OpenAction:[…]}`: doğrusal okumada yorum görünen yer, pdf.js'in başlık ofsetiyle okuduğu yerde sözlük | `pdf_active_content` |
| `hidden_object_in_stream` (ek) | `{OpenAction:[…]}`: bozuk startxref kurtarma kipini açıyor, pdf.js akış verisindeki "5 0 obj"yi dizinliyor | `pdf_unscannable` |
| `hidden_object_comment` (Sürüm 3, SEC-1) | `{OpenAction:["app.alert(1)"]}`: normal kip; xref `n` girişi akış verisindeki `5 0 %x⏎obj`'ye gösteriyor, pdf.js yorumu atlayıp nesneyi okuyor | `pdf_unscannable` (Sürüm 2: `ok`) |
| `hidden_object_nul` (Sürüm 3, SEC-1) | `{OpenAction:["app.alert(1)"]}`: aynı, başlık `5\0 0\0obj` (NUL PDF boşluğu) | `pdf_unscannable` (Sürüm 2: `ok`) |
| `embedded_file` | `getAttachments` → `{"a.exe":…}` | `pdf_active_content` |
| `launch`, `submit_form`, `goto_remote`, `xfa` | Bu API'lerde görünmüyor | `pdf_active_content` |
| `encrypted`, `encrypted_hex` (`/Encr#79pt`) | `PasswordException` (şifreli sayılıyor) | `pdf_encrypted` |

`launch`, `submit_form`, `goto_remote` ve `xfa` fikstürlerindeki eylem adları sözlükte açıkça duruyor. pdf.js bunları yürütmüyor ya da API'de göstermiyor; bu fikstürler yalnız ad listesi kuralını (§7.3 adım 8) sınıyor.

Dört satır şartnamenin kelimesi kelimesine uygulanmasının atlatılabildiğini gösteriyor:

- `objstm_offset_into_comment`: pdf.js nesne akışı nesnelerini başlıktaki ofsetlerden ayrıştırıyor. Bu yüzden pdf-lint-v2 her nesneyi ayrıca o ofsetten de ayrıştırıyor.
- `hidden_object_in_stream`: pdf.js kurtarma kipinde ham dosyada `\d+\s+\d+\s+obj` arıyor. Bu yüzden pdf-lint-v2 metinde bulunan her nesne başlığının, sözcük çözümleyicinin tanıdığı gerçek bir başlık olmasını istiyor.
- `hidden_object_comment`, `hidden_object_nul` (Sürüm 3, SEC-1): normal kipte okuyucu nesneyi xref ofsetinden kendi sözcük çözümleyicisiyle okur; bu çözümleyici yorumu ve NUL'u boşluk sayar, JS `\s` regex'i saymaz. Sürüm 2 denetimi yalnız regex biçimini arıyordu ve xref ofsetlerine hiç bakmıyordu. Sürüm 3: (1) startxref, trailer /Prev ve /XRefStm, klasik xref'in her `n` girişi ve xref akışının tip-1 satırları ile /Prev'i, boşluk/yorum atlandıktan sonra tam olarak tanınmış bir nesne başlığına (xref göstericileri için üst düzey `xref`'e de) denk gelmeli; (2) gizli başlık taraması bir kez de PDF sözcük çözümleyicisinin gözüyle (NUL dahil boşluk, yorum, işaretli/ondalık sayı) yapılıyor. pdf.js kontrolü 1 Ara 2026, pdfjs-dist 5.4.530, fikstürler `pdf-attacks.ts`'ten üretilip `getJSActions()` ile; ikisinde de `{"OpenAction":["app.alert(1)"]}`.

Yanlış ret ölçümü (Sürüm 3 değişikliği, 1 Ara 2026): sunucudaki yerel 1 812 PDF (teklif, voucher, broşür, mevzuat, tedarikçi belgeleri; 15 MiB altı) Sürüm 2 ve Sürüm 3 lint'iyle karşılaştırıldı. Sonucu değişen dosya yalnız dört SEC-1 kavram kanıtı (hepsi `ok` → `pdf_unscannable`); gerçek dosyalarda yeni ret 0. En yavaş dosya ~0,6 sn (değişmedi).

### Meşru fikstürler

pdf.js şu fikstürlerin hepsini hatasız açtı ve hiçbirinde JS görmedi:

- `legitAaInvoice`: OpenAction (`[3 0 R /FitH 800]`), sayfa ve alanda `/AA` GoTo, URI bağlantısı.
- `legitObjStmPdfA`: ObjStm, Predictor 12'li xref akışı, ICC `/N 3`, ileri dolaylı `/Length`.
- `legitIncremental`.
- `real-*.pdf` dosyalarının beşi.

Hepsi `lintPdf` → `ok`.
