/**
 * SPEC-OWNER Sürüm 2 §4 (K3) — sahip kısıtları, gerçek PG. §12 O-0, O-1, O-2, O-3.
 *
 * Yalnız ATILABİLİR küme (rls-testdb-setup.sh; 0024–0027 uygulanmış). Bağlantı constantine_user (süper kullanıcı
 * DEĞİL); "crm_rest" senaryoları SET LOCAL ROLE crm_rest savepoint'inde (enforce) — her deneme iki modda.
 * Sahip satırı ops/owner-set.sql ile (süper kullanıcı) eklenir, dosya sonunda silinir. PG koşusu --no-file-parallelism.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { openPg } from './docs-pg-helpers.js';
import {
  OWNER_PG_ENABLED, loadOwnerFx, setOwner, clearOwner, asClaim, inTx, expectGuard, su, suJson, commitAs, OPS, type OwnerFx, type Out,
} from './owner-pg-helpers.js';
import path from 'node:path';

const MODES = [{ name: 'constantine_user', crmRest: false }, { name: 'crm_rest', crmRest: true }] as const;

describe.skipIf(!OWNER_PG_ENABLED)('SPEC-OWNER §4 sahip kısıtları (gerçek PG)', () => {
  let sql: postgres.Sql;
  let fx: OwnerFx;
  let owner = '';
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    sql = await openPg(4);
    clearOwner();
    fx = await loadOwnerFx(sql, suffix);
    owner = fx.u.sa;
  });

  afterAll(async () => {
    if (!sql) return;
    try {
      clearOwner();
      await sql`delete from boat_assignments where user_id = any(${fx.extra}::uuid[])`;
      await sql`delete from auth.users where id = any(${fx.extra}::uuid[])`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  const okRows = (o: Out) => { expect(o.ok, o.ok ? '' : String((o as any).error?.message)).toBe(true); return (o as any).rows as any[]; };

  // ───────────────────────────────────────────────────────────────────────────
  describe('O-1 sahip satırı yokken bugünkü davranış', () => {
    it('sahip dışı SA tayfayı SA yapabilir, profil silebilir, ayar yazabilir, tekne silebilir (geri alınır)', async () => {
      expect(suJson('select count(*) from public.crm_owner')).toBe(0);
      await inTx(sql, async (tx) => {
        okRows(await asClaim(tx, fx.sa2, `update profiles set role = 'super_admin' where id = $1::uuid returning id`, [fx.u.crew]));
        okRows(await asClaim(tx, fx.sa2, `insert into app_config(key, value) values ('fx.owner.o1', '1') returning key`));
        const b = randomUUID();
        okRows(await asClaim(tx, null, `insert into boats(id, name) values ($1::uuid, 'FX-O1') returning id`, [b]));
        okRows(await asClaim(tx, fx.sa2, `delete from boats where id = $1::uuid returning id`, [b]));
        okRows(await asClaim(tx, fx.sa2, `insert into activity_events(user_id, event_type, category, points) values ($1::uuid, 'owner_undo', 'critical', 0) returning id`, [fx.sa2]));
        const r = okRows(await asClaim(tx, fx.sa2, `select public.app_is_owner() as o, public.app_owner_id() as id`));
        expect(r[0]).toEqual({ o: false, id: null });
      });
    });

    it('restore_deleted_record bugünkü gibi SA\'ya açık', async () => {
      await inTx(sql, async (tx) => {
        const e = randomUUID();
        okRows(await asClaim(tx, fx.sa2, `insert into expenses(id, boat_id, amount, category, date, description) values ($1::uuid, $2::uuid, 10, 'other', current_date, 'fx-o1') returning id`, [e, fx.alpha]));
        okRows(await asClaim(tx, fx.sa2, `delete from expenses where id = $1::uuid returning id`, [e]));
        const [{ id }] = await tx`select id from deleted_records where record_id = ${e}::uuid`;
        okRows(await asClaim(tx, fx.sa2, `select public.restore_deleted_record($1::bigint) as r`, [id]));
      });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('sahip satırı var', () => {
    beforeAll(() => { setOwner(owner); });

    it('O-0 sahibin olumlu yolu (iki modda)', async () => {
      for (const m of MODES) {
        await inTx(sql, async (tx) => {
          const r = okRows(await asClaim(tx, owner, `select public.app_is_owner() as o`, [], m));
          expect(r[0].o, m.name).toBe(true);
          okRows(await asClaim(tx, owner, `update profiles set full_name = 'FX Sahip Yeni' where id = $1::uuid returning id`, [owner], m));
          const p = okRows(await asClaim(tx, owner, `update profiles set role = 'partner' where id = $1::uuid returning role::text as role`, [fx.u.crew], m));
          expect(p[0]?.role, m.name).toBe('partner');
          const a = okRows(await asClaim(tx, owner, `update profiles set active = true where id = $1::uuid returning active`, [fx.pasifPartner], m));
          expect(a[0]?.active, m.name).toBe(true);
          okRows(await asClaim(tx, owner, `update profiles set active = false where id = $1::uuid returning active`, [fx.pasifPartner], m));
          okRows(await asClaim(tx, owner, `update profiles set settlement_view_access = true, settlement_share_pct = 10 where id = $1::uuid returning id`, [fx.u.captain], m));
          okRows(await asClaim(tx, owner, `update app_config set value = value where key = 'zz-yok' returning key`, [], m));
        });
      }
      await inTx(sql, async (tx) => {
        const e = randomUUID();
        okRows(await asClaim(tx, owner, `insert into expenses(id, boat_id, amount, category, date, description) values ($1::uuid, $2::uuid, 10, 'other', current_date, 'fx-o0') returning id`, [e, fx.alpha]));
        okRows(await asClaim(tx, owner, `delete from expenses where id = $1::uuid returning id`, [e]));
        const [{ id }] = await tx`select id from deleted_records where record_id = ${e}::uuid`;
        okRows(await asClaim(tx, owner, `select public.restore_deleted_record($1::bigint) as r`, [id]));
        const l = okRows(await asClaim(tx, owner, `select audit.list_changes('{"limit":1}'::jsonb) as r`));
        expect(Array.isArray(l[0].r.items)).toBe(true);
      });
      expect(suJson(`select count(*) from pg_auth_members where roleid = 'crm_audit'::regrole`)).toBe(0);
      expect(suJson(`select to_json(rolbypassrls and not rolcanlogin) from pg_roles where rolname = 'crm_audit'`)).toBe(true);
    });

    it('owner-set.sql olumlu yol yoklaması: pasif / SA olmayan kullanıcı reddedilir', () => {
      const r = su(['-v', `uid=${fx.u.crew}`, '-f', path.join(OPS, 'owner-set.sql')], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('aktif super_admin değil');
      expect(suJson<string>('select to_json(user_id) from public.crm_owner')).toBe(owner);
    });

    for (const m of MODES) {
      describe(`O-2/O-3 atlatma denemeleri (${m.name})`, () => {
        const T = (tx: any, uid: string | null, q: string, p: unknown[] = []) => asClaim(tx, uid, q, p, m);

        it('yönetici kendini ya da başkasını SA/partner/muhasebeci yapamaz (tekil, toplu, upsert, ignore, id)', async () => {
          await inTx(sql, async (tx) => {
            expectGuard(await T(tx, fx.sa2, `update profiles set role = 'super_admin' where id = $1::uuid`, [fx.u.crew]), 'crm_guard_owner_role', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set role = 'partner' where role = 'crew'`), 'crm_guard_owner_role', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set role = 'crew' where id = $1::uuid`, [fx.u.partner]), 'crm_guard_owner_role', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set role = 'accountant' where id = $1::uuid`, [fx.sa2]), 'crm_guard_owner_sa_profile', expect);
            const nu = randomUUID();
            await tx`insert into auth.users(id, email) values (${nu}::uuid, ${`own-new-${suffix}-${m.name}@test.invalid`})`;
            await tx`delete from profiles where id = ${nu}::uuid`;
            expectGuard(await T(tx, fx.sa2, `insert into profiles(id, email, role) values ($1::uuid, 'x@test.invalid', 'partner') on conflict (id) do update set role = excluded.role`, [nu]), 'crm_guard_owner_role', expect);
            expectGuard(await T(tx, fx.sa2, `insert into profiles(id, email, role) values ($1::uuid, 'x@test.invalid', 'super_admin') on conflict do nothing`, [nu]), 'crm_guard_owner_role', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set id = $2::uuid where id = $1::uuid`, [fx.u.crew, randomUUID()]), 'crm_guard_owner_role', expect);
            // ayrıcalıksız profil açmak serbest
            okRows(await T(tx, fx.sa2, `insert into profiles(id, email, role) values ($1::uuid, 'x@test.invalid', 'crew') on conflict (id) do nothing returning id`, [nu]));
          });
        });

        it('yönetici sahibi ya da başka SA\'yı pasif yapamaz, e-posta/settlement değiştiremez, silemez; kendi adını değiştirebilir', async () => {
          await inTx(sql, async (tx) => {
            expectGuard(await T(tx, fx.sa2, `update profiles set active = false where id = $1::uuid`, [owner]), 'crm_guard_owner_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set full_name = 'x' where id = $1::uuid`, [owner]), 'crm_guard_owner_profile', expect);
            expectGuard(await T(tx, fx.sa2, `delete from profiles where id = $1::uuid`, [owner]), 'crm_guard_owner_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set active = false where id = $1::uuid`, [fx.sa3]), 'crm_guard_owner_sa_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set email = 'y@test.invalid' where id = $1::uuid`, [fx.sa3]), 'crm_guard_owner_sa_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set email = 'y@test.invalid' where id = $1::uuid`, [fx.sa2]), 'crm_guard_owner_sa_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set settlement_view_access = true where id = $1::uuid`, [fx.sa2]), 'crm_guard_owner_sa_profile', expect);
            expectGuard(await T(tx, fx.sa2, `delete from profiles where id = $1::uuid`, [fx.u.crew]), 'crm_guard_owner_profile_delete', expect);
            okRows(await T(tx, fx.sa2, `update profiles set full_name = 'Kendi Adim', daily_digest_enabled = false where id = $1::uuid returning id`, [fx.sa2]));
          });
        });

        it('OWN-SEC-2: pasif ortağı açmak, ortağın e-postası, tayfaya hesaplaşma yetkisi/payı, hesaplaşmalı profil açmak', async () => {
          await inTx(sql, async (tx) => {
            expectGuard(await T(tx, fx.sa2, `update profiles set active = true where id = $1::uuid`, [fx.pasifPartner]), 'crm_guard_owner_priv_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set email = 'z@test.invalid' where id = $1::uuid`, [fx.u.partner]), 'crm_guard_owner_priv_profile', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set settlement_view_access = true where id = $1::uuid`, [fx.u.crew]), 'crm_guard_owner_settlement', expect);
            expectGuard(await T(tx, fx.sa2, `update profiles set settlement_share_pct = 5 where id = $1::uuid`, [fx.u.captain]), 'crm_guard_owner_settlement', expect);
            const nu = randomUUID();
            await tx`insert into auth.users(id, email) values (${nu}::uuid, ${`own-sv-${suffix}-${m.name}@test.invalid`})`;
            await tx`delete from profiles where id = ${nu}::uuid`;
            expectGuard(await T(tx, fx.sa2, `insert into profiles(id, email, role, settlement_view_access) values ($1::uuid, 'q@test.invalid', 'crew', true)`, [nu]), 'crm_guard_owner_settlement', expect);
          });
          // partner claim'iyle: crm_rest'te RLS satırı göstermez (0 satır), constantine_user'da guard reddeder
          await inTx(sql, async (tx) => {
            const o = await T(tx, fx.u.partner, `update profiles set active = true where id = $1::uuid returning id`, [fx.pasifPartner]);
            if (o.ok) expect(o.rows).toHaveLength(0);
            else expectGuard(o, 'crm_guard_owner_priv_profile', expect);
            const [p] = await tx`select active from profiles where id = ${fx.pasifPartner}::uuid`;
            expect(p.active).toBe(false);
          });
        });

        it('sahip kendini pasif/rolsüz yapamaz, silemez', async () => {
          await inTx(sql, async (tx) => {
            expectGuard(await T(tx, owner, `update profiles set active = false where id = $1::uuid`, [owner]), 'crm_guard_owner_self_lock', expect);
            expectGuard(await T(tx, owner, `update profiles set role = 'crew' where id = $1::uuid`, [owner]), 'crm_guard_owner_self_lock', expect);
            expectGuard(await T(tx, owner, `delete from profiles where id = $1::uuid`, [owner]), 'crm_guard_owner_self_lock', expect);
          });
        });

        it('tekne ataması: partner/muhasebeci rolü, kişisini değiştirmek, silmek; kaptan ataması serbest', async () => {
          await inTx(sql, async (tx) => {
            expectGuard(await T(tx, fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'partner')`, [fx.sa2, fx.beta]), 'crm_guard_owner_assignment', expect);
            expectGuard(await T(tx, fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'accountant')`, [fx.u.crew, fx.beta]), 'crm_guard_owner_assignment', expect);
            expectGuard(await T(tx, fx.sa2, `update boat_assignments set user_id = $1::uuid where user_id = $2::uuid and role = 'partner'`, [fx.sa2, fx.u.partner]), 'crm_guard_owner_assignment', expect);
            expectGuard(await T(tx, fx.sa2, `delete from boat_assignments where user_id = $1::uuid and role = 'partner'`, [fx.u.partner]), 'crm_guard_owner_assignment', expect);
            expectGuard(await T(tx, fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'crew')`, [owner, fx.beta]), 'crm_guard_owner_assignment', expect);
            okRows(await T(tx, fx.sa2, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'captain') returning id`, [fx.u.crew, fx.beta]));
            // partner claim'i kendine partner ataması (P7 §9 #12'den bağımsız)
            const p = await T(tx, fx.u.partner, `insert into boat_assignments(user_id, boat_id, role) values ($1::uuid, $2::uuid, 'partner')`, [fx.u.partner, fx.beta]);
            expect(p.ok).toBe(false);
          });
        });

        it('tekne silme, sahte owner_undo / admin_* olayı (SA ve partner claim\'i)', async () => {
          await inTx(sql, async (tx) => {
            const b = randomUUID();
            await tx`insert into boats(id, name) values (${b}::uuid, 'FX-O3')`;
            expectGuard(await T(tx, fx.sa2, `delete from boats where id = $1::uuid`, [b]), 'crm_guard_owner_purge', expect);
            for (const who of [fx.sa2, fx.u.partner]) {
              const o1 = await T(tx, who, `insert into activity_events(user_id, event_type, category, points, target_type) values ($1::uuid, 'owner_undo', 'standard', 0, 'lead')`, [who]);
              expect(o1.ok).toBe(false);
              const o2 = await T(tx, who, `insert into activity_events(user_id, event_type, category, points, target_type) values ($1::uuid, 'admin_password_reset', 'standard', 0, 'lead')`, [who]);
              expect(o2.ok).toBe(false);
              if (who === fx.sa2) { expectGuard(o1, 'crm_guard_owner_event', expect); expectGuard(o2, 'crm_guard_owner_event', expect); }
            }
            // sahip de geri alma dışında owner_undo yazamaz; sistem admin_* yazabilir
            expectGuard(await T(tx, owner, `insert into activity_events(user_id, event_type, category, points) values ($1::uuid, 'owner_undo', 'critical', 0)`, [owner]), 'crm_guard_owner_event', expect);
            okRows(await asClaim(tx, null, `insert into activity_events(user_id, event_type, category, points) values ($1::uuid, 'admin_password_reset', 'critical', 0) returning id`, [fx.sa2]));
          });
        });

        it('ayar tabloları sahip dışına kapalı; sistem (claim\'siz) yazabilir', async () => {
          await inTx(sql, async (tx) => {
            // Sürüm 5 (S2): 'false' (durdurma) sahip dışı SA'ya açık (owner-v5-pg); başlatma ('true') ve başka anahtar kapalı.
            expectGuard(await T(tx, fx.sa2, `insert into app_config(key, value) values ('sales.cron_enabled', 'true') on conflict (key) do update set value = excluded.value`), 'crm_guard_owner_settings', expect);
            expectGuard(await T(tx, fx.sa2, `insert into app_config(key, value) values ('fx.owner.sa2', 'false') on conflict (key) do update set value = excluded.value`), 'crm_guard_owner_settings', expect);
            await tx`insert into system_email_credentials(id, email, refresh_token) values ('singleton', 'sys@test.invalid', 'x') on conflict (id) do nothing`;
            const sec = await T(tx, fx.sa2, `delete from system_email_credentials`);
            if (m.crmRest) { expect(sec.ok).toBe(false); expect((sec as any).error.code).toBe('42501'); } // crm_rest'in grant'i yok
            else expectGuard(sec, 'crm_guard_owner_settings', expect);
            await tx`insert into activity_weights(event_type, category, points, label_tr) values ('fx_owner_w', 'standard', 1, 'x') on conflict do nothing`;
            expectGuard(await T(tx, fx.sa2, `update activity_weights set category = 'standard' where event_type = 'fx_owner_w'`), 'crm_guard_owner_settings', expect);
            await tx`insert into badge_definitions(code, name_tr, description, icon, category) values ('fx_owner_b', 'x', 'x', 'x', 'milestone') on conflict do nothing`;
            expectGuard(await T(tx, fx.sa2, `delete from badge_definitions where code = 'fx_owner_b'`), 'crm_guard_owner_settings', expect);
            okRows(await asClaim(tx, null, `insert into app_config(key, value) values ('fx.owner.sys', '1') on conflict (key) do update set value = excluded.value returning key`));
            okRows(await T(tx, owner, `insert into app_config(key, value) values ('fx.owner.own', '1') returning key`));
          });
        });

        // auth.users yalnız sunucu kodundan (constantine_user) yazılır; crm_rest'in auth şemasında yetkisi yok.
        it.skipIf(m.crmRest)('auth.users: ortağın / sahibin şifresi, e-postası; kaptanın şifresi serbest', async () => {
          await inTx(sql, async (tx) => {
            for (const t of [owner, fx.u.partner, fx.u.accountant, fx.sa3]) {
              expectGuard(await T(tx, fx.sa2, `update auth.users set password_hash = 'x' where id = $1::uuid`, [t]), 'crm_guard_owner_auth', expect);
            }
            expectGuard(await T(tx, fx.sa2, `update auth.users set email = 'w@test.invalid' where id = $1::uuid`, [fx.u.partner]), 'crm_guard_owner_auth', expect);
            expectGuard(await T(tx, fx.sa2, `delete from auth.users where id = $1::uuid`, [fx.sa3]), 'crm_guard_owner_auth', expect);
            okRows(await T(tx, fx.sa2, `update auth.users set password_hash = 'x' where id = $1::uuid returning id`, [fx.u.captain]));
            expectGuard(await T(tx, owner, `delete from auth.users where id = $1::uuid`, [owner]), 'crm_guard_owner_self_lock', expect);
            okRows(await T(tx, owner, `update auth.users set password_hash = 'y' where id = $1::uuid returning id`, [fx.u.partner]));
          });
        });

        it('pasif SA ve geçersiz claim sahip değildir', async () => {
          await inTx(sql, async (tx) => {
            await tx`insert into app_config(key, value) values ('fx.none', '0') on conflict (key) do nothing`;
            const inv = await T(tx, 'not-a-uuid', `update app_config set value = 'x' where key = 'fx.none'`);
            // crm_rest altında P7 RLS yardımcıları geçersiz claim'i önce cast eder (22P02, bugünkü davranış); her iki halde ret.
            if (m.crmRest) expect(inv.ok).toBe(false);
            else expectGuard(inv, 'crm_guard_owner_settings', expect);
            await tx`update profiles set active = false where id = ${fx.sa3}::uuid`;
            const ps = await T(tx, fx.sa3, `update profiles set role = 'partner' where id = $1::uuid returning id`, [fx.u.crew]);
            // crm_rest: pasif SA'ya RLS satırı göstermez (0 satır); constantine_user: sahip tetikleyicisi reddeder
            if (m.crmRest && ps.ok) expect(ps.rows).toHaveLength(0);
            else expectGuard(ps, 'crm_guard_owner_role', expect);
          });
        });
      });
    }

    it('restore_deleted_record: sahip dışı SA 42501 crm_guard_owner_restore; sahip ve sistem geçer', async () => {
      await inTx(sql, async (tx) => {
        const ids: number[] = [];
        for (let i = 0; i < 3; i++) {
          const e = randomUUID();
          await tx`insert into expenses(id, boat_id, amount, category, date, description) values (${e}::uuid, ${fx.alpha}::uuid, 10, 'other', current_date, 'fx-restore')`;
          await tx`delete from expenses where id = ${e}::uuid`;
          const [{ id }] = await tx`select id from deleted_records where record_id = ${e}::uuid`;
          ids.push(Number(id));
        }
        expectGuard(await asClaim(tx, fx.sa2, `select public.restore_deleted_record($1::bigint)`, [ids[0]]), 'crm_guard_owner_restore', expect);
        okRows(await asClaim(tx, owner, `select public.restore_deleted_record($1::bigint)`, [ids[1]]));
        okRows(await asClaim(tx, null, `select public.restore_deleted_record($1::bigint)`, [ids[2]]));
      });
    });

    it('crm_owner: REST/ham SQL/claim\'li SQL/_restore_archived_row ile değiştirilemez, okunamaz', async () => {
      await inTx(sql, async (tx) => {
        for (const uid of [null, owner, fx.sa2]) {
          const r = await asClaim(tx, uid, `select * from public.crm_owner`);
          expect(r.ok).toBe(false);
          expect((r as any).error.code).toBe('42501');
          const w = await asClaim(tx, uid, `update public.crm_owner set user_id = $1::uuid`, [fx.sa2]);
          expect((w as any).error?.code).toBe('42501');
          const x = await asClaim(tx, uid, `select public._restore_archived_row('crm_owner', jsonb_build_object('singleton', true, 'user_id', $1::text))`, [fx.sa2]);
          expect(x.ok).toBe(false);
        }
      });
      // süper kullanıcı claim'le değiştiremez (tetikleyici), claim'siz değiştirebilir (bakım)
      const r = su(['-c', `begin; select set_config('request.jwt.claim.sub', '${fx.sa2}', true); update public.crm_owner set user_id = '${fx.sa2}'; rollback;`], true);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('Sahip kaydı uygulamadan değiştirilemez');
      const t = su(['-c', `begin; update public.crm_owner set user_id = '${fx.u.crew}'; rollback;`], true);
      expect(t.stderr).toContain('aktif bir yönetici');
    });

    it('geçmiş değiştirilemez: audit.* (constantine_user yetkisiz, crm_audit tetikleyiciye takılır), TRUNCATE', async () => {
      await inTx(sql, async (tx) => {
        for (const q of ['update audit.change set op = \'X\'', 'delete from audit.change', 'truncate audit.change',
                         'insert into audit.change(txid, tx_time, stmt_time, table_schema, table_name, op, row_key, pk, actor_kind, db_user) values (1, now(), now(), \'x\', \'x\', \'U\', \'x\', \'{}\', \'user\', \'x\')',
                         'select * from audit.change limit 1', 'select * from audit.tracked_table limit 1']) {
          const o = await asClaim(tx, owner, q);
          expect(o.ok, q).toBe(false);
          expect((o as any).error.code, q).toBe('42501');
        }
        const t = await asClaim(tx, owner, 'truncate public.app_config');
        expectGuard(t, 'crm_guard_owner_truncate', expect);
      });
      for (const q of ['update audit.change set op = \'X\'', 'delete from audit.change', 'truncate audit.change', 'truncate audit.alert']) {
        const r = su(['-c', `begin; set local role crm_audit; ${q}; rollback;`], true);
        expect(r.status, q).not.toBe(0);
        expect(r.stderr, q).toContain('Değişiklik geçmişi değiştirilemez');
      }
      // süper kullanıcı da tetikleyiciyi kapatmadan değiştiremez
      const s = su(['-c', `begin; delete from audit.change; rollback;`], true);
      expect(s.stderr).toContain('Değişiklik geçmişi değiştirilemez');
    });

    it('DDL bekçisi ve sahiplik (OWN-SEC-6)', async () => {
      const deny = async (q: string, needle: string) => {
        await inTx(sql, async (tx) => {
          const o = await asClaim(tx, null, q);
          expect(o.ok, q).toBe(false);
          expect(String((o as any).error?.message), q).toContain(needle);
        });
      };
      await deny('alter table public.bookings disable trigger zz_audit_change', 'DDL bekçisi');
      await deny('alter table public.bookings enable replica trigger zz_audit_change', 'DDL bekçisi');
      await deny('drop trigger zz_audit_change on public.bookings', 'DDL bekçisi');
      await deny('drop trigger crm_owner_guard on public.profiles', 'DDL bekçisi');
      await deny('alter table public.profiles disable trigger crm_owner_guard', 'DDL bekçisi');
      await deny(`create or replace function public.app_claim_state() returns text language sql as $$ select 'uuid' $$`, 'must be owner');
      await deny(`create or replace function public.crm_owner_guard_profiles() returns trigger language plpgsql as $$ begin return new; end $$`, 'must be owner');
      const src = suJson<string>(`select to_json(prosrc) from pg_proc where oid = 'public.restore_deleted_record(bigint)'::regprocedure`);
      await deny(`create or replace function public.restore_deleted_record(p_id bigint) returns text language plpgsql security definer set search_path = public as $fb$${src.replace('begin', 'begin\n  -- kurcalama')}$fb$`, 'DDL bekçisi');
      await deny(`alter function public.fn_log_activity(uuid,text,text,uuid,uuid,jsonb) set search_path = public`, 'DDL bekçisi'); // Sürüm 3: değer artık public, pg_temp
      await inTx(sql, async (tx) => {
        expect((await asClaim(tx, null, `create temp table r (like public.bookings)`)).ok).toBe(true);
        expect((await asClaim(tx, null, `create or replace function public.zz_owner_test_fn() returns int language sql as $$ select 1 $$`)).ok).toBe(true);
      });
      expect(suJson('select to_json(audit._guard_broken())')).toBeNull();
    });

    it('O-4 katalog: crm_audit fonksiyonları sabit arama yolu; guarded_object ile katalog parmak izleri eşit; claim\'li admin_* yazan kod yok', () => {
      const bad = suJson<string[]>(`select coalesce(json_agg(p.oid::regprocedure::text), '[]') from pg_proc p
         where p.proowner = 'crm_audit'::regrole and p.prokind = 'f'
           and coalesce(p.proconfig, '{}') <> '{"search_path=pg_catalog, pg_temp"}'`);
      expect(bad).toEqual([]);
      expect(suJson(`select count(*) from audit.guarded_object g where g.kind = 'function'
                      and audit._fp(to_regprocedure(g.name)) is distinct from g.fingerprint`)).toBe(0);
      // Sürüm 3 (F10): tetikleyici satırları da parmak izli ve katalogla eşit
      expect(suJson(`select count(*) from audit.guarded_object g where g.kind = 'trigger' and (g.fingerprint is null or not exists (
                      select 1 from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace s on s.oid = c.relnamespace
                       where s.nspname = g.schema_name and c.relname = split_part(g.name, '.', 1) and t.tgname = split_part(g.name, '.', 2)
                         and audit._tfp(t.oid) = g.fingerprint))`)).toBe(0);
      // Sürüm 3 (OWN-R6): 0026'nın yeniden yazdığı SECURITY DEFINER fonksiyonlarda pg_temp açıkça en sonda
      expect(suJson<string[]>(`select coalesce(json_agg(p.oid::regprocedure::text order by 1), '[]') from pg_proc p
         where p.oid in ('public.restore_deleted_record(bigint)'::regprocedure, 'public.fn_log_activity(uuid,text,text,uuid,uuid,jsonb)'::regprocedure,
                         'public.notify_unique(uuid,uuid,text,text,text,text,text)'::regprocedure)
           and p.proconfig = '{"search_path=public, pg_temp"}'`)).toHaveLength(3);
      // SECURITY DEFINER olup korunan tabloları yazan fonksiyonlar beklenen kümede
      const writers = suJson<string[]>(`select coalesce(json_agg(distinct p.proname order by p.proname), '[]') from pg_proc p
         where p.prosecdef and p.pronamespace in ('public'::regnamespace, 'audit'::regnamespace)
           and p.prosrc ~* '(insert into|update|delete from)\\s+(public\\.)?(profiles|boat_assignments|crm_owner|app_config)\\M'`);
      expect(writers).toEqual(['handle_new_user']);
      // claim'li yoldan admin_* olay yazan SQL fonksiyonu yok (yalnız sunucu kodu, claim'siz)
      const adminWriters = suJson<string[]>(`select coalesce(json_agg(p.proname order by p.proname), '[]') from pg_proc p
         where p.pronamespace = 'public'::regnamespace and p.prosrc ~ '''admin_[a-z_]+''' and p.prosrc ~* 'insert into (public\\.)?activity_events'`);
      expect(adminWriters).toEqual([]);
    });

    it('kalıcı yazmalar: sahip dışı SA reddi transaction\'ı geri alır (kısmi sonuç yok)', async () => {
      const before = (await sql`select role::text as r from profiles where id = ${fx.u.crew}::uuid`)[0]!.r;
      await expect(commitAs(sql, fx.sa2, async (tx) => {
        await tx`update profiles set full_name = 'yarım' where id = ${fx.u.crew}::uuid`;
        await tx`update profiles set role = 'partner' where id = ${fx.u.crew}::uuid`;
      })).rejects.toMatchObject({ code: '42501' });
      const after = await sql`select role::text as r, full_name from profiles where id = ${fx.u.crew}::uuid`;
      expect(after[0]!.r).toBe(before);
      expect(after[0]!.full_name).not.toBe('yarım');
    });
  });
});
