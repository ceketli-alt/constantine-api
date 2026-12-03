/**
 * SPEC-OWNER Sürüm 7 — KVKK komutunun (audit.kvkk_redact) bağımsız inceleme bulguları (01e4662): gerçek PG.
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh). Kişiler sentetik (@example.invalid, "ALC" / "BOB" etiketleri).
 * PG koşusu --no-file-parallelism. Yazmalar constantine_user ile claim'siz (sistem yazması; sunucu kodu gibi).
 *
 *   S7-1  başkasının geçmişi redakte edilmez: bağlı kayıt (fırsat, ekstra, acente talebi, olay) başka köke taşındıysa
 *         yalnız hedef köke bağlı olduğu dönemde YAZILMIŞ değerler "[silindi]" olur; dönemi belirlenemeyen değer
 *         redakte edilmez, kuru çalıştırmada "belirsiz" sayılır (incelemecinin Alice → Bob senaryosu dahil).
 *   S7-2  e-posta gönderim olayları (email_sent / email_send_failed: target_id yok, metadata.lead_id var) kapsanır;
 *         crm_audit metadata sütununu okuyamaz (canlı arama yalnız id döndüren yardımcıyla).
 *   S7-3  kök ya da bağlı kayıt canlıda kişisel veriyle duruyorsa çıktı "canli_kayit_var" + uyarı verir; sıra ters
 *         yapılırsa (önce komut, sonra silme) silmenin D satırı ikinci çalıştırmada yakalanır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, OPS, su, suJson, clearOwner } from './owner-pg-helpers.js';

const TAG = `S7${randomUUID().slice(0, 6)}`;
const KVKK = path.join(OPS, 'kvkk-redact.sql');

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 7: KVKK inceleme bulguları S7-1 / S7-2 / S7-3 (gerçek PG)', () => {
  let db: postgres.Sql;
  let sa = '';
  let alpha = '';
  let stage = '';

  const kvkk = (table: string, id: string, extra: string[] = []) =>
    su(['-At', '-v', `tablo=${table}`, '-v', `id=${id}`, ...extra, '-f', KVKK]);
  const kvkkJson = (table: string, id: string, extra: string[] = []) => JSON.parse(kvkk(table, id, extra).stdout.trim());
  const changesOf = (table: string, key: string) =>
    suJson<any[]>(`select coalesce(json_agg(c order by id), '[]') from audit.change c where table_name = '${table}' and row_key = '${key}'`);
  const hist = (...pairs: Array<[string, string]>) => JSON.stringify(pairs.flatMap(([t, k]) => changesOf(t, k)));
  const mkLead = async (id: string, who: string, extra: Record<string, unknown> = {}) => {
    await db`insert into leads ${db({ id, type: 'other', segment: 'other', company_name: `${TAG} Firma ${who}`, source: TAG,
      primary_contact_email: `${who.toLowerCase()}-${TAG}@example.invalid`, notes: `lead not ${who}`, ...extra })}`;
  };
  const ev = async (id: string, type: string, target: string | null, meta: Record<string, unknown>) => {
    await db`insert into activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata)
             values (${id}::uuid, ${sa}::uuid, ${type}, 'standard', 0, ${target ? 'deal' : null}, ${target}::uuid, ${db.json(meta as any)})`;
  };

  beforeAll(async () => {
    db = await openPg(4);
    clearOwner();
    sa = (await db`select id::text as id from profiles where email like 'fx-sa%@example.invalid' limit 1`)[0]!.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0]!.id;
    stage = randomUUID();
    await db`insert into deal_stages(id, slug, name_tr, display_order, color_hex) values (${stage}::uuid, ${'s7-' + TAG.toLowerCase()}, 'S7', 97, '#000000')`;
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      await db`delete from activity_events where metadata::text like ${'%' + TAG + '%'}`;
      await db`delete from leads where source = ${TAG}`;
      await db`delete from deals where stage_id = ${stage}::uuid`;
      await db`delete from deal_stages where id = ${stage}::uuid`;
      await db`delete from agency_requests where agency_id in (select id from agencies where name = ${TAG})`;
      await db`delete from agencies where name = ${TAG}`;
      await db`delete from booking_extras where note like ${'%' + TAG + '%'}`;
      await db`delete from bookings where notes like ${'%' + TAG + '%'}`;
      await db`delete from extras where name = ${TAG + '-EX'}`;
    } finally {
      await db.end({ timeout: 5 });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════ S7-1
  it('S7-1 incelemecinin senaryosu: Alice\'in fırsatı Bob\'a taşınır, Bob yazar → kvkk(Alice) yalnız Alice dönemini redakte eder, Bob\'un değerleri aynen', async () => {
    const A = randomUUID(); const B = randomUUID(); const dl = randomUUID();
    await mkLead(A, 'ALC'); await mkLead(B, 'BOB');
    await db`insert into deals(id, lead_id, title, stage_id, notes) values (${dl}::uuid, ${A}::uuid, ${'Firsat ALC ' + TAG}, ${stage}::uuid, ${'not ALC tel +90 555 ' + TAG})`;
    // Alice döneminde fırsat olayları (olay eklemesi izlenmez: I satırı yok; created_at dönemi gösterir)
    const e1 = randomUUID(); const e2 = randomUUID(); const e3 = randomUUID();
    await ev(e1, 'note_added', dl, { note: `olay ALC ${TAG}` });
    await ev(e2, 'note_added', dl, { note: `olay ALC ilk ${TAG}` });
    await db`update activity_events set metadata = ${db.json({ note: `olay ALC duzeltme ${TAG}` })} where id = ${e2}::uuid`;
    // taşıma + Bob'un yazması
    await db`update deals set lead_id = ${B}::uuid where id = ${dl}::uuid`;
    await db`update deals set title = ${'Firsat BOB ' + TAG}, notes = ${'not BOB ' + TAG} where id = ${dl}::uuid`;
    await ev(e3, 'note_added', dl, { note: `olay BOB ${TAG}` });
    await db`update activity_events set metadata = ${db.json({ note: `olay BOB 2 ${TAG}` })} where id = ${e3}::uuid`;
    await db`delete from activity_events where id = ${e1}::uuid`;   // D: Alice döneminde yazılmış metadata (created_at)

    const dc = changesOf('deals', dl);
    expect(dc.map((c) => c.op)).toEqual(['I', 'U', 'U']);
    const dry = kvkkJson('leads', A);
    expect(dry.tables.deals).toMatchObject({ keys: 1, rows: 2, values: 4 });         // I (başlık + not) + Bob U eski tarafı
    expect(dry.tables.activity_events).toMatchObject({ rows: 2, values: 3 });        // e1 D + e2 U (iki taraf)
    expect(dry.belirsiz).toMatchObject({ rows: 0, values: 0 });
    const ap = kvkkJson('leads', A, ['-v', 'uygula=1', '-v', 'ref=T7-1']);
    expect({ r: ap.change_rows, v: ap.change_values }).toEqual({ r: dry.change_rows, v: dry.change_values });

    const after = changesOf('deals', dl);
    expect(after[0].new_values).toMatchObject({ title: '[silindi]', notes: '[silindi]', lead_id: A });
    // NEGATİF: Bob'un yazdığı değerler aynen; yalnız Bob güncellemesinin ESKİ tarafı (Alice döneminde yazılmış) gitti
    expect(after[2].old_values).toEqual({ title: '[silindi]', notes: '[silindi]' });
    expect(after[2].new_values).toEqual({ title: `Firsat BOB ${TAG}`, notes: `not BOB ${TAG}` });
    expect(after[2].pii_redacted_cols).toEqual(['notes', 'title']);
    const dText = JSON.stringify(after);
    expect(dText).not.toContain('ALC');
    expect(hist(['activity_events', e1], ['activity_events', e2])).not.toContain('ALC');
    const e3h = hist(['activity_events', e3]);
    expect(e3h).toContain(`olay BOB ${TAG}`);
    expect(e3h).toContain(`olay BOB 2 ${TAG}`);
    expect(e3h).not.toContain('[silindi]');
    expect((await db`select title, notes from deals where id = ${dl}::uuid`)[0]).toEqual({ title: `Firsat BOB ${TAG}`, notes: `not BOB ${TAG}` });

    // Bob için: yalnız Bob dönemi (Bob U yeni tarafı + e3); Alice'in zaten silinmiş değerleri sayılmaz
    const dryB = kvkkJson('leads', B);
    expect(dryB.tables.deals).toMatchObject({ keys: 1, rows: 1, values: 2 });
    expect(dryB.tables.activity_events).toMatchObject({ rows: 1, values: 2 });
    expect(dryB.belirsiz).toMatchObject({ rows: 0, values: 0 });
  });

  it('S7-1 belirsiz: 0025 öncesi oluşmuş fırsat Alice → Bob taşınır; eski not (yazıldığı dönem bilinmiyor) redakte EDİLMEZ, belirsiz sayılır', async () => {
    const A = randomUUID(); const B = randomUUID(); const dl = randomUUID();
    await mkLead(A, 'ALC'); await mkLead(B, 'BOB');
    const seed = su(['-c', `begin; set local session_replication_role = replica;
      insert into public.deals(id, lead_id, title, stage_id, notes) values ('${dl}', '${A}', 'Firsat ONCE ${TAG}', '${stage}', 'not ONCE ${TAG}');
      commit;`], true);
    expect(seed.status, seed.stderr).toBe(0);
    await db`update deals set lead_id = ${B}::uuid where id = ${dl}::uuid`;
    await db`update deals set notes = ${'not BOB2 ' + TAG} where id = ${dl}::uuid`;
    const [, bobU] = changesOf('deals', dl);
    const dry = kvkkJson('leads', A);
    expect(dry.tables.deals).toMatchObject({ keys: 1, rows: 0, values: 0, belirsiz: { rows: 1, values: 1 } });
    expect(dry.belirsiz).toMatchObject({ rows: 1, values: 1 });
    expect(dry.belirsiz.change_ids.deals).toEqual([bobU.id]);
    kvkkJson('leads', A, ['-v', 'uygula=1']);
    const u = changesOf('deals', dl)[1];
    expect(u.old_values).toEqual({ notes: `not ONCE ${TAG}` });                     // eksik bırakıldı (yanlış silme yok)
    expect(u.new_values).toEqual({ notes: `not BOB2 ${TAG}` });
    const log = suJson<any>(`select to_json(k) from audit.kvkk_redaction k order by id desc limit 1`);
    expect(log.detail.belirsiz).toMatchObject({ rows: 1, values: 1 });
    // Bob için: yeni taraf Bob'un, eski taraf yine belirsiz
    const dryB = kvkkJson('leads', B);
    expect(dryB.tables.deals).toMatchObject({ rows: 1, values: 1, belirsiz: { rows: 1, values: 1 } });
  });

  it('S7-1 rezervasyon: ekstra A → B taşınır ve silinir; kvkk(A) B\'nin notunu geçmişte ve arşivde bırakır; acente talebi dönemi belirsiz', async () => {
    const BA = randomUUID(); const BB = randomUUID(); const ex = randomUUID(); const be = randomUUID();
    for (const [id, g] of [[BA, 'GA'], [BB, 'GB']] as const) {
      await db`insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, contact, notes, total_price, status, approval_status)
               values (${id}::uuid, ${alpha}::uuid, '2030-04-01', '10:00', 2, ${`Misafir ${g} ${TAG}`}, ${`${g.toLowerCase()}-${TAG}@example.invalid`},
                       ${`rez ${g} ${TAG}`}, 100, 'confirmed', 'approved')`;
    }
    await db`insert into extras(id, boat_id, name) values (${ex}::uuid, ${alpha}::uuid, ${TAG + '-EX'})`;
    await db`insert into booking_extras(id, booking_id, extra_id, qty, note) values (${be}::uuid, ${BA}::uuid, ${ex}::uuid, 1, ${'ekstra GA ' + TAG})`;
    await db`update booking_extras set booking_id = ${BB}::uuid where id = ${be}::uuid`;
    await db`update booking_extras set note = ${'ekstra GB ' + TAG} where id = ${be}::uuid`;
    await db`delete from booking_extras where id = ${be}::uuid`;                    // D + arşiv (row_data.booking_id = BB)
    // acente talebi: dönüşmeden önce yazılmış (bağ NULL), sonra A'ya, sonra B'ye bağlandı → ilk değerlerin sahibi belirsiz
    const ag = randomUUID(); const ar = randomUUID();
    await db`insert into agencies(id, name) values (${ag}::uuid, ${TAG})`;
    await db`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, contact_info)
             values (${ar}::uuid, ${ag}::uuid, ${alpha}::uuid, '2030-04-01', '10:00', 2, 2, ${'Talep G? ' + TAG}, ${'talep-' + TAG + '@example.invalid'})`;
    await db`update agency_requests set converted_booking_id = ${BA}::uuid where id = ${ar}::uuid`;
    await db`update agency_requests set converted_booking_id = ${BB}::uuid, contact_info = ${'gb2-' + TAG + '@example.invalid'} where id = ${ar}::uuid`;
    const arch = () => suJson<any[]>(`select coalesce(json_agg(d order by id), '[]') from public.deleted_records d
       where table_name = 'booking_extras' and record_id = '${be}'`);
    expect(arch()).toHaveLength(1);
    expect(arch()[0].row_data).toMatchObject({ booking_id: BB, note: `ekstra GB ${TAG}` });

    const dry = kvkkJson('bookings', BA);
    expect(dry.tables.booking_extras).toMatchObject({ keys: 1, rows: 2, values: 2 });   // I + not düzeltmesinin eski tarafı
    expect(dry.archive).toMatchObject({ included: true, rows: 0, values: 0 });
    // Sürüm 8 (S8-3): rezervasyon kökünde acente talebinin yalnız guest_name / notes'u; contact_info (acentenin) sayılmaz →
    // belirsiz yalnız I satırının guest_name'i (Sürüm 7'de contact_info güncellemesiyle 2 satırdı)
    expect(dry.tables.agency_requests).toMatchObject({ keys: 1, rows: 0, belirsiz: { rows: 1, values: 1 } });
    kvkkJson('bookings', BA, ['-v', 'uygula=1']);
    const exH = changesOf('booking_extras', be);
    expect(JSON.stringify(exH)).not.toContain('ekstra GA');
    expect(exH.find((c) => c.op === 'D')!.old_values).toMatchObject({ booking_id: BB, note: `ekstra GB ${TAG}` });
    expect(arch()[0].row_data).toMatchObject({ booking_id: BB, note: `ekstra GB ${TAG}` });   // B'nin arşivi aynen
    const arH = hist(['agency_requests', ar]);
    expect(arH).toContain(`Talep G? ${TAG}`);                                                  // belirsiz → dokunulmadı
    expect(arH).toContain(`gb2-${TAG}@example.invalid`);
    // B için: ekstranın D satırı ve arşivi B'nin
    const dryB = kvkkJson('bookings', BB);
    expect(dryB.tables.booking_extras).toMatchObject({ rows: 2, values: 2 });           // düzeltmenin yeni tarafı + D
    expect(dryB.archive).toMatchObject({ rows: 1, values: 1 });
  });

  // ═══════════════════════════════════════════════════════════════════════════ S7-2
  it('S7-2 e-posta gönderim olayları (target_id yok, metadata.lead_id) geçmişte ve canlıda bulunur; Bob\'un olayı aynen; crm_audit metadata okuyamaz', async () => {
    const A = randomUUID(); const B = randomUUID();
    await mkLead(A, 'ALC'); await mkLead(B, 'BOB');
    const s1 = randomUUID(); const f1 = randomUUID(); const s2 = randomUUID(); const sb = randomUUID();
    await ev(s1, 'email_sent', null, { lead_id: A, template: 't', thread_id: null, resend_message_id: `m-${TAG}`, campaign_id: null });
    await ev(f1, 'email_send_failed', null, { lead_id: A, template: 't', status: 422,
      error: { message: `Invalid to: alc-${TAG}@example.invalid` }, campaign_id: null });
    await ev(s2, 'email_sent', null, { lead_id: A, template: 't2', resend_message_id: `m2-${TAG}` });
    await ev(sb, 'email_send_failed', null, { lead_id: B, error: { message: `Invalid to: bob-${TAG}@example.invalid` } });
    await db`delete from activity_events where id in (${s1}::uuid, ${sb}::uuid)`;
    await db`update activity_events set metadata = metadata || ${db.json({ retried: true })} where id = ${f1}::uuid`;

    const dry = kvkkJson('leads', A);
    expect(dry.tables.activity_events).toMatchObject({ keys: 3, rows: 2, values: 3 });     // s1 D + f1 U iki taraf; s2 geçmişsiz
    expect(dry.canli_kayit_var).toMatchObject({ leads: 1, activity_events: 2 });           // f1 + s2 canlı
    kvkkJson('leads', A, ['-v', 'uygula=1']);
    const h = hist(['activity_events', s1], ['activity_events', f1]);
    expect(h).not.toContain(`alc-${TAG}`);
    expect(h).not.toContain(`m-${TAG}`);
    expect(hist(['activity_events', sb])).toContain(`bob-${TAG}@example.invalid`);
    // dar erişim: metadata sütun grant'i yok; yardımcı yalnız id / sütun adı döndürür, EXECUTE yalnız crm_audit (ve sahibi)
    expect(suJson<boolean>(`select to_json(has_column_privilege('crm_audit', 'public.activity_events', 'metadata', 'select'))`)).toBe(false);
    expect(suJson<boolean>(`select to_json(has_column_privilege('crm_audit', 'public.activity_events', 'created_at', 'select'))`)).toBe(true);
    for (const f of ['audit._kvkk_live_events(uuid)', 'audit._kvkk_live(text,uuid[],text[])']) {
      expect(suJson<boolean>(`select to_json(has_function_privilege('crm_audit', '${f}', 'execute'))`), f).toBe(true);
      expect(suJson<boolean>(`select to_json(has_function_privilege('crm_rest', '${f}', 'execute'))`), f).toBe(false);
      expect(suJson<string>(`select to_json(p.proowner::regrole::text) from pg_proc p where p.oid = '${f}'::regprocedure`), f).toBe('constantine_user');
      expect(suJson<number>(`select count(*) from audit.guarded_object where kind = 'function' and name = '${f}'`), f).toBe(1);
    }
    expect(suJson<string[]>(`select to_json(array_agg(x order by x)) from audit._kvkk_live_events('${A}') x`)).toEqual([f1, s2].sort());
  });

  // ═══════════════════════════════════════════════════════════════════════════ S7-3
  it('S7-3 canlı kayıt uyarısı: önce komut sonra silme → silmenin D satırı ikinci çalıştırmada yakalanır; doğru sırada uyarı yok', async () => {
    const A = randomUUID();
    await mkLead(A, 'ALC', { primary_contact_name: `Kisi ALC ${TAG}` });
    const r0 = kvkk('leads', A);
    const dry = JSON.parse(r0.stdout.trim());
    expect(dry.canli_kayit_var).toEqual({ leads: 1 });
    expect(dry.uyari).toMatch(/önce/i);
    expect(r0.stderr).toMatch(/canlı/);
    const ap = kvkkJson('leads', A, ['-v', 'uygula=1']);                             // ters sıra: önce komut
    expect(ap.canli_kayit_var).toEqual({ leads: 1 });
    expect(suJson<any>(`select to_json(k) from audit.kvkk_redaction k order by id desc limit 1`).detail.canli_kayit_var).toEqual({ leads: 1 });
    await db`delete from leads where id = ${A}::uuid`;                               // sonra silme: tam satır D'ye yazılır
    expect(hist(['leads', A])).toContain(`Kisi ALC ${TAG}`);
    const again = kvkk('leads', A);
    const dry2 = JSON.parse(again.stdout.trim());
    expect(dry2.canli_kayit_var).toBeUndefined();
    expect(again.stderr).not.toMatch(/canlı/);
    expect(dry2.tables.leads).toMatchObject({ rows: 1 });
    kvkkJson('leads', A, ['-v', 'uygula=1']);
    expect(hist(['leads', A])).not.toContain('ALC');
    expect(kvkkJson('leads', A).change_values).toBe(0);
    // runbook metni sırayı söyler
    const ops = readFileSync(KVKK, 'utf8');
    expect(ops).toMatch(/ÖNCE/);
    expect(ops).toContain('canli_kayit_var');
    expect(ops).toContain('belirsiz');
  });
});
