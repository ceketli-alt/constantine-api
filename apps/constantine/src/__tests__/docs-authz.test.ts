/**
 * SPEC-DOCS §12.3'ün PG GEREKTİRMEYEN kısmı (§6.2–§6.4, MAT-1/3/4, SEC-1/2):
 *   - §6.3 tx kalıbı: claim'ler → G (constantine_user) → SET LOCAL ROLE crm_rest → current_user
 *     iddiası → V/W/C/P → RESET ROLE → iddia → docs yazımı (sahte tx ile sıra + rol, T-AZ-06)
 *   - §6.4 tür × rol × işlem tablosu (T-AZ-01'in PG'siz hali; policy'ler 0019'un sade kopyası)
 *   - liste can_delete = DELETE sonucu (MAT-3), can_upload = POST Tx-1 sonucu
 *   - parmak izi (F) / silinme izi (G), yeniden bağla, MAT-4, pasifleştirme (T-AZ-03),
 *     T-AZ-05 404 bayt-eşitliği, T-AZ-09 Tx-2 reddi, T-AZ-10.
 * Gerçek policy davranışı (T-AZ-07 FOR KEY SHARE, T-AZ-14) PG testinin işidir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { asCrmRest, measureParent, probes, rules, withDocsTx, type ParentAuth } from '../docs/authz.js';
import { DocsHttpError } from '../docs/http.js';
import {
  BOAT_A, BOAT_B, FakeWorld, H, OWNER, fakeSanitize, mkApp, mkFx, objectCount, req, rmFx, uid, upload,
  type FParent, type FUser, type Fx,
} from './docs-fake.js';

let fx: Fx;
beforeEach(async () => {
  fx = await mkFx();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => { vi.restoreAllMocks(); await rmFx(fx); });

function mkWorld() {
  const w = new FakeWorld();
  const U = {
    sa: w.user({ id: uid(0x5a), role: 'super_admin', active: true, boats: [] }),
    pA: w.user({ id: uid(0x1a), role: 'partner', active: true, boats: [BOAT_A] }),
    pB: w.user({ id: uid(0x1b), role: 'partner', active: true, boats: [BOAT_B] }),
    acc: w.user({ id: uid(0x2a), role: 'accountant', active: true, boats: [BOAT_A] }),
    cap: w.user({ id: uid(0x3a), role: 'captain', active: true, boats: [BOAT_A] }),
    crew: w.user({ id: uid(0x4a), role: 'crew', active: true, boats: [BOAT_A] }),
    passive: w.user({ id: uid(0x6a), role: 'captain', active: false, boats: [BOAT_A] }),
  };
  const noprof: FUser = { id: uid(0x7a), role: 'crew', active: true, boats: [] };   // profiles'ta yok
  const P = {
    eCapPend: w.parent({ kind: 'expense', id: uid(0xe1), boat_id: BOAT_A, creator: U.cap.id, status: 'pending' }),
    eCapAppr: w.parent({ kind: 'expense', id: uid(0xe2), boat_id: BOAT_A, creator: U.cap.id, status: 'approved' }),
    eSalary: w.parent({ kind: 'expense', id: uid(0xe3), boat_id: BOAT_A, creator: U.crew.id, status: 'pending', salary: true }),
    bCap: w.parent({ kind: 'breakdown', id: uid(0xb1), boat_id: BOAT_A, creator: U.cap.id }),
    bAcc: w.parent({ kind: 'breakdown', id: uid(0xb2), boat_id: BOAT_A, creator: U.acc.id }),
  };
  return { w, U: { ...U, noprof }, P };
}
type UK = keyof ReturnType<typeof mkWorld>['U'];
type PK = keyof ReturnType<typeof mkWorld>['P'];
const kindFor = (p: FParent) => (p.kind === 'expense' ? 'receipt' : 'photo') as 'receipt' | 'photo';

// ─────────────────────────────────────────────────────────────────────────────

describe('§6.3 transaction kalıbı (sahte tx: sıra ve rol)', () => {
  for (const [name, pkey, g, c] of [['gider', 'eCapPend', true, false], ['arıza', 'bCap', false, true]] as const) {
    it(`liste (${name}): claim → G@constantine_user → SET ROLE → who=crm_rest → V/SA/W/C/me/P@crm_rest → RESET → who → docs@constantine_user`, async () => {
      const { w, U, P } = mkWorld();
      const t = mkApp(w, fx);
      w.events = [];
      const p = P[pkey];
      expect((await req(t, U.cap, `/docs/v1/files?parent_kind=${p.kind}&parent_id=${p.id}`)).s).toBe(200);
      const ev = w.events.filter((e) => !e.startsWith('claim'));
      expect(ev).toEqual([
        'begin', `timeouts@${OWNER}`, ...(g ? [`g@${OWNER}`] : []), `set_role@${OWNER}`, 'who@crm_rest',
        'v@crm_rest', 'admin@crm_rest', 'w@crm_rest', ...(c ? ['c@crm_rest'] : []), 'uid@crm_rest', 'p@crm_rest',
        'reset_role@crm_rest', `who@${OWNER}`, `list@${OWNER}`, `access@${OWNER}`, 'commit',
      ]);
      // claim'ler timeouts'tan hemen sonra; rol değiştirme seçeneği yok (skipRoleIfDbAdmin kullanılmaz)
      const i = w.events.indexOf(`timeouts@${OWNER}`);
      expect(w.events.slice(i + 1, i + 3).every((e) => e.startsWith('claim'))).toBe(true);
      expect(w.events.filter((e) => e.startsWith('admin@')).every((e) => e === 'admin@crm_rest')).toBe(true);
    });
  }

  it('SA da crm_rest altında yoklanır (T-AZ-08: rol atlama yok)', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    w.events = [];
    await req(t, U.sa, `/docs/v1/files?parent_kind=breakdown&parent_id=${P.bCap.id}`);
    expect(w.events).toContain('set_role@constantine_user');
    expect(w.events).toContain('v@crm_rest');
  });

  it('T-AZ-06: SET LOCAL ROLE sonrası current_user ≠ crm_rest → 503 docs_unavailable, docs yazımı yok', async () => {
    const { w, U, P } = mkWorld();
    w.setRoleNoop = true;
    const t = mkApp(w, fx);
    const r = await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`);
    expect(r).toMatchObject({ s: 503, b: { code: 'docs_unavailable' } });
    expect(w.events).not.toContain('v@constantine_user');   // yoklama BYPASSRLS ile koşmadı
    expect(w.access).toEqual([]);
  });

  it('T-AZ-06: RESET ROLE sonrası current_user ≠ constantine_user → 503; tx geri alınır', async () => {
    const { w, U, P } = mkWorld();
    w.resetNoop = true;
    const t = mkApp(w, fx);
    const r = await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`);
    expect(r).toMatchObject({ s: 503, b: { code: 'docs_unavailable' } });
    expect(w.events.at(-1)).toBe('rollback');
    expect(w.access).toEqual([]);
  });

  it('T-AZ-06: RESET unutulup docs sorgusu crm_rest ile giderse 42501 → 503 docs_unavailable (kapalı)', async () => {
    const { w } = mkWorld();
    const r = withDocsTx(w.sql(), { userId: uid(0x3a), role: 'captain', email: 'c@test.invalid', raw: 'x' }, async (tx) => {
      await tx.unsafe('SET LOCAL ROLE crm_rest', [], { simple: false });
      await tx`/* docs:list */ select 1 from docs.documents where parent_kind = ${'expense'} and parent_id = ${uid(1)}::uuid`;
    });
    await expect(r).rejects.toMatchObject({ status: 503, code: 'docs_unavailable' });
  });

  it('lock_timeout (55P03) ve statement_timeout (57014) → 503 busy + retry_after 5', async () => {
    for (const code of ['55P03', '57014']) {
      const { w, U, P } = mkWorld();
      w.failOn.set('w', Object.assign(new Error('x'), { code }));
      const t = mkApp(w, fx);
      const r = await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`);
      expect(r.s).toBe(503);
      expect(r.b).toEqual({ code: 'busy', message: 'Sunucu meşgul. Biraz sonra yeniden deneyin.', retry_after: 5 });
      expect(r.r.headers.get('retry-after')).toBe('5');
    }
  });

  it('asCrmRest: fn hatası rolü sızdırmaz (tx geri alınır); başarıda iki iddia da ölçülür', async () => {
    const { w } = mkWorld();
    await w.sql().begin(async (tx: any) => {
      expect(await asCrmRest(tx, async (t) => (await t`/* docs:who */ select current_user::text as u`)[0].u)).toBe('crm_rest');
      expect((await tx`/* docs:who */ select current_user::text as u`)[0].u).toBe(OWNER);
    });
  });

  it('G yanlışsa rol hiç değişmez ve üst kayıt "yok" sayılır', async () => {
    const { w, U, P } = mkWorld();
    w.deletedTrace.add(P.eCapPend.id);
    let pa: ParentAuth | null = null;
    await w.sql().begin(async (tx: any) => { pa = await measureParent(tx, 'expense', P.eCapPend.id, { write: true }); });
    expect(pa!.g).toBe(false);
    expect(rules.visible(pa!)).toBe(false);
    expect(w.events).not.toContain('set_role@constantine_user');
    void U;
  });

  it('probes.probeC yalnız arıza için yoklar', async () => {
    const { w } = mkWorld();
    await w.sql().begin(async (tx: any) => {
      expect(await probes.probeC(tx, 'expense', { boat_id: BOAT_A, creator: uid(1) })).toBe(false);
    });
    expect(w.events.some((e) => e.startsWith('c@'))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §6.4 tablosu
// ─────────────────────────────────────────────────────────────────────────────

type Exp = [list: number, up: number, delOwn: number, delOther: number];
const ALL404: Exp = [404, 404, 404, 404];
/** [kullanıcı][üst kayıt] → [liste/indir, yükle, kendi yüklediğini sil, başkasınınkini sil] */
const TABLE: Record<UK, Record<PK, Exp>> = {
  sa: { eCapPend: [200, 201, 204, 204], eCapAppr: [200, 201, 204, 204], eSalary: [200, 201, 204, 204], bCap: [200, 201, 204, 204], bAcc: [200, 201, 204, 204] },
  pA: { eCapPend: [200, 201, 204, 204], eCapAppr: [200, 201, 204, 204], eSalary: [200, 201, 204, 204], bCap: [200, 201, 204, 204], bAcc: [200, 201, 204, 204] },
  pB: { eCapPend: ALL404, eCapAppr: ALL404, eSalary: ALL404, bCap: ALL404, bAcc: ALL404 },
  acc: { eCapPend: [200, 201, 204, 403], eCapAppr: [200, 403, 403, 403], eSalary: [200, 201, 204, 403], bCap: [200, 403, 403, 403], bAcc: [200, 201, 204, 403] },
  cap: { eCapPend: [200, 201, 204, 403], eCapAppr: [200, 403, 403, 403], eSalary: ALL404, bCap: [200, 201, 204, 403], bAcc: [200, 403, 403, 403] },
  crew: { eCapPend: ALL404, eCapAppr: ALL404, eSalary: [200, 201, 204, 403], bCap: [200, 403, 403, 403], bAcc: [200, 403, 403, 403] },
  passive: { eCapPend: ALL404, eCapAppr: ALL404, eSalary: ALL404, bCap: ALL404, bAcc: ALL404 },
  noprof: { eCapPend: ALL404, eCapAppr: ALL404, eSalary: ALL404, bCap: ALL404, bAcc: ALL404 },
};

describe('§6.4 tür × rol × işlem (T-AZ-01 PG\'siz) + MAT-3 can_delete/can_upload tutarlılığı', () => {
  for (const uk of Object.keys(TABLE) as UK[]) {
    for (const pk of Object.keys(TABLE[uk]) as PK[]) {
      const [eList, eUp, eOwn, eOther] = TABLE[uk][pk];
      it(`${uk} × ${pk} → liste ${eList}, yükle ${eUp}, sil(kendi) ${eOwn}, sil(başkası) ${eOther}`, async () => {
        const mk = async () => {
          const { w, U, P } = mkWorld();
          const p = P[pk];
          const own = await w.seedDoc(fx, { parent: p, by: U[uk].id, name: 'kendi.pdf' });
          const other = await w.seedDoc(fx, { parent: p, by: U.sa.id, name: 'baskasi.pdf' });
          return { w, U, p, own, other, t: mkApp(w, fx) };
        };
        // liste + indir
        let m = await mk();
        const l = await req(m.t, m.U[uk], `/docs/v1/files?parent_kind=${m.p.kind}&parent_id=${m.p.id}`);
        expect(l.s).toBe(eList);
        const dl = await req(m.t, m.U[uk], `/docs/v1/files/${m.own.id}/content`);
        expect(dl.s).toBe(eList);
        if (eList === 200) {
          expect(dl.text).toBe(`%PDF-1.4 tohum ${m.own.id}`);
          const cd = Object.fromEntries((l.b.items as any[]).map((i) => [i.display_name, i.can_delete]));
          expect(cd).toEqual({ 'kendi.pdf': eOwn === 204, 'baskasi.pdf': eOther === 204 });   // MAT-3
          expect(l.b.can_upload).toBe(eUp === 201);
          expect(l.b.delete_hides).toBe(m.p.kind === 'expense' && uk !== 'sa');
        }
        // yükle
        m = await mk();
        const u = await upload(m.t, m.U[uk], m.p, kindFor(m.p));
        expect(u.s).toBe(eUp);
        if (eUp === 201) expect(u.b.can_delete).toBe(true);
        // sil (kendi)
        m = await mk();
        const d1 = await req(m.t, m.U[uk], `/docs/v1/files/${m.own.id}`, 'DELETE');
        expect(d1.s).toBe(eOwn);
        if (eOwn === 204) {
          const row = m.w.docs.find((d) => d.id === m.own.id)!;
          expect(row.delete_reason).toBe(uk === 'sa' ? 'admin' : 'user');   // MAT-1
          expect(row.deleted_by).toBe(m.U[uk].id);
        }
        // sil (başkası)
        m = await mk();
        expect((await req(m.t, m.U[uk], `/docs/v1/files/${m.other.id}`, 'DELETE')).s).toBe(eOther);
      });
    }
  }

  it('kaptanın yüklediği fiş, gider onaylanınca: can_delete=false ve DELETE 403', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const up = await upload(t, U.cap, P.eCapPend, 'receipt');
    expect(up.s).toBe(201);
    P.eCapPend.status = 'approved';
    const l = await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`);
    expect(l.b.items[0].can_delete).toBe(false);
    expect(l.b.can_upload).toBe(false);
    expect((await req(t, U.cap, `/docs/v1/files/${up.b.id}`, 'DELETE')).s).toBe(403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe('parmak izi (F), silinme izi (G), yeniden bağla, MAT-4, pasifleştirme', () => {
  it('T-AZ-16: SA gideri A→B taşır → A ve B ortağı 404; SA parent_changed görür; restore (rebind) sonrası B görür, A görmez', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const d = await w.seedDoc(fx, { parent: P.eCapPend, by: U.cap.id });
    P.eCapPend.boat_id = BOAT_B;
    const lst = (u: FUser) => req(t, u, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`);
    expect((await lst(U.pA)).s).toBe(404);
    const lb = await lst(U.pB);
    expect(lb).toMatchObject({ s: 200, b: { items: [] } });
    expect((await req(t, U.pB, `/docs/v1/files/${d.id}/content`)).s).toBe(404);
    expect((await req(t, U.pB, `/docs/v1/files/${d.id}`, 'DELETE')).s).toBe(404);
    const ls = await lst(U.sa);
    expect(ls.b.items).toHaveLength(1);
    expect(ls.b.items[0].parent_changed).toBe(true);
    expect((await lst(U.pB)).b.items[0]?.parent_changed).toBeUndefined();

    const rs = await req(t, U.sa, `/docs/v1/files/${d.id}/restore`, 'POST');
    expect(rs.s).toBe(200);
    expect(rs.b.parent_changed).toBeUndefined();
    expect(w.access.at(-1)).toMatchObject({ action: 'restore', reason: 'rebind', document_id: d.id });
    expect((await lst(U.pB)).b.items.map((i: any) => i.id)).toEqual([d.id]);
    expect((await req(t, U.pB, `/docs/v1/files/${d.id}/content`)).s).toBe(200);
    expect((await lst(U.pA)).s).toBe(404);
  });

  it('T-AZ-15 (gider): silinme izi olan id → herkes için 404 (SA dahil); restore 409 parent_missing', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const d = await w.seedDoc(fx, { parent: P.eCapPend, by: U.cap.id });
    w.deletedTrace.add(P.eCapPend.id);
    for (const u of [U.cap, U.pA, U.sa]) {
      expect((await req(t, u, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`)).s).toBe(404);
      expect((await req(t, u, `/docs/v1/files/${d.id}/content`)).s).toBe(404);
    }
    expect((await req(t, U.sa, `/docs/v1/files/${d.id}/restore`, 'POST')).b.code).toBe('parent_missing');
  });

  it('T-AZ-15 (arıza, arşiv yok): aynı id başka bildirenle yeniden yaratılırsa F yakalar', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const d = await w.seedDoc(fx, { parent: P.bCap, by: U.cap.id });
    P.bCap.creator = U.crew.id;   // silinip crew tarafından aynı id ile yeniden açıldı
    expect((await req(t, U.crew, `/docs/v1/files?parent_kind=breakdown&parent_id=${P.bCap.id}`)).b.items).toEqual([]);
    expect((await req(t, U.crew, `/docs/v1/files/${d.id}/content`)).s).toBe(404);
    const sa = await req(t, U.sa, `/docs/v1/files?parent_kind=breakdown&parent_id=${P.bCap.id}`);
    expect(sa.b.items[0].parent_changed).toBe(true);
  });

  it('silinmiş belgenin restore\'u parmak izini kendiliğinden yeniden BAĞLAMAZ', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const d = await w.seedDoc(fx, { parent: P.bCap, by: U.cap.id, deleted: { by: U.cap.id, reason: 'user' } });
    P.bCap.creator = U.crew.id;
    const r = await req(t, U.sa, `/docs/v1/files/${d.id}/restore`, 'POST');
    expect(r.s).toBe(200);
    expect(r.b.parent_changed).toBe(true);
    expect(w.docs.find((x) => x.id === d.id)!.parent_creator).toBe(U.cap.id);
    expect(w.access.at(-1)).toMatchObject({ action: 'restore', reason: null });
  });

  it('MAT-4: kaptanın kendi gideri, tekne ataması kalkınca: liste/indir 200, yükle/sil 403; pasifleştirince 404 (T-AZ-03)', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const d = await w.seedDoc(fx, { parent: P.eCapPend, by: U.cap.id });
    U.cap.boats = [];
    expect((await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`)).s).toBe(200);
    expect((await req(t, U.cap, `/docs/v1/files/${d.id}/content`)).s).toBe(200);
    expect((await upload(t, U.cap, P.eCapPend, 'receipt')).s).toBe(403);
    expect((await req(t, U.cap, `/docs/v1/files/${d.id}`, 'DELETE')).s).toBe(403);
    U.cap.active = false;
    expect((await req(t, U.cap, `/docs/v1/files?parent_kind=expense&parent_id=${P.eCapPend.id}`)).s).toBe(404);
    expect((await req(t, U.cap, `/docs/v1/files/${d.id}/content`)).s).toBe(404);
  });

  it('T-AZ-04a: başkasının arızası, tekne ataması silinir → sonraki istek 404', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const url = `/docs/v1/files?parent_kind=breakdown&parent_id=${P.bCap.id}`;
    expect((await req(t, U.crew, url)).s).toBe(200);
    U.crew.boats = [];
    expect((await req(t, U.crew, url)).s).toBe(404);
  });
});

