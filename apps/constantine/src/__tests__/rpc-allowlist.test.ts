import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseRpcAllowlist, isRpcAllowed } from '../rpc-allowlist.js';

describe('RPC izin listesi', () => {
  it('liste yoksa eski davranış (hepsi serbest)', () => {
    expect(parseRpcAllowlist(undefined)).toBeNull();
    expect(parseRpcAllowlist('  ')).toBeNull();
    expect(isRpcAllowed('anything', null)).toBe(true);
  });

  it('listedeki fonksiyon geçer, olmayan reddedilir', () => {
    const a = parseRpcAllowlist('heartbeat, record_collection');
    expect(isRpcAllowed('heartbeat', a)).toBe(true);
    expect(isRpcAllowed('record_collection', a)).toBe(true);
    expect(isRpcAllowed('notify_unique', a)).toBe(false);
  });

  it('alt çizgili iç yardımcılar listeye yazılsa bile reddedilir', () => {
    const a = parseRpcAllowlist('_restore_archived_row,heartbeat');
    expect(isRpcAllowed('_restore_archived_row', a)).toBe(false);
  });

  it('canlı .env listesi frontendin kullandığı fonksiyonları kapsıyor, arşiv yardımcılarını kapsamıyor', () => {
    let env = '';
    try { env = readFileSync(new URL('../../.env', import.meta.url), 'utf8'); } catch { return; }
    const line = env.split('\n').find((l) => l.startsWith('RPC_ALLOWLIST='));
    if (!line) return;
    const a = parseRpcAllowlist(line.slice('RPC_ALLOWLIST='.length));
    for (const fn of ['record_collection', 'skip_collection', 'heartbeat', 'log_login', 'approve_booking',
      'send_collection_alerts', 'send_pre_tour_reminders', 'generate_recurring_tasks']) {
      expect(isRpcAllowed(fn, a), fn).toBe(true);
    }
    for (const fn of ['_restore_archived_row', 'restore_deleted_record', 'notify_unique', 'fn_log_activity']) {
      expect(isRpcAllowed(fn, a), fn).toBe(false);
    }
  });
});
