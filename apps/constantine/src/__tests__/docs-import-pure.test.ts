/**
 * SPEC-DOCS §12.1 T-OFF-02: src/docs/* (maint.ts hariç) import'u yan etkisiz.
 *   console 0 satır, global sql 0 çağrı, fs 0 çağrı (okuma dahil), zamanlayıcı 0.
 * Dizindeki her .ts dosyası (handlers/ dahil) kendiliğinden kapsanır: yeni modül eklenirse
 * bu test onu da import eder.
 */
import { describe, it, expect, vi } from 'vitest';

const R = vi.hoisted(() => ({ calls: [] as string[], sqlCalls: 0 }));

function wrap<T extends object>(name: string, real: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(real)) {
    out[k] = typeof v === 'function' ? (...a: unknown[]) => { R.calls.push(`${name}.${k}`); return (v as (...x: unknown[]) => unknown)(...a); } : v;
  }
  return out as T;
}

vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const w = wrap('fsp', real);
  return { ...w, default: w };
});
vi.mock('node:fs', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const w = wrap('fs', real);
  return { ...w, constants: real.constants, default: { ...w, constants: real.constants } };
});
vi.mock('../db.js', async (orig) => {
  const real = await orig<object>();
  const sql: any = () => { R.sqlCalls++; return Promise.resolve([]); };
  sql.unsafe = () => { R.sqlCalls++; return Promise.resolve([]); };
  sql.begin = async () => { R.sqlCalls++; };
  return { ...real, sql };
});

describe('T-OFF-02 docs modülleri import yan etkisi', () => {
  it('console/sql/fs/zamanlayıcı 0', async () => {
    const { readdirSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
    const path = await import('node:path');
    const dir = path.resolve(__dirname, '../docs');
    const files: string[] = [];
    const walk = (d: string, rel: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name), `${rel}${e.name}/`);
        else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && e.name !== 'maint.ts') files.push(`${rel}${e.name}`);
      }
    };
    walk(dir, '');
    expect(files).toEqual(expect.arrayContaining(['config.ts', 'routes.ts', 'blobstore.ts', 'log.ts', 'crypto.ts', 'keyring.ts', 'http.ts', 'types.ts']));

    // Docs dışı bağımlılıklar (server.ts zincirinde zaten yüklü) önce yüklenir; sayaçlar sonra sıfırlanır.
    await import('../db.js');
    await import('../middleware.js');
    await import('../rls.js');
    R.calls.length = 0;
    R.sqlCalls = 0;

    const spies = [
      vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'info'), vi.spyOn(console, 'debug'),
      vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'setInterval'), vi.spyOn(globalThis, 'setImmediate'),
    ];
    try {
      for (const f of files) await import(/* @vite-ignore */ `../docs/${f.replace(/\.ts$/, '.js')}`);
      for (const s of spies) expect(s, String(s.getMockName())).not.toHaveBeenCalled();
      expect(R.calls).toEqual([]);
      expect(R.sqlCalls).toBe(0);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    // Pozitif kontrol: sahte fs docs modüllerinin import'larına gerçekten bağlı (çağrı sayılıyor).
    const { freeMb } = await import('../docs/blobstore.js');
    await freeMb(path.resolve(__dirname));
    expect(R.calls).toEqual(['fsp.statfs']);
  });
});
