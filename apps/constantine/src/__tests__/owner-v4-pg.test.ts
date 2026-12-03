/**
 * SPEC-OWNER Sürüm 4 — ikinci inceleme bulgularının (DB-1/UNDO-TOK-1, DB-2, DB-3, UNDO-F5-1, F12-TX-1, OWN-P1, OWN-P2)
 * gerçek PG + gerçek server.ts testleri. OWNER_LAYER=on ve canlıdaki gibi RLS_MODE / RLS_RPC_CHECKS / RLS_FN_CHECKS =
 * shadow. Yalnız ATILABİLİR küme (rls-testdb-setup.sh). Kişiler sentetik (fx-*@example.invalid + @test.invalid).
 * PG koşusu --no-file-parallelism. (CAL-F2-1 saf karar: owner-unit.test.ts.)
 *
 *   DB-1   önizleme jetonu planın basamak kısmını kapsar: önizlemeden sonra bağımlı eklenirse eski jeton + force → state_changed
 *   DB-2   kırpılmış değer: yeni tarafı kırpılmış U geri alınır (çakışma sha256 ile); eski tarafı kırpılmış sütun atlanır
 *          (accept_loss); arşivsiz tabloda kırpılmış silme geçmişteki son değerle geri gelir (accept_loss); rıza sütunu kalır
 *   UNDO-F5-1 geri al → yeniden yap → ilk silme yeniden geri alınınca kırpılmış sütun İLK silmenin arşivinden gelir
 *   F12-TX-1  değişiklik detayının tx.size'ı ve get_tx txid + tx_time ile; çakışmada ambiguous
 *   DB-3   google_oauth_states / boat_onboarding_invites REST yazması (SA dahil) 403 server_only_table
 *   OWN-P1 sales.cron_enabled: crm_owner boşken ortak yazar (bugünkü gibi); doluyken sahip dışı DB'de reddedilir; sır anahtarı 403
 *   OWN-P2 DDL bekçisi yalnız dokunulan korunan nesneye bakar
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, setOwner, clearOwner, su, suJson } from './owner-pg-helpers.js';

const H = vi.hoisted(() => ({ fetch: null as null | ((r: Request) => Promise<Response>) }));
vi.mock('../load-env.js', () => ({}));
vi.mock('@hono/node-server', () => ({
  serve: (opts: { fetch: (r: Request) => Promise<Response> }) => { H.fetch = opts.fetch; return { close: (cb?: () => void) => cb?.() }; },
}));
vi.mock('../campaign-worker.js', async (o) => ({ ...(await o<object>()), startCampaignWorker: () => {}, stopCampaignWorker: () => {} }));
vi.mock('../cron-scheduler.js', async (o) => ({ ...(await o<object>()), startCronScheduler: () => {}, stopCronScheduler: () => {} }));
vi.mock('../mailcow-reply-poller.js', async (o) => ({ ...(await o<object>()), startMailcowReplyPoller: () => {}, stopMailcowReplyPoller: () => {} }));

const KEYS = ['OWNER_LAYER', 'RLS_MODE', 'RLS_FN_CHECKS', 'RLS_RPC_CHECKS', 'RLS_ENFORCE_TABLES', 'RLS_SHADOW_SAMPLE', 'RPC_ALLOWLIST', 'AUTH_2FA', 'DATABASE_URL'] as const;
const saved: Record<string, string | undefined> = {};
const TAG = `S4${randomUUID().slice(0, 6)}`;
const NOTIFY = 'public.notify_unique(uuid,uuid,text,text,text,text,text)';

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 4: ikinci inceleme bulguları (gerçek PG + server.ts)', () => {
  let fetchApp: (r: Request) => Promise<Response>;
  let sqlEnd: () => Promise<void>;
  let db: any;
  const u = {} as Record<string, string>;
  let alpha = '';
  let stage = '';
  const sigBefore = { TERM: process.listeners('SIGTERM'), INT: process.listeners('SIGINT') };
  const SECRET = new TextEncoder().encode(process.env.JWT_SECRET!);
  const tok = (sub: string, role: string) => new SignJWT({ sub, email: 's4@test.invalid', role })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h').sign(SECRET);
  const req = async (method: string, path: string, sub: string, role: string, body?: unknown, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${await tok(sub, role)}`, ...extra };
    let b: string | undefined;
    if (body !== undefined) { b = JSON.stringify(body); headers['Content-Type'] = 'application/json'; headers.Prefer ??= 'return=representation'; }
    const r = await fetchApp(new Request(`http://api.test${path}`, { method, headers, body: b }));
    const text = await r.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    return { status: r.status, body: parsed };
  };
  const O = (m: string, p: string, body?: unknown) => req(m, `/functions/v1/owner/${p}`, u.sa!, 'super_admin', body);
  const SA2 = (m: string, p: string, body?: unknown) => req(m, `/rest/v1/${p}`, u.sa2!, 'super_admin', body);
  const lastChange = (table: string, key: string, op?: string) =>
    suJson<any>(`select to_json(c) from audit.change c where table_name = '${table}' and row_key = '${key}'${op ? ` and op = '${op}'` : ''} order by id desc limit 1`);
  const undo = async (target: Record<string, unknown>, opts: { force?: boolean; accept_loss?: boolean } = {}) => {
    const pv = await O('POST', 'undo/preview', target);
    if (pv.status !== 200) return { pv, ap: null as any };
    const ap = await O('POST', 'undo', { ...target, preview_token: pv.body.preview_token, ...opts });
    return { pv, ap };
  };
  const newLead = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const r = await SA2('POST', 'leads', { id, type: 'other', segment: 'other', company_name: `${TAG}-L`, source: TAG, notes: 'kisa not',
      primary_contact_email: `orig-${TAG}@example.invalid`, ...extra });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return id;
  };

  beforeAll(async () => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.DATABASE_URL = PG_URL;
    process.env.OWNER_LAYER = 'on';
    process.env.RLS_MODE = 'shadow';
    process.env.RLS_SHADOW_SAMPLE = '1';
    process.env.RLS_RPC_CHECKS = 'shadow';
    process.env.RLS_FN_CHECKS = 'shadow';
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await import('../server.js');
    fetchApp = H.fetch!;
    const dbm = await import('../db.js');
    db = dbm.sql;
    sqlEnd = () => dbm.sql.end({ timeout: 5 });
    for (const r of await db`select id::text as id, split_part(split_part(email, '@', 1), '-', 2) as tag from profiles where email like 'fx-%@example.invalid'`) u[r.tag] = r.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0].id;
    stage = (await db`select id::text as id from deal_stages limit 1`)[0].id;
    u.sa2 = randomUUID();
    await db`insert into auth.users(id, email) values (${u.sa2}::uuid, ${`s4-sa2-${TAG}@test.invalid`})`;
    await db`update profiles set role = 'super_admin', full_name = 'S4 Yonetici 2' where id = ${u.sa2}::uuid`;
    clearOwner();
    setOwner(u.sa!);
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      clearOwner();
      await db`delete from leads where source = ${TAG}`;
      await db`delete from expenses where description like ${TAG + '%'} or description like 'A%' and length(description) = 9000 or description like 'B%' and length(description) = 9000`;
      await db`delete from auth.users where id = ${u.sa2}::uuid`;
      await sqlEnd();
    } finally {
      for (const l of process.listeners('SIGTERM')) if (!sigBefore.TERM.includes(l)) process.off('SIGTERM', l);
      for (const l of process.listeners('SIGINT')) if (!sigBefore.INT.includes(l)) process.off('SIGINT', l);
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      vi.restoreAllMocks();
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  it('DB-1 önizlemeden sonra eklenen bağımlı (basamaklı silinecek deal): eski jeton + force → 409 state_changed; deal yerinde', async () => {
    const L = await newLead();
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { company_name: `${TAG}-L2` })).status).toBe(200);
    const ins = lastChange('leads', L, 'I');
    const pv = await O('POST', 'undo/preview', { change_id: ins.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.conflicts_total).toBe(1);
    expect(pv.body.cascades_total).toBe(0);
    // sahip "force"u yalnız ad çakışması için işaretledi; uygulamadan önce bir deal L'ye bağlanır
    const deal = randomUUID();
    expect((await SA2('POST', 'deals', { id: deal, lead_id: L, title: `${TAG}-D`, stage_id: stage })).status).toBe(201);
    const pv2 = await O('POST', 'undo/preview', { change_id: ins.id });
    expect(pv2.body.cascades_total).toBe(1);
    expect(pv2.body.preview_token).not.toBe(pv.body.preview_token);
    const ap = await O('POST', 'undo', { change_id: ins.id, preview_token: pv.body.preview_token, force: true });
    expect(ap.status, JSON.stringify(ap.body)).toBe(409);
    expect(ap.body.code).toBe('state_changed');
    expect(ap.body.preview.cascades_total).toBe(1);
    expect((await db`select count(*)::int as n from deals where id = ${deal}::uuid`)[0].n).toBe(1);
    // yeni önizlemeyi gören sahip onaylarsa uygulanır
    const ap2 = await O('POST', 'undo', { change_id: ins.id, preview_token: pv2.body.preview_token, force: true });
    expect(ap2.status, JSON.stringify(ap2.body)).toBe(200);
    expect((await db`select count(*)::int as n from deals where id = ${deal}::uuid`)[0].n).toBe(0);
    // kayıp (izlenmeyen bağımlı: notifications → boats CASCADE, izlenmiyor): accept_loss onayı eski önizlemeye bağlı kalmaz
    const B = randomUUID();
    expect((await SA2('POST', 'boats', { id: B, name: `${TAG}-B` })).status).toBe(201);
    expect((await SA2('PATCH', `boats?id=eq.${B}`, { name: `${TAG}-B2` })).status).toBe(200);
    const bi = lastChange('boats', B, 'I');
    const q1 = await O('POST', 'undo/preview', { change_id: bi.id });
    expect(q1.status, JSON.stringify(q1.body)).toBe(200);
    expect(q1.body.lost).toEqual([]);
    await db`insert into notifications(user_id, type, title, boat_id) values (${u.crew}::uuid, 'info', ${TAG}, ${B}::uuid)`;
    const q2 = await O('POST', 'undo/preview', { change_id: bi.id });
    expect(q2.body.lost).toEqual([{ table: 'notifications', count: 1 }]);
    expect(q2.body.preview_token).not.toBe(q1.body.preview_token);
    const stale = await O('POST', 'undo', { change_id: bi.id, preview_token: q1.body.preview_token, force: true, accept_loss: true });
    expect(stale.body.code).toBe('state_changed');
    expect((await db`select count(*)::int as n from notifications where boat_id = ${B}::uuid`)[0].n).toBe(1);
    await db`delete from boats where id = ${B}::uuid`;
    // aynı plan (değişiklik yok) iki önizlemede aynı jetonu verir
    const L3 = await newLead();
    const i3 = lastChange('leads', L3, 'I');
    const a = await O('POST', 'undo/preview', { change_id: i3.id });
    const b = await O('POST', 'undo/preview', { change_id: i3.id });
    expect(a.body.preview_token).toBe(b.body.preview_token);
  });

  it('DB-2a yalnız yeni değeri kırpılmış güncelleme geri alınır (e-posta + 8,3 KB not); sonraki değişiklik sha256 ile çakışma verir', async () => {
    const L = await newLead();
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { primary_contact_email: `attacker-${TAG}@example.invalid`, notes: 'y'.repeat(8300) })).status).toBe(200);
    const ch = lastChange('leads', L, 'U');
    expect(ch.truncated_cols).toEqual(['notes']);
    expect(ch.old_values.notes).toBe('kisa not');
    const { pv, ap } = await undo({ change_id: ch.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.conflicts_total).toBe(0);
    expect(pv.body.truncated_values).toEqual([]);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const row = (await db`select primary_contact_email, notes from leads where id = ${L}::uuid`)[0];
    expect(row).toEqual({ primary_contact_email: `orig-${TAG}@example.invalid`, notes: 'kisa not' });
    // ikinci deneme: kırpılmış yeni değer sonradan değişirse çakışma
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'z'.repeat(8400) })).status).toBe(200);
    const ch2 = lastChange('leads', L, 'U');
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'sonra' })).status).toBe(200);
    const pv2 = await O('POST', 'undo/preview', { change_id: ch2.id });
    expect(pv2.status).toBe(200);
    expect(pv2.body.conflicts_total).toBe(1);
    expect(pv2.body.plan[0].conflicts[0]).toMatchObject({ col: 'notes', current: 'sonra' });
  });

  it('DB-2a\' eski değeri kırpılmış sütun atlanır, diğer sütunlar geri alınır; accept_loss ister', async () => {
    const L = await newLead();
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'p'.repeat(9000) })).status).toBe(200);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { primary_contact_email: `x-${TAG}@example.invalid`, notes: 'kucuk' })).status).toBe(200);
    const ch = lastChange('leads', L, 'U');
    expect(ch.truncated_cols).toEqual(['notes']);
    const pv = await O('POST', 'undo/preview', { change_id: ch.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.truncated_values).toEqual([expect.objectContaining({ change_id: ch.id, col: 'notes', fallback: 'current' })]);
    expect(Object.keys(pv.body.plan[0].set)).toEqual(['primary_contact_email']);
    const no = await O('POST', 'undo', { change_id: ch.id, preview_token: pv.body.preview_token });
    expect(no.status).toBe(409);
    expect(no.body.code).toBe('loss_not_accepted');
    const ok = await O('POST', 'undo', { change_id: ch.id, preview_token: pv.body.preview_token, accept_loss: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await db`select primary_contact_email, notes from leads where id = ${L}::uuid`)[0])
      .toEqual({ primary_contact_email: `orig-${TAG}@example.invalid`, notes: 'kucuk' });
    // geri alınacak tek sütun kırpılmışsa bugünkü gibi value_truncated
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'q'.repeat(9000) })).status).toBe(200);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'r' })).status).toBe(200);
    const only = lastChange('leads', L, 'U');
    expect(await O('POST', 'undo/preview', { change_id: only.id })).toMatchObject({ status: 422, body: { code: 'not_undoable', reason: 'value_truncated' } });
  });

  it('DB-2b arşivsiz tabloda kırpılmış sütunlu silme (basamaklı deal ile) geri gelir: not geçmişteki son değerle, accept_loss ile', async () => {
    const L = await newLead();
    const deal = randomUUID();
    expect((await SA2('POST', 'deals', { id: deal, lead_id: L, title: `${TAG}-D2`, stage_id: stage })).status).toBe(201);
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { notes: 'z'.repeat(9000) })).status).toBe(200);
    const pad = lastChange('leads', L, 'U');
    expect([200, 204]).toContain((await SA2('DELETE', `leads?id=eq.${L}`)).status);
    const d = lastChange('leads', L, 'D');
    expect(d.truncated_cols).toEqual(['notes']);
    const pv = await O('POST', 'undo/preview', { change_id: d.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.truncated_values).toEqual([expect.objectContaining({ col: 'notes', fallback: 'history', from_change_id: pad.id })]);
    expect(pv.body.plan.some((p: any) => p.table === 'deals' && p.action === 'insert')).toBe(true);
    expect((await O('POST', 'undo', { change_id: d.id, preview_token: pv.body.preview_token })).body.code).toBe('loss_not_accepted');
    const ap = await O('POST', 'undo', { change_id: d.id, preview_token: pv.body.preview_token, accept_loss: true });
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select notes from leads where id = ${L}::uuid`)[0].notes).toBe('kisa not');
    expect((await db`select count(*)::int as n from deals where id = ${deal}::uuid`)[0].n).toBe(1);
    // geçmişte kırpılmamış değer yoksa (ilk eklemede büyük) boş bırakılabilir sütun NULL olur
    const L2 = await newLead({ notes: 'w'.repeat(9000) });
    expect([200, 204]).toContain((await SA2('DELETE', `leads?id=eq.${L2}`)).status);
    const d2 = lastChange('leads', L2, 'D');
    const r2 = await undo({ change_id: d2.id }, { accept_loss: true });
    expect(r2.pv.body.truncated_values).toEqual([expect.objectContaining({ col: 'notes', fallback: 'null' })]);
    expect(r2.ap.status, JSON.stringify(r2.ap.body)).toBe(200);
    expect((await db`select notes from leads where id = ${L2}::uuid`)[0].notes).toBeNull();
  });

  it('DB-2c rıza: aynı güncellemedeki opted_out kalır, diğer sütun geri alınır (consent_kept); yalnız status → 422 consent', async () => {
    const L = await newLead();
    expect((await SA2('PATCH', `leads?id=eq.${L}`, { primary_contact_email: `y-${TAG}@example.invalid`, status: 'opted_out' })).status).toBe(200);
    const ch = lastChange('leads', L, 'U');
    const { pv, ap } = await undo({ change_id: ch.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.warnings).toEqual([expect.objectContaining({ code: 'consent_kept', change_id: ch.id, col: 'status' })]);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select primary_contact_email, status::text as status from leads where id = ${L}::uuid`)[0])
      .toEqual({ primary_contact_email: `orig-${TAG}@example.invalid`, status: 'opted_out' });
    const L2 = await newLead();
    expect((await SA2('PATCH', `leads?id=eq.${L2}`, { status: 'opted_out' })).status).toBe(200);
    expect(await O('POST', 'undo/preview', { change_id: lastChange('leads', L2, 'U').id })).toMatchObject({ status: 422, body: { reason: 'consent' } });
  });

  it('DB-2d kırpılmış değerle eklenen satırın geri alınması çakışmasız (sha256 eşit)', async () => {
    const L = await newLead({ notes: 'k'.repeat(9000) });
    const i = lastChange('leads', L, 'I');
    expect(i.truncated_cols).toEqual(['notes']);
    const { pv, ap } = await undo({ change_id: i.id });
    expect(pv.body.conflicts_total).toBe(0);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await db`select count(*)::int as n from leads where id = ${L}::uuid`)[0].n).toBe(0);
  });

  it('UNDO-F5-1 geri al → yeniden yap → ilk silme yeniden geri alınınca kırpılmış açıklama İLK silmenin arşivinden (karışık satır yok)', async () => {
    const id = randomUUID();
    expect((await SA2('POST', 'expenses', { id, boat_id: alpha, amount: 100, category: 'other', date: '2027-02-01', description: 'A'.repeat(9000) })).status).toBe(201);
    expect([200, 204]).toContain((await SA2('DELETE', `expenses?id=eq.${id}`)).status);
    const d1 = lastChange('expenses', id, 'D');
    expect(d1.truncated_cols).toEqual(['description']);
    expect((await undo({ change_id: d1.id })).ap.status).toBe(200);                     // I2
    const i2 = lastChange('expenses', id, 'I');
    expect((await SA2('PATCH', `expenses?id=eq.${id}`, { description: 'B'.repeat(9000), amount: 200 })).status).toBe(200);
    expect((await undo({ change_id: i2.id }, { force: true })).ap.status).toBe(200);    // D3 (arşiv#2 = B / 200)
    const { pv, ap } = await undo({ change_id: d1.id });
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.warnings).toEqual([]);
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    const row = (await db`select amount::int as amount, left(description, 1) as c, length(description) as n from expenses where id = ${id}::uuid`)[0];
    expect(row).toEqual({ amount: 100, c: 'A', n: 9000 });
    // açık arşiv (yeniden yapmanın) işaretlendi; iki arşiv de kapalı
    const arch = await db`select restored_at from deleted_records where table_name = 'expenses' and record_id = ${id}::uuid order by id`;
    expect(arch.length).toBe(2);
    expect(arch.every((a: any) => a.restored_at !== null)).toBe(true);
  });

  it('F12-TX-1 değişiklik detayının tx.size\'ı ve get_tx işlem zamanına göre; çakışmada ambiguous; tx_order kendi zamanı', () => {
    const out = su(['-At', '-c', `begin;
      insert into audit.change(txid, tx_time, stmt_time, table_schema, table_name, op, row_key, pk, new_values, actor_kind, db_user)
      values (987654321013, '2001-01-01', '2001-01-01', 'public', 'tasks', 'I', 'y1', '{}', '{}', 'system', 'postgres'),
             (987654321013, '2001-01-01', '2001-01-01', 'public', 'tasks', 'I', 'y2', '{}', '{}', 'system', 'postgres'),
             (987654321013, '2002-02-02', '2002-02-02', 'public', 'tasks', 'I', 'y3', '{}', '{}', 'system', 'postgres');
      select audit._change_json((select min(id) from audit.change where txid = 987654321013))::text;
      select audit.get_tx(987654321013)::text;
      select (select jsonb_agg(x->>'tx_order' order by (x->>'id')::bigint) from jsonb_array_elements(audit._changes_for_undo(('{"change_id": ' || (select max(id) from audit.change where txid = 987654321013) || '}')::jsonb)->'changes') x)::text;
      rollback;`]).stdout.trim().split('\n');
    const cj = JSON.parse(out[0]!);
    expect(cj.tx).toMatchObject({ size: 2, ambiguous: true });
    expect(cj.change.tx_size).toBe(2);
    const gt = JSON.parse(out[1]!);
    expect(gt.ambiguous).toBe(true);
    expect(gt.groups.map((g: any) => g.size)).toEqual([2, 1]);
    expect(gt.items.length).toBe(3);
    expect(JSON.parse(out[2]!)[0]).toMatch(/^2002-02-02/);
    // tekil txid: ambiguous false
    const one = suJson<any>(`select audit._change_json((select max(id) from audit.change where txid = (select txid from audit.change order by id desc limit 1)))->'tx'`);
    expect(one.ambiguous).toBe(false);
  });

  it('DB-3 sunucuya ait tablolara REST yazması 403 server_only_table (ortak ve SA); origin_actor taklit edilemez', async () => {
    const st = `s4-${TAG}-${randomUUID()}`;
    await db`insert into google_oauth_states(state, boat_id, user_id, expires_at) values (${st}, ${alpha}::uuid, ${u.partner}::uuid, now() + interval '1 hour')`;
    for (const [sub, role] of [[u.partner!, 'partner'], [u.sa2!, 'super_admin'], [u.sa!, 'super_admin']] as const) {
      const r = await req('PATCH', `/rest/v1/google_oauth_states?state=eq.${st}`, sub, role, { user_id: u.sa });
      expect(r, role).toMatchObject({ status: 403, body: { code: 'server_only_table' } });
      const p = await req('POST', '/rest/v1/google_oauth_states', sub, role, { state: `${st}-x`, boat_id: alpha, user_id: u.sa });
      expect(p.status).toBe(403);
      const i = await req('POST', '/rest/v1/boat_onboarding_invites', sub, role, { token: `${st}-i`, label: 'x', created_by: u.sa });
      expect(i, role).toMatchObject({ status: 403, body: { code: 'server_only_table' } });
    }
    expect((await db`select user_id::text as u from google_oauth_states where state = ${st}`)[0].u).toBe(u.partner);
    expect((await db`select count(*)::int as n from google_oauth_states where state = ${st + '-x'}`)[0].n).toBe(0);
    await db`delete from google_oauth_states where state = ${st}`;
  });

  it('OWN-P1 sales.cron_enabled: crm_owner boşken ortak yazar (p7-b1 gibi), sır anahtarı 403; doluyken sahip dışı DB\'de reddedilir', async () => {
    await db`insert into app_config(key, value) values ('sales.cron_enabled', 'true') on conflict (key) do nothing`;
    const before = (await db`select value from app_config where key = 'sales.cron_enabled'`)[0].value;
    clearOwner();
    try {
      const r = await req('PATCH', '/rest/v1/app_config?key=eq.sales.cron_enabled', u.partner!, 'partner', { value: 'false' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toEqual([expect.objectContaining({ key: 'sales.cron_enabled', value: 'false' })]);
      expect((await req('PATCH', '/rest/v1/app_config?key=eq.onesignal_api_key', u.partner!, 'partner', { value: 'x' })).status).toBe(403);
      expect((await req('PATCH', '/rest/v1/app_config?key=eq.sales.cron_enabled', u.partner!, 'partner', { key: 'onesignal_api_key' })).status).toBe(403);
    } finally {
      setOwner(u.sa!);
    }
    // hedef durum: sahip dışı (ortak, ikinci SA) başlatamaz, mesaj yanıtta; sahip yazar. Sürüm 5 (S2): ortağın başlatması
    // artık kapıda 403 owner_only (sahip satırı doluyken), ikinci SA'nınki DB'de 400; durdurma açık (owner-v5-pg).
    for (const [sub, role] of [[u.partner!, 'partner'], [u.sa2!, 'super_admin']] as const) {
      const r = await req('PATCH', '/rest/v1/app_config?key=eq.sales.cron_enabled', sub, role, { value: 'true' });
      expect(r.status, role).toBe(role === 'partner' ? 403 : 400);
      expect(String(r.body?.message)).toMatch(/yalnız sahip/);
    }
    expect((await req('PATCH', '/rest/v1/app_config?key=eq.sales.cron_enabled', u.sa!, 'super_admin', { value: before })).status).toBe(200);
    expect((await db`select value from app_config where key = 'sales.cron_enabled'`)[0].value).toBe(before);
  });

  it('OWN-P2 DDL bekçisi yalnız dokunulan korunan nesneye bakar (postgres bir nesneyi bozmuşken ilgisiz DDL geçer)', () => {
    const run = (pre: string, stmt: string) => su(['-c', `begin; ${pre}; set session authorization constantine_user; ${stmt}; rollback;`], true);
    const DIS = 'alter table public.bookings disable trigger zz_audit_change';
    // postgres tetikleyiciyi kapattı (toplu düzeltme): ilgisiz DDL'ler geçer
    for (const s of ['create temp table r (like public.bookings) on commit drop', 'create table public.zz_v4_probe(x int)', 'create index on public.tasks (id)']) {
      const r = run(DIS, s);
      expect(r.status, `${s}: ${r.stderr}`).toBe(0);
    }
    // aynı tabloya dokunan DDL düşer
    const t = run(DIS, 'alter table public.bookings add column zz_v4 int');
    expect(t.status).not.toBe(0);
    expect(t.stderr).toMatch(/DDL bekçisi.*trigger:public\.bookings\.zz_audit_change/);
    // postgres korunan fonksiyonu değiştirdi: ilgisiz DDL geçer, o fonksiyona dokunan düşer, onaran geçer
    const ALT = `alter function ${NOTIFY} set work_mem = '64kB'`;
    expect(run(ALT, 'create temp table r2 (like public.bookings) on commit drop').status).toBe(0);
    expect(run(ALT, 'alter table public.bookings add column zz_v4 int').status).toBe(0);
    const f = run(ALT, `alter function ${NOTIFY} set work_mem = '128kB'`);
    expect(f.stderr).toMatch(/DDL bekçisi.*notify_unique/);
    expect(run(ALT, `alter function ${NOTIFY} reset work_mem`).status).toBe(0);
    // temiz durumda: korunan nesneyi bozan DDL düşer (ad değiştirme dahil: kayıttaki oid ile eşleşir)
    for (const s of [`alter function ${NOTIFY} rename to notify_unique_v4`, `alter function ${NOTIFY} set work_mem = '64kB'`, 'alter table public.bookings disable trigger zz_audit_change',
      'drop trigger zz_audit_change on public.bookings', 'alter trigger zz_audit_change on public.bookings rename to zz_v4']) {
      const r = run('select 1', s);
      expect(r.stderr, s).toMatch(/DDL bekçisi/);
    }
    expect(suJson('select to_json(audit._guard_broken())')).toBeNull();
    // guarded_object oid'leri dolu
    expect(suJson<number>(`select count(*) from audit.guarded_object where obj_oid is null or (kind <> 'function' and rel_oid is null)`)).toBe(0);
  });
});
