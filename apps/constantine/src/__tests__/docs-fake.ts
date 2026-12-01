/**
 * /docs/v1 birim testleri için sahte DB + uygulama kurucusu (SPEC-DOCS §12.3 PG'siz kısım, §12.7).
 *
 * Sahte, işleyicilerin attığı SABİT SQL'leri `/* docs:<ad> *\/` etiketinden tanır ve:
 *   - transaction'ı modeller (hata → documents/access_log geri alınır),
 *   - SET LOCAL ROLE / RESET ROLE / current_user durumunu tutar ve her sorguyu o anki rolle
 *     `events`'e yazar (sıra ve rol iddiaları için),
 *   - docs.* sorgusu crm_rest altında atılırsa 42501 fırlatır (gerçek DB'deki kapalı başarısızlık),
 *   - V/W/C/P/isAdmin/activeUid'i 0019 policy'lerinin (crm_expenses_*, crm_breakdowns_*) sade bir
 *     kopyasıyla crm_rest altında yanıtlar; constantine_user altında (BYPASSRLS) her şeyi görür.
 * Kişisel veri yok: kimlikler sentetik UUID, e-postalar @test.invalid.
 */
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseDocsConfig, type ReadinessHandle, type ReadyState } from '../docs/config.js';
import { storeEncrypted } from '../docs/blobstore.js';
import { createDocsLimits, type DocsLimits } from '../docs/limits.js';
import { registerDocsRoutes } from '../docs/routes.js';
import type { DocsRuntime } from '../docs/routes-shared.js';
import type { DocKind, DocMime, DocRow, ParentKind, SanitizeResult } from '../docs/types.js';

export const OWNER = 'constantine_user';

export type Role = 'super_admin' | 'partner' | 'accountant' | 'captain' | 'crew';
export interface FUser { id: string; role: Role; active: boolean; boats: string[] }
export interface FParent {
  kind: ParentKind; id: string; boat_id: string | null; creator: string | null;
  status?: 'pending' | 'approved'; salary?: boolean;
}
export interface AccessRow {
  user_id: string; document_id: string | null; parent_kind: string | null; parent_id: string | null;
  action: string; reason: string | null; ip: string | null;
}

export const uid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
export const BOAT_A = uid(0xa0a);
export const BOAT_B = uid(0xb0b);

const pgErr = (code: string, msg = 'sahte pg hatası') => Object.assign(new Error(msg), { code });

export class FakeWorld {
  users = new Map<string, FUser>();
  parents = new Map<string, FParent>();
  /** deleted_records: geri alınmamış silinme izi olan gider id'leri. */
  deletedTrace = new Set<string>();
  docs: DocRow[] = [];
  access: AccessRow[] = [];
  events: string[] = [];
  t = Date.UTC(2026, 11, 1, 10, 0, 0);
  /** Hata enjeksiyonu: etiket → hata. */
  failOn = new Map<string, unknown>();
  setRoleNoop = false;
  resetNoop = false;
  txCount = 0;
  seq = 0;

  now = () => this.t;

  user(u: FUser) { this.users.set(u.id, u); return u; }
  parent(p: FParent) { this.parents.set(p.id, p); return p; }

