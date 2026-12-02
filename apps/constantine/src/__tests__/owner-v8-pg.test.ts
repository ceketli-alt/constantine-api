/**
 * SPEC-OWNER Sürüm 8 — Sürüm 7 KVKK komutunun (ef03d80) bağımsız inceleme bulguları: gerçek PG.
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh). Kişiler sentetik (@example.invalid, "AYS" / "BOB" / "ALC" etiketleri).
 * PG koşusu --no-file-parallelism. Yazmalar constantine_user ile claim'siz (sistem yazması; sunucu kodu gibi).
 *
 *   S8-1  birleştirilmiş lead: S'nin döneminde yazılmış değerler P'nin çıktısında "belirsiz" sayılır, birlesen_kayitlar
 *         ve diger_kokler S'yi gösterir (Sürüm 7'de sessizce "başkasının" sayılıyordu).
 *   S8-2  canli_kayit_var temizlenebilir: çıktı canlı satırların id'lerini verir (canli_ids); lead ve rezervasyon
 *         silindikten sonra kalan olaylar (hedefi kök ya da fırsatı; booking_deleted) bu id'lerle silinince uyarı gider.
 *   S8-3  rezervasyon kökü acente talebinde yalnız misafir adı ve notu kapsar; acentenin contact_name / contact_info'su
 *         geçmişte kalır, canlı kontrol yalnız o iki alana bakar.
 *   S8-4  0025 öncesi yazılmış olay + üst fırsat 0025 öncesi ve sonra taşınmış → belirsiz (Bob'un notu Alice adına silinmez);
 *         izleme başladıktan sonra yazılmış olay yine doğru köke gider.
 *   S8-5  arşivdeki belirsiz kopyaların deleted_records id'leri çıktıda; runbook'taki elle redaksiyon yolu (crm_audit rolü) çalışır.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, OPS, su, suJson, clearOwner } from './owner-pg-helpers.js';

const TAG = `S8${randomUUID().slice(0, 6)}`;
const KVKK = path.join(OPS, 'kvkk-redact.sql');

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 8: Sürüm 7 KVKK inceleme bulguları (gerçek PG)', () => {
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
  const mkLead = async (id: string, who: string) => {
    await db`insert into leads ${db({ id, type: 'other', segment: 'other', company_name: `${TAG} Firma ${who}`, source: TAG,
      primary_contact_email: `${who.toLowerCase()}-${TAG}@example.invalid`, notes: `lead not ${who}` })}`;
  };
  const ev = async (id: string, type: string, ttype: string | null, target: string | null, meta: Record<string, unknown>) => {
    await db`insert into activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata)
             values (${id}::uuid, ${sa}::uuid, ${type}, 'standard', 0, ${ttype}, ${target}::uuid, ${db.json(meta as any)})`;
  };
  const mkBooking = async (id: string, g: string) => {
    await db`insert into bookings(id, boat_id, date, start_time, duration_hours, guest_name, contact, notes, total_price, status, approval_status)
             values (${id}::uuid, ${alpha}::uuid, '2030-05-01', '10:00', 2, ${`Misafir ${g} ${TAG}`}, ${`${g.toLowerCase()}-${TAG}@example.invalid`},
                     ${`rez ${g} ${TAG}`}, 100, 'confirmed', 'approved')`;
  };

  beforeAll(async () => {
    db = await openPg(4);
    clearOwner();
    sa = (await db`select id::text as id from profiles where email like 'fx-sa%@example.invalid' limit 1`)[0]!.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0]!.id;
    stage = randomUUID();
    await db`insert into deal_stages(id, slug, name_tr, display_order, color_hex) values (${stage}::uuid, ${'s8-' + TAG.toLowerCase()}, 'S8', 96, '#000000')`;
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

  // ═══════════════════════════════════════════════════════════════════════════ S8-1
  it('S8-1 birleştirilmiş lead: S → P birleşir, P silinir; kvkk(P) S döneminin değerlerini belirsiz sayar ve S\'yi gösterir; kvkk(S) onları siler', async () => {
    const S = randomUUID(); const P = randomUUID(); const dl = randomUUID(); const note = randomUUID(); const mg = randomUUID();
    await mkLead(S, 'AYS'); await mkLead(P, 'AYP');
    await db`insert into deals(id, lead_id, title, stage_id, notes) values (${dl}::uuid, ${S}::uuid, ${'Firsat AYS tel 555 ' + TAG}, ${stage}::uuid, ${'AYS ozel not ' + TAG})`;
    await ev(note, 'manual_note', 'lead', S, { note: `AYS not ${TAG}`, manual: true });
    // FE mergeLeads sırası: olaylar, fırsat, lead_merged olayı, S silinir
    await db`update activity_events set target_id = ${P}::uuid where target_type = 'lead' and target_id = ${S}::uuid`;
    await db`update deals set lead_id = ${P}::uuid where id = ${dl}::uuid`;
    await ev(mg, 'lead_merged', 'lead', P, { from: S, into: P, transferred: { deal: 'transferred' }, merged_at: new Date().toISOString(), tag: TAG });
    await db`delete from leads where id = ${S}::uuid`;
    // sonra P uygulamadan silinir (fırsat basamaklı silinir)
    await db`delete from leads where id = ${P}::uuid`;
    expect(changesOf('deals', dl).map((c) => c.op)).toEqual(['I', 'U', 'D']);

    const dry = kvkkJson('leads', P);
    // S döneminde yazılmış başlık + not: I yeni tarafı ve D eski tarafı → belirsiz (sessizce atlanmaz)
    expect(dry.tables.deals).toMatchObject({ keys: 1, rows: 0, values: 0, belirsiz: { rows: 2, values: 4 } });
    expect(dry.belirsiz.change_ids.deals).toHaveLength(2);
    expect(dry.birlesen_kayitlar).toEqual([S]);
    expect(dry.diger_kokler).toEqual({ leads: [S] });
    expect(dry.uyari).toMatch(/birle/i);
    // P'nin uygulaması S'nin değerine dokunmaz
    kvkkJson('leads', P, ['-v', 'uygula=1']);
    expect(hist(['deals', dl])).toContain(`AYS ozel not ${TAG}`);
    // gösterilen S için çalıştırma onları ve S'nin kendi geçmişini siler
    const dryS = kvkkJson('leads', S);
    expect(dryS.tables.deals).toMatchObject({ rows: 2, values: 4 });
    expect(dryS.tables.leads.rows).toBeGreaterThan(0);
    kvkkJson('leads', S, ['-v', 'uygula=1']);
    expect(hist(['deals', dl], ['leads', S])).not.toContain('AYS');
    const again = kvkkJson('leads', P);
    expect(again.tables.deals.belirsiz).toBeUndefined();
    // yeni yardımcı: yalnız id döndürür, constantine_user'a ait, EXECUTE yalnız crm_audit, korunan nesne
    const f = 'audit._kvkk_live_merged(uuid)';
    expect(suJson<boolean>(`select to_json(has_function_privilege('crm_audit', '${f}', 'execute'))`)).toBe(true);
    expect(suJson<boolean>(`select to_json(has_function_privilege('crm_rest', '${f}', 'execute'))`)).toBe(false);
    expect(suJson<string>(`select to_json(p.proowner::regrole::text) from pg_proc p where p.oid = '${f}'::regprocedure`)).toBe('constantine_user');
    expect(suJson<number>(`select count(*) from audit.guarded_object where kind = 'function' and name = '${f}'`)).toBe(1);
    expect(suJson<string[]>(`select to_json(array_agg(x::text)) from audit._kvkk_live_merged('${P}') x`)).toEqual([S]);
  });

  // ═══════════════════════════════════════════════════════════════════════════ S8-2
  it('S8-2 canli_kayit_var temizlenebilir: lead silindikten sonra kalan olayların id\'leri çıktıda; o id\'ler silinince uyarı gider', async () => {
    const L = randomUUID(); const dl = randomUUID();
    await mkLead(L, 'ALC');
    await db`insert into deals(id, lead_id, title, stage_id, notes) values (${dl}::uuid, ${L}::uuid, ${'Firsat ALC ' + TAG}, ${stage}::uuid, ${'not ALC ' + TAG})`;
    const eL = randomUUID(); const eD = randomUUID(); const eM = randomUUID();
    await ev(eL, 'manual_note', 'lead', L, { note: `ALC not ${TAG}`, manual: true });
    await ev(eD, 'manual_note', 'deal', dl, { note: `ALC arama ${TAG}`, manual: true });
    await ev(eM, 'email_sent', null, null, { lead_id: L, template: 't', resend_message_id: `m-${TAG}` });
    await db`delete from leads where id = ${L}::uuid`;                 // uygulama gibi: düz DELETE (olaylarda FK yok)
    const dry = kvkkJson('leads', L);
    expect(dry.canli_kayit_var).toEqual({ activity_events: 3 });
    expect([...dry.canli_ids.activity_events].sort()).toEqual([eL, eD, eM].sort());
    expect(dry.uyari).toContain('canli_ids');
    // Sürüm 7 runbook'unun komutu (metadata.lead_id) yetmiyordu: hedefi lead / fırsat olan olaylar kalıyordu
    su(['-c', `delete from public.activity_events where id in (${dry.canli_ids.activity_events.map((x: string) => `'${x}'`).join(',')})`]);
    const dry2 = kvkkJson('leads', L);
    expect(dry2.canli_kayit_var).toBeUndefined();
    expect(dry2.canli_ids).toBeUndefined();
    expect(dry2.tables.activity_events).toMatchObject({ rows: 3, values: 3 });   // silmenin D satırları kapsanır
    kvkkJson('leads', L, ['-v', 'uygula=1']);
    expect(hist(['activity_events', eL], ['activity_events', eD], ['activity_events', eM])).not.toContain('ALC');

    // rezervasyon: silme tetikleyicisinin yazdığı booking_deleted (hedef = rezervasyon, metadata.guest_name)
    const BK = randomUUID();
    await mkBooking(BK, 'GK');
    const bc = randomUUID(); const bd = randomUUID();
    // olay eklemesi izlenmez; rozet tetikleyicisi (fikstürde rozet tablosu boş) atlansın diye replica ile
    const evRep = (id: string, type: string, meta: Record<string, unknown>) => {
      const r = su(['-c', `begin; set local session_replication_role = replica;
        insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata)
        values ('${id}', '${sa}', '${type}', 'standard', 0, 'booking', '${BK}', '${JSON.stringify(meta)}'); commit;`], true);
      expect(r.status, r.stderr).toBe(0);
    };
    evRep(bc, 'booking_created', { guest_name: `Misafir GK ${TAG}` });
    await db`delete from bookings where id = ${BK}::uuid`;
    evRep(bd, 'booking_deleted', { guest_name: `Misafir GK ${TAG}`, date: '2030-05-01' });
    const dryB = kvkkJson('bookings', BK);
    expect(dryB.canli_kayit_var).toEqual({ activity_events: 2 });
    expect([...dryB.canli_ids.activity_events].sort()).toEqual([bc, bd].sort());
    su(['-c', `delete from public.activity_events where id in (${dryB.canli_ids.activity_events.map((x: string) => `'${x}'`).join(',')})`]);
    expect(kvkkJson('bookings', BK).canli_kayit_var).toBeUndefined();
    // runbook metni hedefi kök olan olayları ve canli_ids'i anlatır
    const ops = readFileSync(KVKK, 'utf8');
    expect(ops).toContain('canli_ids');
    expect(ops).toContain('booking_deleted');
  });

  // ═══════════════════════════════════════════════════════════════════════════ S8-3
  it('S8-3 rezervasyon kökü: acente talebinin contact_name / contact_info\'su (acentenin) silinmez; canlı kontrol yalnız misafir adı ve nota bakar', async () => {
    const BK = randomUUID(); const ag = randomUUID(); const ar = randomUUID();
    await mkBooking(BK, 'GR');
    await db`insert into agencies(id, name) values (${ag}::uuid, ${TAG})`;
    await db`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, notes, contact_name, contact_info)
             values (${ar}::uuid, ${ag}::uuid, ${alpha}::uuid, '2030-05-01', '10:00', 2, 2, ${'Misafir GR ' + TAG}, ${'talep notu GR ' + TAG},
                     ${'Acente Personeli ' + TAG}, ${'+90 532 000 ' + TAG})`;
    await db`update agency_requests set converted_booking_id = ${BK}::uuid, status = 'converted' where id = ${ar}::uuid`;
    await db`delete from bookings where id = ${BK}::uuid`;             // FK: converted_booking_id → NULL
    const dry = kvkkJson('bookings', BK);
    // I satırı: guest_name + notes (2); contact_* sayılmaz
    expect(dry.tables.agency_requests).toMatchObject({ keys: 1, rows: 1, values: 2 });
    expect(dry.canli_kayit_var).toEqual({ agency_requests: 1 });
    expect(dry.canli_ids.agency_requests).toEqual([ar]);
    kvkkJson('bookings', BK, ['-v', 'uygula=1']);
    const h = hist(['agency_requests', ar]);
    expect(h).not.toContain('Misafir GR');
    expect(h).not.toContain('talep notu GR');
    expect(h).toContain(`Acente Personeli ${TAG}`);                     // acentenin verisi geçmişte aynen
    expect(h).toContain(`+90 532 000 ${TAG}`);
    // canlıda yalnız misafir alanları boşaltılır; acentenin alanları dururken uyarı gider
    await db`update agency_requests set guest_name = null, notes = null where id = ${ar}::uuid`;
    const dry2 = kvkkJson('bookings', BK);
    expect(dry2.canli_kayit_var).toBeUndefined();
    expect(dry2.tables.agency_requests).toMatchObject({ rows: 1, values: 2 });  // boşaltmanın eski tarafı
    // kökü acente talebi olan çalıştırma tüm alanları kapsar (değişmedi)
    expect(kvkkJson('agency_requests', ar).tables.agency_requests.values).toBeGreaterThanOrEqual(2);
  });

  // ═══════════════════════════════════════════════════════════════════════════ S8-4
  it('S8-4 iç içe bağ, 0025 öncesi: fırsat Bob → Alice (izlenmeden), olay Bob döneminde yazıldı; Alice → Carol sonrası kvkk(Alice) olayı silmez, belirsiz sayar', async () => {
    const A = randomUUID(); const B = randomUUID(); const C = randomUUID(); const dl = randomUUID(); const e = randomUUID();
    await mkLead(A, 'ALC'); await mkLead(B, 'BOB'); await mkLead(C, 'CRL');
    const seed = su(['-c', `begin; set local session_replication_role = replica;
      insert into public.deals(id, lead_id, title, stage_id) values ('${dl}', '${B}', 'Firsat ONCE ${TAG}', '${stage}');
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata, created_at)
        values ('${e}', '${sa}', 'manual_note', 'standard', 0, 'deal', '${dl}', '{"note":"BOB ozel bilgi 0532 ${TAG}"}', now() - interval '20 days');
      update public.deals set lead_id = '${A}' where id = '${dl}';
      commit;`], true);
    expect(seed.status, seed.stderr).toBe(0);
    // izleme açık: Alice döneminde (izlenen bir fırsat yazması sonrası) yazılmış ikinci olay → Alice'in
    const dx = randomUUID();
    await db`insert into deals(id, lead_id, title, stage_id) values (${dx}::uuid, ${C}::uuid, ${'Firsat CRL ' + TAG}, ${stage}::uuid)`;
    const e2 = randomUUID();
    await ev(e2, 'manual_note', 'deal', dl, { note: `ALC izlenen ${TAG}` });
    await db`update deals set lead_id = ${C}::uuid where id = ${dl}::uuid`;
    await db`delete from activity_events where id in (${e}::uuid, ${e2}::uuid)`;
    const dE = changesOf('activity_events', e).find((c) => c.op === 'D')!;
    const dry = kvkkJson('leads', A);
    expect(dry.tables.activity_events).toMatchObject({ rows: 1, values: 1, belirsiz: { rows: 1, values: 1 } });
    expect(dry.belirsiz.change_ids.activity_events).toEqual([dE.id]);
    kvkkJson('leads', A, ['-v', 'uygula=1']);
    expect(hist(['activity_events', e])).toContain(`BOB ozel bilgi 0532 ${TAG}`);   // Bob'un notu Alice adına silinmedi
    expect(hist(['activity_events', e2])).not.toContain('ALC izlenen');
  });

  // ═══════════════════════════════════════════════════════════════════════════ S8-5
  it('S8-5 arşiv belirsizi: deleted_records id\'leri çıktıda; runbook\'taki elle yol (crm_audit rolü) çalışır, düz postgres reddedilir', async () => {
    const BA = randomUUID(); const BB = randomUUID(); const ex = randomUUID(); const be = randomUUID();
    await mkBooking(BA, 'GA'); await mkBooking(BB, 'GB');
    await db`insert into extras(id, boat_id, name) values (${ex}::uuid, ${alpha}::uuid, ${TAG + '-EX'})`;
    const seed = su(['-c', `begin; set local session_replication_role = replica;
      insert into public.booking_extras(id, booking_id, extra_id, qty, note) values ('${be}', '${BA}', '${ex}', 1, 'ekstra ONCE ${TAG}');
      commit;`], true);
    expect(seed.status, seed.stderr).toBe(0);
    await db`update booking_extras set booking_id = ${BB}::uuid where id = ${be}::uuid`;
    await db`delete from booking_extras where id = ${be}::uuid`;
    const drId = suJson<number>(`select to_json(id) from public.deleted_records where table_name = 'booking_extras' and record_id = '${be}'`);
    const dry = kvkkJson('bookings', BA);
    expect(dry.archive).toMatchObject({ included: true, rows: 0, values: 0, belirsiz: { rows: 1, values: 1, ids: [drId] } });
    // düz postgres arşivi değiştiremez (bekçi crm_audit ister)
    const plain = su(['-c', `begin; select set_config('audit.kvkk_redacting', '1', true);
      update public.deleted_records set row_data = row_data || '{"note":"[silindi]"}' where id = ${drId}; commit;`], true);
    expect(plain.status).not.toBe(0);
    expect(plain.stderr).toMatch(/değiştirilemez/);
    // runbook yolu: set local role crm_audit
    const ok = su(['-c', `begin; set local role crm_audit; select set_config('audit.kvkk_redacting', '1', true);
      update public.deleted_records set row_data = row_data || '{"note":"[silindi]"}' where id = ${drId}; commit;`], true);
    expect(ok.status, ok.stderr).toBe(0);
    expect(suJson<any>(`select row_data from public.deleted_records where id = ${drId}`).note).toBe('[silindi]');
    // aynı yolla başka değişiklik yine reddedilir
    const bad = su(['-c', `begin; set local role crm_audit; select set_config('audit.kvkk_redacting', '1', true);
      update public.deleted_records set row_data = row_data || '{"qty":9}' where id = ${drId}; commit;`], true);
    expect(bad.status).not.toBe(0);
    expect(kvkkJson('bookings', BA).archive.belirsiz).toBeUndefined();
  });
});
