/**
 * 0020 §6.3 — RPC iç kontrolleri kapısı (RLS_RPC_CHECKS=off|shadow|enforce) ve RPC hata eşlemesi.
 * DB yok: sahte transaction (postgres.js savepoint semantiği). Gerçek PG: rls-pg-integration.test.ts.
 *
 * En önemli değişmez: RLS_RPC_CHECKS tanımsızken (api-vayo, bugünkü Constantine) RPC yolunda
 * TEK bir ek sorgu bile yok.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  parseRpcCheckMode, getRpcCheckMode, applyRpcChecks, shadowRpcCheck, resetRpcCheckState,
  getRlsConfig, sanitizeError, ShadowTxBroken, type ShadowMeta,
} from '../rls.js';
import { mapRpcError } from '../rpc-allowlist.js';

const as = (role: string) => ({ userId: '00000000-0000-0000-0000-0000000000c1', role, email: 'x@y.z', raw: 'jwt' });
const cfg = getRlsConfig({ RLS_MODE: 'off' });   // RPC kontrolü RLS_MODE'dan bağımsız

type B = {
  /** app_rpc_check'in döndüreceği değer (null = izinli). */
  reason?: string | null;
  /** app_rpc_check sorgusu bu hatayla düşer. */
  failWith?: { code: string; message?: string };
  rollbackFails?: boolean;
  outer?: 'aborted' | string;
};

function fakeTx(b: B = {}) {
  const log: string[] = [];
  const params: unknown[][] = [];
  const checkParams: unknown[][] = [];
  const mkSp = () => {
    const tag: any = (strings: TemplateStringsArray, ...v: unknown[]) => { log.push('sp: ' + strings.join('?')); params.push(v); return Promise.resolve([{}]); };
    tag.unsafe = (text: string, p: unknown[] = []) => {
      log.push('sp: ' + text);
      params.push(p);
      if (/app_rpc_check/.test(text)) {
        checkParams.push(p);
        if (b.failWith) return Promise.reject(Object.assign(new Error(b.failWith.message ?? 'x'), { code: b.failWith.code }));
        return Promise.resolve([{ r: b.reason ?? null }]);
      }
      return Promise.resolve([]);
    };
    return tag;
  };
  const tx: any = (strings: TemplateStringsArray, ...v: unknown[]) => {
    const text = strings.join('?');
    log.push(text);
    params.push(v);
    if (/current_user/.test(text)) {
      if (b.outer === 'aborted') return Promise.reject(Object.assign(new Error('aborted'), { code: '25P02' }));
      return Promise.resolve([{ u: b.outer ?? 'constantine_user' }]);
    }
    return Promise.resolve([{}]);
  };
  tx.unsafe = (text: string) => { log.push(text); return Promise.resolve([]); };
  tx.savepoint = async (fn: (sp: any) => Promise<unknown>) => {
    log.push('savepoint');
    try {
      const r = await fn(mkSp());
      log.push('(no rollback)');
      return r;
    } catch (e) {
      if (b.rollbackFails) { log.push('rollback FAILED'); throw Object.assign(new Error('rb'), { code: '08006' }); }
      log.push('rollback to savepoint');
      throw e;
    }
  };
  tx.log = log;
  tx.params = params;
  tx.checkParams = checkParams;
  return tx as any;
}

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  resetRpcCheckState();
  vi.spyOn(console, 'log').mockImplementation((s: string) => { lines.push(String(s)); });
});
afterEach(() => { vi.restoreAllMocks(); resetRpcCheckState(); });

const shadowLines = () => lines.filter((l) => l.startsWith('[rls-shadow] ')).map((l) => JSON.parse(l.slice(13)));
const RC_PARAMS = { p_booking_id: 'c1000000-0000-0000-0000-000000000001', p_mode: 'full', p_amount: 150, p_method: 'Nakit Misafir Ahmet' };

