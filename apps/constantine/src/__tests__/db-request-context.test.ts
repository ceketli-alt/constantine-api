/**
 * applyRequestContext: seçeneksiz çağrı bugünkü 4 set_config'in aynısı; RLS seçenekleri
 * yalnız istenince SET LOCAL ROLE / cy.rls ekler. DB gerekmez (sahte tx).
 */
import { describe, it, expect } from 'vitest';
import { applyRequestContext, type ContextTx } from '../db.js';

function fakeTx(adminAnswer = false) {
  const log: Array<{ text: string; values: unknown[] }> = [];
  const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$');
    log.push({ text, values });
    if (text.includes('app_is_admin')) return Promise.resolve([{ a: adminAnswer }]);
    return Promise.resolve([{}]);
  };
  tag.unsafe = (text: string) => { log.push({ text, values: [] }); return Promise.resolve([]); };
  return { tx: tag as ContextTx, log };
}

const ctx = { userId: 'u1', role: 'captain', email: 'c@x', jwt: 'jwt' };

describe('applyRequestContext', () => {
  it('seçeneksiz: yalnız 4 set_config, rol değişmez (bugünkü davranış)', async () => {
    const { tx, log } = fakeTx();
    await applyRequestContext(tx, ctx);
    expect(log.map((l) => l.values[0])).toEqual(['u1', 'captain', 'c@x', 'jwt']);
    expect(log.every((l) => l.text.includes('set_config('))).toBe(true);
    expect(log.some((l) => /ROLE|cy\.rls/.test(l.text))).toBe(false);
  });

  it('boş bağlamda hiçbir sorgu atılmaz', async () => {
    const { tx, log } = fakeTx();
    await applyRequestContext(tx, {});
    expect(log).toHaveLength(0);
  });

  it('enforce: SET LOCAL ROLE crm_rest (LOCAL şart), cy.rls rol değiştikten SONRA', async () => {
    const { tx, log } = fakeTx();
    await applyRequestContext(tx, ctx, { dbRole: 'crm_rest', rlsGuc: 'enforce' });
    const iRole = log.findIndex((l) => l.text === 'SET LOCAL ROLE crm_rest');
    const iGuc = log.findIndex((l) => l.text.includes("'cy.rls'"));
    expect(iRole).toBeGreaterThan(-1);
    expect(log[iGuc]?.values).toEqual(['enforce']);
    expect(iGuc).toBeGreaterThan(iRole);
  });

  it('rol değişmiyorsa cy.rls set edilmez', async () => {
    const onlyGuc = fakeTx();
    await applyRequestContext(onlyGuc.tx, ctx, { rlsGuc: 'enforce' });
    expect(onlyGuc.log.some((l) => /ROLE|cy\.rls/.test(l.text))).toBe(false);
  });

  it('JWT super_admin + DB doğruluyor → rol değişmez; DB doğrulamıyor → crm_rest', async () => {
    const yes = fakeTx(true);
    await applyRequestContext(yes.tx, { ...ctx, role: 'super_admin' }, { dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
    expect(yes.log.some((l) => l.text.includes('SET LOCAL ROLE'))).toBe(false);
    expect(yes.log.some((l) => l.text.includes('cy.rls'))).toBe(false);   // DB doğrulamalı SA: GUC yok

    const no = fakeTx(false);
    await applyRequestContext(no.tx, { ...ctx, role: 'super_admin' }, { dbRole: 'crm_rest', rlsGuc: 'enforce', skipRoleIfDbAdmin: true });
    expect(no.log.some((l) => l.text === 'SET LOCAL ROLE crm_rest')).toBe(true);
  });

  it('izin listesi dışındaki rol adı SQL\'e yazılmaz', async () => {
    const { tx, log } = fakeTx();
    await expect(applyRequestContext(tx, ctx, { dbRole: 'postgres; drop table x' as never })).rejects.toThrow(/izin verilmeyen/);
    expect(log.some((l) => l.text.includes('ROLE'))).toBe(false);
  });
});
