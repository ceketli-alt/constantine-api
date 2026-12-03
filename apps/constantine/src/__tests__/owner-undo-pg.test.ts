/**
 * SPEC-OWNER Sürüm 2 §6 (K5) — geri alma, gerçek PG. §12 U-1..U-15.
 *
 * Bütün çağrılar süper kullanıcı OLMAYAN constantine_user bağlantısıyla, sahibin claim'iyle (audit.undo_preview /
 * audit.undo_apply). Geçmiş süper kullanıcıyla okunur. Sahip = fx-sa (ops/owner-set.sql), sahip dışı SA = ek kişi.
 * PG koşusu --no-file-parallelism.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, loadOwnerFx, setOwner, clearOwner, suJson, commitAs, type OwnerFx } from './owner-pg-helpers.js';

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER §6 geri alma (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: OwnerFx;
  let owner = '';
  const suffix = randomUUID().slice(0, 8);
  const cleanup: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    sql = await openPg(4);
    clearOwner();
    fx = await loadOwnerFx(sql, suffix);
    owner = fx.u.sa;
    setOwner(owner);
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      clearOwner();
      for (const f of cleanup.reverse()) await f().catch(() => {});
      await sql`delete from boat_assignments where user_id = any(${fx.extra}::uuid[])`;
      await sql`delete from auth.users where id = any(${fx.extra}::uuid[])`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  const as = (uid: string | null, q: string, params: unknown[] = []) =>
    commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const preview = async (t: object, uid: string = owner) => (await as(uid, `select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify(t)]))[0].r;
  const apply = async (t: object, token: string | null, o: { force?: boolean; loss?: boolean; uid?: string } = {}) =>
    (await as(o.uid ?? owner, `select audit.undo_apply($1::text::jsonb, $2, $3, $4, 'test') as r`,
      [JSON.stringify(t), token, o.force ?? false, o.loss ?? false]))[0].r;
  const undo = async (t: object, o: { force?: boolean; loss?: boolean } = {}) => {
    const p = await preview(t);
    expect(p.ok, JSON.stringify(p)).toBe(true);
    return apply(t, p.preview_token, o);
  };
  const lastChange = (where: string) => suJson<any>(`select to_json(c) from audit.change c where ${where} order by c.id desc limit 1`);
  const status = (id: number) => suJson<string>(`select to_json(audit._status(${id}))`);

  it('U-1 UPDATE geri alma: eski değer, undo_of, durum undone', async () => {
    const t = randomUUID();
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U1', $2::uuid)`, [t, fx.alpha]);
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    await as(fx.sa2, `update tasks set title = 'U1-yanlis' where id = $1::uuid`, [t]);
    const ch = lastChange(`table_name = 'tasks' and row_key = '${t}' and op = 'U'`);
    const r = await undo({ change_id: ch.id });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U1');
    const u = lastChange(`table_name = 'tasks' and row_key = '${t}'`);
    expect(u).toMatchObject({ undo_of: ch.id, undo_batch_id: r.batch_id, origin: 'owner-undo', actor_id: owner });
    expect(status(ch.id)).toBe('undone');
    expect(r.applied[0].new_change_ids).toEqual([u.id]);
    // undo_of yalnız batch BU txid'de açılmışsa yazılır: var olan bir batch numarasını başka işlemde taklit etmek etiket üretmez
    await commitAs(sql, fx.sa2, async (tx) => {
      await tx`select set_config('audit.undo_batch', ${String(r.batch_id)}, true)`;
      await tx`select set_config('audit.undo_of', ${String(ch.id)}, true)`;
      await tx`update tasks set title = 'U1-sahte' where id = ${t}::uuid`;
    });
    const fake = lastChange(`table_name = 'tasks' and row_key = '${t}'`);
    expect(fake).toMatchObject({ undo_batch_id: null, undo_of: null });
    expect(status(ch.id)).toBe('undone');
  });

  it('U-2 çakışma → conflict (+fark, sonraki değişiklikler); force ile uygulanır', async () => {
    const t = randomUUID();
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U2', $2::uuid)`, [t, fx.alpha]);
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    await as(fx.sa2, `update tasks set title = 'U2-a' where id = $1::uuid`, [t]);
    const ch = lastChange(`table_name = 'tasks' and row_key = '${t}' and op = 'U'`);
    await as(fx.u.captain, `update tasks set title = 'U2-b' where id = $1::uuid`, [t]);
    const p = await preview({ change_id: ch.id });
    expect(p.conflicts_total).toBe(1);
    expect(p.plan[0].conflicts[0]).toMatchObject({ col: 'title', expected: 'U2-a', current: 'U2-b' });
    expect(p.plan[0].conflicts[0].later_changes[0].actor.id).toBe(fx.u.captain);
    const r1 = await apply({ change_id: ch.id }, p.preview_token);
    expect(r1.code).toBe('conflict');
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U2-b');
    const r2 = await apply({ change_id: ch.id }, p.preview_token, { force: true });
    expect(r2.ok).toBe(true);
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U2');
    expect(suJson(`select to_json(forced) from audit.undo_batch where id = ${r2.batch_id}`)).toBe(true);
  });

  it('U-3 DELETE geri alma: rezervasyon + aynı txid\'deki ekstralar, arşiv restored_at/by, Google sütunları NULL; restored_elsewhere', async () => {
    // puanlı olaylar tanımlı olsun (kümede activity_weights boş): geri almada bastırıldıkları görülsün (U-9)
    await as(null, `insert into activity_weights(event_type, category, points, label_tr) values
      ('booking_created', 'standard', 1, 'x'), ('booking_deleted', 'standard', 1, 'x'), ('extra_added', 'standard', 1, 'x')
      on conflict (event_type) do nothing`);
    cleanup.push(() => sql`delete from activity_weights where label_tr = 'x' and event_type in ('booking_created','booking_deleted','extra_added')`);
    // rozet tetikleyicisi (check_and_award_badges) kümede tanımsız rozet koduna FK hatası vermesin
    await as(null, `insert into badge_definitions(code, name_tr, description, icon, category)
      select c, 'x', 'x', 'x', 'milestone' from unnest(array['first_booking','first_expense','first_task','first_login','points_100',
        'points_500','points_2000','streak_3','streak_7','active_days_30','all_categories']) c on conflict (code) do nothing`);
    const b = randomUUID(), x = randomUUID(), be = randomUUID();
    await as(null, `insert into extras(id, boat_id, name, unit_price) values ($1::uuid, $2::uuid, 'FX U3', 5)`, [x, fx.alpha]);
    await as(fx.sa2, `insert into bookings(id, boat_id, date, guest_name, total_price, status, google_event_id, google_calendar_id, created_by)
                      values ($1::uuid, $2::uuid, current_date + 40, 'FX U3', 100, 'confirmed', 'ev-u3', 'cal-u3', $3::uuid)`, [b, fx.alpha, fx.sa2]);
    await as(fx.sa2, `insert into booking_extras(id, booking_id, extra_id, qty) values ($1::uuid, $2::uuid, $3::uuid, 2)`, [be, b, x]);
    cleanup.push(() => sql`delete from booking_extras where id = ${be}::uuid`);
    cleanup.push(() => sql`delete from bookings where id = ${b}::uuid`);
    cleanup.push(() => sql`delete from extras where id = ${x}::uuid`);
    const ev0 = (await sql`select count(*)::int as n from activity_events where target_id = any(${[b, be]}::uuid[])`)[0]!.n;
    expect(ev0).toBeGreaterThan(0); // ekleme olayları yazıldı
    await as(fx.sa2, `delete from bookings where id = $1::uuid`, [b]);
    const d = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'D'`);
    const p = await preview({ change_id: d.id });
    expect(p.plan.map((i: any) => [i.table, i.action])).toEqual([['bookings', 'insert'], ['booking_extras', 'insert']]);
    expect(p.plan[1].expansion).toBe(true);
    expect(p.side_effects.calendar.upsert).toEqual([b]);
    const r = await apply({ change_id: d.id }, p.preview_token);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const [row] = await sql`select google_event_id, google_calendar_id, guest_name from bookings where id = ${b}::uuid`;
    expect(row).toEqual({ google_event_id: null, google_calendar_id: null, guest_name: 'FX U3' });
    expect((await sql`select count(*)::int as n from booking_extras where id = ${be}::uuid`)[0]!.n).toBe(1);
    const arch = await sql`select table_name, restored_at is not null as r, restored_by::text as by from deleted_records where record_id = any(${[b, be]}::uuid[]) order by table_name`;
    expect(arch.map((a: any) => [a.table_name, a.r, a.by])).toEqual([['booking_extras', true, owner], ['bookings', true, owner]]);
    // U-9 yan etki bastırma: puan/oluşturma olayı yok, tek owner_undo olayı
    const ev1 = (await sql`select count(*)::int as n from activity_events where target_id = any(${[b, be]}::uuid[])`)[0]!.n;
    expect(ev1).toBe(ev0 + 1); // silme sırasında booking_deleted (sahip dışı SA); geri almada yeni olay yok
    // batch numarası küme yeniden kurulunca (M-1) tekrar 1'den başlar: yalnız bu koşudaki olay
    const ou = await sql`select user_id::text as u, category, points, metadata from activity_events
                          where event_type = 'owner_undo' and metadata->>'batch_id' = ${String(r.batch_id)} and metadata->'change_ids' @> ${JSON.stringify([d.id])}::text::jsonb
                            and created_at > now() - interval '5 minutes'`;
    expect(ou).toHaveLength(1);
    expect(ou[0]).toMatchObject({ u: owner, category: 'critical', points: 0 });
    // restored_elsewhere
    const e = randomUUID();
    await as(fx.sa2, `insert into expenses(id, boat_id, amount, category, date, description) values ($1::uuid, $2::uuid, 7, 'other', current_date, 'U3e')`, [e, fx.alpha]);
    await as(fx.sa2, `delete from expenses where id = $1::uuid`, [e]);
    cleanup.push(() => sql`delete from expenses where id = ${e}::uuid`);
    const ed = lastChange(`table_name = 'expenses' and row_key = '${e}' and op = 'D'`);
    const drId = (await sql`select id from deleted_records where record_id = ${e}::uuid`)[0]!.id;
    await as(owner, `select public.restore_deleted_record($1::bigint)`, [drId]);
    expect(status(ed.id)).toBe('restored_elsewhere');
    const pe = await preview({ change_id: ed.id });
    expect(pe.blocking[0].code).toBe('restored_elsewhere');
    expect((await apply({ change_id: ed.id }, pe.preview_token)).code).toBe('restored_elsewhere');
  });

  it('U-4 INSERT geri alma: arşive sahip adıyla; has_dependents; basamak force; kayıp accept_loss', async () => {
    const e = randomUUID();
    await as(fx.sa2, `insert into expenses(id, boat_id, amount, category, date, description) values ($1::uuid, $2::uuid, 9, 'other', current_date, 'U4')`, [e, fx.alpha]);
    const i = lastChange(`table_name = 'expenses' and row_key = '${e}' and op = 'I'`);
    expect((await undo({ change_id: i.id })).ok).toBe(true);
    expect((await sql`select deleted_by::text as d from deleted_records where record_id = ${e}::uuid`)[0]!.d).toBe(owner);
    // RESTRICT/NO ACTION bağımlı
    const ch = randomUUID();
    await as(fx.sa2, `insert into channels(id, name) values ($1::uuid, 'FX U4')`, [ch]);
    const ci = lastChange(`table_name = 'channels' and row_key = '${ch}' and op = 'I'`);
    const bk = randomUUID();
    await as(fx.sa2, `insert into bookings(id, boat_id, date, guest_name, channel_id) values ($1::uuid, $2::uuid, current_date + 41, 'FX U4', $3::uuid)`, [bk, fx.alpha, ch]);
    cleanup.push(() => sql`delete from channels where id = ${ch}::uuid`);
    cleanup.push(() => sql`delete from bookings where id = ${bk}::uuid`);
    const pc = await preview({ change_id: ci.id });
    expect(pc.blocking[0]).toMatchObject({ code: 'has_dependents', detail: { table: 'bookings', count: 1 } });
    // CASCADE izlenen + izlenmeyen (kayıp)
    const boat = randomUUID();
    await as(owner, `insert into boats(id, name) values ($1::uuid, 'FX U4 Tekne')`, [boat]);
    const bi = lastChange(`table_name = 'boats' and row_key = '${boat}' and op = 'I'`);
    await as(null, `insert into extras(boat_id, name) values ($1::uuid, 'FX U4 x')`, [boat]);
    await as(null, `insert into notifications(user_id, boat_id, type, title) values ($1::uuid, $2::uuid, 'fx', 'FX U4')`, [owner, boat]);
    cleanup.push(() => sql`delete from boats where id = ${boat}::uuid`);
    const pb = await preview({ change_id: bi.id });
    expect(pb.plan[0].cascades).toEqual([{ table: 'extras', count: 1 }]);
    expect(pb.lost).toEqual([{ table: 'notifications', count: 1 }]);
    expect((await apply({ change_id: bi.id }, pb.preview_token)).code).toBe('conflict');
    expect((await apply({ change_id: bi.id }, pb.preview_token, { force: true })).code).toBe('loss_not_accepted');
    const ok = await apply({ change_id: bi.id }, pb.preview_token, { force: true, loss: true });
    expect(ok.ok).toBe(true);
    expect((await sql`select count(*)::int as n from boats where id = ${boat}::uuid`)[0]!.n).toBe(0);
  });

  it('U-5 txid grubu: lead silme (deals döngülü FK, yazışma, kampanya hedefi) bayt bayt geri gelir', async () => {
    const lead = randomUUID(), deal = randomUUID(), stage = randomUUID(), th = randomUUID(), msg = randomUUID(), camp = randomUUID(), tgt = randomUUID();
    const body = 'İçerik ' + 'ğüşıöç'.repeat(5000);
    await as(null, `insert into deal_stages(id, slug, name_tr, display_order, color_hex) values ($1::uuid, $2, 'FX', 99, '#000000')`, [stage, 'fx-' + suffix]);
    await as(null, `insert into leads(id, type, segment, company_name, source) values ($1::uuid, 'agency', 'other', 'FX U5', 'test')`, [lead]);
    await as(null, `insert into deals(id, lead_id, title, stage_id) values ($1::uuid, $2::uuid, 'FX U5 deal', $3::uuid)`, [deal, lead, stage]);
    await as(null, `update leads set deal_id = $2::uuid where id = $1::uuid`, [lead, deal]);
    await as(null, `insert into email_threads(id, lead_id, subject) values ($1::uuid, $2::uuid, 'FX U5')`, [th, lead]);
    await as(null, `insert into email_messages(id, thread_id, direction, from_email, to_email, subject, body_text) values ($1::uuid, $2::uuid, 'outbound', 'a@test.invalid', 'b@test.invalid', 's', $3)`, [msg, th, body]);
    await as(null, `insert into campaigns(id, name) values ($1::uuid, 'FX U5')`, [camp]);
    await as(null, `insert into campaign_targets(id, campaign_id, lead_id) values ($1::uuid, $2::uuid, $3::uuid)`, [tgt, camp, lead]);
    cleanup.push(() => sql`delete from campaigns where id = ${camp}::uuid`);
    cleanup.push(() => sql`delete from leads where id = ${lead}::uuid`);
    cleanup.push(() => sql`delete from deal_stages where id = ${stage}::uuid`);
    const before = (await sql`select md5(body_text) as h from email_messages where id = ${msg}::uuid`)[0]!.h;
    await as(fx.u.partner, `delete from leads where id = $1::uuid`, [lead]);
    const d = lastChange(`table_name = 'leads' and row_key = '${lead}' and op = 'D'`);
    const p = await preview({ txid: d.txid });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    expect(p.plan.map((i: any) => i.table).sort()).toEqual(['campaign_targets', 'deals', 'email_messages', 'email_threads', 'leads']);
    expect(p.blocking).toEqual([]);
    const r = await apply({ txid: d.txid }, p.preview_token);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const [l] = await sql`select deal_id::text as d from leads where id = ${lead}::uuid`;
    expect(l!.d).toBe(deal);
    expect((await sql`select md5(body_text) as h from email_messages where id = ${msg}::uuid`)[0]!.h).toBe(before);
    expect((await sql`select count(*)::int as n from campaign_targets where id = ${tgt}::uuid`)[0]!.n).toBe(1);
    // tek değişiklik olarak çocuk (ebeveyn yok) → fk_missing önerisi
    await as(fx.u.partner, `delete from leads where id = $1::uuid`, [lead]);
    const dm = lastChange(`table_name = 'email_threads' and row_key = '${th}' and op = 'D'`);
    const pm = await preview({ change_id: dm.id });
    expect(pm.blocking[0]).toMatchObject({ code: 'fk_missing', detail: { column: 'lead_id', hint: 'undo_whole_tx' } });
    const dl = lastChange(`table_name = 'leads' and row_key = '${lead}' and op = 'D'`);
    expect((await undo({ txid: dl.txid })).ok).toBe(true);
  });

  it('U-5 tekne silme (sahip): çocuklar geri gelir; Google bağlantısı atlanır ve teknede bağlantı kapalı', async () => {
    const boat = randomUUID(), x = randomUUID();
    await as(null, `insert into boats(id, name, google_calendar_connected) values ($1::uuid, 'FX U5 Tekne', true)`, [boat]);
    await as(null, `insert into extras(id, boat_id, name) values ($1::uuid, $2::uuid, 'FX U5 x')`, [x, boat]);
    await as(null, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'captain')`, [fx.u.captain, boat]);
    await as(null, `insert into boat_busy_slots(boat_id, date, start_time, end_time, source) values ($1::uuid, current_date, '10:00', '11:00', 'google')`, [boat]);
    await as(null, `insert into stock_movements(extra_id, boat_id, delta, reason) values ($1::uuid, $2::uuid, 1, 'fx')`, [x, boat]);
    await as(null, `insert into boat_google_credentials(boat_id, refresh_token) values ($1::uuid, 'gizli')`, [boat]);
    cleanup.push(() => sql`delete from boats where id = ${boat}::uuid`);
    expect((await as(fx.sa2, `select 1`)).length).toBe(1);
    await expect(as(fx.sa2, `delete from boats where id = $1::uuid`, [boat])).rejects.toMatchObject({ constraint_name: 'crm_guard_owner_purge' });
    await as(owner, `delete from boats where id = $1::uuid`, [boat]);
    const d = lastChange(`table_name = 'boats' and row_key = '${boat}' and op = 'D'`);
    const p = await preview({ change_id: d.id });
    expect(p.ok, JSON.stringify(p)).toBe(true);
    expect(p.skipped_rows).toEqual([expect.objectContaining({ table: 'boat_google_credentials', reason: 'secret_required', fixup: 'google_calendar_disconnected' })]);
    expect(p.plan.map((i: any) => i.table)).toEqual(expect.arrayContaining(['boats', 'extras', 'boat_assignments', 'boat_busy_slots', 'stock_movements']));
    const r = await apply({ change_id: d.id }, p.preview_token);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const [b] = await sql`select google_calendar_connected as g from boats where id = ${boat}::uuid`;
    expect(b!.g).toBe(false);
    for (const t of ['extras', 'boat_assignments', 'boat_busy_slots', 'stock_movements']) {
      expect((await sql.unsafe(`select count(*)::int as n from ${t} where boat_id = $1::uuid`, [boat]))[0]!.n, t).toBe(1);
    }
    expect((await sql`select count(*)::int as n from boat_google_credentials where boat_id = ${boat}::uuid`)[0]!.n).toBe(0);
  });

  it('U-6 unique_conflict uygulamada yükseltilir, kısmi sonuç yok; row_exists', async () => {
    const boat = randomUUID();
    await as(null, `insert into boats(id, name) values ($1::uuid, 'FX U6')`, [boat]);
    cleanup.push(() => sql`delete from boats where id = ${boat}::uuid`);
    const t = randomUUID();
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U6', $2::uuid)`, [t, boat]);
    await as(fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'crew')`, [fx.u.crew, boat]);
    await commitAs(sql, fx.sa2, async (tx) => {
      await tx`update tasks set title = 'U6b' where id = ${t}::uuid`;
      await tx`delete from boat_assignments where user_id = ${fx.u.crew}::uuid and boat_id = ${boat}::uuid`;
    });
    const d = lastChange(`table_name = 'boat_assignments' and op = 'D' and old_values->>'boat_id' = '${boat}'`);
    await as(fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'captain')`, [fx.u.crew, boat]);
    const p = await preview({ txid: d.txid });
    expect(p.blocking).toEqual([]);
    await expect(apply({ txid: d.txid }, p.preview_token)).rejects.toMatchObject({ code: '23505' });
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U6b'); // kısmi sonuç yok
    expect(suJson(`select count(*) from audit.undo_batch where txid in (select txid from audit.change where undo_of = ${d.id})`)).toBe(0);
    await sql`delete from tasks where id = ${t}::uuid`;
    // row_exists: silineni elle geri ekledikten sonra
    const t2 = randomUUID();
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U6c', $2::uuid)`, [t2, fx.alpha]);
    await as(fx.sa2, `delete from tasks where id = $1::uuid`, [t2]);
    const d2 = lastChange(`table_name = 'tasks' and row_key = '${t2}' and op = 'D'`);
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U6c', $2::uuid)`, [t2, fx.alpha]);
    cleanup.push(() => sql`delete from tasks where id = ${t2}::uuid`);
    expect((await preview({ change_id: d2.id })).blocking[0].code).toBe('row_exists');
  });

  it('U-7 iki kez → already_undone; yeniden yapma; yeniden yapmanın geri alınması', async () => {
    const t = randomUUID();
    await as(fx.sa2, `insert into tasks(id, title, boat_id) values ($1::uuid, 'U7', $2::uuid)`, [t, fx.alpha]);
    cleanup.push(() => sql`delete from tasks where id = ${t}::uuid`);
    await as(fx.sa2, `update tasks set title = 'U7b' where id = $1::uuid`, [t]);
    const c = lastChange(`table_name = 'tasks' and row_key = '${t}' and op = 'U'`);
    expect((await undo({ change_id: c.id })).ok).toBe(true);
    expect((await preview({ change_id: c.id })).code).toBe('already_undone');
    const u = lastChange(`undo_of = ${c.id}`);
    expect((await undo({ change_id: u.id })).ok).toBe(true); // yeniden yap
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U7b');
    expect(status(c.id)).toBe('active');
    expect(status(u.id)).toBe('undone');
    const rr = lastChange(`undo_of = ${u.id}`);
    expect((await undo({ change_id: rr.id })).ok).toBe(true); // yeniden yapmayı geri al
    expect((await sql`select title from tasks where id = ${t}::uuid`)[0]!.title).toBe('U7');
    expect(status(c.id)).toBe('undone');
  });

  it('U-8 jeton: durum değişince state_changed; google_synced_at damgası jetonu değiştirmez', async () => {
    const b = randomUUID();
    await as(fx.sa2, `insert into bookings(id, boat_id, date, guest_name) values ($1::uuid, $2::uuid, current_date + 42, 'FX U8')`, [b, fx.alpha]);
    cleanup.push(() => sql`delete from bookings where id = ${b}::uuid`);
    await as(fx.sa2, `update bookings set notes = 'n1' where id = $1::uuid`, [b]);
    const c = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U'`);
    const p = await preview({ change_id: c.id });
    await as(null, `update bookings set google_synced_at = now(), google_event_id = 'ev-u8' where id = $1::uuid`, [b]);
    expect((await preview({ change_id: c.id })).preview_token).toBe(p.preview_token);
    await as(fx.u.captain, `update bookings set notes = 'n2' where id = $1::uuid`, [b]);
    const r = await apply({ change_id: c.id }, p.preview_token, { force: true });
    expect(r.code).toBe('state_changed');
    expect(r.preview.conflicts_total).toBe(1);
    expect((await apply({ change_id: c.id }, 'f'.repeat(64))).code).toBe('state_changed');
  });

  it('U-10 gizli değer gerektirenler; agency_requests token_id geri gelir', async () => {
    await as(null, `insert into system_email_credentials(id, email, refresh_token) values ('singleton', 's@test.invalid', 'r') on conflict (id) do nothing`);
    await as(owner, `delete from system_email_credentials`);
    const sd = lastChange(`table_name = 'system_email_credentials' and op = 'D'`);
    expect(await preview({ change_id: sd.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'table' });
    const ag = randomUUID(), tok = randomUUID(), req = randomUUID();
    await as(null, `insert into agencies(id, name) values ($1::uuid, 'FX U10')`, [ag]);
    await as(null, `insert into agency_tokens(id, agency_id, token) values ($1::uuid, $2::uuid, 'gizli-token')`, [tok, ag]);
    await as(null, `insert into agency_requests(id, agency_id, token_id, boat_id, date, start_time, duration_hours, guest_count) values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, current_date, '10:00', 2, 2)`, [req, ag, tok, fx.alpha]);
    cleanup.push(() => sql`delete from agencies where id = ${ag}::uuid`);
    cleanup.push(() => sql`delete from agency_tokens where id = ${tok}::uuid`);
    cleanup.push(() => sql`delete from agency_requests where id = ${req}::uuid`);
    await as(fx.sa2, `delete from agency_requests where id = $1::uuid`, [req]);
    const rd = lastChange(`table_name = 'agency_requests' and row_key = '${req}' and op = 'D'`);
    expect((await undo({ change_id: rd.id })).ok).toBe(true);
    expect((await sql`select token_id::text as t from agency_requests where id = ${req}::uuid`)[0]!.t).toBe(tok);
    const tok2 = randomUUID();
    await as(null, `insert into agency_tokens(id, agency_id, token) values ($1::uuid, $2::uuid, 'gizli-token-2')`, [tok2, ag]);
    await as(fx.sa2, `delete from agency_tokens where id = $1::uuid`, [tok2]);
    const td = lastChange(`table_name = 'agency_tokens' and row_key = '${tok2}' and op = 'D'`);
    expect(await preview({ change_id: td.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'secret_required' });
    await as(owner, `update auth.users set password_hash = 'x2' where id = $1::uuid`, [fx.u.captain]);
    const au = lastChange(`table_name = 'users' and row_key = '${fx.u.captain}' and op = 'U'`);
    expect(await preview({ change_id: au.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'secret_required' });
  });

  it('U-11 sahip dışı claim ve claim\'siz → 42501 crm_guard_owner_only', async () => {
    const id = suJson<number>('select max(id) from audit.change');
    for (const uid of [fx.sa2, fx.u.partner, null]) {
      for (const q of [`select audit.undo_preview('{"change_id":${id}}'::jsonb)`, `select audit.undo_apply('{"change_id":${id}}'::jsonb, 'x', true, true, null)`,
                       `select audit.list_changes('{}'::jsonb)`, `select audit.get_change(${id})`, `select audit.tables()`]) {
        await expect(as(uid, q), `${uid} ${q}`).rejects.toMatchObject({ code: '42501', constraint_name: 'crm_guard_owner_only' });
      }
    }
  });

  it('U-12 takvim senkronu: drift iptali ve partner içe alımı external_source; CRM eklemesinin geri alınması iptal', async () => {
    const b = randomUUID();
    await as(fx.sa2, `insert into bookings(id, boat_id, date, guest_name, sync_origin, sync_calendar_event_id) values ($1::uuid, $2::uuid, current_date + 43, 'FX U12', 'crm', 'sync-ev-1')`, [b, fx.alpha]);
    cleanup.push(() => sql`delete from bookings where id = ${b}::uuid`);
    const ins = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'I'`);
    await as(null, `update bookings set status = 'cancelled', sync_calendar_event_id = null where id = $1::uuid`, [b]);
    const drift = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U'`);
    expect(await preview({ change_id: drift.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'external_source' });
    const pb = randomUUID();
    await as(null, `insert into bookings(id, boat_id, date, guest_name, sync_origin, status, approval_status) values ($1::uuid, $2::uuid, current_date + 44, 'FX U12p', 'partner', 'confirmed', 'pending')`, [pb, fx.alpha]);
    cleanup.push(() => sql`delete from bookings where id = ${pb}::uuid`);
    const pi = lastChange(`table_name = 'bookings' and row_key = '${pb}' and op = 'I'`);
    expect(await preview({ change_id: pi.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'external_source' });
    // CRM eklemesi (sync_calendar_event_id dolu) → iptal
    await as(null, `update bookings set status = 'confirmed', sync_calendar_event_id = 'sync-ev-1' where id = $1::uuid`, [b]);
    const p = await preview({ change_id: ins.id });
    expect(p.plan[0].action).toBe('cancel');
    const r = await apply({ change_id: ins.id }, p.preview_token, { force: true });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((await sql`select status::text as s from bookings where id = ${b}::uuid`)[0]!.s).toBe('cancelled');
  });

  it('U-13 stok: satışın (RPC) geri alınması stok sayacını ters farkla düzeltir ve telafi hareketi yazar', async () => {
    const x = randomUUID(), b = randomUUID();
    await as(null, `insert into extras(id, boat_id, name, track_stock, stock_qty) values ($1::uuid, $2::uuid, 'FX U13', true, 10)`, [x, fx.alpha]);
    await as(null, `insert into bookings(id, boat_id, date, guest_name) values ($1::uuid, $2::uuid, current_date + 45, 'FX U13')`, [b, fx.alpha]);
    cleanup.push(() => sql`delete from stock_movements where extra_id = ${x}::uuid`);
    cleanup.push(() => sql`delete from booking_extras where extra_id = ${x}::uuid`);
    cleanup.push(() => sql`delete from bookings where id = ${b}::uuid`);
    cleanup.push(() => sql`delete from extras where id = ${x}::uuid`);
    await as(owner, `select public.add_booking_extra($1::uuid, $2::uuid, 3)`, [b, x]);
    const sale = lastChange(`table_name = 'booking_extras' and op = 'I' and new_values->>'extra_id' = '${x}'`);
    await as(owner, `select public.add_booking_extra($1::uuid, $2::uuid, 2)`, [b, x]); // ikinci satış (geri alınmaz)
    expect((await sql`select stock_qty::float as q from extras where id = ${x}::uuid`)[0]!.q).toBe(5);
    const p = await preview({ change_id: sale.id });
    expect(p.plan.map((i: any) => [i.table, i.action])).toEqual([['extras', 'update'], ['booking_extras', 'delete']]);
    expect(p.plan[0].delta).toEqual({ stock_qty: 3 });
    expect(p.conflicts_total).toBe(0);
    const r = await apply({ change_id: sale.id }, p.preview_token);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const q = (await sql`select stock_qty::float as q from extras where id = ${x}::uuid`)[0]!.q;
    expect(q).toBe(8);
    const mv = await sql`select delta::float as d, reason from stock_movements where extra_id = ${x}::uuid order by created_at, delta`;
    expect(mv.reduce((s: number, m: any) => s + m.d, 0)).toBe(-2);
    expect(mv.some((m: any) => m.reason === 'undo' && m.d === 3)).toBe(true);
  });

  it('U-14 rıza: unsubscribes ekleme ve →opted_out geri alınamaz; ters yön serbest; sistemin kampanya bitirmesi force ister', async () => {
    const id = randomUUID();
    await as(null, `insert into unsubscribes(id, channel, identifier) values ($1::uuid, 'email', $2)`, [id, `u14-${suffix}@test.invalid`]);
    cleanup.push(() => sql`delete from unsubscribes where id = ${id}::uuid`);
    const ui = lastChange(`table_name = 'unsubscribes' and row_key = '${id}' and op = 'I'`);
    expect(await preview({ change_id: ui.id })).toMatchObject({ ok: false, code: 'not_undoable', reason: 'consent' });
    const lead = randomUUID();
    await as(null, `insert into leads(id, type, segment, company_name, source) values ($1::uuid, 'agency', 'other', 'FX U14', 'test')`, [lead]);
    cleanup.push(() => sql`delete from leads where id = ${lead}::uuid`);
    for (const who of [null, fx.u.partner]) {
      await as(who, `update leads set status = 'opted_out' where id = $1::uuid`, [lead]);
      const oo = lastChange(`table_name = 'leads' and row_key = '${lead}' and op = 'U'`);
      expect(await preview({ change_id: oo.id }), String(who)).toMatchObject({ ok: false, code: 'not_undoable', reason: 'consent' });
      await as(fx.sa2, `update leads set status = 'new' where id = $1::uuid`, [lead]);
    }
    await as(fx.sa2, `update leads set status = 'opted_out' where id = $1::uuid`, [lead]);
    await as(fx.sa2, `update leads set status = 'contacted' where id = $1::uuid`, [lead]);
    const back = lastChange(`table_name = 'leads' and row_key = '${lead}' and op = 'U'`);
    expect((await undo({ change_id: back.id })).ok).toBe(true); // rızayı geri koyan yön serbest
    const camp = randomUUID();
    await as(null, `insert into campaigns(id, name, status) values ($1::uuid, 'FX U14', 'running')`, [camp]);
    cleanup.push(() => sql`delete from campaigns where id = ${camp}::uuid`);
    await as(null, `update campaigns set status = 'completed', completed_at = now() where id = $1::uuid`, [camp]);
    const cc = lastChange(`table_name = 'campaigns' and row_key = '${camp}' and op = 'U'`);
    const pc = await preview({ change_id: cc.id });
    expect(pc.warnings[0]).toMatchObject({ code: 'campaign_restart', needs_force: true });
    expect((await apply({ change_id: cc.id }, pc.preview_token)).code).toBe('conflict');
    expect((await apply({ change_id: cc.id }, pc.preview_token, { force: true })).ok).toBe(true);
  });

  it('U-15 gruplar: txids (çoklu içe aktarma), client_batch; 501 U → too_large; 600 I → tek plan', async () => {
    const txids: number[] = [];
    const ids: string[] = [];
    for (let k = 0; k < 4; k++) {
      const chunk = Array.from({ length: 5 }, () => randomUUID());
      ids.push(...chunk);
      await as(fx.u.partner, `insert into leads(id, type, segment, company_name, source) select unnest($1::uuid[]), 'agency', 'other', 'FX U15', 'import'`, [chunk]);
      txids.push(lastChange(`table_name = 'leads' and row_key = '${chunk[0]}' and op = 'I'`).txid);
    }
    const p = await preview({ txids });
    expect(p.plan).toHaveLength(20);
    expect((await apply({ txids }, p.preview_token)).ok).toBe(true);
    expect((await sql`select count(*)::int as n from leads where id = any(${ids}::uuid[])`)[0]!.n).toBe(0);
    // client_batch: iki ayrı istek aynı grup
    const cb = randomUUID(), t1 = randomUUID(), t2 = randomUUID();
    for (const t of [t1, t2]) {
      await commitAs(sql, fx.sa2, async (tx) => {
        await tx`select set_config('audit.client_batch', ${cb}, true)`;
        await tx`insert into tasks(id, title, boat_id) values (${t}::uuid, 'U15cb', ${fx.alpha}::uuid)`;
      });
    }
    const pcb = await preview({ client_batch: cb });
    expect(pcb.plan).toHaveLength(2);
    expect((await apply({ client_batch: cb }, pcb.preview_token)).ok).toBe(true);
    expect((await sql`select count(*)::int as n from tasks where id = any(${[t1, t2]}::uuid[])`)[0]!.n).toBe(0);
    // 501 U tek işlemde → too_large; 600 I → izinli (≤ 5 000)
    const many = Array.from({ length: 600 }, () => randomUUID());
    await as(fx.sa2, `insert into tasks(id, title, boat_id) select unnest($1::uuid[]), 'U15m', $2::uuid`, [many, fx.alpha]);
    cleanup.push(() => sql`delete from tasks where title in ('U15m', 'U15m2')`);
    const ins = lastChange(`table_name = 'tasks' and row_key = '${many[0]}' and op = 'I'`);
    await as(fx.sa2, `update tasks set title = 'U15m2' where id = any($1::uuid[])`, [many.slice(0, 501)]);
    const upd = lastChange(`table_name = 'tasks' and row_key = '${many[0]}' and op = 'U'`);
    expect(await preview({ txid: upd.txid })).toMatchObject({ ok: false, code: 'too_large' });
    const pi = await preview({ txid: ins.txid });
    expect(pi.ok).toBe(true);
    expect(pi.plan).toHaveLength(600);
  });

  it('hedef doğrulaması: birden çok / hiç hedef → bad_target; olmayan → change_not_found', async () => {
    expect((await preview({})).code).toBe('bad_target');
    expect((await preview({ change_id: 1, txid: 1 })).code).toBe('bad_target');
    expect((await preview({ change_id: 999999999 })).code).toBe('change_not_found');
    expect((await preview({ txids: Array.from({ length: 101 }, (_, i) => i + 1) })).code).toBe('bad_target');
  });
});
