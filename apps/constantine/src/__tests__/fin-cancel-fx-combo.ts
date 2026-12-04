/**
 * F4 × F5 bayrak birleşimi: FIN_LEDGER + FIN_CONFLICT + FIN_PARTNERSHIP açıkken FIN_CANCEL × FIN_FX dört durumu (gerçek
 * server.ts kablolaması, sahte DB). Test dosyası DEĞİL: fin-cancel-fx-server-{off-off,on-off,off-on,on-on}.test.ts kendi
 * ortamını (process.env) kurup server.ts'i yükler ve buradaki takımı çağırır.
 *   rota listesi = taban (F1 + F3 + F6) ∪ (cancel ⇒ iptal uçları) ∪ (fx ⇒ döviz uçları); açılış satırları; FN_RULES;
 *   fin/status gövdesi ve SQL metni: FIN_CANCEL kapalıyken F3+F6 metni BİREBİR (bugünkü), açıkken buildStatusSql;
 *   FIN_FX kapalıyken ek sorgu yok, açıkken ayrı fx_installed sorgusu (önce); kurulum bayrakları kapalıyken false;
 *   hareket türü süzgeci (refund ↔ cancel, tip ↔ fx).
 */
import { describe, it, expect } from 'vitest';
import { SignJWT } from 'jose';
import type { createFinServerMock } from './fin-server-mock.js';

type Mock = ReturnType<typeof createFinServerMock>;
const P = '/functions/v1/fin';

export const COMBO_BASE_ROUTES = [
  'GET /functions/v1/fin/conflict/settings', 'GET /functions/v1/fin/conflicts', 'GET /functions/v1/fin/ledger',
  'GET /functions/v1/fin/movements', 'GET /functions/v1/fin/partnership', 'GET /functions/v1/fin/partnership/combined',
  'GET /functions/v1/fin/reconcile', 'GET /functions/v1/fin/status',
  'POST /functions/v1/fin/adopt', 'POST /functions/v1/fin/agency', 'POST /functions/v1/fin/close', 'POST /functions/v1/fin/collect',
  'POST /functions/v1/fin/conflict/check', 'POST /functions/v1/fin/conflict/override', 'POST /functions/v1/fin/conflict/settings',
  'POST /functions/v1/fin/conflicts/:id/resolve', 'POST /functions/v1/fin/partnership', 'POST /functions/v1/fin/reverse',
];
export const COMBO_CANCEL_ROUTES = [
  'GET /functions/v1/fin/cancel/report', 'GET /functions/v1/fin/cancel/state', 'GET /functions/v1/fin/requests',
  'POST /functions/v1/fin/cancel', 'POST /functions/v1/fin/cancel/:id/revert', 'POST /functions/v1/fin/change-request',
  'POST /functions/v1/fin/requests/:id/approve', 'POST /functions/v1/fin/requests/:id/reject', 'POST /functions/v1/fin/requests/:id/withdraw',
];
export const COMBO_FX_ROUTES = [
  'GET /functions/v1/fin/currencies', 'GET /functions/v1/fin/escrow', 'GET /functions/v1/fin/fx', 'GET /functions/v1/fin/fx/latest',
  'GET /functions/v1/fin/settings', 'POST /functions/v1/fin/collect/quote', 'POST /functions/v1/fin/currencies',
  'POST /functions/v1/fin/escrow/payout', 'POST /functions/v1/fin/fx/refresh', 'POST /functions/v1/fin/settings',
];
/** FIN_CANCEL kapalıyken F3 + F6 açık status metni (routes.ts; bugünkü canlı kodla aynı, değişmemeli). */
const STATUS_F3_F6 = `
        SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed,
               to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed,
               to_regclass('fin.partnership') IS NOT NULL AS pinstalled`;

