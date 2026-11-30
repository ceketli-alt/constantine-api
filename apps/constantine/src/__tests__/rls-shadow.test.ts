/**
 * Shadow modu asla isteği bozmaz ve savepoint'i her zaman geri alır. Sahte transaction ile
 * (postgres.js savepoint semantiği: callback fırlatırsa ROLLBACK TO, fırlatmazsa hiçbir şey).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  runInRlsSavepoint, shadowRead, shadowWriteProbe, reportShadowWrite, reportShadow, getRlsConfig,
  ShadowTxBroken, type ShadowMeta,
} from '../rls.js';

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