  // ── 0019 sade kopyası ──
  appRole(u: string | null): Role | null {
    const x = u ? this.users.get(u) : undefined;
    return x && x.active ? x.role : null;
  }
  boatsWith(u: string | null, roles: Role[]): string[] {
    const r = this.appRole(u);
    const x = u ? this.users.get(u) : undefined;
    return r && x && roles.includes(r) ? x.boats : [];
  }
  activeUid(u: string | null) { return this.appRole(u) ? u : null; }
  isAdmin(u: string | null) { return this.appRole(u) === 'super_admin'; }
  sel(u: string | null, p: FParent): boolean {
    if (this.isAdmin(u)) return true;
    const b = p.boat_id ?? '';
    if (p.kind === 'expense') {
      // app_expense_staff_boat_ids: Q1 = own → boş (yalnız created_by dalı)
      return this.boatsWith(u, ['partner', 'accountant']).includes(b) || (p.creator !== null && p.creator === this.activeUid(u));
    }
    return this.boatsWith(u, ['partner', 'accountant', 'captain', 'crew']).includes(b);
  }
  upd(u: string | null, p: FParent): boolean {
    if (this.isAdmin(u)) return true;
    const b = p.boat_id ?? '';
    const me = this.activeUid(u);
    if (p.kind === 'expense') {
      return this.boatsWith(u, ['partner']).includes(b)
        || (this.boatsWith(u, ['accountant']).includes(b) && p.status === 'pending')
        || (this.boatsWith(u, ['captain', 'crew']).includes(b) && p.status === 'pending' && p.creator === me);
    }
    return this.boatsWith(u, ['partner']).includes(b)
      || (this.boatsWith(u, ['captain', 'crew']).includes(b) && p.creator === me);
  }

  /** Tohum belge (diskte gerçekten şifreli). */
  async seedDoc(fx: Fx, o: { parent: FParent; by: string; kind?: DocKind; mime?: DocMime; body?: Buffer; name?: string; boat_id?: string | null; creator?: string | null; deleted?: { by: string; reason: 'user' | 'admin' | 'parent_gone' }; created?: number; byteSize?: number }): Promise<DocRow> {
    const id = uid(0x100000 + ++this.seq);
    const mime = o.mime ?? 'application/pdf';
    const body = o.body ?? Buffer.from(`%PDF-1.4 tohum ${id}`);
    const obj = await storeEncrypted(fx.ready.root, fx.ready.keyring, id, mime, body);
    const row: DocRow = {
      id, parent_kind: o.parent.kind, parent_id: o.parent.id,
      kind: o.kind ?? (o.parent.kind === 'expense' ? 'receipt' : 'photo'), sensitivity: 'normal',
      boat_id: o.boat_id === undefined ? o.parent.boat_id : o.boat_id,
      parent_creator: o.creator === undefined ? o.parent.creator : o.creator,
      mime, byte_size: o.byteSize ?? body.byteLength, width: null, height: null,
      display_name: o.name ?? 'tohum.pdf', storage_key: obj.storageKey, key_id: obj.keyId,
      wrapped_dek: obj.wrappedDek, content_mac: obj.contentMac, sanitizer: 'pdf-lint-v2', scan_status: 'not_scanned',
      uploaded_by: o.by, created_at: new Date(o.created ?? this.t - 60_000),
      deleted_at: o.deleted ? new Date(this.t - 30_000) : null, deleted_by: o.deleted ? o.deleted.by : null,
      delete_reason: o.deleted ? o.deleted.reason : null, purged_at: null,
    };
    this.docs.push(row);
    return row;
  }

  sql(): any {
    return { begin: (fn: (tx: any) => Promise<unknown>) => this.begin(fn) };
  }

  private async begin(fn: (tx: any) => Promise<unknown>): Promise<unknown> {
    this.txCount++;
    const snapDocs = this.docs.map((d) => ({ ...d }));
    const snapAccess = this.access.slice();
    const st = { role: OWNER, sub: null as string | null };
    const run = (tag: string, text: string, vals: unknown[]): unknown[] => this.exec(st, tag, text, vals);
    const tx: any = (strings: TemplateStringsArray, ...vals: unknown[]) => {
      const text = strings.join('$?');
      return Promise.resolve().then(() => run(tagOf(text), text, vals));
    };
    tx.unsafe = (text: string, vals: unknown[] = []) => Promise.resolve().then(() => run(tagOf(text), text, vals));
    this.events.push('begin');
    try {
      const r = await fn(tx);
      this.events.push('commit');
      return r;
    } catch (e) {
      this.docs = snapDocs;
      this.access = snapAccess;
      this.events.push('rollback');
      throw e;
    }
  }

