/**
 * Shadow modu asla isteği bozmaz ve savepoint'i her zaman geri alır. Sahte transaction ile
 * (postgres.js savepoint semantiği: callback fırlatırsa ROLLBACK TO, fırlatmazsa hiçbir şey).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  runInRlsSavepoint, shadowRead, shadowWriteProbe, reportShadowWrite, reportShadow, getRlsConfig,
  ShadowTxBroken, type ShadowMeta,
  reportGate, resetGateState, getGateStats, getShadowStats, registerIdentityStatsSource, probeHiddenRow,
  sanitizeError, GATE_DEDUPE_MAX, type GateReport,
} from '../rls.js';
import { parseQuery } from '../pgrst-parser.js';

const cfg = getRlsConfig({ RLS_MODE: 'shadow' });
const meta: ShadowMeta = { user: 'u-1', role: 'captain', method: 'GET', table: 'bookings', query: 'select=*' };

type Behaviour = {
  rows?: unknown[]; count?: number; failOn?: RegExp; savepointThrows?: boolean;
  /** fn bittikten sonra ROLLBACK TO başarısız (sentinel yerine başka hata döner). */
  rollbackFails?: boolean;
  /** dış tx'te `SELECT current_user`: 'aborted' → fırlatır, aksi halde döndürülen rol. */
  outer?: 'aborted' | string;
};

/** postgres.js'e benzer sahte tx: savepoint(fn) callback fırlatınca 'rollback to' kaydeder. */
function fakeTx(b: Behaviour = {}) {
  const log: string[] = [];
  const mkSql = () => {
    const tag: any = (strings: TemplateStringsArray, ..._v: unknown[]) => {
      const text = strings.join('?');
      log.push(text);
      if (b.failOn?.test(text)) return Promise.reject(Object.assign(new Error('permission denied for table x'), { code: '42501' }));
      return Promise.resolve([{}]);
    };
    tag.unsafe = (text: string) => {
      log.push(text);
      if (b.failOn?.test(text)) return Promise.reject(Object.assign(new Error('new row violates row-level security policy for table "bookings"'), { code: '42501' }));
      if (/count\(\*\)/i.test(text)) return Promise.resolve([{ count: b.count ?? 0 }]);
      return Promise.resolve(b.rows ?? []);
    };
    return tag;
  };
  // postgres.js tx'i gibi çağrılabilir: dış transaction'da `SELECT current_user` doğrulaması için.
  const tx: any = (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    log.push('outer: ' + text);
    if (b.outer === 'aborted') return Promise.reject(Object.assign(new Error('current transaction is aborted'), { code: '25P02' }));
    return Promise.resolve([{ u: b.outer ?? 'constantine_user' }]);
  };
  tx.log = log;
  tx.savepoint = async (fn: (sp: any) => Promise<unknown>) => {
    if (b.savepointThrows) throw new Error('connection lost');
    log.push('savepoint');
    try {
      const r = await fn(mkSql());
      log.push('(no rollback)');
      return r;
    } catch (e) {
      if (b.rollbackFails) { log.push('rollback to FAILED'); throw Object.assign(new Error('rollback failed'), { code: '08006' }); }
      log.push('rollback to savepoint');
      throw e;
    }
  };
  return tx as { log: string[]; savepoint: (fn: (sp: any) => Promise<unknown>) => Promise<unknown> };
}

afterEach(() => vi.restoreAllMocks());

