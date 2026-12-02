/**
 * SPEC-FIN §4.7 (0030 açma bekçisi), §4.11 — gerçek PG.
 *   REST (claim'li) ödeme sütunu değişikliği hareketli ve hareketsiz rezervasyonda red (SA dahil); ödeme sütunları değişmeden
 *   tam satır yazması geçer; ödemeli INSERT red, ödemesiz geçer; talep satırı INSERT'i (crm_rest; crm_guard_bookings
 *   sıfırlıyor) geçer; claim'siz yazma geçer; restore_deleted_record geçer; sahip geri alması: ödeme sütunu red, fiyat
 *   geri alma özeti yeniler, paralı rezervasyonda oluşturmayı geri alma (cancelled) red, parasızda geçer;
 *   record_collection RPC'si DB'de de red. Sahip satırı test içinde açılır, sonda silinir.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { suJson, setOwner, clearOwner, commitAs, asClaim, inTx } from './owner-pg-helpers.js';
import {
  FIN_PG_ENABLED, installFin, uninstallFin, ledgerOn, ledgerOff, loadFinFx, newBooking, collect, cols, type FinFx,
} from './fin-pg-helpers.js';

describe.skipIf(!FIN_PG_ENABLED)('F1 0030 açma bekçisi (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: FinFx;
  beforeAll(async () => { installFin(true); sql = await openPg(4); fx = await loadFinFx(sql); clearOwner(); });
  afterAll(async () => {
    clearOwner();
    await sql?.end({ timeout: 5 });
    if (FIN_PG_ENABLED) uninstallFin();
  });

  const as = (uid: string | null, q: string, params: unknown[] = []) => commitAs(sql, uid, (tx) => tx.unsafe(q, params) as Promise<any[]>);
  const rejects = async (p: Promise<unknown>, constraint: string) => {
    await expect(p).rejects.toMatchObject({ code: '42501', constraint_name: constraint });
  };

  it('ödeme sütunu değişikliği (claim\'li) hareketsiz ve hareketli rezervasyonda red — yönetici dahil; serbest sütunlar geçer', async () => {
    const plain = await newBooking(sql, { boat: fx.alpha, price: 500 });
    const moved = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, moved, 100)).ok).toBe(true);
    for (const b of [plain, moved]) {
      for (const set of [`deposit_amount = 50`, `payment_status = 'paid'`, `payment_collector_id = '${fx.u.crew}'`, `remaining_method = 'cash'`, `deposit_date = current_date - 30`]) {
        await rejects(as(fx.u.sa, `update bookings set ${set} where id = $1::uuid`, [b]), 'crm_guard_fin_ledger');
      }
      await as(fx.u.sa, `update bookings set remaining_due_date = current_date + 3, collection_skip_reason = 'follow_up',
                          collection_skipped_at = now(), notes = 'not' where id = $1::uuid`, [b]);
    }
  });

  it('ödeme sütunları değişmeden tam satır yazması geçer (BookingModal gibi bütün alanlar SET listesinde)', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
    expect((await collect(sql, fx.u.crew, b, 100)).ok).toBe(true);
    const c = await cols(sql, b);
    await as(fx.u.partner, `update bookings set notes = 'tam form', guest_name = 'FX FIN 2', payment_status = $2::public.payment_status,
        deposit_amount = $3, deposit_method = $4, deposit_collector_id = $5::uuid, deposit_date = $6::date, payment_method = $7,
        payment_collector_id = $8::uuid, payment_date = $9::date, remaining_method = $10, remaining_collector = $11::uuid
      where id = $1::uuid`,
      [b, c.payment_status, c.deposit_amount, c.deposit_method, c.deposit_collector_id, c.deposit_date, c.payment_method,
        c.payment_collector_id, c.payment_date, c.remaining_method, c.remaining_collector]);
    expect((await sql`select notes from bookings where id = ${b}::uuid`)[0]!.notes).toBe('tam form');
  });

  it('INSERT: ödemeli red, ödemesiz geçer; claim\'siz (eşitleme) ödemeli INSERT ve UPDATE geçer', async () => {
    const ins = (uid: string | null, extra: string) => as(uid, `insert into bookings(id, boat_id, date, guest_name, total_price, status ${extra ? ', ' + extra.split('=')[0] : ''})
      values ($1::uuid, $2::uuid, current_date + 20, 'FX FIN', 100, 'confirmed' ${extra ? ', ' + extra.split('=')[1] : ''})`, [randomUUID(), fx.alpha]);
    await rejects(ins(fx.u.sa, `payment_status='paid'`), 'crm_guard_fin_ledger_insert');
    await rejects(ins(fx.u.partner, `deposit_amount=50`), 'crm_guard_fin_ledger_insert');
    await rejects(ins(fx.u.partner, `deposit_date=current_date`), 'crm_guard_fin_ledger_insert');
    await ins(fx.u.partner, '');
    await ins(null, `payment_status='paid'`);
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    await as(null, `update bookings set payment_status = 'deposit', deposit_amount = 10 where id = $1::uuid`, [b]);
    expect((await cols(sql, b)).deposit_amount).toBe(10);
  });

  it('talep satırı INSERT\'i (crm_rest, teknede rolü yok): crm_guard_bookings ödeme alanlarını sıfırlar → fin bekçisi geçirir', async () => {
    await inTx(sql, async (tx) => {
      const id = randomUUID();
      const o = await asClaim(tx, fx.u.captain, `insert into bookings(id, boat_id, date, guest_name, total_price, status, approval_status, requested_by, payment_status, deposit_amount)
        values ($1::uuid, $2::uuid, current_date + 21, 'FX FIN talep', 100, 'confirmed', 'pending', $3::uuid, 'paid', 40)`, [id, fx.beta, fx.u.captain], { crmRest: true });
      // savepoint geri alınır (gölge oynatma deseni); INSERT'in bekçilerden geçmesi yeterli kanıt
      expect(o.ok, String((o as any).error?.message)).toBe(true);
    });
  });

  it('record_collection RPC (claim\'li, eski akış) DB\'de de red: crm_guard_fin_ledger', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    await rejects(as(fx.u.crew, `select public.record_collection($1::uuid, 'deposit', 50, 'cash')`, [b]), 'crm_guard_fin_ledger');
    await rejects(as(fx.u.crew, `select public.skip_collection($1::uuid, 'agency', null)`, [b]), 'crm_guard_fin_ledger');
    await as(fx.u.crew, `select public.skip_collection($1::uuid, 'follow_up', 'ara')`, [b]);   // takibe al serbest
    await as(fx.u.crew, `select public.undo_skip_collection($1::uuid)`, [b]);
  });

  it('restore_deleted_record (cy.restoring) ödemeli satırı geri getirir', async () => {
    const b = await newBooking(sql, { boat: fx.alpha, price: 100 });
    await as(null, `update bookings set payment_status = 'paid', payment_method = 'cash' where id = $1::uuid`, [b]);
    await as(fx.u.sa, `delete from bookings where id = $1::uuid`, [b]);
    const [dr] = await sql`select id from deleted_records where table_name = 'bookings' and record_id = ${b}::uuid order by id desc limit 1`;
    await as(fx.u.sa, `select public.restore_deleted_record($1::bigint)`, [dr!.id]);
    expect((await cols(sql, b)).payment_status).toBe('paid');
  });

  describe('sahip geri alması', () => {
    const preview = async (t: object) => (await as(fx.u.sa, `select audit.undo_preview($1::text::jsonb) as r`, [JSON.stringify(t)]))[0].r;
    const apply = async (t: object, token: string, force = true) =>
      (await as(fx.u.sa, `select audit.undo_apply($1::text::jsonb, $2, $3, $4, 'test') as r`, [JSON.stringify(t), token, force, true]))[0].r;
    const lastChange = (where: string) => suJson<any>(`select to_json(c) from audit.change c where ${where} order by c.id desc limit 1`);
    beforeAll(() => setOwner(fx.u.sa));
    afterAll(() => clearOwner());

    it('ödeme sütunu değişikliğinin geri alınması red (0030 öncesi eski akış yazmış olsa da)', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 300 });
      ledgerOff();
      try { await as(fx.u.captain, `select public.record_collection($1::uuid, 'deposit', 50, 'cash')`, [b]); } finally { ledgerOn(); }
      const ch = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U'`);
      expect(ch.changed_cols).toContain('deposit_amount');
      const p = await preview({ change_id: ch.id });
      expect(p.ok, JSON.stringify(p)).toBe(true);
      await rejects(apply({ change_id: ch.id }, p.preview_token), 'crm_guard_fin_ledger');
      expect((await cols(sql, b)).deposit_amount).toBe(50);
    });

    it('fiyat geri alınınca özet yeniden hesaplanır (change_id ya da aynı işlemdeki özet satırıyla birlikte txid)', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 500 });
      expect((await collect(sql, fx.u.captain, b, 500)).ok).toBe(true);
      expect((await cols(sql, b)).payment_status).toBe('paid');
      await as(fx.u.partner, `update bookings set total_price = 650, total_price_try = 650 where id = $1::uuid`, [b]);
      expect(await cols(sql, b)).toMatchObject({ payment_status: 'deposit', deposit_amount: 500 });
      const ch = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U' and changed_cols @> '{total_price}'`);
      const p = await preview({ change_id: ch.id });
      expect(p.ok, JSON.stringify(p)).toBe(true);
      const r = await apply({ change_id: ch.id }, p.preview_token);
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(await cols(sql, b)).toMatchObject({ total_price: 500, payment_status: 'paid', deposit_amount: 0 });
      expect(suJson<number>(`select count(*) from fin.drift('${b}')`)).toBe(0);
      // aynı işlem (txid): fiyat geri alınınca resync özeti zaten eski haline getirir; özet satırının geri alınması
      // boş kalır (hedef durumda) — ödeme sütunu hareketten ayrı DEĞİŞMEZ, geri alma tutarlı biter.
      await as(fx.u.partner, `update bookings set total_price = 700, total_price_try = 700 where id = $1::uuid`, [b]);
      expect((await cols(sql, b)).payment_status).toBe('deposit');
      const ch2 = lastChange(`table_name = 'bookings' and row_key = '${b}' and op = 'U' and changed_cols @> '{total_price}' and undo_batch_id is null`);
      const pt = await preview({ txid: Number(ch2.txid) });
      expect(pt.ok, JSON.stringify(pt)).toBe(true);
      const rt = await apply({ txid: Number(ch2.txid) }, pt.preview_token);
      expect(rt.ok, JSON.stringify(rt)).toBe(true);
      expect(await cols(sql, b)).toMatchObject({ total_price: 500, payment_status: 'paid' });
      expect(suJson<number>(`select count(*) from fin.drift('${b}')`)).toBe(0);
    });

    it('oluşturmayı geri alma (iptal): paralı rezervasyonda red, parasızda geçer', async () => {
      const mk = async () => {
        const id = randomUUID();
        await as(fx.u.partner, `insert into bookings(id, boat_id, date, guest_name, total_price, status, sync_origin, sync_calendar_event_id)
          values ($1::uuid, $2::uuid, current_date + 25, 'FX FIN', 300, 'confirmed', 'crm', 'sync-fin-' || $1)`, [id, fx.alpha]);
        return { id, ch: lastChange(`table_name = 'bookings' and row_key = '${id}' and op = 'I'`) };
      };
      const paid = await mk();
      expect((await collect(sql, fx.u.captain, paid.id, 100)).ok).toBe(true);
      const p = await preview({ change_id: paid.ch.id });
      expect(p.ok, JSON.stringify(p)).toBe(true);
      expect(p.plan[0].action).toBe('cancel');
      await rejects(apply({ change_id: paid.ch.id }, p.preview_token), 'crm_guard_fin_undo_cancel');
      const free = await mk();
      const p2 = await preview({ change_id: free.ch.id });
      const r2 = await apply({ change_id: free.ch.id }, p2.preview_token);
      expect(r2.ok, JSON.stringify(r2)).toBe(true);
      expect((await cols(sql, free.id)).status).toBe('cancelled');
    });

    it('fin.movement geri alınamaz (undoable = false)', async () => {
      const b = await newBooking(sql, { boat: fx.alpha, price: 300 });
      const o = await collect(sql, fx.u.captain, b, 100);
      const mid = (o as any).r.movement.id;
      const ch = lastChange(`table_schema = 'fin' and table_name = 'movement' and row_key = '${mid}'`);
      expect(ch).not.toBeNull();
      const p = await preview({ change_id: ch.id });
      expect(p.ok).toBe(false);
      expect(p.code).toBe('not_undoable');
    });
  });
});
