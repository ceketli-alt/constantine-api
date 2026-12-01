# src/docs — özel belge deposu (SPEC-DOCS Sürüm 3)

Şartname: `/root/crystall-erp-uyarlama/belge-deposu/SPEC-DOCS.md`. Bu dosya modül sınırlarını ve
modüller arası sözleşmeyi anlatır; kural şartnamededir.

## Değişmez kurallar

- **Bayrak kapalıyken hiçbir yeni kod yolu çalışmaz.** `server.ts`'teki tek satır
  `if (docsFlagOn(process.env)) registerDocsRoutes(app);` dışında docs kodu çağrılmaz.
- **Import yan etkisizdir** (`maint.ts` hariç tüm `src/docs/**/*.ts`): üst düzeyde sorgu, `fs`,
  `mkdir`, zamanlayıcı, `console` yok. `docs-import-pure.test.ts` dizindeki her dosyayı kendiliğinden
  import edip bunu ölçer; yeni dosya da kapsanır.
- `maint.ts` `server.ts` tarafından **hiç** import edilmez.
- `pdf-lint-worker-entry.mjs` düz JS'tir ve yalnız worker olarak yüklenir (üst düzeyde çözümleme kancası
  kurar); hiçbir modül onu import etmez. Worker yalnız bayrak açıkken bir PDF yüklemesinde başlar.
- Golden snapshot değişmez (`vitest -u` yasak); `rls-off-golden.test.ts` `OFF_KEYS`'e yalnız
  `DOCS_STORE` eklendi.
- `[docs]` satırına dosya adı, `parent_id`, IP, gövde, hata yığını yazılmaz: yalnız `log.ts`
  fonksiyonlarını kullan (alanlar beyaz listeli).
- Hata gövdesi her zaman `{code, message}` (+`detected` / `reason` / `retry_after`): `http.ts`
  `DocsHttpError` fırlat ya da `docsError` döndür. `app.onError`'a düşme.

## Modüller