describe('runInRlsSavepoint', () => {
  it('başarıda bile savepoint geri alınır ve rol crm_rest\'e yalnız içeride geçer', async () => {
    const tx = fakeTx({ rows: [{ id: 'a' }] });
    const out = await runInRlsSavepoint(tx, 1500, async (sp) => sp.unsafe('SELECT * FROM "bookings"'));
    expect(out.ok).toBe(true);
    expect(tx.log).toContain('rollback to savepoint');
    expect(tx.log).not.toContain('(no rollback)');
    const i = tx.log.indexOf('SET LOCAL ROLE crm_rest');
    expect(i).toBeGreaterThan(tx.log.indexOf('savepoint'));
    expect(tx.log.some((l) => l.includes('statement_timeout'))).toBe(true);
    // cy.rls rol değiştikten SONRA set edilir
    expect(tx.log.findIndex((l) => l.includes("'cy.rls', 'enforce'"))).toBeGreaterThan(i);
    expect(tx.log.some((l) => l.startsWith('outer: '))).toBe(false);   // normal yolda dış tx'e dokunulmaz
  });

  it('fn başarılı ama ROLLBACK TO başarısız → ok:false; dış tx sağlamsa fırlatmaz', async () => {
    const tx = fakeTx({ rows: [{ id: 'a' }], rollbackFails: true });
    const out = await runInRlsSavepoint(tx, 1000, async (sp) => sp.unsafe('SELECT 1'));
    expect(out.ok).toBe(false);
    expect((out as { error: { code: string } }).error.code).toBe('08006');
    expect(tx.log).toContain('outer: SELECT current_user AS u');
  });

  it('ROLLBACK TO başarısız ve dış tx kırık / hâlâ crm_rest → ShadowTxBroken (isteği bozar)', async () => {
    await expect(runInRlsSavepoint(fakeTx({ rollbackFails: true, outer: 'aborted' }), 1000, async () => 1)).rejects.toBeInstanceOf(ShadowTxBroken);
    await expect(runInRlsSavepoint(fakeTx({ rollbackFails: true, outer: 'crm_rest' }), 1000, async () => 1)).rejects.toBeInstanceOf(ShadowTxBroken);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(shadowRead(fakeTx({ rollbackFails: true, outer: 'aborted' }), cfg, meta, { sqlText: 'x', params: [], realRows: [] })).rejects.toBeInstanceOf(ShadowTxBroken);
    await expect(shadowWriteProbe(fakeTx({ rollbackFails: true, outer: 'crm_rest' }), cfg, { sqlText: 'x', params: [] })).rejects.toBeInstanceOf(ShadowTxBroken);
  });

  it('sorgu hatası yakalanır, fırlatılmaz, yine geri alınır', async () => {
    const tx = fakeTx({ failOn: /FROM "expenses"/ });
    const out = await runInRlsSavepoint(tx, 1000, async (sp) => sp.unsafe('SELECT * FROM "expenses"'));
    expect(out.ok).toBe(false);
    expect((out as { error: { code: string } }).error.code).toBe('42501');
    expect(tx.log).toContain('rollback to savepoint');
  });

  it('SET ROLE başarısız (crm_rest yok, ör. vayo DB) → ok:false, fırlatma yok', async () => {
    const tx = fakeTx({ failOn: /SET LOCAL ROLE/ });
    const out = await runInRlsSavepoint(tx, 1000, async () => 1);
    expect(out.ok).toBe(false);
  });

  it('savepoint açılamazsa ve dış tx sağlamsa fırlatmaz', async () => {
    const out = await runInRlsSavepoint(fakeTx({ savepointThrows: true }), 1000, async () => 1);
    expect(out.ok).toBe(false);
  });
});