describe('RLS_RPC_CHECKS ayrıştırma', () => {
  it('tanımsız / boş → off (api-vayo ve bugünkü Constantine)', () => {
    expect(parseRpcCheckMode(undefined)).toBe('off');
    expect(parseRpcCheckMode('')).toBe('off');
    expect(getRpcCheckMode({})).toBe('off');
    expect(getRpcCheckMode({ RLS_MODE: 'enforce' })).toBe('off');   // RLS_MODE'dan bağımsız
  });

  it('geçerli değerler; bilinmeyen değer off + bir kez uyarı', () => {
    expect(parseRpcCheckMode(' Shadow ')).toBe('shadow');
    expect(parseRpcCheckMode('ENFORCE')).toBe('enforce');
    expect(parseRpcCheckMode('off')).toBe('off');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseRpcCheckMode('on')).toBe('off');
    expect(parseRpcCheckMode('on')).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('applyRpcChecks: off = ek sorgu yok (Vayo snapshot)', () => {
  it('off: hiçbir rolde tx\'e tek sorgu gitmez', async () => {
    for (const r of ['super_admin', 'partner', 'accountant', 'captain', 'crew', 'member', 'service_role']) {
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, 'off', cfg, as(r), 'record_collection', RC_PARAMS)).toBe('off');
      expect(tx.log).toEqual([]);
    }
  });

  it('service_role ve anonim her modda atlanır', async () => {
    for (const m of ['shadow', 'enforce'] as const) {
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, m, cfg, as('service_role'), 'heartbeat', {})).toBe('off');
      expect(await applyRpcChecks(tx, m, cfg, undefined, 'heartbeat', {})).toBe('off');
      expect(tx.log).toEqual([]);
    }
  });
});

describe('applyRpcChecks: enforce', () => {
  it('yalnız transaction-local cy.rpc_checks GUC\'u; savepoint/rol değişimi yok', async () => {
    for (const r of ['crew', 'super_admin']) {          // SA'yı DB doğrular (JWT bayat olabilir)
      const tx = fakeTx();
      expect(await applyRpcChecks(tx, 'enforce', cfg, as(r), 'record_collection', RC_PARAMS)).toBe('enforce');
      expect(tx.log).toEqual(["SELECT set_config('cy.rpc_checks', 'enforce', true)"]);
    }
  });
});

describe('applyRpcChecks: shadow', () => {
  it('red → tek [rls-shadow] satırı (rpc:<ad>, rpc_check, kısıt); değer yok; rol değişmez; geri alınır', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_collection_price' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'record_collection', RC_PARAMS)).toBe('shadow');
    expect(tx.log).toContain('savepoint');
    expect(tx.log).toContain('rollback to savepoint');
    expect(tx.log.join('\n')).not.toMatch(/SET LOCAL ROLE|cy\.rls|cy\.rpc_checks/);
    expect(tx.log.some((l: string) => l.includes('statement_timeout'))).toBe(true);
    // app_rpc_check'e fn adı + argüman nesnesi gider (log'a değil)
    const i = tx.log.indexOf('sp: SELECT public.app_rpc_check($1, $2::jsonb) AS r');
    expect(i).toBeGreaterThan(-1);
    expect(tx.checkParams).toEqual([['record_collection', RC_PARAMS]]);   // nesne: postgres.js jsonb olarak serileştirir
    const out = shadowLines();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      method: 'RPC', table: 'rpc:record_collection', role: 'crew', query: 'args=p_booking_id,p_mode,p_amount,p_method',
      real_rows: 0, rls_rows: null, error: { code: '42501', kind: 'rpc_check', constraint: 'crm_rpc_collection_price' },
    });
    expect(lines.join('\n')).not.toMatch(/150|Ahmet|c1000000/);
  });

  it('izinli (NULL) → log yok', async () => {
    const tx = fakeTx({ reason: null });
    await applyRpcChecks(tx, 'shadow', cfg, as('captain'), 'record_collection', RC_PARAMS);
    expect(tx.log).toContain('rollback to savepoint');
    expect(shadowLines()).toHaveLength(0);
  });

  it('super_admin ve örneklem dışı atlanır (sorgu yok)', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx, 'shadow', cfg, as('super_admin'), 'heartbeat', {})).toBe('off');
    const sampled = getRlsConfig({ RLS_SHADOW_SAMPLE: '0' });
    expect(await applyRpcChecks(tx, 'shadow', sampled, as('crew'), 'heartbeat', {})).toBe('off');
    expect(tx.log).toEqual([]);
  });

  it('0020\'siz DB (42883) → bir kez uyarı, süreç boyunca kapanır; RPC etkilenmez', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tx = fakeTx({ failWith: { code: '42883', message: 'function public.app_rpc_check(unknown, jsonb) does not exist' } });
    await expect(applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'heartbeat', {})).resolves.toBe('shadow');
    expect(warn).toHaveBeenCalledTimes(1);
    const tx2 = fakeTx({ reason: 'crm_rpc_inactive' });
    expect(await applyRpcChecks(tx2, 'shadow', cfg, as('crew'), 'heartbeat', {})).toBe('off');
    expect(tx2.log).toEqual([]);
    expect(shadowLines()).toHaveLength(0);
  });

  it('diğer hatalar (ör. 22P02 bozuk uuid) temiz loglanır, fırlatılmaz', async () => {
    const tx = fakeTx({ failWith: { code: '22P02', message: 'invalid input syntax for type uuid: "Ahmet"' } });
    await expect(applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'record_collection', { p_booking_id: 'Ahmet' })).resolves.toBe('shadow');
    const out = shadowLines();
    expect(out).toHaveLength(1);
    expect(out[0].error).toEqual({ code: '22P02', kind: 'other' });
    expect(lines.join('\n')).not.toMatch(/Ahmet/);
  });

  it('savepoint geri alınamadı + dış tx kırık → ShadowTxBroken (istek düşer)', async () => {
    const meta: ShadowMeta = { user: 'u', role: 'crew', method: 'RPC', table: 'rpc:heartbeat', query: 'args=' };
    await expect(shadowRpcCheck(fakeTx({ rollbackFails: true, outer: 'aborted' }), cfg, meta, 'heartbeat', {})).rejects.toBeInstanceOf(ShadowTxBroken);
    // dış tx sağlamsa yutulur
    await expect(shadowRpcCheck(fakeTx({ rollbackFails: true }), cfg, meta, 'heartbeat', {})).resolves.toBeUndefined();
  });

  it('argüman adı tanımlayıcı değilse log\'a girmez', async () => {
    const tx = fakeTx({ reason: 'crm_rpc_inactive' });
    await applyRpcChecks(tx, 'shadow', cfg, as('crew'), 'heartbeat', { p_seconds_delta: 60, 'x;drop': 1 } as Record<string, unknown>);
    expect(shadowLines()[0].query).toBe('args=p_seconds_delta');
  });
});