| Dosya | Durum | Sorumluluk |
|---|---|---|
| `types.ts` | tam | Ortak tipler, `PARENTS` (§6.2), `DOCS_LIMITS` (§2.1 kod içi sabitler), sanitize/authz/işleyici sözleşmeleri |
| `config.ts` | tam | `docsFlagOn` (§2.1–2.2), `parseDocsConfig`, hazırlık `checkReadiness` / `createReadiness` (§2.3 adım 1–5, 60 sn memo), `DOCS_AUTHZ_EXTRA` (T-AZ-14 envanteri: `recurring_expense_templates` enforce şartı); `DOCS_IMAGE_REENCODE=im` iken `work/` (nobody 0700) denetimi |
| `keyring.ts` | tam | Anahtarlık okuma (`<id>:<base64>`, mod ≤0600, sahibi root, `DOCS_KEK_ID` zorunlu) |
| `crypto.ts` | tam | Zarf şifreleme (§3.4): HKDF, AES-256-GCM, `wrapped_dek` 60 bayt, `content_mac`, canary, parmak izi |
| `blobstore.ts` | tam | Disk düzeni (§3.1), `pathFor`, atomik yazma (§3.3), `storeEncrypted` / `storeThenCommit` / `loadDecrypted`, `statfs`, canary dosyaları |
| `names.ts` | tam | `cleanDisplayName` (§3.2) |
| `log.ts` | tam | `[docs]` işlem/olay satırları (§11), `hazır değil` satırı |
| `http.ts` | tam | `DocsHttpError`, `docsError`, `docsJson` (no-store), `normUuid`, `toDocJson` (§5.2), §8 içerik başlıkları |
| `routes.ts` | tam | `DOCS_ROUTES` (8 rota), ortak ön adımlar (§5 1–4), işlem satırı, `registerDocsRoutes(app, { env, sql, readiness, rate, rt })` |
| `routes-shared.ts` | tam | `DocsRuntime` (tx, yoklamalar, kovalar, temizleyici, statfs, RSS, `scan`, `reencoder`; testte sahtelenir), satır okuma, `access_log`, `denyIn` ret kalıbı |
| `handlers/*.ts` | tam | status, liste + çöp listesi, yükleme (§5.4 adım 1–14), indirme, silme/gizleme, restore/yeniden bağla, purge, stats |
| `authz.ts` | tam | `withDocsTx` (§6.3), `asCrmRest`, V/W/C/P/G yoklamaları, `measureParent`, saf `rules` (liste `can_delete` = DELETE kararı, MAT-3) |
| `limits.ts` | tam | §5.6 kovaları, semaforlar (alım 3 / işleme 1 / indirme 2), kullanıcı yükleme kilidi, **[v3]** kullanıcı indirme kilidi (1), RSS bekçisi (420 MB), `readBodyGuarded`, `streamWithRelease` |
| `sanitize*.ts`, `pdf-lexer.ts`, `pdf-lint.ts` | tam | §7.1 sniff, jpeg-strip-v1, png-strip-v1, pdf-lint-v2 (**[v3]** okuyucu ofsetleri başlığa denk gelmeli, sözcük çözümleyici gözüyle gizli başlık, doğrusal zaman + yapı tavanları) |
| `pdf-lint-worker.ts`, `pdf-lint-worker-entry.mjs` | tam | **[v3, SEC-2]** `lintPdfIsolated`: PDF denetimi ayrı worker_thread'de, 5 sn duvar saati + yığın tavanı; yükleme yolu `sanitizeIsolated` ile kullanır |
| `reencode.ts` | tam, varsayılan kapalı | §7.4 ImageMagick kum havuzu (`DOCS_IMAGE_REENCODE=im`); yükleme adım 10'a bağlı (`rt.reencoder` yoksa ilk görüntüde `<DOCS_DIR>/work` ile kurulur). Ek `-im6` (şartname `+im6`; §4.1 kısıtı `+`'ya izin vermiyor) |
| `clamd.ts` | tam, varsayılan kapalı | §7.6 INSTREAM istemcisi (şartnamede `scanner.ts`); yükleme adım 11 `scanUpload(..., rt.scan ?? createClamdScan(DOCS_SCANNER_SOCKET))`; `off` iken soket açılmaz |
| `maint.ts` | tam | Bakım betiği (§10): gece işi, `--dry-run`, `--init --key`, `--purge-user [--yes]`, `LAST_MAINT`; ayrı süreç, aşağıya bkz. |

## Sözleşmeler

### (a) `sanitize.ts`

```ts
export function sanitize(bytes: Uint8Array, declaredKind: DocKind): SanitizeResult;
// SanitizeResult (types.ts):
//   { ok: true;  mime: DocMime; bytes: Uint8Array; sanitizer: string; width: number|null; height: number|null }
// | { ok: false; status: 400; code: 'bad_request' }                                  // boş dosya
// | { ok: false; status: 415; code: 'unsupported_type'; detected: DetectedType }
// | { ok: false; status: 422; code: 'rejected_content'; reason: RejectReason }
```

- Saf ve eşzamanlı; fs/ağ/log/zamanlayıcı yok; girdi tamponunu değiştirmez.
- **[v3, SEC-2]** Yükleme yolunun varsayılanı `sanitizeIsolated(bytes, kind)`: aynı sonuç, ama PDF denetimi
  worker'da ve süre sınırlı (aşım → 422 `pdf_too_complex`). `SanitizeFn` bu yüzden Promise dönebilir.