describe('shadowRead / shadowWriteProbe asla fırlatmaz', () => {
  it('fark yoksa log basmaz', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tx = fakeTx({ rows: [{ id: 'a', guest_name: 'Gizli Misafir' }] });
    await shadowRead(tx, cfg, meta, { sqlText: 'SELECT * FROM "bookings"', params: [], realRows: [{ id: 'a', guest_name: 'Gizli Misafir' }] });
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('[rls-shadow] '));
  });

  it('fark varsa tek JSON satırı; satır içeriği yok', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    const tx = fakeTx({ rows: [{ id: 'a', guest_name: 'Gizli Misafir' }], count: 1 });
    await shadowRead(tx, cfg, meta, {
      sqlText: 'SELECT * FROM "bookings"', params: [], countText: 'SELECT count(*)::bigint AS count FROM "bookings"', countParams: [],
      realRows: [{ id: 'a', guest_name: 'Gizli Misafir' }, { id: 'b', guest_name: 'Başka Misafir' }], realTotal: 2,
    });
    const shadowLines = lines.filter((l) => l.startsWith('[rls-shadow] '));
    expect(shadowLines).toHaveLength(1);
    const j = JSON.parse(shadowLines[0]!.slice('[rls-shadow] '.length));
    expect(j).toMatchObject({ user: 'u-1', role: 'captain', method: 'GET', table: 'bookings', real_rows: 2, rls_rows: 1, missing_ids: 1, extra_ids: 0, real_total: 2, rls_total: 1, error: null });
    expect(shadowLines[0]).not.toMatch(/Misafir|"a"|"b"/);
  });

  it('crm_rest hatası loglanır (kod + temiz mesaj), istek etkilenmez', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    const tx = fakeTx({ failOn: /FROM "expenses"/ });
    await expect(shadowRead(tx, cfg, { ...meta, table: 'expenses' }, { sqlText: 'SELECT * FROM "expenses"', params: [], realRows: [{ id: 'x' }] })).resolves.toBeUndefined();
    const j = JSON.parse(lines.find((l) => l.startsWith('[rls-shadow] '))!.slice('[rls-shadow] '.length));
    expect(j.rls_rows).toBeNull();
    expect(j.error).toEqual({ code: '42501', kind: 'rls_policy' });
    expect(lines.join('\n')).not.toContain('row-level security');   // mesaj metni loga girmez
  });

  it('id\'siz satırlar (view): aynı sayı, farklı içerik → missing_rows/extra_rows', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    const tx = fakeTx({ rows: [{ stage: 'won', n: 1 }] });
    await shadowRead(tx, cfg, { ...meta, table: 'v_pipeline_summary' }, { sqlText: 'SELECT * FROM "v_pipeline_summary"', params: [], realRows: [{ stage: 'won', n: 5 }] });
    const j = JSON.parse(lines.find((l) => l.startsWith('[rls-shadow] '))!.slice(13));
    expect(j).toMatchObject({ real_rows: 1, rls_rows: 1, missing_rows: 1, extra_rows: 1 });
    expect(j.missing_ids).toBeUndefined();
    expect(lines.join('\n')).not.toMatch(/won/);
  });

  it('savepoint açılamadı ama dış tx sağlam → yine resolve; dış tx doğrulanamıyorsa ShadowTxBroken', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(shadowRead(fakeTx({ savepointThrows: true }), cfg, meta, { sqlText: 'x', params: [], realRows: [] })).resolves.toBeUndefined();
    await expect(shadowWriteProbe(fakeTx({ savepointThrows: true }), cfg, { sqlText: 'x', params: [] })).resolves.toMatchObject({ ok: false });
    // çağrılamayan tx (postgres.js değil): rol doğrulanamaz → güvenli taraf
    const broken = { savepoint: () => { throw new TypeError('boom'); } };
    await expect(shadowRead(broken as never, cfg, meta, { sqlText: 'x', params: [], realRows: [] })).rejects.toBeInstanceOf(ShadowTxBroken);
  });

  it('yazma yoklaması: yalnız id tutulur; red ve gizlenen satır loglanır', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    const wmeta = { ...meta, method: 'PATCH' };
    const ok = await shadowWriteProbe(fakeTx({ rows: [{ id: 'a', total_price: 999 }] }), cfg, { sqlText: 'UPDATE "bookings" SET x RETURNING *', params: [1] });
    expect(ok).toEqual({ ok: true, value: [{ id: 'a' }] });
    reportShadowWrite(wmeta, ok, [{ id: 'a', total_price: 999 }]);
    expect(lines.filter((l) => l.startsWith('[rls-shadow] '))).toHaveLength(0);

    reportShadowWrite(wmeta, ok, [{ id: 'a' }, { id: 'b' }]);  // asıl yazma 2 satır, RLS 1
    const denied = await shadowWriteProbe(fakeTx({ failOn: /UPDATE/ }), cfg, { sqlText: 'UPDATE "bookings" SET x RETURNING *', params: [] });
    reportShadowWrite(wmeta, denied, [{ id: 'a' }]);
    const out = lines.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ method: 'PATCH', real_rows: 2, rls_rows: 1, missing_ids: 1 });
    expect(out[1]).toMatchObject({ real_rows: 1, rls_rows: null, error: { code: '42501', kind: 'rls_policy' } });
    expect(lines.join('\n')).not.toContain('999');
  });

  it('reportShadow console.log patlasa bile fırlatmaz', () => {
    vi.spyOn(console, 'log').mockImplementation(() => { throw new Error('stdout kapalı'); });
    expect(() => reportShadow({ meta, realRows: 1, rlsRows: 0, diff: { same: false, by: 'id', missing: 1, extra: 0 } })).not.toThrow();
  });
});