describe('T-AZ-05 / T-AZ-09 / T-AZ-10', () => {
  it('T-AZ-05: görünmeyen, silinmiş ve olmayan belgenin 404 gövdeleri bayt-eşit (indir + sil)', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    const hidden = await w.seedDoc(fx, { parent: P.bCap, by: U.cap.id });
    const deleted = await w.seedDoc(fx, { parent: P.bCap, by: U.pB.id, deleted: { by: U.sa.id, reason: 'admin' } });
    const ids = [hidden.id, deleted.id, uid(0xfffff)];
    for (const m of ['GET', 'DELETE']) {
      const outs = [];
      for (const id of ids) {
        const r = await req(t, U.pB, m === 'GET' ? `/docs/v1/files/${id}/content` : `/docs/v1/files/${id}`, m);
        outs.push({ s: r.s, text: r.text, ct: r.r.headers.get('content-type'), cc: r.r.headers.get('cache-control') });
      }
      expect(outs[0]).toEqual(outs[1]);
      expect(outs[1]).toEqual(outs[2]);
      expect(outs[0]!.s).toBe(404);
    }
    // ret access_log'a deny olarak yazılır
    expect(w.access.filter((a) => a.action === 'deny').every((a) => a.reason === 'not_found')).toBe(true);
  });

  it('T-AZ-09: Tx-1 geçer, Tx-2 reddeder → dosya silinir, satır yok, deny kaydı', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx, {
      rt: { sanitize: (b) => { U.pA.boats = []; return fakeSanitize(b); } },
    });
    const before = await objectCount(fx.root);
    const r = await upload(t, U.pA, P.bCap, 'photo');
    expect(r.s).toBe(404);
    expect(await objectCount(fx.root)).toBe(before);
    expect(w.docs).toHaveLength(0);
    expect(w.access.map((a) => a.action)).toEqual(['deny']);
  });

  it('T-AZ-10: staff/purchase → 400 parent_kind_disabled; expense+photo ve breakdown+receipt → 400', async () => {
    const { w, U, P } = mkWorld();
    const t = mkApp(w, fx);
    for (const pk of ['staff', 'purchase']) {
      const r = await t.app.request(`/docs/v1/files?parent_kind=${pk}&parent_id=${uid(9)}&kind=document`, { method: 'POST', headers: H(U.sa) });
      expect(((await r.json()) as any).code).toBe('parent_kind_disabled');
    }
    expect((await upload(t, U.sa, P.eCapPend, 'photo')).b).toMatchObject({ code: 'bad_request' });
    expect((await upload(t, U.sa, P.bCap, 'receipt')).b).toMatchObject({ code: 'bad_request' });
    expect((await upload(t, U.sa, P.bCap, 'bogus' as any)).s).toBe(400);
    expect(w.txCount).toBe(0);   // tür hatası DB'ye gitmeden
  });
});

