/**
 * SPEC-OWNER Sürüm 2 §5 (K4) — değişiklik geçmişi, gerçek PG. §12 A-1..A-8.
 *
 * Yazmalar süper kullanıcı OLMAYAN constantine_user bağlantısıyla (ve crm_rest savepoint'inde) yapılır; geçmiş
 * süper kullanıcıyla okunur (constantine_user'ın audit tablolarına yetkisi yok). Sahip satırı bu dosyada YOK
 * (kayıt sahip satırından bağımsız başlar, K4). PG koşusu --no-file-parallelism.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomUUID, createHash } from 'node:crypto';
import { openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, loadOwnerFx, clearOwner, su, suJson, commitAs, type OwnerFx } from './owner-pg-helpers.js';
import { runInRlsSavepoint } from '../rls.js';
import { installFin, uninstallFin } from './fin-pg-helpers.js';

const SENTINEL = 'NOBET-' + randomUUID();

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER §5 değişiklik geçmişi (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: OwnerFx;
  let start = 0;
  const suffix = randomUUID().slice(0, 8);
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    sql = await openPg(4);
    clearOwner();
    fx = await loadOwnerFx(sql, suffix);
    start = suJson<number>('select coalesce(max(id), 0) from audit.change');
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      for (const f of cleanup.reverse()) await f().catch(() => {});
      await sql`delete from boat_assignments where user_id = any(${fx.extra}::uuid[])`;
      await sql`delete from auth.users where id = any(${fx.extra}::uuid[])`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  /** start'tan sonraki geçmiş satırları (süper kullanıcı). */
  const changes = (where: string) => suJson<any[]>(`select coalesce(json_agg(c order by c.id), '[]') from audit.change c where c.id > ${start} and (${where})`);

  it('A-1 her izlenen tabloda zz_audit_change (+ zz_audit_truncate) ve tracked_table.ops ile birebir; guarded_object ile birebir', () => {
    const rows = suJson<any[]>(`select json_agg(json_build_object('t', t.table_schema || '.' || t.table_name, 'ops', t.ops,
        'tg', (select tgtype from pg_trigger g where g.tgrelid = (quote_ident(t.table_schema)||'.'||quote_ident(t.table_name))::regclass and g.tgname = 'zz_audit_change'),
        'tr', exists(select 1 from pg_trigger g where g.tgrelid = (quote_ident(t.table_schema)||'.'||quote_ident(t.table_name))::regclass and g.tgname = 'zz_audit_truncate'),
        'gd', exists(select 1 from audit.guarded_object o where o.kind = 'trigger' and o.schema_name = t.table_schema and o.name = t.table_name || '.zz_audit_change')))
      from audit.tracked_table t`);
    expect(rows.length).toBeGreaterThanOrEqual(48);
    for (const r of rows) {
      expect(r.tg, r.t).not.toBeNull();
      const ops = `${r.tg & 4 ? 'I' : ''}${r.tg & 16 ? 'U' : ''}${r.tg & 8 ? 'D' : ''}`;
      expect(ops, r.t).toBe(r.ops);
      expect(r.tg & 2, r.t).toBe(0); // AFTER
      expect(r.tr, r.t).toBe(!r.t.startsWith('audit.'));
      expect(r.gd, r.t).toBe(true);
    }
    expect(suJson(`select count(*) from pg_trigger where tgname = 'zz_audit_change'`)).toBe(rows.length);
    expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    // kapsam dışı telemetri tabloları izlenmez
    expect(suJson(`select count(*) from audit.tracked_table where table_name in
      ('email_events','user_active_minutes','lead_scores','wp_webhook_log','digest_send_log','notifications','deleted_records')`)).toBe(0);
  });

  it('A-1b SPEC-FIN 0029: izlenen tablo 48 → 49 (fin.movement, undoable = false); A-1 kuralları fin.movement için de tutar', () => {
    const before = suJson<number>('select count(*) from audit.tracked_table');
    installFin(false);
    try {
      expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(before + 1);
      const r = suJson<any>(`select json_build_object('ops', t.ops, 'undoable', t.undoable,
          'tg', (select tgtype from pg_trigger g where g.tgrelid = 'fin.movement'::regclass and g.tgname = 'zz_audit_change'),
          'tr', exists(select 1 from pg_trigger g where g.tgrelid = 'fin.movement'::regclass and g.tgname = 'zz_audit_truncate'),
          'gd', exists(select 1 from audit.guarded_object o where o.kind = 'trigger' and o.schema_name = 'fin' and o.name = 'movement.zz_audit_change'))
        from audit.tracked_table t where t.table_schema = 'fin' and t.table_name = 'movement'`);
      expect(r).toMatchObject({ ops: 'IUD', undoable: false, tr: true, gd: true });
      expect(`${r.tg & 4 ? 'I' : ''}${r.tg & 16 ? 'U' : ''}${r.tg & 8 ? 'D' : ''}`).toBe('IUD');
      expect(suJson(`select count(*) from pg_trigger where tgname = 'zz_audit_change'`)).toBe(before + 1);
      expect(suJson(`select to_json(audit._guard_broken())`)).toBeNull();
    } finally {
      uninstallFin();
    }
    expect(suJson<number>('select count(*) from audit.tracked_table')).toBe(before);
  });

  it('A-2 I/U/D biçimi: değişen sütunlar, row_key, aynı kaydetmede ortak txid, tx_time = now()', async () => {
    const id = randomUUID();
    await commitAs(sql, fx.u.sa, async (tx) => {
      await tx`insert into tasks(id, title, boat_id) values (${id}::uuid, 'A2', ${fx.alpha}::uuid)`;
      await tx`update tasks set title = 'A2b', description = 'd' where id = ${id}::uuid`;
    });
    await commitAs(sql, fx.u.sa, (tx) => tx`delete from tasks where id = ${id}::uuid`);
    const c = changes(`c.table_name = 'tasks' and c.row_key = '${id}'`);
    expect(c.map((x) => x.op)).toEqual(['I', 'U', 'D']);
    expect(c[0].txid).toBe(c[1].txid);
    expect(c[2].txid).not.toBe(c[0].txid);
    expect(c[0].new_values.title).toBe('A2');
    expect(c[0].old_values).toBeNull();
    expect(c[1].changed_cols.sort()).toEqual(['description', 'title']);
    expect(c[1].old_values).toEqual({ title: 'A2', description: null });
    expect(c[1].new_values).toEqual({ title: 'A2b', description: 'd' });
    expect(c[2].old_values.title).toBe('A2b');
    expect(c[0].pk).toEqual({ id });
    expect(c[0].actor_id).toBe(fx.u.sa);
    expect(c[0].actor_kind).toBe('user');
    expect(c[0].db_user).toBe('constantine_user');
    expect(c[0].tx_time).toBe(c[1].tx_time);
  });

  it('A-3 redaksiyon: sır sütunlarının ve app_config sır anahtarlarının değeri geçmişe hiç girmez', async () => {
    const tokId = randomUUID(), agId = randomUUID(), reqId = randomUUID();
    await commitAs(sql, null, async (tx) => {
      await tx`insert into system_email_credentials(id, email, refresh_token, access_token) values ('singleton', 'sys@test.invalid', ${SENTINEL + '-r'}, ${SENTINEL + '-a'})
               on conflict (id) do update set refresh_token = excluded.refresh_token, access_token = excluded.access_token`;
      await tx`insert into boat_google_credentials(boat_id, refresh_token, access_token, access_token_expires_at) values (${fx.beta}::uuid, ${SENTINEL + '-g'}, ${SENTINEL + '-ga'}, now())
               on conflict (boat_id) do update set refresh_token = excluded.refresh_token`;
      await tx`insert into agencies(id, name) values (${agId}::uuid, 'FX A3')`;
      await tx`insert into agency_tokens(id, agency_id, token, expires_at) values (${tokId}::uuid, ${agId}::uuid, ${SENTINEL + '-t'}, now() + interval '1 day')`;
      await tx`insert into agency_requests(id, agency_id, token_id, boat_id, date, start_time, duration_hours, guest_count) values (${reqId}::uuid, ${agId}::uuid, ${tokId}::uuid, ${fx.alpha}::uuid, current_date, '10:00', 2, 2)`;
      await tx`insert into app_config(key, value) values ('onesignal_api_key', ${SENTINEL + '-o'}) on conflict (key) do update set value = excluded.value`;
      await tx`update auth.users set password_hash = ${SENTINEL + '-p'}, recovery_token = ${SENTINEL + '-rt'} where id = ${fx.u.captain}::uuid`;
    });
    await commitAs(sql, fx.u.sa, async (tx) => {
      await tx`update app_config set key = 'renamed_key_x' where key = 'onesignal_api_key'`;
      await tx`insert into app_config(key, value) values ('imap_pass', ${SENTINEL + '-i'}), ('resend_key', ${SENTINEL + '-k'})`;
      await tx`update app_config set value = ${SENTINEL + '-o2'} where key = 'renamed_key_x'`;
    });
    cleanup.push(() => sql`delete from app_config where key in ('renamed_key_x', 'imap_pass', 'resend_key')`);
    cleanup.push(() => sql`delete from agencies where id = ${agId}::uuid`);
    cleanup.push(() => sql`delete from agency_requests where id = ${reqId}::uuid`);
    cleanup.push(() => sql`delete from agency_tokens where id = ${tokId}::uuid`);
    cleanup.push(() => sql`delete from boat_google_credentials where boat_id = ${fx.beta}::uuid`);
    cleanup.push(() => sql`delete from system_email_credentials`);
    const n = suJson<number>(`select count(*) from audit.change c where c.id > ${start} and c::text like '%${SENTINEL}%'`);
    expect(n).toBe(0);
    const sec = changes(`c.table_name = 'system_email_credentials'`);
    expect(sec[0].redacted_cols.sort()).toEqual(['access_token', 'refresh_token']);
    const bgc = changes(`c.table_name = 'boat_google_credentials'`);
    expect(bgc[0].new_values.access_token_expires_at).toBeTruthy(); // *_expires_at değeri kaydedilir (R15)
    const req = changes(`c.table_name = 'agency_requests' and c.row_key = '${reqId}'`);
    expect(req[0].new_values.token_id).toBe(tokId); // token_id sır değil (R15)
    const tok = changes(`c.table_name = 'agency_tokens' and c.row_key = '${tokId}'`);
    expect(tok[0].redacted_cols).toEqual(['token']);
    expect(tok[0].new_values.expires_at).toBeTruthy();
    const cfg = changes(`c.table_name = 'app_config'`);
    expect(cfg.every((x) => !x.new_values?.value || x.row_key.startsWith('sales.'))).toBe(true);
    const ren = cfg.find((x) => x.op === 'U' && x.changed_cols.includes('key'));
    expect(ren.changed_cols).toEqual(['key']); // değer değişmedi: kaydedilmez
    const after = cfg.find((x) => x.op === 'U' && x.row_key === 'renamed_key_x' && !x.changed_cols.includes('key'));
    expect(after.redacted_cols).toEqual(['value']); // izin listesi dışı anahtar: değer gizli
    for (const k of ['imap_pass', 'resend_key']) expect(cfg.find((x) => x.row_key === k).redacted_cols).toEqual(['value']);
    const au = changes(`c.table_name = 'users' and c.row_key = '${fx.u.captain}'`);
    expect(au[0].redacted_cols.sort()).toEqual(['password_hash', 'recovery_token']);
    expect(au[0].changed_cols).toEqual([]);
  });

  it('A-4 gürültü süzgeci yalnız sistem yazmasında; sync_* sistemde de kayıt; boat_busy_slots google satırı', async () => {
    const leadId = randomUUID();
    await commitAs(sql, null, (tx) => tx`insert into leads(id, type, segment, company_name, source) values (${leadId}::uuid, 'agency', 'other', 'FX A4', 'test')`);
    cleanup.push(() => sql`delete from leads where id = ${leadId}::uuid`);
    const bk = (await sql`select id::text as id from bookings where boat_id = ${fx.alpha}::uuid and status = 'confirmed' limit 1`)[0]!.id;
    const m0 = suJson<number>('select coalesce(max(id), 0) from audit.change');
    // sistem: yalnız skor → kayıt yok; karışık → yalnız notes
    await commitAs(sql, null, (tx) => tx`update leads set score = 50, score_breakdown = '{"a":1}', score_computed_at = now() where id = ${leadId}::uuid`);
    await commitAs(sql, null, (tx) => tx`update leads set score = 51, notes = 'n' where id = ${leadId}::uuid`);
    // kullanıcı: yalnız skor → kayıt
    await commitAs(sql, fx.u.sa, (tx) => tx`update leads set score = 52 where id = ${leadId}::uuid`);
    // bookings google_* sistemde yok, kullanıcıda var; sync_* sistemde var
    await commitAs(sql, null, (tx) => tx`update bookings set google_synced_at = now() where id = ${bk}::uuid`);
    await commitAs(sql, fx.u.sa, (tx) => tx`update bookings set google_synced_at = now() where id = ${bk}::uuid`);
    await commitAs(sql, null, (tx) => tx`update bookings set sync_origin = 'crm' where id = ${bk}::uuid`);
    await commitAs(sql, null, (tx) => tx`update bookings set sync_origin = null where id = ${bk}::uuid`);
    // app_config heartbeat: sistem yok, kullanıcı var
    await commitAs(sql, null, (tx) => tx`insert into app_config(key, value) values ('reply_poller_heartbeat:fx', '1') on conflict (key) do update set value = excluded.value`);
    await commitAs(sql, fx.u.sa, (tx) => tx`update app_config set value = '2' where key = 'reply_poller_heartbeat:fx'`);
    cleanup.push(() => sql`delete from app_config where key = 'reply_poller_heartbeat:fx'`);
    // boat_busy_slots
    const s1 = randomUUID(), s2 = randomUUID();
    await sql`insert into boat_busy_slots(id, boat_id, date, start_time, end_time, source) values
      (${s1}::uuid, ${fx.alpha}::uuid, current_date, '10:00', '11:00', 'google'), (${s2}::uuid, ${fx.alpha}::uuid, current_date, '12:00', '13:00', 'google')`;
    await commitAs(sql, null, (tx) => tx`delete from boat_busy_slots where id = ${s1}::uuid`);
    await commitAs(sql, fx.u.sa, (tx) => tx`delete from boat_busy_slots where id = ${s2}::uuid`);

    const c = suJson<any[]>(`select coalesce(json_agg(c order by c.id), '[]') from audit.change c where c.id > ${m0}`);
    const leads = c.filter((x) => x.table_name === 'leads');
    expect(leads.map((x) => [x.actor_kind, x.changed_cols])).toEqual([['system', ['notes']], ['user', ['score']]]);
    const bks = c.filter((x) => x.table_name === 'bookings');
    expect(bks.map((x) => [x.actor_kind, x.changed_cols])).toEqual([['user', ['google_synced_at']], ['system', ['sync_origin']], ['system', ['sync_origin']]]);
    const cfg = c.filter((x) => x.table_name === 'app_config');
    expect(cfg.map((x) => x.actor_kind)).toEqual(['user']);
    expect(cfg[0].new_values.value).toBe('2'); // heartbeat izin listesinde: değer açık
    const slots = c.filter((x) => x.table_name === 'boat_busy_slots');
    expect(slots.map((x) => [x.actor_kind, x.row_key])).toEqual([['user', s2]]);
  });

  it('A-5 aktör: claim (REST/RPC), sistem, dış köken, origin_actor, geçersiz claim, service_role', async () => {
    const t = randomUUID();
    await sql`insert into tasks(id, title, boat_id) values (${t}::uuid, 'A5', ${fx.alpha}::uuid)`;
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    const m0 = suJson<number>('select coalesce(max(id), 0) from audit.change');
    await commitAs(sql, 'not-a-uuid-' + 'x'.repeat(80), (tx) => tx`update tasks set title = 'a1' where id = ${t}::uuid`);
    await sql.begin(async (tx: any) => {
      await tx`select set_config('audit.origin', 'ext:boat-onboarding:abc', true)`;
      await tx`update tasks set title = 'a2' where id = ${t}::uuid`;
    });
    await sql.begin(async (tx: any) => {
      await tx`select set_config('audit.origin', 'fn:constantine-sync-run', true)`;
      await tx`select set_config('audit.origin_actor', ${fx.u.sa}, true)`;
      await tx`update tasks set title = 'a3' where id = ${t}::uuid`;
    });
    await sql.begin(async (tx: any) => {
      await tx`select set_config('audit.origin', 'BAD ORIGIN; drop', true)`;
      await tx`select set_config('audit.origin_actor', 'bozuk', true)`;
      await tx`update tasks set title = 'a4' where id = ${t}::uuid`;
    });
    await commitAs(sql, fx.u.sa, (tx) => tx`update tasks set title = 'a5' where id = ${t}::uuid`, 'service_role');
    // RPC (SECURITY DEFINER içinden de claim görülür)
    await commitAs(sql, fx.u.sa, (tx) => tx`select public._restore_archived_row('tasks', ${JSON.stringify({ id: randomUUID(), title: 'A5-rpc', boat_id: fx.alpha })}::text::jsonb)`);
    const c = suJson<any[]>(`select coalesce(json_agg(c order by c.id), '[]') from audit.change c where c.id > ${m0} and c.table_name = 'tasks'`);
    expect(c[0]).toMatchObject({ actor_id: null, actor_kind: 'user' });
    expect(c[0].actor_claim).toHaveLength(64);
    expect(c[1]).toMatchObject({ actor_kind: 'external', origin: 'ext:boat-onboarding:abc', actor_id: null });
    expect(c[2]).toMatchObject({ actor_kind: 'system', origin: 'fn:constantine-sync-run', origin_actor: fx.u.sa });
    expect(c[3]).toMatchObject({ actor_kind: 'system', origin: 'invalid', origin_actor: null });
    expect(c[4]).toMatchObject({ actor_kind: 'service', actor_id: fx.u.sa, actor_role: 'service_role' });
    expect(c[5]).toMatchObject({ op: 'I', actor_kind: 'user', actor_id: fx.u.sa });
    await sql`delete from tasks where title = 'A5-rpc'`;
  });

  it('A-6 shadow yoklaması: savepoint geri alınınca kayıt kalmaz; gerçek yazma tek satır', async () => {
    const t = randomUUID();
    await sql`insert into tasks(id, title, boat_id) values (${t}::uuid, 'A6', ${fx.alpha}::uuid)`;
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    const m0 = suJson<number>('select coalesce(max(id), 0) from audit.change');
    await sql.begin(async (tx: any) => {
      await tx`select set_config('request.jwt.claim.sub', ${fx.u.sa}, true)`;
      const r = await runInRlsSavepoint(tx, 5000, async (sp) => sp`update tasks set title = 'A6-probe' where id = ${t}::uuid returning id`);
      expect(r.ok).toBe(true);
      await tx`update tasks set title = 'A6-real' where id = ${t}::uuid`;
    });
    const c = suJson<any[]>(`select coalesce(json_agg(c order by c.id), '[]') from audit.change c where c.id > ${m0}`);
    expect(c).toHaveLength(1);
    expect(c[0].new_values.title).toBe('A6-real');
  });

  it('A-7 hata üretmezlik: tipler, NULL, 1 MB kırpma + sha256, 5 000 satır, config_missing, enabled=false kaydı, GUC yeniden kullanımı', async () => {
    // 1 MB metin
    const big = 'x'.repeat(1 << 20);
    const t = randomUUID();
    await commitAs(sql, fx.u.sa, (tx) => tx`insert into tasks(id, title, boat_id, description) values (${t}::uuid, 'A7', ${fx.alpha}::uuid, ${big})`);
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    const [c] = changes(`c.table_name = 'tasks' and c.row_key = '${t}' and c.op = 'I'`);
    expect(c.truncated_cols).toEqual(['description']);
    expect(c.new_values.description._truncated).toBe(true);
    expect(c.new_values.description.len).toBe(big.length + 2);
    expect(c.new_values.description.sha256).toBe(createHash('sha256').update(JSON.stringify(big)).digest('hex'));
    // çeşitli tipler (enum, dizi, jsonb, numeric, date, time, timestamptz, NULL)
    const leadId = randomUUID();
    await commitAs(sql, fx.u.sa, async (tx) => {
      await tx`insert into leads(id, type, segment, company_name, source, tags, custom_fields, score) values (${leadId}::uuid, 'agency', 'other', 'FX A7', 'test', '{a,b}', '{"k":[1,2]}', 3)`;
      await tx`update leads set tags = '{}', custom_fields = null, temperature = 'hot', converted_at = now() where id = ${leadId}::uuid`;
      await tx`insert into time_off(user_id, start_date, end_date) values (${fx.u.crew}::uuid, current_date, current_date + 1)`;
      await tx`update extras set stock_qty = stock_qty + 0.5 where false`;
    });
    cleanup.push(() => sql`delete from leads where id = ${leadId}::uuid`);
    cleanup.push(() => sql`delete from time_off where user_id = ${fx.u.crew}::uuid`);
    const lc = changes(`c.table_name = 'leads' and c.row_key = '${leadId}' and c.op = 'U'`);
    expect(lc[0].changed_cols.sort()).toEqual(['converted_at', 'custom_fields', 'tags', 'temperature']);
    // 5 000 satırlık toplu INSERT/UPDATE, sistem bağlamı
    const ids = Array.from({ length: 5000 }, () => randomUUID());
    const t0 = Date.now();
    await sql`insert into tasks(id, title, boat_id) select unnest(${ids}::uuid[]), 'A7-bulk', ${fx.alpha}::uuid`;
    const t1 = Date.now();
    await sql`update tasks set status = 'done' where title = 'A7-bulk'`;
    const t2 = Date.now();
    cleanup.push(() => sql`delete from tasks where title = 'A7-bulk'`);
    console.log(`[owner-audit] A-7/A-8 ölçüm: 5000 INSERT ${t1 - t0} ms, 5000 UPDATE ${t2 - t1} ms (kayıtlı)`);
    expect(suJson(`select count(*) from audit.change c where c.id > ${start} and c.table_name = 'tasks' and c.op = 'U' and c.new_values->>'status' = 'done'`)).toBe(5000);
    expect(suJson(`select count(*) from audit.alert where id > 0 and detail->>'table' = 'tasks'`)).toBeGreaterThanOrEqual(2);
    // config_missing: tracked_table satırı yok → tüm satır, kayıt atlanmaz
    su(['-c', `delete from audit.tracked_table where table_schema = 'public' and table_name = 'packages'`]);
    try {
      const p = randomUUID();
      await sql`insert into packages(id, name, color, is_alcoholic) values (${p}::uuid, 'FX A7', '#000000', false)`;
      cleanup.push(() => sql`delete from packages where id = ${p}::uuid`);
      const pc = changes(`c.table_name = 'packages' and c.row_key = '${p}'`);
      expect(pc[0].config_missing).toBe(true);
    } finally {
      su(['-c', `insert into audit.tracked_table(table_schema, table_name, pk_cols, ops) values ('public', 'packages', '{id}', 'IUD')`]);
    }
    // enabled=false değişikliğinin kendisi kaydedilir
    su(['-c', `update audit.tracked_table set enabled = false where table_schema = 'public' and table_name = 'products'; update audit.tracked_table set enabled = true where table_schema = 'public' and table_name = 'products';`]);
    const tt = changes(`c.table_schema = 'audit' and c.table_name = 'tracked_table' and c.row_key like '%products%'`);
    expect(tt.map((x) => x.new_values.enabled)).toEqual([false, true]);
    expect(tt[0].actor_kind).toBe('system');
    expect(tt[0].db_user).toBe('postgres');
  });

  it("A-7 (R2) havuz max=1: ''ye dönmüş GUC'lar sonraki yazmayı etkilemez", async () => {
    const one = await openPg(1);
    try {
      const t = randomUUID();
      await one`insert into tasks(id, title, boat_id) values (${t}::uuid, 'A7g', ${fx.alpha}::uuid)`;
      cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
      await one.begin(async (tx: any) => {
        await tx`select set_config('audit.undo_batch', '999999', true)`;
        await tx`select set_config('audit.undo_of', '1', true)`;
        await tx`select set_config('audit.origin', 'owner-undo', true)`;
        await tx`select set_config('audit.client_batch', ${randomUUID()}, true)`;
        await tx`select set_config('audit.tx_rows', 'abc', true)`;
        await tx`update tasks set title = 'g1' where id = ${t}::uuid`;
      });
      await one`update tasks set title = 'g2' where id = ${t}::uuid`;
      const c = changes(`c.table_name = 'tasks' and c.row_key = '${t}' and c.op = 'U'`);
      expect(c[0]).toMatchObject({ undo_batch_id: null, undo_of: null, origin: 'owner-undo' }); // batch bu txid'de değil → yok sayıldı
      expect(c[0].client_batch).toBeTruthy();
      expect(c[1]).toMatchObject({ undo_batch_id: null, undo_of: null, origin: null, client_batch: null });
    } finally {
      await one.end({ timeout: 5 });
    }
  });

  it('A-8 kötüye kullanım: büyük değerli toplu PATCH baytı sınırlı ve tek audit_burst uyarısı', async () => {
    const ids = Array.from({ length: 150 }, () => randomUUID());
    await sql`insert into tasks(id, title, boat_id) select unnest(${ids}::uuid[]), 'A8', ${fx.alpha}::uuid`;
    cleanup.push(() => sql`delete from tasks where title = 'A8'`);
    const m0 = suJson<number>('select coalesce(max(id), 0) from audit.change');
    const a0 = suJson<number>('select coalesce(max(id), 0) from audit.alert');
    const val = 'y'.repeat(200_000);
    await commitAs(sql, fx.u.sa, (tx) => tx`update tasks set description = ${val} where title = 'A8'`);
    await commitAs(sql, fx.u.sa, (tx) => tx`update tasks set description = ${val + 'z'} where title = 'A8'`);
    const bytes = suJson<number>(`select sum(pg_column_size(c.*)) from audit.change c where c.id > ${m0}`);
    console.log(`[owner-audit] A-8 ölçüm: 2 × 150 satır × 200 KB PATCH → geçmişe ${bytes} bayt (değer başına sınır 8 KB)`);
    expect(bytes).toBeLessThan(300 * 20_000);
    expect(suJson(`select count(*) from audit.alert where id > ${a0}`)).toBe(0); // 300 satır, 2 000 / 20 MB altında
    // 2 001 satır tek işlemde → tek uyarı
    const ids2 = Array.from({ length: 2001 }, () => randomUUID());
    await commitAs(sql, fx.u.sa, (tx) => tx`insert into tasks(id, title, boat_id) select unnest(${ids2}::uuid[]), 'A8b', ${fx.alpha}::uuid`);
    cleanup.push(() => sql`delete from tasks where title = 'A8b'`);
    const al = suJson<any[]>(`select coalesce(json_agg(a), '[]') from audit.alert a where a.id > ${a0}`);
    expect(al).toHaveLength(1);
    expect(al[0]).toMatchObject({ kind: 'audit_burst', actor_id: fx.u.sa });
    expect(al[0].detail.rows).toBe(2001);
  });
});