export function comboSuite(o: {
  cancel: boolean; fx: boolean; H: Mock; app: { routes: Array<{ method: string; path: string }> };
  bootLogs: string[]; FN_RULES: Map<string, string>;
}): void {
  const { H, cancel, fx } = o;
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 'x@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt(1764547200).setExpirationTime(4102444800).sign(SECRET);
  const U = { crew: '00000000-0000-4000-8000-0000000000c2', sa: '00000000-0000-4000-8000-0000000000a1' };
  const req = async (method: string, path: string, sub: string | null, role: string) => {
    const h: Record<string, string> = {};
    if (sub) h.Authorization = `Bearer ${await tok(sub, role)}`;
    return H.state.fetch!(new Request(`http://api.test${path}`, { method, headers: h }));
  };
  const reset = () => {
    H.state.globalSql.length = 0; H.state.wrc.length = 0;
    H.state.installed = true; H.state.conflictInstalled = true; H.state.pinstalled = true; H.state.cinstalled = true; H.state.fxInstalled = true;
    H.state.users = { [U.crew]: { role: 'crew', active: true }, [U.sa]: { role: 'super_admin', active: true } };
  };

  describe(`FIN_CANCEL=${cancel ? 'on' : 'off'} × FIN_FX=${fx ? 'on' : 'off'} (FIN_LEDGER + FIN_CONFLICT + FIN_PARTNERSHIP açık)`, () => {
    it('sunucu açıldı; rota listesi = taban ∪ dilimler; FN_RULES fin; açılış satırları', () => {
      expect(H.state.fetch).toBeTypeOf('function');
      const fin = o.app.routes.filter((r) => r.path.startsWith(`${P}/`)).map((r) => `${r.method} ${r.path}`).sort();
      expect(fin).toEqual([...COMBO_BASE_ROUTES, ...(cancel ? COMBO_CANCEL_ROUTES : []), ...(fx ? COMBO_FX_ROUTES : [])].sort());
      const iCatch = o.app.routes.findIndex((r) => r.path === '/functions/v1/:fn');
      expect(o.app.routes.findIndex((r) => r.path.startsWith(`${P}/`))).toBeLessThan(iCatch);
      expect(o.FN_RULES.get('fin')).toBe('activeKnown');
      const fl = o.bootLogs.filter((l) => l.startsWith('[fin]')).sort();
      expect(fl).toEqual(['[fin] drift=0', ...(cancel ? ['[fin] cancel=on'] : []), ...(fx ? ['[fin] fx=on'] : []), '[fin] partnership=on'].sort());
    });

    it('fin/status gövdesi ve SQL metni', async () => {
      reset();
      const r = await req('GET', `${P}/status`, U.crew, 'crew');
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ledger: true, conflict: true, cancel, fx, partnership: true, kasa: false, cutover: null });
      const trace = H.state.wrc.at(-1)!.trace.map((t) => String(t.unsafe ?? t.text ?? '')).filter((t) => /to_regclass/.test(t));
      const main = trace.filter((t) => /AS active/.test(t));
      expect(main).toHaveLength(1);
      if (cancel) {
        expect(main[0]).toBe("SELECT public.app_active_uid() IS NOT NULL AS active, to_regclass('fin.movement') IS NOT NULL AS installed, "
          + "to_regclass('fin.conflict_setting') IS NOT NULL AS conflict_installed, to_regclass('fin.partnership') IS NOT NULL AS pinstalled, "
          + "to_regclass('fin.cancel_request') IS NOT NULL AS cinstalled");
      } else {
        expect(main[0]).toBe(STATUS_F3_F6);
      }
      if (fx) {
        expect(trace).toHaveLength(2);
        expect(trace[0]).toBe("SELECT to_regclass('fin.currency') IS NOT NULL AS fx_installed");
      } else {
        expect(trace).toHaveLength(1);
        expect(trace.join('\n')).not.toContain('fin.currency');
      }
      // kurulum yoksa dilim false (bayrak açık olsa da)
      H.state.cinstalled = false; H.state.fxInstalled = false;
      expect(await (await req('GET', `${P}/status`, U.crew, 'crew')).json())
        .toEqual({ ledger: true, conflict: true, cancel: false, fx: false, partnership: true, kasa: false, cutover: null });
      reset();
    });

    it('dilim uçları: kapalı dilimin uçları 404 function_not_found, açık olanınki girişsiz 401', async () => {
      for (const p of ['/cancel', '/requests', '/change-request']) {
        const r = await req(p === '/requests' ? 'GET' : 'POST', `${P}${p}`, null, 'anon');
        expect(r.status, p).toBe(cancel ? 401 : 404);
      }
      for (const p of ['/fx?currency=EUR', '/currencies', '/escrow', '/settings']) {
        const r = await req('GET', `${P}${p}`, null, 'anon');
        expect(r.status, p).toBe(fx ? 401 : 404);
      }
    });

    it('Hareketler tür süzgeci: refund yalnız FIN_CANCEL, tip yalnız FIN_FX açıkken', async () => {
      reset();
      expect((await req('GET', `${P}/movements?kind=refund`, U.sa, 'super_admin')).status).toBe(cancel ? 200 : 400);
      expect((await req('GET', `${P}/movements?kind=tip`, U.sa, 'super_admin')).status).toBe(fx ? 200 : 400);
      expect((await req('GET', `${P}/movements?kind=collection`, U.sa, 'super_admin')).status).toBe(200);
      const t = H.state.wrc.at(-1)!.trace.map((x) => String(x.unsafe ?? x.text ?? '')).find((x) => /fin\.movements/.test(x))!;
      expect(t).toContain(fx ? 'fin.movements_fx(' : 'fin.movements(');
    });
  });
}