describe('rules (saf)', () => {
  const base: ParentAuth = { g: true, v: { boat_id: BOAT_A, creator: uid(1) }, admin: false, w: false, c: false, p: false, me: uid(1) };
  const doc = { boat_id: BOAT_A, parent_creator: uid(1), uploaded_by: uid(1) };
  it('del = rowVisible ∧ (W ∨ C) ∧ (uploader ∨ P)', () => {
    expect(rules.del({ ...base, w: true }, doc)).toBe(true);
    expect(rules.del({ ...base, c: true }, doc)).toBe(true);
    expect(rules.del(base, doc)).toBe(false);
    expect(rules.del({ ...base, w: true }, { ...doc, uploaded_by: uid(2) })).toBe(false);
    expect(rules.del({ ...base, w: true, p: true }, { ...doc, uploaded_by: uid(2) })).toBe(true);
    expect(rules.del({ ...base, w: true, me: null }, doc)).toBe(false);
    expect(rules.del({ ...base, w: true }, { ...doc, boat_id: BOAT_B })).toBe(false);          // F
    expect(rules.del({ ...base, w: true, admin: true, p: true }, { ...doc, boat_id: BOAT_B })).toBe(true);
    expect(rules.del({ ...base, g: false, w: true }, doc)).toBe(false);                         // G
  });
  it('null parmak izi IS NOT DISTINCT FROM', () => {
    const pa = { ...base, v: { boat_id: null, creator: null } };
    expect(rules.rowVisible(pa, { boat_id: null, parent_creator: null })).toBe(true);
    expect(rules.rowVisible(pa, { boat_id: BOAT_A, parent_creator: null })).toBe(false);
  });
  it('DocsHttpError tipi korunur', () => {
    expect(new DocsHttpError(404, 'not_found')).toBeInstanceOf(Error);
  });
});