  private exec(st: { role: string; sub: string | null }, tag: string, text: string, v: unknown[]): unknown[] {
    const ev = `${tag}@${st.role}`;
    this.events.push(ev);
    const f = this.failOn.get(tag);
    if (f) throw f;
    if (/\bdocs\.(documents|access_log)\b/.test(text) && st.role === 'crm_rest') throw pgErr('42501', 'permission denied for schema docs');
    const crm = st.role === 'crm_rest';
    const u = crm ? st.sub : null;   // constantine_user: BYPASSRLS, claim'e bakmadan her şeyi görür
    switch (tag) {
      case 'claim': {
        if (text.includes('request.jwt.claim.sub')) st.sub = String(v[0]);
        return [];
      }
      case 'timeouts': return [];
      case 'set_role': if (!this.setRoleNoop) st.role = 'crm_rest'; return [];
      case 'reset_role': if (!this.resetNoop) st.role = OWNER; return [];
      case 'who': return [{ u: st.role }];
      case 'v': {
        const p = this.parents.get(String(v[0]));
        const kind: ParentKind = text.includes('public.expenses') ? 'expense' : 'breakdown';
        if (!p || p.kind !== kind) return [];
        if (crm && !this.sel(u, p)) return [];
        return [{ boat_id: p.boat_id, creator: p.creator }];
      }
      case 'w': {
        const p = this.parents.get(String(v[0]));
        const kind: ParentKind = text.includes('public.expenses') ? 'expense' : 'breakdown';
        if (!p || p.kind !== kind) return [];
        if (crm && !(this.sel(u, p) && this.upd(u, p))) return [];
        return [{ ok: 1 }];
      }
      case 'c': return [{ c: v[0] !== null && v[0] === this.activeUid(crm ? st.sub : null) }];
      case 'p': {
        const boat = v[0] as string | null;
        const me = crm ? st.sub : null;
        return [{ p: this.isAdmin(me) || (boat !== null && this.boatsWith(me, ['partner']).includes(boat)) }];
      }
      case 'admin': return [{ a: crm ? this.isAdmin(st.sub) : false }];
      case 'uid': return [{ u: crm ? this.activeUid(st.sub) : null }];
      case 'g': return [{ g: !(v[0] === 'expenses' && this.deletedTrace.has(String(v[1]))) }];
      case 'doc': {
        const d = this.docs.find((x) => x.id === v[0]);
        if (!d) return [];
        if (text.includes('deleted_at is null and purged_at is null') && (d.deleted_at || d.purged_at)) return [];
        return [{ ...d }];
      }
      case 'list': case 'trash': {
        const trash = tag === 'trash';
        const rows = this.docs.filter((d) => d.parent_kind === v[0] && d.parent_id === v[1]
          && (trash ? d.deleted_at !== null && d.purged_at === null : d.deleted_at === null && d.purged_at === null));
        return rows.map((d) => ({ ...d })).sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at));
      }
      case 'access': {
        this.access.push({
          user_id: String(v[0]), document_id: (v[1] as string) ?? null, parent_kind: (v[2] as string) ?? null,
          parent_id: (v[3] as string) ?? null, action: String(v[4]), reason: (v[5] as string) ?? null, ip: (v[6] as string) ?? null,
        });
        return [];
      }
      case 'delete': {
        const d = this.docs.find((x) => x.id === v[2] && !x.deleted_at && !x.purged_at);
        if (d) { d.deleted_at = new Date(this.t); d.deleted_by = String(v[0]); d.delete_reason = v[1] as any; }
        return [];
      }
      case 'undelete': {
        const d = this.docs.find((x) => x.id === v[0] && !x.purged_at);
        if (d) { d.deleted_at = null; d.deleted_by = null; d.delete_reason = null; }
        return [];
      }
      case 'rebind': {
        const d = this.docs.find((x) => x.id === v[2] && !x.purged_at);
        if (d) { d.boat_id = v[0] as string | null; d.parent_creator = v[1] as string | null; }
        return [];
      }
      case 'purge': {
        const d = this.docs.find((x) => x.id === v[0] && !x.purged_at);
        if (d) { d.delete_reason = 'admin'; d.wrapped_dek = null; d.purged_at = new Date(this.t); }
        return [];
      }
      case 'quotas': {
        const [pk, pid, me] = v as string[];
        const day = this.docs.filter((d) => d.uploaded_by === me && +new Date(d.created_at) > this.t - 86_400_000);
        const oldest = day.length ? Math.min(...day.map((d) => +new Date(d.created_at))) : null;
        return [{
          live: this.docs.filter((d) => d.parent_kind === pk && d.parent_id === pid && !d.deleted_at).length,
          day_n: day.length,
          day_b: day.reduce((s, d) => s + d.byte_size, 0),
          day_wait: oldest === null ? 0 : Math.ceil((oldest + 86_400_000 - this.t) / 1000),
          trash_b: this.docs.filter((d) => d.deleted_by === me && d.deleted_at && !d.purged_at).reduce((s, d) => s + d.byte_size, 0),
          total_b: this.docs.filter((d) => !d.purged_at && (!d.deleted_at || d.delete_reason === 'parent_gone')).reduce((s, d) => s + d.byte_size, 0),
        }];
      }
      case 'live_count': return [{ n: this.docs.filter((d) => d.parent_kind === v[0] && d.parent_id === v[1] && !d.deleted_at).length }];
      case 'insert': {
        const [id, pk, pid, kind, boat, creator, mime, size, w, h, name, key, keyId, dek, mac, san, scan, by] = v as any[];
        if (this.docs.some((d) => d.storage_key === key || d.id === id)) throw pgErr('23505');
        const row: DocRow = {
          id, parent_kind: pk, parent_id: pid, kind, sensitivity: 'normal', boat_id: boat, parent_creator: creator,
          mime, byte_size: size, width: w, height: h, display_name: name, storage_key: key, key_id: keyId,
          wrapped_dek: dek, content_mac: mac, sanitizer: san, scan_status: scan, uploaded_by: by,
          created_at: new Date(this.t), deleted_at: null, deleted_by: null, delete_reason: null, purged_at: null,
        };
        this.docs.push(row);
        return [{ ...row }];
      }
      case 'stats': return [{ live_n: this.docs.filter((d) => !d.deleted_at).length, live_b: 0, trash_n: 0, trash_b: 0, gone_n: 0, gone_b: 0, purged_n: this.docs.filter((d) => d.purged_at).length }];
      case 'stats_top': return [];
      case 'stats_changed': return [{ n: 0 }];
      default: throw new Error(`sahte DB: bilinmeyen sorgu ${tag}`);
    }
  }
}

