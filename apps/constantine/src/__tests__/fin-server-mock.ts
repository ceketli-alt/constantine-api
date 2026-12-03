/**
 * fin-server-off / fin-server-on testlerinin sahte DB'si (test dosyası DEĞİL). vi.hoisted içinden değil, dosyalar
 * `H` nesnesini kendi vi.hoisted'ında `createFinServerMock()` ile kurar (vi.mock fabrikası hoisted değeri kullanır).
 */
export type Rec = Record<string, unknown>;

export function createFinServerMock() {
  const state = {
    fetch: null as null | ((req: Request) => Promise<Response>),
    globalSql: [] as Rec[],
    wrc: [] as Array<{ ctx: any; trace: Rec[] }>,
    denied: [] as unknown[][],
    users: {} as Record<string, { role: string; active: boolean }>,
    /** fin.<fn> çağrısının sonucu ya da atacağı hata */
    finResult: { ok: true } as unknown,
    finThrow: null as null | Rec,
    installed: true,
    /** F3: 0032 kurulu mu (fin/status conflict_installed sütunu) */
    conflictInstalled: true,
    movementsPages: [] as unknown[],
    /** F6: 0037 kurulu mu (status sorgusu, FIN_PARTNERSHIP açıkken) */
    pinstalled: true,
    /** F4: 0034 kurulu mu (status sorgusu cinstalled sütunu + açılış / hesaplaşma kontrolü, FIN_CANCEL açıkken) */
    cinstalled: true,
    /** F6: sahip ön kontrolü (fin/partnership POST) */
    owner: { is_owner: false, configured: true } as { is_owner: boolean; configured: boolean },
    /** F5: 0036 kurulu mu (fin/status ek sorgusu, FIN_FX açıkken) */
    fxInstalled: true,
    /** F5: fin/fx/refresh ön kontrolü (yönetici mi, son deneme < 2 dk mı) */
    fxRefresh: { admin: true, recent: false } as { admin: boolean; recent: boolean },
    /** F7: 0038 kurulu mu / 0039 (damga tetikleyicisi) var mı (fin/status ek sorgusu ve açılış kontrolü, FIN_KASA açıkken) */
    kasaInstalled: true,
    kasaOn: true,
    /** F7: açılıştaki fin.kasa_drift() sonucu */
    kasaDrift: 0,
    /** F8: 0040 kurulu mu (cutoverReady sorgusu) ve fin._kasa_milat() değeri */
    cutoverInstalled: true,
    kasaMilat: '2026-12-01',
  };
  function fakeTx(ctx: any, trace: Rec[]) {
    const tag: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('$?');
      trace.push({ text, values });
      if (/app_active_uid\(\) IS NOT NULL AS active/.test(text)) {
        const u = state.users[String(ctx.userId)];
        return Promise.resolve([{ active: !!u?.active, installed: state.installed, conflict_installed: state.conflictInstalled, pinstalled: state.pinstalled }]);
      }
      if (/app_is_owner\(\) AS is_owner/.test(text)) return Promise.resolve([{ ...state.owner }]);
      if (/AS fx_installed/.test(text)) return Promise.resolve([{ fx_installed: state.fxInstalled }]);
      if (/AS kasa_installed/.test(text)) return Promise.resolve([{ kasa_installed: state.kasaInstalled, kasa_on: state.kasaOn }]);
      if (/fin\.kasa_reconcile/.test(text)) {
        if (state.finThrow) return Promise.reject(state.finThrow);
        return Promise.resolve([{ r: state.finResult }]);
      }
      if (/app_is_admin\(\) AS admin/.test(text)) return Promise.resolve([{ ...state.fxRefresh }]);
      if (/fin\.partnership_list/.test(text)) {
        if (state.finThrow) return Promise.reject(state.finThrow);
        return Promise.resolve([{ r: state.finResult }]);
      }
      if (/fin\.movements/.test(text)) {
        if (state.finThrow) return Promise.reject(state.finThrow);
        const page = state.movementsPages.length ? state.movementsPages.shift() : state.finResult;
        return Promise.resolve([{ r: page }]);
      }
      if (/fin\.(ledger|reconcile|conflict_settings)/.test(text)) {
        if (state.finThrow) return Promise.reject(state.finThrow);
        return Promise.resolve([{ r: state.finResult }]);
      }
      return Promise.resolve([]);
    };
    tag.unsafe = (text: string, params?: unknown[]) => {
      trace.push({ unsafe: text, params });
      if (/^\s*(SET|RESET|SAVEPOINT|ROLLBACK)/i.test(text)) return Promise.resolve([]);
      // F4: FIN_CANCEL açıkken fin/status metni unsafe ile kurulur (buildStatusSql).
      if (/app_active_uid\(\) IS NOT NULL AS active/.test(text)) {
        const u = state.users[String(ctx.userId)];
        return Promise.resolve([{ active: !!u?.active, installed: state.installed, conflict_installed: state.conflictInstalled,
          pinstalled: state.pinstalled, cinstalled: state.cinstalled }]);
      }
      if (/fin\./.test(text)) {
        if (state.finThrow) return Promise.reject(state.finThrow);
        return Promise.resolve([{ r: state.finResult }]);
      }
      return Promise.resolve([{ result: null }]);
    };
    return tag;
  }
  const globalSql: any = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    state.globalSql.push({ text, values });
    const u = state.users[String(values[0])];
    if (/audit\.log_denied/.test(text)) { state.denied.push(values); return Promise.resolve([]); }
    if (/fin\.drift/.test(text)) return Promise.resolve([{ n: 0 }]);
    if (/to_regclass\('fin\.partnership'\) IS NOT NULL AS ok/.test(text)) return Promise.resolve([{ ok: state.pinstalled }]);
    if (/to_regclass\('fin\.cancel_request'\) IS NOT NULL AS ok/.test(text)) return Promise.resolve([{ ok: state.cinstalled }]);
    if (/to_regclass\('fin\.currency'\) IS NOT NULL AS ok/.test(text)) return Promise.resolve([{ ok: state.fxInstalled }]);
    if (/to_regclass\('fin\.account'\) IS NOT NULL AS ok/.test(text)) return Promise.resolve([{ ok: state.kasaInstalled }]);
    if (/fin\.kasa_drift\(\)/.test(text)) return Promise.resolve([{ n: state.kasaDrift }]);
    if (/to_regprocedure\('fin\._settlement_lines/.test(text)) return Promise.resolve([{ c: state.cutoverInstalled, k: state.kasaOn, hm: state.kasaInstalled }]);
    if (/fin\._kasa_milat\(\)::text AS milat/.test(text)) return Promise.resolve([{ milat: state.kasaMilat }]);
    if (/boat_assignments/.test(text)) return Promise.resolve(u ? [{ role: u.role, active: u.active, sva: false, asg: [] }] : []);
    if (/FROM profiles/.test(text)) return Promise.resolve(u ? [{ role: u.role }] : []);
    return Promise.resolve([]);
  };
  globalSql.unsafe = () => Promise.resolve([]);
  globalSql.json = (v: unknown) => ({ __json: v });
  globalSql.begin = async (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx({}, []));
  globalSql.end = async () => {};
  return { state, fakeTx, globalSql };
}
