/**
 * T-H-06 [DOĞRULA] (SPEC-DOCS §5.6, §12.7): gerçek ayrı süreçte bellek tepesi. VARSAYILAN: ATLANIR
 * (~15 sn, ~400 MB RAM ister). Koşmak için: DOCS_TEST_MEM=1 npx vitest run docs-mem
 * Ölçüm betiği: docs-mem-measure.ts. Sahte memoryUsage ile bekçi birim testi docs-http.test.ts'te.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { DOCS_LIMITS } from '../docs/types.js';

const enabled = process.env.DOCS_TEST_MEM === '1';
const MIB = 1024 * 1024;

describe.skipIf(!enabled)('T-H-06 bellek tepesi (DOCS_TEST_MEM=1)', () => {
  it('2×15 MiB yükleme + açma bütçesi PDF + 2×15 MiB indirme eşzamanlı: hepsi başarılı, tepe RSS bekçinin (420 MB) altında', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(__dirname, 'docs-mem-measure.ts')], {
      encoding: 'utf8', env: { ...process.env, DOCS_MEM_GC: '1', DOCS_MEM_ROUNDS: '3' }, timeout: 180_000, cwd: path.resolve(__dirname, '../..'),
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { scenarios: Array<{ name: string; status: number[]; peakMb: number; deltaMb: number }> };
    const conc = out.scenarios.filter((s) => s.name.startsWith('eşzamanlı'));
    expect(conc).toHaveLength(3);
    for (const s of conc) {
      expect(s.status).toEqual([201, 201, 201, 200, 200]);   // bekçi bu tabanda devreye girmemeli
      expect(s.peakMb).toBeLessThan(DOCS_LIMITS.rssGuardBytes / MIB);
    }
    expect(out.scenarios.find((s) => s.name.includes('bomba'))!.status).toEqual([422]);
  }, 200_000);
});