function tagOf(text: string): string {
  const m = /\/\* docs:([a-z_]+) \*\//.exec(text);
  if (m) return m[1]!;
  if (text.includes("set_config('request.jwt.claim")) return 'claim';
  if (/^SET LOCAL ROLE crm_rest$/.test(text.trim())) return 'set_role';
  if (text.trim() === 'RESET ROLE') return 'reset_role';
  return 'unknown:' + text.slice(0, 40);
}

// ─────────────────────────────────────────────────────────────────────────────
// Disk fikstürü + uygulama
// ─────────────────────────────────────────────────────────────────────────────

export interface Fx { root: string; keyDir: string; ready: ReadyState; env: Record<string, string | undefined> }

export async function mkFx(env: Record<string, string | undefined> = {}): Promise<Fx> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'docs-h-')));
  await chmod(root, 0o700);
  await mkdir(path.join(root, 'objects'), { mode: 0o700 });
  await mkdir(path.join(root, 'tmp'), { mode: 0o700 });
  const k1 = randomBytes(32);
  const full = { DOCS_STORE: 'on', DOCS_DIR: root, DOCS_KEK_ID: '1', DOCS_MAX_BYTES: String(64 * 1024), ...env };
  const ready: ReadyState = { cfg: parseDocsConfig(full), root, keyring: { keys: new Map([[1, k1]]), activeId: 1 } };
  return { root, keyDir: root, ready, env: full };
}

