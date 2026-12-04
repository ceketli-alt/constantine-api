/**
 * PARCA-F8 §9.1 T-REM-U (fin-cutover-cron) — hatırlatıcı cron işleri (sahte node-cron, sahte DB):
 *   finCutover dolu → iki iş (İstanbul; 0 9 * * * ve *\/5 * * * *) + iki açılış satırı; null → iş ve satır yok;
 *   çalıştırıcılar fin.remind_*'ı geçiş tarihiyle çağırır, yalnız sayı loglar, 0040 yoksa bir kez uyarır, asla throw etmez;
 *   U3 statik: cron bloğu ve 0040 hatırlatıcı fonksiyonları e-posta / WhatsApp / digest yolu içermez.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const cronMock = vi.hoisted(() => ({ schedules: [] as Array<{ expr: string; opts: any; stopped: boolean; fn: () => void }> }));
vi.mock('node-cron', () => ({
  default: {
    schedule: (expr: string, fn: () => void, opts: any) => {
      const t = { expr, opts, stopped: false, fn };
      cronMock.schedules.push(t);
      return { stop: () => { t.stopped = true; } };
    },
  },
}));
const db = vi.hoisted(() => ({ calls: [] as Array<{ text: string; values: unknown[] }>, installed: true, fail: false,
  result: { k: { inserted: 2 }, o: { inserted: 1 }, a: { inserted: 3 } } as Record<string, unknown> }));
vi.mock('../db.js', async (o) => ({
  ...(await o<object>()),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('$?');
    db.calls.push({ text, values });
    if (/remind_outstanding\(date,boolean,date\)/.test(text)) return Promise.resolve([{ ok: db.installed }]);
    if (db.fail) return Promise.reject(Object.assign(new Error('boom'), { code: '57014' }));
    return Promise.resolve([db.result]);
  },
}));

const { startCronScheduler, stopCronScheduler, runCutoverReminders, runCutoverAlerts } = await import('../cron-scheduler.js');

let logs: string[] = [];
beforeEach(() => {
  cronMock.schedules.length = 0;
  db.calls.length = 0; db.installed = true; db.fail = false;
  logs = [];
  const cap = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(cap);
  vi.spyOn(console, 'warn').mockImplementation(cap);
  vi.spyOn(console, 'error').mockImplementation(cap);
});
afterEach(() => { stopCronScheduler(); vi.restoreAllMocks(); });

describe('cron kaydı', () => {
  it('finCutover null → bugünkü işler (11) ve log satırları; hatırlatıcı yok', () => {
    startCronScheduler({ finCutover: null });
    expect(cronMock.schedules).toHaveLength(11);
    expect(logs.some((l) => /fin-reminders/.test(l))).toBe(false);
  });
  it('finCutover dolu → +2 iş, İstanbul saati, iki açılış satırı; stop ikisini durdurur', () => {
    startCronScheduler({ finFx: true, finCutover: '2026-12-01' });
    const fin = cronMock.schedules.slice(-2);
    expect(fin.map((s) => [s.expr, s.opts.timezone])).toEqual([['0 9 * * *', 'Europe/Istanbul'], ['*/5 * * * *', 'Europe/Istanbul']]);
    expect(cronMock.schedules).toHaveLength(15);
    expect(logs).toContain('  - fin-reminders (kapora + kalan): cron("0 9 * * *", Europe/Istanbul)');
    expect(logs).toContain('  - fin-reminders (tur uyarısı): cron("*/5 * * * *", Europe/Istanbul)');
    stopCronScheduler();
    expect(fin.every((s) => s.stopped)).toBe(true);
  });
});

describe('çalıştırıcılar', () => {
  it('günlük: fin.remind_unpaid_kapora + fin.remind_outstanding geçiş tarihiyle (kuru değil); yalnız sayı loglanır', async () => {
    expect(await runCutoverReminders('2026-12-01')).toEqual({ kapora: 2, outstanding: 1 });
    const call = db.calls.find((c) => /remind_unpaid_kapora/.test(c.text))!;
    expect(call.text).toMatch(/fin\.remind_unpaid_kapora\(\$\?::date, false\) AS k, fin\.remind_outstanding\(\$\?::date, false\) AS o/);
    expect(call.values).toEqual(['2026-12-01', '2026-12-01']);
    expect(logs).toEqual(['[fin] reminders kapora=2 outstanding=1']);
  });
  it('tur uyarısı: fin.remind_collection_alerts; 0 → log yok', async () => {
    expect(await runCutoverAlerts('2026-12-01')).toBe(3);
    expect(logs).toEqual(['[fin] reminders alerts=3']);
    db.result = { a: { inserted: 0 }, k: { inserted: 0 }, o: { inserted: 0 } };
    logs.length = 0;
    expect(await runCutoverAlerts('2026-12-01')).toBe(0);
    expect(await runCutoverReminders('2026-12-01')).toEqual({ kapora: 0, outstanding: 0 });
    expect(logs).toEqual([]);
    db.result = { k: { inserted: 2 }, o: { inserted: 1 }, a: { inserted: 3 } };
  });
  it('hata → throw etmez, yalnız kod loglanır; 0040 yoksa tek uyarı', async () => {
    db.fail = true;
    expect(await runCutoverReminders('2026-12-01')).toBeNull();
    expect(await runCutoverAlerts('2026-12-01')).toBeNull();
    expect(logs).toEqual(['[fin] reminders error code=57014', '[fin] reminders alerts error code=57014']);
    db.fail = false; db.installed = false; logs.length = 0;
    expect(await runCutoverReminders('2026-12-01')).toBeNull();
    expect(await runCutoverAlerts('2026-12-01')).toBeNull();
    expect(logs).toEqual(['[fin] reminders: 0040 uygulanmamış']);
  });
});

describe('U3 statik: e-posta / WhatsApp / digest yolu yok', () => {
  const BAD = /email|mail|whatsapp|digest|resend|wp_send|wp-send|http_post|net\./i;
  it('cron-scheduler.ts F8 bloğu', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'cron-scheduler.ts'), 'utf8');
    const a = src.slice(src.indexOf('// F8 (PARCA-F8 §5.9)'), src.indexOf('export function startCronScheduler'));
    const b = src.slice(src.indexOf('// SPEC-FIN F8 (cutover-reminders)'), src.indexOf('// cutover-reminders sonu'));
    expect(a.length).toBeGreaterThan(200);
    expect(b.length).toBeGreaterThan(200);
    expect(a).not.toMatch(BAD);
    expect(b).not.toMatch(BAD);
  });
  it('0040 hatırlatıcı fonksiyon metinleri yalnız public.notify_unique çağırır', () => {
    const mig = fs.readFileSync(path.resolve(__dirname, '../../../../migrations/constantine/0040_fin_cutover.sql'), 'utf8');
    const part = mig.slice(mig.indexOf('-- 7 Hatırlatıcılar'), mig.indexOf('-- 8 Korunan nesneler'));
    expect(part.length).toBeGreaterThan(1000);
    expect(part).not.toMatch(BAD);
    expect(part).toMatch(/public\.notify_unique/);
  });
});