describe('POST yoklaması', () => {
  it('INSERT id\'leri farklı (gen_random_uuid) olsa da sayı aynıysa fark sayılmaz', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(s); });
    const post = { ...meta, method: 'POST' };
    reportShadowWrite(post, { ok: true, value: [{ id: 'shadow-uuid' }] }, [{ id: 'real-uuid' }]);
    expect(lines.filter((l) => l.startsWith('[rls-shadow] '))).toHaveLength(0);
    reportShadowWrite(post, { ok: true, value: [] }, [{ id: 'real-uuid' }]);
    expect(lines.filter((l) => l.startsWith('[rls-shadow] '))).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SPEC-P7 §8: reportGate (REST / RPC / FN ortak kapı satırı)
// ─────────────────────────────────────────────────────────────────────────────

describe('reportGate: biçim, PII, dedupe, sayaçlar', () => {
  const U1 = '00000000-0000-4000-8000-0000000000c2';
  const base: GateReport = {
    user: U1, role: 'crew', jwtRole: 'crew', method: 'POST', table: 'bookings', query: 'select=*',
    constraint: 'crm_gate_insert', kind: 'gate', wouldStatus: 403,
  };
  let out: string[];
  beforeEach(() => {
    resetGateState();
    out = [];
    vi.spyOn(console, 'log').mockImplementation((s: unknown) => { out.push(String(s)); });
  });
  const parsed = () => out.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));

  it('§8 şeması: alan sırası, error.kind=gate, would_status; jwt_role yalnız farklıysa', () => {
    expect(reportGate(base, 1_000)).toBe(true);
    const [l] = parsed();
    expect(Object.keys(l)).toEqual(['ts', 'user', 'role', 'method', 'table', 'query', 'real_rows', 'rls_rows', 'error', 'would_status']);
    expect(l).toEqual({
      ts: new Date(1_000).toISOString(), user: U1, role: 'crew', method: 'POST', table: 'bookings', query: 'select=*',
      real_rows: null, rls_rows: null, error: { code: '42501', kind: 'gate', constraint: 'crm_gate_insert' }, would_status: 403,
    });
    reportGate({ ...base, jwtRole: 'partner', table: 'leads' }, 1_000);
    expect(parsed()[1].jwt_role).toBe('partner');
  });

  it('transition ve via_agency_unverified yalnız true iken; nested_filter / forbidden_row kind\'ı', () => {
    reportGate({ ...base, constraint: 'crm_gate_transition_delete', transition: true, wouldStatus: 200 }, 1);
    reportGate({ ...base, method: 'FN', table: 'fn:google-calendar-push', constraint: 'crm_gate_fn_push_boat', viaAgencyUnverified: true }, 1);
    reportGate({ ...base, method: 'PATCH', constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400, code: '0A000' }, 1);
    const [t, f, n] = parsed();
    expect(t).toMatchObject({ transition: true, would_status: 200 });
    expect(t.via_agency_unverified).toBeUndefined();
    expect(f).toMatchObject({ via_agency_unverified: true, table: 'fn:google-calendar-push' });
    expect(f.transition).toBeUndefined();
    expect(n.error).toEqual({ code: '0A000', kind: 'nested_filter', constraint: 'crm_gate_nested_filter' });
  });

  it('PII yok: e-posta biçimli user/rol/tablo/kısıt ? olur', () => {
    reportGate({ ...base, user: 'a@b.c', role: 'Ahmet Yılmaz', jwtRole: 'x@y', table: 'a"b', constraint: 'crm_gate_x; drop' }, 1);
    reportGate({ ...base, table: 'rpc:bad name', method: 'RPC' }, 1);
    reportGate({ ...base, table: 'fn:a b"c', method: 'FN' }, 1);
    const [a, r, f] = parsed();
    expect(a).toMatchObject({ user: '?', role: '?', jwt_role: '?', table: '?', error: { constraint: 'crm_gate_unknown' } });
    expect(r.table).toBe('rpc:?');
    expect(f.table).toBe('fn:?');
    expect(out.join('\n')).not.toMatch(/@|Ahmet|drop/);
  });

  it('dedupe: aynı (user|method|table|constraint) 60 sn\'de bir; sonraki pencerede repeat=n', () => {
    const t0 = 5_000_000;
    expect(reportGate(base, t0)).toBe(true);
    expect(reportGate(base, t0 + 10)).toBe(false);
    expect(reportGate(base, t0 + 59_999)).toBe(false);
    expect(reportGate({ ...base, method: 'PATCH', constraint: 'crm_gate_update' }, t0 + 20)).toBe(true);  // farklı anahtar
    expect(reportGate(base, t0 + 60_000)).toBe(true);
    const l = parsed();
    expect(l).toHaveLength(3);
    expect(l[0].repeat).toBeUndefined();
    expect(l[2].repeat).toBe(2);
  });

  it('crm_gate_unknown_table: anahtar tablo yerine ? (istemci sınırsız anahtar üretemez); table alanı yazılır', () => {
    for (let i = 0; i < 50; i++) reportGate({ ...base, method: 'GET', table: `a${i}`, constraint: 'crm_gate_unknown_table' }, 10);
    const l = parsed();
    expect(l).toHaveLength(1);
    expect(l[0].table).toBe('a0');
    expect(getGateStats().dedupe_keys).toBe(1);
    // 63 karakterden uzun ad tablo alanına girmez
    resetGateState(); out.length = 0;
    reportGate({ ...base, method: 'GET', table: 'x'.repeat(64), constraint: 'crm_gate_unknown_table' }, 10);
    expect(parsed()[0].table).toBe('?');
  });

  it('dedupe haritası en çok 5000 anahtar (en eski düşer)', () => {
    for (let i = 0; i < GATE_DEDUPE_MAX + 1; i++) reportGate({ ...base, user: `u${i}` }, 10);
    expect(getGateStats().dedupe_keys).toBe(GATE_DEDUPE_MAX);
    out.length = 0;
    expect(reportGate({ ...base, user: 'u0' }, 20)).toBe(true);
    expect(reportGate({ ...base, user: `u${GATE_DEDUPE_MAX}` }, 20)).toBe(false);
  });

  it('sayaçlar dedupe\'tan önce artar; [rls-shadow-stats] satırı yeni sayaçları taşır', () => {
    vi.useFakeTimers();
    try {
      // Sabit tarih değil: stats.lastEmit modül yüklenirken gerçek saatle başlıyor; sabit '…T12:00Z'
      // gerçek saat onu geçince satır üretmiyordu (duvar saatine bağlı test).
      const t0 = Date.now();   // modül yüklemesinden 15 dk içinde → bu aşamada stats satırı yok
      vi.setSystemTime(t0);
      registerIdentityStatsSource(() => ({ role_mismatches: 3, identity_errors: 4 }));
      reportGate(base, 1);
      reportGate(base, 2);
      reportGate({ ...base, constraint: 'crm_gate_transition_delete', transition: true, wouldStatus: 200 }, 3);
      reportGate({ ...base, constraint: 'crm_gate_forbidden_row', kind: 'forbidden_row' }, 4);
      reportGate({ ...base, constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400 }, 5);
      reportGate({ ...base, constraint: 'crm_gate_fn_eval_error', wouldStatus: 503, code: '57014' }, 6);
      expect(getShadowStats()).toMatchObject({ gate_denies: 2, gate_transitions: 1, forbidden_rows: 1, nested_filters: 1 });
      vi.setSystemTime(t0 + 2 * 60 * 60_000);   // 15 dk'dan fazla sonra
      reportGate(base, 7);
      const st = out.filter((l) => l.startsWith('[rls-shadow-stats] ')).map((l) => JSON.parse(l.slice(19)));
      expect(st).toHaveLength(1);
      expect(st[0]).toMatchObject({ gate_denies: 3, gate_transitions: 1, forbidden_rows: 1, nested_filters: 1, role_mismatches: 3, identity_errors: 4 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('F2: kapı tablosunda / RPC haritasında olmayan ad dedupe anahtarında ? olur (kısıt ne olursa olsun)', () => {
    for (let i = 0; i < 1000; i++) {
      reportGate({ ...base, method: 'PATCH', table: `a${i}`, constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400 }, 1);
    }
    for (let i = 0; i < 100; i++) {
      reportGate({ ...base, method: 'RPC', table: `rpc:x${i}`, constraint: 'crm_gate_rpc_inactive' }, 1);
    }
    const l = parsed();
    expect(l).toHaveLength(2);
    expect(l[0].table).toBe('a0');                 // satırın table alanı yine yazılır
    // kapı tablosundaki adlar ve haritadaki RPC'ler ayrı anahtar tutar
    reportGate({ ...base, method: 'PATCH', table: 'bookings', constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400 }, 1);
    reportGate({ ...base, method: 'PATCH', table: 'leads', constraint: 'crm_gate_nested_filter', kind: 'nested_filter', wouldStatus: 400 }, 1);
    reportGate({ ...base, method: 'RPC', table: 'rpc:heartbeat', constraint: 'crm_gate_rpc_inactive' }, 1);
    reportGate({ ...base, method: 'RPC', table: 'rpc:log_login', constraint: 'crm_gate_rpc_inactive' }, 1);
    expect(parsed()).toHaveLength(6);
  });

  it('sanitizeError: crm_gate_* → kind gate', () => {
    expect(sanitizeError({ code: '42501', constraint_name: 'crm_gate_insert', message: 'x' })).toEqual({ code: '42501', kind: 'gate', constraint: 'crm_gate_insert' });
  });
});

describe('reportShadowWrite: would_status (§5.3 önizleme)', () => {
  let out: string[];
  beforeEach(() => { resetGateState(); out = []; vi.spyOn(console, 'log').mockImplementation((s: unknown) => { out.push(String(s)); }); });
  const parsed = () => out.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));
  const pm: ShadowMeta = { user: 'u', role: 'captain', method: 'PATCH', table: 'bookings', query: 'id=eq.?' };

  it('PATCH/DELETE + pkOnly + crm_rest 0 / gerçek >0 → kind forbidden_row, would_status 403', () => {
    reportShadowWrite(pm, { ok: true, value: [] }, [{ id: 'a', guest_name: 'Gizli' }], { pkOnly: true });
    reportShadowWrite({ ...pm, method: 'DELETE' }, { ok: true, value: [] }, [{ id: 'a' }], { pkOnly: true });
    const l = parsed();
    expect(l).toHaveLength(2);
    expect(l[0]).toMatchObject({ real_rows: 1, rls_rows: 0, would_status: 403, error: { code: '42501', kind: 'forbidden_row', constraint: 'crm_gate_forbidden_row' } });
    expect(out.join('\n')).not.toContain('Gizli');
    expect(getGateStats().forbidden_rows).toBe(2);
  });

  it('pkOnly değilse, POST\'ta ya da gerçek 0 satırda would_status yok', () => {
    reportShadowWrite(pm, { ok: true, value: [] }, [{ id: 'a' }], { pkOnly: false });
    reportShadowWrite(pm, { ok: true, value: [] }, [{ id: 'a' }]);
    reportShadowWrite({ ...pm, method: 'POST' }, { ok: true, value: [] }, [{ id: 'a' }], { pkOnly: true });
    reportShadowWrite(pm, { ok: true, value: [] }, [], { pkOnly: true });     // fark yok → log yok
    const l = parsed();
    expect(l).toHaveLength(3);
    for (const x of l) expect(x.would_status).toBeUndefined();
  });

  it('yoklamada 42501 → would_status 403; başka hata → yok', () => {
    reportShadowWrite(pm, { ok: false, error: Object.assign(new Error('new row violates row-level security policy'), { code: '42501' }) }, [{ id: 'a' }]);
    reportShadowWrite(pm, { ok: false, error: Object.assign(new Error('x'), { code: '57014' }) }, [{ id: 'a' }]);
    const [a, b] = parsed();
    expect(a).toMatchObject({ would_status: 403, error: { code: '42501', kind: 'rls_policy' } });
    expect(b.would_status).toBeUndefined();
  });
});

describe('probeHiddenRow (§5.3): aynı transaction, savepoint, RESET ROLE, her zaman geri alma', () => {
  type PB = { spUser?: string; exists?: boolean; failExists?: boolean; rollbackFails?: boolean; outer?: string | 'aborted' };
  function probeTx(b: PB = {}) {
    const log: string[] = [];
    const sp: any = (strings: TemplateStringsArray, ...v: unknown[]) => {
      const t = strings.join('?');
      log.push('sp: ' + t + (v.length ? ` [${v.join(',')}]` : ''));
      if (/current_user/.test(t)) return Promise.resolve([{ u: b.spUser ?? 'crm_rest' }]);
      return Promise.resolve([{}]);
    };
    sp.unsafe = (t: string, p: unknown[] = []) => {
      log.push('sp: ' + t + (p.length ? ` [${p.join(',')}]` : ''));
      if (/^SELECT EXISTS/.test(t)) {
        if (b.failExists) return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
        return Promise.resolve([{ e: b.exists === true }]);
      }
      return Promise.resolve([]);
    };
    const tx: any = (strings: TemplateStringsArray) => {
      log.push('outer: ' + strings.join('?'));
      if (b.outer === 'aborted') return Promise.reject(Object.assign(new Error('aborted'), { code: '25P02' }));
      return Promise.resolve([{ u: b.outer ?? 'crm_rest' }]);
    };
    tx.savepoint = async (fn: (s: any) => Promise<unknown>) => {
      log.push('savepoint');
      try { const r = await fn(sp); log.push('(no rollback)'); return r; } catch (e) {
        if (b.rollbackFails) { log.push('rollback FAILED'); throw Object.assign(new Error('rb'), { code: '08006' }); }
        log.push('rollback to savepoint');
        throw e;
      }
    };
    tx.log = log;
    return tx;
  }
  const pq = parseQuery(new URL('http://x/rest/v1/bookings?id=eq.abc'));

  it('crm_rest altında: timeout → current_user → RESET ROLE → EXISTS(aynı WHERE) → ROLLBACK TO; true', async () => {
    const tx = probeTx({ exists: true });
    expect(await probeHiddenRow(tx, { shadowTimeoutMs: 300 }, 'bookings', pq)).toBe(true);
    expect(tx.log).toEqual([
      'savepoint',
      "sp: SELECT set_config('statement_timeout', ?, true) [300]",
      'sp: SELECT current_user AS u',
      'sp: RESET ROLE',
      'sp: SELECT EXISTS (SELECT 1 FROM "bookings" WHERE "id" = $1) AS e [abc]',
      'rollback to savepoint',
    ]);
  });

  it('satır yok → false; crm_rest değilse (SA) RESET ROLE/EXISTS yok → false', async () => {
    expect(await probeHiddenRow(probeTx({ exists: false }), { shadowTimeoutMs: 1 }, 'bookings', pq)).toBe(false);
    const tx = probeTx({ spUser: 'constantine_user', exists: true });
    expect(await probeHiddenRow(tx, { shadowTimeoutMs: 1 }, 'bookings', pq)).toBe(false);
    expect(tx.log.join('\n')).not.toMatch(/RESET ROLE|EXISTS/);
    expect(tx.log).toContain('rollback to savepoint');
  });

  it('zaman aşımı/hata → false (fırlatmaz), yine geri alınır', async () => {
    const tx = probeTx({ exists: true, failExists: true });
    expect(await probeHiddenRow(tx, { shadowTimeoutMs: 1 }, 'bookings', pq)).toBe(false);
    expect(tx.log).toContain('rollback to savepoint');
  });

  it('geri alma başarısız: dış tx crm_rest ise yutulur (false); değilse/kırıksa ShadowTxBroken', async () => {
    expect(await probeHiddenRow(probeTx({ exists: true, rollbackFails: true }), { shadowTimeoutMs: 1 }, 'bookings', pq)).toBe(false);
    await expect(probeHiddenRow(probeTx({ rollbackFails: true, outer: 'constantine_user' }), { shadowTimeoutMs: 1 }, 'bookings', pq)).rejects.toBeInstanceOf(ShadowTxBroken);
    await expect(probeHiddenRow(probeTx({ rollbackFails: true, outer: 'aborted' }), { shadowTimeoutMs: 1 }, 'bookings', pq)).rejects.toBeInstanceOf(ShadowTxBroken);
  });
});
