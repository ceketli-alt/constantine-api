/**
 * SPEC-OWNER bağımsız doğrulama (DOGRULA-RAPOR-v1, bulgu B-1) — DDL bekçisi (§5.6), constantine_user bağlantısı.
 *
 * Bekçi korunan tetikleyicide yalnız ADI ve tgenabled'ı kontrol ediyor; tetikleyicinin çağırdığı fonksiyonu (tgfoid),
 * zamanlamasını ve olaylarını (tgtype) kontrol etmiyor. PG14+ `CREATE OR REPLACE TRIGGER` ile constantine_user aynı adlı
 * tetikleyiciyi kendi fonksiyonuna bağlayabiliyor: değişiklik geçmişi (zz_audit_change) ve sahip tetikleyicileri
 * (crm_owner_guard) sessizce devre dışı kalıyor. Aşağıdaki iki test bugünkü davranışı `it.fails` ile belgeler:
 * bekçi düzeltilince "fails" kaldırılmalı (test o zaman normal geçer).
 * Her deneme kendi transaction'ında yapılıp geri alınır (küme kirlenmez).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type postgres from 'postgres';
import { openPg } from './docs-pg-helpers.js';
import { OWNER_PG_ENABLED } from './owner-pg-helpers.js';

const RB = Symbol('rb');

describe.skipIf(!OWNER_PG_ENABLED)('DOGRULA v1: DDL bekçisi (constantine_user)', () => {
  let sql: postgres.Sql;
  beforeAll(async () => { sql = await openPg(1); });
  afterAll(async () => { await sql?.end({ timeout: 5 }); });

  /** DDL'i dener; bekçi reddederse hata mesajını, geçerse null döner. Her durumda geri alınır. */
  const attempt = async (stmts: string[]): Promise<string | null> => {
    let err: string | null = null;
    try {
      await sql.begin(async (tx: any) => {
        for (const s of stmts) await tx.unsafe(s);
        throw RB;
      });
    } catch (e: any) {
      if (e !== RB) err = String(e?.message ?? e);
    }
    return err;
  };

  it('kontrol: DISABLE / DROP / RENAME / ENABLE REPLICA reddedilir', async () => {
    for (const s of [
      'alter table public.bookings disable trigger zz_audit_change',
      'alter table public.bookings enable replica trigger zz_audit_change',
      'drop trigger zz_audit_change on public.bookings',
      'alter trigger zz_audit_change on public.bookings rename to zz_x',
      'drop trigger crm_owner_guard on public.profiles',
    ]) {
      expect(await attempt([s]), s).toMatch(/DDL bekçisi/);
    }
  });

  it.fails('B-1: CREATE OR REPLACE TRIGGER zz_audit_change başka fonksiyonla → reddedilmeli', async () => {
    const r = await attempt([
      `create or replace function public.v_ddl_noop() returns trigger language plpgsql as 'begin return null; end'`,
      'create or replace trigger zz_audit_change after insert or update or delete on public.tasks for each row execute function public.v_ddl_noop()',
    ]);
    expect(r).toMatch(/DDL bekçisi/);
  });

  it.fails('B-1: CREATE OR REPLACE TRIGGER crm_owner_guard (profiles) geçirgen fonksiyonla → reddedilmeli', async () => {
    const r = await attempt([
      `create or replace function public.v_ddl_pass() returns trigger language plpgsql as 'begin return coalesce(new, old); end'`,
      'create or replace trigger crm_owner_guard before insert or update or delete on public.profiles for each row execute function public.v_ddl_pass()',
    ]);
    expect(r).toMatch(/DDL bekçisi/);
  });
});