export async function rmFx(fx: Fx) { await rm(fx.root, { recursive: true, force: true }); }

/** objects/ altındaki dosya sayısı. */
export async function objectCount(root: string): Promise<number> {
  let n = 0;
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(path.join(d, e.name)); else n++;
    }
  };
  await walk(path.join(root, 'objects'));
  return n;
}

/** Sahte temizleyici: imzaya göre tür; 'EVIL' içeren PDF → 422; 'HEIC' → 415. */
export function fakeSanitize(bytes: Uint8Array): SanitizeResult {
  if (bytes.length === 0) return { ok: false, status: 400, code: 'bad_request' };
  const b = Buffer.from(bytes);
  if (b.subarray(4, 8).toString('latin1') === 'ftyp') return { ok: false, status: 415, code: 'unsupported_type', detected: 'heic' };
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') {
    if (b.includes('EVIL')) return { ok: false, status: 422, code: 'rejected_content', reason: 'pdf_active_content' };
    return { ok: true, mime: 'application/pdf', bytes: b, sanitizer: 'pdf-lint-v2', width: null, height: null };
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ok: true, mime: 'image/jpeg', bytes: b, sanitizer: 'jpeg-strip-v1', width: 10, height: 20 };
  return { ok: false, status: 415, code: 'unsupported_type', detected: 'unknown' };
}

export interface AppOpts {
  rt?: Partial<DocsRuntime>;
  free?: number;
  rss?: number;
}

export interface TestApp {
  app: Hono;
  limits: DocsLimits;
  rt: DocsRuntime;
}

/** Sahte kimlik başlıkları: x-test-uid + x-test-role. */
export function mkApp(world: FakeWorld, fx: Fx, o: AppOpts = {}): TestApp {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const id = c.req.header('x-test-uid');
    if (id) {
      const u = world.users.get(id);
      c.set('auth', { userId: id, email: 'u@test.invalid', role: c.req.header('x-test-role') ?? u?.role ?? 'crew', raw: 'tok' });
    }
    await next();
  });
  const readiness: ReadinessHandle = { get: async () => ({ ok: true, state: fx.ready }), reset() {} };
  const limits = o.rt?.limits ?? createDocsLimits({ now: Date.now });
  const deps = registerDocsRoutes(app, {
    env: fx.env, sql: world.sql(), now: Date.now, readiness,
    rt: {
      sanitize: (b) => fakeSanitize(b),
      freeMb: async () => o.free ?? 1_000_000,
      rss: () => o.rss ?? 100 * 1024 * 1024,
      readLastMaint: async () => null,
      ...o.rt,
      limits,
    },
  });
  return { app, limits, rt: deps.rt };
}

export const H = (u: FUser | string, extra: Record<string, string> = {}): Record<string, string> =>
  ({ 'x-test-uid': typeof u === 'string' ? u : u.id, ...extra });

export function form(bytes: Uint8Array | Buffer, name = 'fis.pdf', extra?: (fd: FormData) => void): FormData {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(bytes)]), name);
  extra?.(fd);
  return fd;
}

export async function upload(t: TestApp, u: FUser | string, p: FParent, kind: DocKind, bytes: Uint8Array | Buffer = Buffer.from('%PDF-1.7 temiz'), name = 'fis.pdf', hdr: Record<string, string> = {}) {
  const r = await t.app.request(`/docs/v1/files?parent_kind=${p.kind}&parent_id=${p.id}&kind=${kind}`, {
    method: 'POST', headers: H(u, hdr), body: form(bytes, name),
  });
  return { s: r.status, b: await r.json().catch(() => null) as any, r };
}

export async function req(t: TestApp, u: FUser | string, url: string, method = 'GET', hdr: Record<string, string> = {}) {
  const r = await t.app.request(url, { method, headers: H(u, hdr) });
  const text = await r.text();
  let b: any = null;
  try { b = JSON.parse(text); } catch { b = text; }
  return { s: r.status, b, text, r };
}