describe('RPC hata eşlemesi (server.ts)', () => {
  it('42501 + crm_rpc_* → 403 forbidden, Türkçe mesaj ve kısıt adı aynen', () => {
    const e = Object.assign(new Error('İptal edilmiş rezervasyona tahsilat girilemez.'), { code: '42501', constraint_name: 'crm_rpc_collection_cancelled' });
    expect(mapRpcError(e)).toEqual({ status: 403, body: { message: 'İptal edilmiş rezervasyona tahsilat girilemez.', code: 'forbidden', constraint: 'crm_rpc_collection_cancelled' } });
  });

  it('diğer her şey bugünkü gibi 400 rpc_error (eski RPC\'lerin kendi 42501\'i dahil)', () => {
    expect(mapRpcError(Object.assign(new Error('not authorized for this boat'), { code: '42501' }))).toEqual({ status: 400, body: { message: 'not authorized for this boat', code: 'rpc_error' } });
    expect(mapRpcError(Object.assign(new Error('Bu izin talebi geri çekilmiş'), { code: '22023', constraint_name: 'crm_rpc_time_off_cancelled' })).status).toBe(400);
    expect(mapRpcError(Object.assign(new Error('x'), { code: '42501', constraint_name: 'crm_guard_bookings_q2_columns' })).status).toBe(400);
    expect(mapRpcError(Object.assign(new Error('x'), { code: '42501', constraint_name: 'crm_rpc_X; drop' })).status).toBe(400);
    expect(mapRpcError(undefined)).toEqual({ status: 400, body: { message: 'RPC hatası', code: 'rpc_error' } });
  });

  it('sanitizeError: crm_rpc_* → kind rpc_check (enforce reddi shadow özetinde ayrışır)', () => {
    expect(sanitizeError({ code: '42501', constraint_name: 'crm_rpc_inactive', message: 'Hesabın aktif değil.' })).toEqual({ code: '42501', kind: 'rpc_check', constraint: 'crm_rpc_inactive' });
  });
});
