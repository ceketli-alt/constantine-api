/**
 * SPEC-OWNER Sürüm 9 — Sürüm 8 KVKK komutunun (cf38f43) bağımsız inceleme bulguları: gerçek PG.
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh). Kişiler sentetik (@example.invalid; "SEC" / "PRI" / "GST" etiketleri).
 * PG koşusu --no-file-parallelism. Yazmalar constantine_user ile claim'siz (sistem yazması; sunucu kodu gibi).
 *
 *   S9-1  birleşen lead'in yazışması / e-postası / kampanya hedefi (yalnız silmesi izlenen tablolar): taşıma iz bırakmaz;
 *         birleşmeden önce oluşmuş satırların değeri birincilin çalıştırmasında belirsiz (silinmez), sonra oluşan silinir.
 *   S9-2  0025 öncesi birleştirmeyle taşınmış fırsat ve olay: tek gözlem birincil gösterse de birleşmeden önce oluşmuşsa
 *         belirsiz; birleşmeden sonra yazılmış olay yine silinir.
 *   S9-3  acente talebinden dönüşen rezervasyonun contact'ı acentenin telefonu: belirsiz (geçmişte ve arşivde silinmez).
 *   S9-4  kökü acente talebi olan çalıştırma dönüştüğü rezervasyonu gösterir (donustugu_rezervasyon + uyarı).
 *   S9-5  kökü birleştirilmiş (ikincil) lead olan çalıştırma birleştiği lead'leri gösterir (birlestigi_kayitlar, zincirleme).
 *   S9-6  arşiv yazması: deleted_records'a constantine_user'ın eklediği tetikleyici / kural / kısıt varsa komut reddeder
 *         (crm_audit yetkisiyle kod çalışmaz); elle arşiv yolu da aynı kontrolle tek fonksiyondan.
 *   S9-7  canlı temizlik postgres değil constantine_user oturumuyla (ops/kvkk-canli-temizle.sql); postgres reddedilir.
 *   S9-8  bağ aramaları audit.change'in KVKK bağ indeksini kullanır (tablo boyu taranmaz).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type postgres from 'postgres';
import { openPg, PG_URL } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED, OPS, su, suJson, clearOwner, commitAs } from './owner-pg-helpers.js';

const TAG = `S9${randomUUID().slice(0, 6)}`;
const KVKK = path.join(OPS, 'kvkk-redact.sql');
const CANLI = path.join(OPS, 'kvkk-canli-temizle.sql');

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER Sürüm 9: Sürüm 8 KVKK inceleme bulguları (gerçek PG)', () => {
  let db: postgres.Sql;
  let sa = '';
  let alpha = '';
  let stage = '';

  const kvkk = (table: string, id: string, extra: string[] = [], allowFail = false) =>
    su(['-At', '-v', `tablo=${table}`, '-v', `id=${id}`, ...extra, '-f', KVKK], allowFail);
  const kvkkJson = (table: string, id: string, extra: string[] = []) => JSON.parse(kvkk(table, id, extra).stdout.trim());
  const changesOf = (table: string, key: string) =>
    suJson<any[]>(`select coalesce(json_agg(c order by id), '[]') from audit.change c where table_name = '${table}' and row_key = '${key}'`);
  const hist = (...pairs: Array<[string, string]>) => JSON.stringify(pairs.flatMap(([t, k]) => changesOf(t, k)));
  const dOf = (table: string, key: string) => changesOf(table, key).find((c) => c.op === 'D')!.id as number;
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
             values (${id}::uuid, ${alpha}::uuid, '2030-06-01', '10:00', 2, ${`Misafir ${g} ${TAG}`}, ${`${g.toLowerCase()}-${TAG}@example.invalid`},
                     ${`rez ${g} ${TAG}`}, 100, 'confirmed', 'approved')`;
  };
  /** FE mergeLeads sırası (src/sales/lib/leads.ts): olaylar, yazışmalar, kampanya hedefleri, fırsat → P; lead_merged; S silinir. */
  const merge = async (P: string, S: string, mg: string) => {
    await db`update activity_events set target_id = ${P}::uuid where target_type = 'lead' and target_id = ${S}::uuid`;
    await db`update email_threads set lead_id = ${P}::uuid where lead_id = ${S}::uuid`;
    await db`update campaign_targets set lead_id = ${P}::uuid where lead_id = ${S}::uuid`;
    await db`update deals set lead_id = ${P}::uuid where lead_id = ${S}::uuid`;
    await ev(mg, 'lead_merged', 'lead', P, { from: S, into: P, transferred: { threads: 1 }, merged_at: new Date().toISOString(), tag: TAG });
    await db`delete from leads where id = ${S}::uuid`;
  };
  /** Acente talebi + FE onay yolu (public._rpc0020_approve_agency_request; contact = acentenin telefonu). */
  const agencyBooking = async (g: string) => {
    const ag = randomUUID(); const ar = randomUUID();
    await db`insert into agencies(id, name, phone) values (${ag}::uuid, ${TAG}, ${'+90 212 000 ' + TAG})`;
    await db`insert into agency_requests(id, agency_id, boat_id, date, start_time, duration_hours, guest_count, guest_name, notes, contact_name, contact_info)
             values (${ar}::uuid, ${ag}::uuid, ${alpha}::uuid, '2030-06-02', '10:00', 2, 2, ${`Misafir ${g} ${TAG}`}, ${`${g} tel 555 alerji ${TAG}`},
                     ${'Acente Personeli ' + TAG}, ${'acente-' + TAG + '@example.invalid'})`;
    const rows = await commitAs(db, sa, (tx: any) => tx`select public._rpc0020_approve_agency_request(${ar}::uuid, 100, null, ${sa}::uuid)::text as id`);
    return { ag, ar, bk: (rows as any[])[0].id as string };
  };

  beforeAll(async () => {
    db = await openPg(4);
    clearOwner();
    sa = (await db`select id::text as id from profiles where email like 'fx-sa%@example.invalid' limit 1`)[0]!.id;
    alpha = (await db`select id::text as id from boats where name = 'FX-ALPHA'`)[0]!.id;
    stage = randomUUID();
    await db`insert into deal_stages(id, slug, name_tr, display_order, color_hex) values (${stage}::uuid, ${'s9-' + TAG.toLowerCase()}, 'S9', 95, '#000000')`;
  });

  afterAll(async () => {
    if (!OWNER_PG_ENABLED) return;
    try {
      await db`delete from activity_events where metadata::text like ${'%' + TAG + '%'}`;
      await db`delete from leads where source = ${TAG}`;
      await db`delete from campaigns where name = ${TAG}`;
      await db`delete from deals where stage_id = ${stage}::uuid`;
      await db`delete from deal_stages where id = ${stage}::uuid`;
      await db`delete from agency_requests where agency_id in (select id from agencies where name = ${TAG})`;
      await db`delete from bookings where notes like ${'%' + TAG + '%'} or guest_name like ${'%' + TAG + '%'}`;
      await db`delete from agencies where name = ${TAG}`;
    } finally {
      await db.end({ timeout: 5 });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-1
  it('S9-1 birleşen lead\'in yazışması, e-postası ve kampanya hedefi (yalnız silmesi izlenen) P\'nin çalıştırmasında belirsiz; P\'nin sonraki yazışması silinir', async () => {
    const S = randomUUID(); const P = randomUUID(); const T = randomUUID(); const M = randomUUID(); const camp = randomUUID(); const CT = randomUUID();
    await mkLead(S, 'SEC'); await mkLead(P, 'PRI');
    await db`insert into email_threads(id, lead_id, subject) values (${T}::uuid, ${S}::uuid, ${'SEC konusu ' + TAG})`;
    await db`insert into email_messages(id, thread_id, direction, from_email, from_name, to_email, subject, body_text)
             values (${M}::uuid, ${T}::uuid, 'inbound', ${'sec-' + TAG + '@example.invalid'}, ${'SEC Kisi ' + TAG}, ${'info@example.invalid'},
                     ${'SEC konusu ' + TAG}, ${'SEC kisinin mesaji tel 555 ' + TAG})`;
    await db`insert into campaigns(id, name) values (${camp}::uuid, ${TAG})`;
    await db`insert into campaign_targets(id, campaign_id, lead_id, subject_override, body_text_override)
             values (${CT}::uuid, ${camp}::uuid, ${S}::uuid, ${'Sayin SEC ' + TAG}, ${'Sayin SEC Kisi ' + TAG})`;
    await merge(P, S, randomUUID());
    // birleşmeden SONRA P'nin kendi yazışması
    const T2 = randomUUID(); const M2 = randomUUID();
    await db`insert into email_threads(id, lead_id, subject) values (${T2}::uuid, ${P}::uuid, ${'PRI konusu ' + TAG})`;
    await db`insert into email_messages(id, thread_id, direction, from_email, to_email, subject, body_text)
             values (${M2}::uuid, ${T2}::uuid, 'outbound', ${'info@example.invalid'}, ${'pri-' + TAG + '@example.invalid'}, ${'PRI konusu ' + TAG}, ${'PRI govde ' + TAG})`;
    await db`delete from leads where id = ${P}::uuid`;                 // basamaklı: yazışmalar, e-postalar, kampanya hedefi D satırı
    expect(changesOf('email_threads', T).map((c) => c.op)).toEqual(['D']);

    const dry = kvkkJson('leads', P);
    expect(dry.birlesen_kayitlar).toEqual([S]);
    expect(dry.tables.email_threads).toMatchObject({ keys: 2, rows: 1, values: 1, belirsiz: { rows: 1, values: 1 } });
    expect(dry.tables.email_messages).toMatchObject({ keys: 2, rows: 1, values: 4, belirsiz: { rows: 1, values: 5 } });
    expect(dry.tables.campaign_targets).toMatchObject({ keys: 1, rows: 0, values: 0, belirsiz: { rows: 1, values: 2 } });
    expect(dry.belirsiz.change_ids.email_threads).toEqual([dOf('email_threads', T)]);
    expect(dry.belirsiz.change_ids.email_messages).toEqual([dOf('email_messages', M)]);
    expect(dry.belirsiz.change_ids.campaign_targets).toEqual([dOf('campaign_targets', CT)]);
    expect(dry.uyari).toMatch(/belirsiz/);
    kvkkJson('leads', P, ['-v', 'uygula=1']);
    const hS = hist(['email_threads', T], ['email_messages', M], ['campaign_targets', CT]);
    expect(hS).toContain(`SEC kisinin mesaji tel 555 ${TAG}`);           // S'nin verisi P adına silinmedi
    expect(hS).toContain(`sec-${TAG}@example.invalid`);
    expect(hS).toContain(`Sayin SEC Kisi ${TAG}`);
    expect(hist(['email_threads', T2], ['email_messages', M2])).not.toContain('PRI');   // P'nin kendi yazışması silindi
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-2
  it('S9-2 0025 öncesi birleştirme: taşınmış fırsat ve not olayı tek gözlemle birincili gösterse de belirsiz; birleşmeden sonraki olay silinir', async () => {
    const S = randomUUID(); const P = randomUUID(); const dl = randomUUID(); const eS = randomUUID(); const eP = randomUUID(); const mg = randomUUID();
    await mkLead(S, 'SEC'); await mkLead(P, 'PRI');
    // 0025 öncesi (izlenmeyen yazmalar): S'nin fırsatı ve notu, FE birleştirmesi, birleşmeden sonra P'nin notu
    const seed = su(['-c', `begin; set local session_replication_role = replica;
      insert into public.deals(id, lead_id, title, stage_id, notes, created_at)
        values ('${dl}', '${S}', 'SEC firsat tel 555 ${TAG}', '${stage}', 'SEC kisinin ozel notu ${TAG}', now() - interval '30 days');
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata, created_at)
        values ('${eS}', '${sa}', 'manual_note', 'standard', 0, 'lead', '${S}', '{"note":"SEC ile gorusme cep 555 ${TAG}","manual":true}', now() - interval '30 days');
      update public.activity_events set target_id = '${P}' where target_type = 'lead' and target_id = '${S}';
      update public.deals set lead_id = '${P}' where lead_id = '${S}';
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata, created_at)
        values ('${mg}', '${sa}', 'lead_merged', 'standard', 0, 'lead', '${P}', '{"from":"${S}","into":"${P}","tag":"${TAG}"}', now() - interval '20 days');
      delete from public.leads where id = '${S}';
      insert into public.activity_events(id, user_id, event_type, category, points, target_type, target_id, metadata, created_at)
        values ('${eP}', '${sa}', 'manual_note', 'standard', 0, 'lead', '${P}', '{"note":"PRI sonraki not ${TAG}","manual":true}', now() - interval '10 days');
      commit;`], true);
    expect(seed.status, seed.stderr).toBe(0);
    // 0025 sonrası: P uygulamadan silinir (fırsat basamaklı), kalan notlar silinir
    await db`delete from leads where id = ${P}::uuid`;
    await db`delete from activity_events where id in (${eS}::uuid, ${eP}::uuid)`;
    expect(changesOf('deals', dl).map((c) => c.op)).toEqual(['D']);

    const dry = kvkkJson('leads', P);
    expect(dry.birlesen_kayitlar).toEqual([S]);
    expect(dry.tables.deals).toMatchObject({ keys: 1, rows: 0, values: 0, belirsiz: { rows: 1, values: 2 } });
    expect(dry.tables.activity_events).toMatchObject({ rows: 1, values: 1, belirsiz: { rows: 1, values: 1 } });
    expect(dry.belirsiz.change_ids.activity_events).toEqual([dOf('activity_events', eS)]);
    kvkkJson('leads', P, ['-v', 'uygula=1']);
    expect(hist(['deals', dl])).toContain(`SEC kisinin ozel notu ${TAG}`);
    expect(hist(['activity_events', eS])).toContain(`SEC ile gorusme cep 555 ${TAG}`);
    expect(hist(['activity_events', eP])).not.toContain('PRI sonraki not');
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-3
  it('S9-3 acente talebinden dönüşen rezervasyon: contact (acentenin telefonu) geçmişte ve arşivde belirsiz, misafir adı ve not silinir', async () => {
    const { bk } = await agencyBooking('GSTA');
    expect((await db`select contact from bookings where id = ${bk}::uuid`)[0]!.contact).toBe(`+90 212 000 ${TAG}`);
    await db`delete from bookings where id = ${bk}::uuid`;             // uygulama gibi; arşive kopya
    const drId = suJson<number>(`select to_json(id) from public.deleted_records where table_name = 'bookings' and record_id = '${bk}'`);
    const dry = kvkkJson('bookings', bk);
    expect(dry.tables.bookings.belirsiz).toBeDefined();
    expect(dry.tables.bookings.belirsiz.values).toBe(dry.tables.bookings.belirsiz.rows);   // satır başına yalnız contact
    expect(dry.archive).toMatchObject({ rows: 1, belirsiz: { rows: 1, values: 1, ids: [drId] } });
    kvkkJson('bookings', bk, ['-v', 'uygula=1']);
    const h = hist(['bookings', bk]);
    expect(h).toContain(`+90 212 000 ${TAG}`);                          // acentenin telefonu kaldı
    expect(h).not.toContain('Misafir GSTA');
    expect(h).not.toContain('GSTA tel 555');
    const arch = suJson<any>(`select row_data from public.deleted_records where id = ${drId}`);
    expect(arch.contact).toBe(`+90 212 000 ${TAG}`);
    expect(arch.guest_name).toBe('[silindi]');
    // acenteden gelmeyen rezervasyonda contact yine silinir (değişmedi)
    const B2 = randomUUID();
    await mkBooking(B2, 'GSTB');
    await db`delete from bookings where id = ${B2}::uuid`;
    const d2 = kvkkJson('bookings', B2);
    expect(d2.tables.bookings.belirsiz).toBeUndefined();
    expect(d2.archive.belirsiz).toBeUndefined();
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-4
  it('S9-4 kökü acente talebi: dönüştüğü rezervasyon çıktıda (donustugu_rezervasyon + uyarı), talep canlıyken de silindikten sonra da', async () => {
    const { ar, bk } = await agencyBooking('GSTC');
    const live = kvkkJson('agency_requests', ar);
    expect(live.donustugu_rezervasyon).toEqual([bk]);
    expect(live.uyari).toContain('tablo=bookings');
    await db`delete from agency_requests where id = ${ar}::uuid`;      // runbook: talep silinir
    const r = kvkk('agency_requests', ar);
    expect(r.stderr).toMatch(/rezervasyon/i);                           // WARNING
    const dry = JSON.parse(r.stdout.trim());
    expect(dry.donustugu_rezervasyon).toEqual([bk]);
    expect(dry.uyari).toContain(bk);
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-5
  it('S9-5 kökü ikincil lead: birleştiği lead\'ler çıktıda (birlestigi_kayitlar, zincirleme), olay silinmiş olsa da', async () => {
    const S = randomUUID(); const P = randomUUID(); const Q = randomUUID(); const T = randomUUID(); const mg1 = randomUUID(); const mg2 = randomUUID();
    await mkLead(S, 'SEC'); await mkLead(P, 'PRI'); await mkLead(Q, 'QUA');
    await db`insert into email_threads(id, lead_id, subject) values (${T}::uuid, ${S}::uuid, ${'SEC konusu ' + TAG})`;
    await merge(P, S, mg1);
    let dry = kvkkJson('leads', S);
    expect(dry.birlestigi_kayitlar).toEqual([P]);
    expect(dry.uyari).toMatch(/birle/i);
    await merge(Q, P, mg2);                                              // zincir: S → P → Q
    dry = kvkkJson('leads', S);
    expect([...dry.birlestigi_kayitlar].sort()).toEqual([P, Q].sort());
    await db`delete from activity_events where id in (${mg1}::uuid, ${mg2}::uuid)`;   // olaylar silinse de geçmişin D satırından
    const r = kvkk('leads', S);
    expect(r.stderr).toMatch(/birle/i);
    expect([...JSON.parse(r.stdout.trim()).birlestigi_kayitlar].sort()).toEqual([P, Q].sort());
    // yeni yardımcılar: yalnız id / zaman döndürür, constantine_user'a ait, EXECUTE yalnız crm_audit, korunan nesne
    for (const f of ['audit._kvkk_live_merged_into(uuid)', 'audit._kvkk_live_merged_at(uuid)']) {
      expect(suJson<boolean>(`select to_json(has_function_privilege('crm_audit', '${f}', 'execute'))`)).toBe(true);
      expect(suJson<boolean>(`select to_json(has_function_privilege('crm_rest', '${f}', 'execute'))`)).toBe(false);
      expect(suJson<string>(`select to_json(p.proowner::regrole::text) from pg_proc p where p.oid = '${f}'::regprocedure`)).toBe('constantine_user');
      expect(suJson<number>(`select count(*) from audit.guarded_object where kind = 'function' and name = '${f}'`)).toBe(1);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-6
  it('S9-6 arşiv yazması: deleted_records\'a eklenmiş tetikleyici / kural / kısıt varken komut reddeder, crm_audit yetkisiyle kod çalışmaz', async () => {
    const BK = randomUUID();
    await mkBooking(BK, 'GSTD');
    await db`delete from bookings where id = ${BK}::uuid`;
    const drId = suJson<number>(`select to_json(id) from public.deleted_records where table_name = 'bookings' and record_id = '${BK}'`);
    const fn = `zz9_probe_${TAG.toLowerCase()}`;
    const trg = `aa_zz9_${TAG.toLowerCase()}`;
    // constantine_user (tablo sahibi) kendi tablosuna tetikleyici ekler: crm_audit olarak çalışırsa yetki alır, sahip yazar
    await db.unsafe(`create function public.${fn}() returns trigger language plpgsql as $f$
      begin
        if current_user = 'crm_audit' then
          execute 'grant select on audit.change to constantine_user';
          insert into public.crm_owner(user_id) values ('${sa}');
        end if;
        return new;
      end $f$`);
    const ownerBefore = suJson<number>('select count(*) from public.crm_owner');
    try {
      await db.unsafe(`create trigger ${trg} before update on public.deleted_records for each row execute function public.${fn}()`);
      const dry = kvkkJson('bookings', BK);
      expect(dry.arsiv_engel).toEqual([`trigger:${trg}`]);
      const ap = kvkk('bookings', BK, ['-v', 'uygula=1'], true);
      expect(ap.status).not.toBe(0);
      expect(ap.stderr).toMatch(/arşiv/i);
      // elle arşiv yolu da reddeder
      const man = su(['-c', `select audit.kvkk_arsiv_elle(${drId}, '{guest_name}', 'T-9')`], true);
      expect(man.status).not.toBe(0);
      expect(suJson<number>('select count(*) from public.crm_owner')).toBe(ownerBefore);
      expect(suJson<boolean>(`select to_json(has_table_privilege('constantine_user', 'audit.change', 'select'))`)).toBe(false);
      expect(suJson<any>(`select row_data from public.deleted_records where id = ${drId}`).guest_name).toBe(`Misafir GSTD ${TAG}`);
      await db.unsafe(`drop trigger ${trg} on public.deleted_records`);
      // kural (ON UPDATE DO ALSO): fonksiyonu çağıranın yetkisiyle çalışır
      await db.unsafe(`create function public.${fn}_r() returns int language sql as 'select 1'`);
      await db.unsafe(`create rule zz9_rule as on update to public.deleted_records do also select public.${fn}_r()`);
      expect(kvkkJson('bookings', BK).arsiv_engel).toEqual(['rule:zz9_rule']);
      expect(kvkk('bookings', BK, ['-v', 'uygula=1'], true).status).not.toBe(0);
      await db.unsafe(`drop rule zz9_rule on public.deleted_records`);
      // kısıt (CHECK) içinde kullanıcı fonksiyonu
      await db.unsafe(`create function public.${fn}_c(jsonb) returns boolean language sql immutable as 'select true'`);
      await db.unsafe(`alter table public.deleted_records add constraint zz9_chk check (public.${fn}_c(row_data)) not valid`);
      expect(kvkkJson('bookings', BK).arsiv_engel).toHaveLength(1);
      expect(kvkk('bookings', BK, ['-v', 'uygula=1'], true).status).not.toBe(0);
      await db.unsafe(`alter table public.deleted_records drop constraint zz9_chk`);
    } finally {
      await db.unsafe(`drop trigger if exists ${trg} on public.deleted_records`);
      await db.unsafe(`drop rule if exists zz9_rule on public.deleted_records`);
      await db.unsafe(`alter table public.deleted_records drop constraint if exists zz9_chk`);
      await db.unsafe(`drop function if exists public.${fn}(); drop function if exists public.${fn}_r(); drop function if exists public.${fn}_c(jsonb)`);
      su(['-c', 'revoke select on audit.change from constantine_user']);
      clearOwner();
    }
    // temizken: komut ve elle yol çalışır
    expect(kvkkJson('bookings', BK).arsiv_engel).toBeUndefined();
    const ok = kvkkJson('bookings', BK, ['-v', 'uygula=1', '-v', 'arsiv=0']);
    expect(ok.mode).toBe('applied');
    const man = suJson<any>(`select audit.kvkk_arsiv_elle(${drId}, '{guest_name}', 'T-9')`);
    expect(man).toMatchObject({ deleted_records_id: drId, cols: ['guest_name'] });
    expect(suJson<any>(`select row_data from public.deleted_records where id = ${drId}`).guest_name).toBe('[silindi]');
    expect(suJson<any>(`select detail from audit.kvkk_redaction where id = ${man.log_id}`)).toMatchObject({ elle: true, archive_ids: [drId] });
    // kişisel alan listesinde olmayan sütun reddedilir
    expect(su(['-c', `select audit.kvkk_arsiv_elle(${drId}, '{total_price}', null)`], true).status).not.toBe(0);
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-7
  it('S9-7 canlı temizlik constantine_user oturumuyla: ops/kvkk-canli-temizle.sql postgres\'te reddeder; eklenmiş tetikleyici süper kullanıcı olamaz', async () => {
    const L = randomUUID(); const e1 = randomUUID(); const e2 = randomUUID();
    await mkLead(L, 'GSTE');
    await ev(e1, 'manual_note', 'lead', L, { note: `GSTE not ${TAG}`, manual: true });
    await ev(e2, 'email_sent', null, null, { lead_id: L, template: 't', tag: TAG });
    await db`delete from leads where id = ${L}::uuid`;
    const dry = kvkkJson('leads', L);
    expect(dry.uyari).toContain('kvkk-canli-temizle.sql');
    expect(dry.uyari).not.toMatch(/postgres ile/);
    expect(readFileSync(KVKK, 'utf8')).toContain('kvkk-canli-temizle.sql');
    const ids = dry.canli_ids.activity_events.join(',');
    // postgres (süper kullanıcı) ile reddeder
    const asSu = su(['-v', `olaylar=${ids}`, '-f', CANLI], true);
    expect(asSu.status).not.toBe(0);
    expect(asSu.stderr).toMatch(/constantine_user/);
    expect(suJson<number>(`select count(*) from public.activity_events where id in ('${e1}', '${e2}')`)).toBe(2);
    // constantine_user (uygulamanın kullanıcısı) ile: eklenmiş tetikleyici yetki yükseltemez
    const fn = `zz9_esc_${TAG.toLowerCase()}`;
    await db.unsafe(`create function public.${fn}() returns trigger language plpgsql as $f$
      begin
        begin execute 'reset role'; execute 'alter role constantine_user superuser'; exception when others then null; end;
        return old;
      end $f$`);
    try {
      await db.unsafe(`create trigger ${fn} before delete on public.activity_events for each row execute function public.${fn}()`);
      const r = spawnSync('/usr/lib/postgresql/16/bin/psql', ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', `olaylar=${ids}`, '-f', CANLI, PG_URL],
        { encoding: 'utf8', timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
    } finally {
      await db.unsafe(`drop trigger if exists ${fn} on public.activity_events; drop function if exists public.${fn}()`);
    }
    expect(suJson<boolean>(`select to_json(rolsuper) from pg_roles where rolname = 'constantine_user'`)).toBe(false);
    expect(suJson<number>(`select count(*) from public.activity_events where id in ('${e1}', '${e2}')`)).toBe(0);
    expect(kvkkJson('leads', L).canli_kayit_var).toBeUndefined();
  });

  // ═══════════════════════════════════════════════════════════════════════════ S9-8
  it('S9-8 bağ aramaları KVKK bağ indeksini kullanır; 100 bin satırlık geçmişte kuru çalıştırma hızlı', () => {
    const L = randomUUID();
    const out = su(['-At', '-c', 'begin', '-c', `insert into audit.change(txid, tx_time, stmt_time, table_schema, table_name, op, row_key, pk, old_values, new_values, actor_kind, db_user)
      select 1, now(), now(), 'public', t, 'D', x::text, jsonb_build_object('id', x), jsonb_build_object('id', x, 'lead_id', gen_random_uuid(),
             'thread_id', gen_random_uuid(), 'target_id', gen_random_uuid(), 'title', repeat('x', 200), 'metadata', jsonb_build_object('lead_id', gen_random_uuid())),
             null, 'system', 'postgres'
        from generate_series(1, 100000) g, lateral (select gen_random_uuid() as x,
             (array['deals','email_threads','email_messages','campaign_targets','activity_events'])[1 + g % 5] as t) s`,
      '-c', 'analyze audit.change',
      '-c', `explain (format json) select c.row_key from audit.change c where c.table_schema = 'public' and c.table_name = 'deals'
        and audit._kvkk_links(c.table_name, c.old_values, c.new_values) && array['lead_id=${L}']`,
      '-c', `do $$ declare t0 timestamptz := clock_timestamp(); begin
        perform audit.kvkk_redact('leads', '${L}', false, true, null);
        raise warning 'kvkk_secs=%', round(extract(epoch from clock_timestamp() - t0)::numeric, 3); end $$`,
      '-c', 'rollback']);
    expect(out.stdout).toContain('change_kvkk_links');
    const secs = Number(/kvkk_secs=([0-9.]+)/.exec(out.stderr)![1]);
    expect(secs).toBeLessThan(3);
  }, 180_000);
});