- Tür ilk baytlardan (§7.1). `declaredKind` yalnız politika içindir; MIME'yi belirlemez.
- `sanitizer` DB kısıtına uymalı: `^[a-z0-9-]{1,32}$` (`jpeg-strip-v1`, `png-strip-v1`, `pdf-lint-v2`;
  ImageMagick eklentisi `-im6` ekler: şartname §7.4 `+im6` der ama §4.1 kısıtı `+`'ya izin vermez).
- İşleyici eşlemesi: `status/code/detected/reason` doğrudan `DocsHttpError(status, code, {detected|reason})`.

### (b) `authz.ts` (§6.2, §6.3)

```ts
export function withDocsTx<T>(sql, auth: DocsAuth, fn: (tx: DocsTx) => Promise<T>): Promise<T>;
export const asCrmRest: <T>(tx: DocsTx, fn: (tx: DocsTx) => Promise<T>) => Promise<T>;
export const probes: AuthzProbes;            // probeV, probeW, probeC, probeP, probeG, isAdmin — hepsi tx alır
export const fingerprintOk: FingerprintOk;   // F, saf
```

- `withDocsTx`: `sql.begin` → `set_config('lock_timeout','3s',true), set_config('statement_timeout','10s',true)`
  → `applyRequestContext(tx, ctx)` (**opts yok**) → `fn(tx)`. `55P03` → `DocsHttpError(503,'busy',{retry_after:5})`.
- `asCrmRest`: `SET LOCAL ROLE crm_rest` → `current_user = 'crm_rest'` iddiası → `fn` → `RESET ROLE` →
  `current_user = 'constantine_user'` iddiası. İddia tutmazsa `DocsHttpError(503,'docs_unavailable')`.
- V/W/C/P/isAdmin `asCrmRest` içinde; G ve docs tablo erişimi dışında (constantine_user).
- Tablo adı yalnız `PARENTS[pk].table`'dan; istemci metni SQL'e girmez.
- `skipRoleIfDbAdmin` ve `getIdentity` önbelleği kullanılmaz; `RLS_MODE` okunmaz (yalnız hazırlık okur).

### (c) `routes.ts` uç işleyicileri

```ts
export type DocsHandler = (c: Context, ctx: DocsRequestCtx) => Promise<Response>;
interface DocsRequestCtx {
  auth: DocsAuth;                // userId küçük harfli UUID; rol anon/service_role değil
  ready: ReadyState;             // { cfg: DocsConfig, root: realpath(DOCS_DIR), keyring: Keyring }
  params: { id?; parentKind?; parentId? };   // doğrulanmış, küçük harfli
  log: Partial<DocsLogFields>;   // işleyici doc/pk/mime/in/out/code/op ekler
  deps: DocsDeps;                // env, sql (global), now, readiness, rate?
}
```

İşleyici çağrılmadan önce `routes.ts` şunları yapmıştır (§5 sırası): 401 / 403 (anon, service_role,
UUID olmayan userId) → hazırlık 503 → kova 429 (yalnız `deps.rate` bağlıysa) → `:id` / `parent_id`
UUID değil 404 → `parent_kind`/`parent_id` eksik 400 → `parent_kind` haritada yok 400
`parent_kind_disabled`. `kind` ve `deleted=1` gibi uca özgü alanları işleyici doğrular.

İşlem satırı (`[docs] {…}`) sarmalayıcı tarafından yazılır: `op` rotanın op'u; 403/404 → `deny`,
415/422 → `reject`; işleyici `ctx.log.op` ile ezebilir. 401 ve hazırlık 503'ü satır yazmaz.
`status` ve `stats` işlem satırı yazmaz. 5 sn'yi aşan istek `[docs] slow`.

Kova sözleşmesi (`limits.ts`): `deps.rate: (bucket: 'upload'|'read', auth, c) => RateDenial | null`.
Rotaların kovası `DOCS_ROUTES[].bucket`'ta (`status`, `stats`, `restore`, `purge`: yok).
Eşzamanlılık semaforları, kullanıcı yükleme kilidi, RSS bekçisi işleyici içinde (§5.4, §5.6).

## Disk ve şifreleme özet (§3)

- `blobstore.storeThenCommit(root, keyring, id, mime, plain, commit)` → dosya yazılır, `commit(obj)`
  (Tx-2) fırlatırsa dosya unlink edilir. `obj = { storageKey, keyId, wrappedDek, contentMac }` → DB.
- `blobstore.loadDecrypted(root, keyring, row)` → `PurgedError` (wrapped_dek null → 404) ya da
  `IntegrityError` (her doğrulama hatası → 500 `integrity_error` + `logDocsEvent('integrity_error', {doc})`).
- `blobstore.hasFreeSpace(root, cfg.minFreeMb)` → false ise 507.
- `blobstore.writeCanaryFile(root, id, kek)` (maint `--init --key`; var olanın üzerine yazmaz) ve
  `crypto.kekFingerprint(kek)`.

## Testler

Birim (PG'siz, varsayılan koşu): `CI=true npx vitest run`.

| Dosya | Kapsam |
|---|---|
| `__tests__/docs-flag-off.test.ts` | T-OFF-01, T-OFF-04 (gerçek server.ts; 8 bayrak değeri) |
| `__tests__/docs-import-pure.test.ts` | T-OFF-02 |
| `__tests__/docs-config.test.ts` | T-CFG-01…04, DOCS_AUTHZ_EXTRA, bugünkü canlı RLS env'i (shadow) → `authz_inputs_not_enforced`, `work/` denetimi, ortak ön adımlar |
| `__tests__/docs-crypto.test.ts` | T-C-01…06, T-D-01…03, §3.2, §11 |
| `__tests__/docs-sanitize.test.ts`, `docs-pdf-lint.test.ts`, `docs-plugins.test.ts` | §7, §12.5 (T-F-01…13) |
| `__tests__/docs-pdf-worker.test.ts` | **[v3, SEC-2]** worker'da denetim, süre aşımı, olay döngüsü serbest |
| `__tests__/docs-authz.test.ts`, `docs-http.test.ts`, `docs-http-cors.test.ts` | §12.3 PG'siz kısım (sahte DB `docs-fake.ts`), §12.7, eklenti bağlantısı (§7.4/§7.6 uçta) |
| `__tests__/docs-maint.test.ts` | §12.8 birim |
| `__tests__/docs-mem.test.ts` | T-H-06 bellek tepesi, ayrı süreç (`DOCS_TEST_MEM=1`; betik `docs-mem-measure.ts`) |

Gerçek PG (atılabilir küme; `RLS_TEST_DATABASE_URL` yoksa atlanır). 0021'i düşürüp kuran birden çok dosya
aynı kümeyi paylaştığı için **`--no-file-parallelism` şart**:

```
src/__tests__/rls-testdb-setup.sh
RLS_TEST_DATABASE_URL="$(src/__tests__/rls-testdb-setup.sh url)" CI=true npx vitest run --no-file-parallelism
src/__tests__/rls-testdb-setup.sh stop
```

| Dosya | Kapsam |
|---|---|
| `__tests__/docs-migration-pg.test.ts` | T-MG-01, T-MG-02, §4.1 kısıtları |
| `__tests__/docs-authz-pg.test.ts` | T-AZ-01 tam matris (10 kişi × 13 üst kayıt), T-AZ-02/03/04a/04b/05, T-AZ-07 SQL düzeyi, T-AZ-08/09/12/13/16 |
| `__tests__/docs-authz-rest-pg.test.ts` | T-AZ-14 (gerçek REST, enforce saldırıları + shadow pozitif kontrolü + şablon yolu), T-AZ-15, T-AZ-11 |
| `__tests__/docs-e2e-pg.test.ts` | uçtan uca: gerçek hazırlık + temizleyici + şifreli disk; yükle → ret → listele → indir → gizle → SA restore → sil → purge |
| `__tests__/docs-handlers-pg.test.ts` | uç SQL'leri, T-AZ-07 uçta, F/G |
| `__tests__/docs-maint-pg.test.ts` | §12.8 PG |

Ortak PG yardımcıları: `__tests__/docs-pg-helpers.ts` (canlı küme reddi, fikstür kişileri, `seedDoc`).

## Bakım betiği (`maint.ts`, §10)

`node --import tsx src/docs/maint.ts [--dry-run | --init --key <id> | --purge-user <uuid> [--yes]]`.
`server.ts` import etmez; import edilince hiçbir şey çalışmaz (yalnız `process.argv[1]` bu dosyaysa).
`load-env` yalnız doğrudan çalıştırmada, cwd'deki `.env`'i okur.

- Parametresiz gece işi `DOCS_STORE=on` değilse DB'ye bağlanmadan, fs'e dokunmadan 0 ile çıkar (OPS-1).
  `--init`, `--dry-run`, `--purge-user` bayraktan muaf.
- Tek DB bağlantısı (`max: 1`, `lock_timeout` 5 sn); `--dry-run` ve `--purge-user` (yalnız liste)
  oturumu `default_transaction_read_only` ile açar. Her adım ayrı try; hata sayılır, sonraki adım çalışır.
- Kilit: cron'daki `flock` + `<DOCS_DIR>/maint.lock` (O_EXCL, pid; sahibi ölmüşse devralınır).
- Ek koruma (yalnız daraltır): satırsız dosya silme (adım 4) ve aynada satırsız budama (adım 5b), aday
  varken satır özeti boşsa ya da aday sayısı dosyaların en az yarısıysa silmez, ALARM yazar (boş tablo /
  yanlış DB'ye karşı). **[v3, REG-3]** Alt sınır yok; adım 4 takılırsa aynı koşuda 5b de atlanır.
- Çıkış: 0 (tamam ya da yalnız kota uyarısı), 1 (adım hatası, ALARM, kilit dolu), 2 (argüman).
- Çıktı `[docs-maint] …`; hata yalnız kod (`42P01`, `ENOENT`); dosya adı, `parent_id`, SQL ayrıntısı yok.

### Canlıya alma metinleri (§13 adım 7; Mert onayı, sistem dosyası — bu depoda OLUŞTURULMAZ)

`/etc/cron.d/constantine-docs` (§10.1, birebir):

```
40 4 * * * root cd /var/www/api/apps/constantine && flock -n /run/constantine-docs-maint.lock nice -n 19 ionice -c3 node --import tsx src/docs/maint.ts >> /var/log/constantine-docs-maint.log 2>&1
```

`/etc/logrotate.d/constantine-docs` (§11, OPS-11):

```
/var/log/constantine-docs-maint.log {
    weekly
    rotate 8
    compress
    missingok
    notifempty
}
```

Monitör (S9, isteğe bağlı; `/root/monitor/constantine-monitor.sh`'teki `dbbackup` kalıbı; OPS-11:
`.env`'de `DOCS_STORE=on` yoksa hiç çalışmaz):

```bash
if grep -qx 'DOCS_STORE=on' /var/www/api/apps/constantine/.env 2>/dev/null; then
  DM=/var/lib/constantine-docs/LAST_MAINT
  if [[ -f "$DM" ]]; then
    dm_age_h=$(( ( $(date +%s) - $(stat -c %Y "$DM") ) / 3600 ))
    if ! grep -q '"ok":true' "$DM"; then
      evaluate "docsmaint" 0 "son bakım ok=false: $(head -c 200 "$DM")"
    elif [[ "$dm_age_h" -gt 26 ]]; then
      evaluate "docsmaint" 0 "LAST_MAINT ${dm_age_h} saattir güncellenmedi (günlük 04:40 koşmalı)"
    else
      evaluate "docsmaint" 1 "${dm_age_h}s önce OK"
    fi
  else
    evaluate "docsmaint" 0 "LAST_MAINT yok — bakım hiç koşmamış olabilir"
  fi
fi
```

Elle doğrulama: `node --import tsx src/docs/maint.ts --dry-run` → sonra bir kez parametresiz; `LAST_MAINT`
`ok=true`; aynada dosya var; `logrotate -d /etc/logrotate.d/constantine-docs`.
