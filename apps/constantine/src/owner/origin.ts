/**
 * SPEC-OWNER Sürüm 2 §4.4 "aktör ve köken etiketi" (OWN-SEC-4, R8). /functions yollarının global `sql` yazmaları:
 *   Sınıf A (kullanıcı adına): asUser → withRequestContext({userId, role}) + audit.origin = 'fn:<ad>'.
 *       Claim set edilir: owner tetikleyicileri ve diğer claim tabanlı guard'lar da çalışır; geçmişte aktör kullanıcıdır.
 *   Sınıf B (kullanıcının tetiklediği sistem işi) / Sınıf C (dış, tokenli; köken 'ext:' ile başlar → actor_kind
 *       'external'): asOrigin → claim YOK, audit.origin (+ audit.origin_actor). Yetki kararı değil, yalnız etiket.
 * Her çağrı tek ifade için kısa bir transaction açar. OWNER_LAYER kapalıyken `fn(sql)` doğrudan çağrılır: bit-aynı.
 * Token değeri asla etikete yazılmaz; yalnız satır id'si.
 */
import { sql, withRequestContext } from '../db.js';
import { ownerFlagOn, UUID_RE } from './flag.js';

type Db = typeof sql | Parameters<Parameters<typeof withRequestContext>[1]>[0];

const LABEL_RE = /^[a-z0-9:_.-]{1,200}$/;

export function safeOrigin(origin: string): string {
  const o = origin.toLowerCase();
  return LABEL_RE.test(o) ? o : 'invalid';
}

export async function asUser<T>(
  ctx: { userId: string; role?: string },
  origin: string,
  fn: (db: any) => Promise<T>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  if (!ownerFlagOn(env)) return fn(sql);
  return withRequestContext({ userId: ctx.userId, role: ctx.role }, async (tx) => {
    await tx`SELECT set_config('audit.origin', ${safeOrigin(origin)}, true)`;
    return fn(tx);
  });
}

export async function asOrigin<T>(
  origin: string,
  originActor: string | null | undefined,
  fn: (db: any) => Promise<T>,
  env: Record<string, string | undefined> = process.env,
): Promise<T> {
  if (!ownerFlagOn(env)) return fn(sql);
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('audit.origin', ${safeOrigin(origin)}, true)`;
    if (originActor && UUID_RE.test(originActor)) await tx`SELECT set_config('audit.origin_actor', ${originActor}, true)`;
    return fn(tx as unknown as Db);
  }) as Promise<T>;
}

/**
 * Var olan bir `sql.begin` transaction'ını etiketler (OWNER_LAYER=on iken). `userId` verilirse Sınıf A gibi claim de
 * set edilir (owner tetikleyicileri çalışır); verilmezse Sınıf B/C (yalnız köken + isteğe bağlı origin_actor).
 * Kapalıyken hiçbir sorgu yok.
 */
export async function tagTx(
  tx: any,
  tag: { origin: string; originActor?: string | null; userId?: string; role?: string },
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!ownerFlagOn(env)) return;
  if (tag.userId) {
    await tx`SELECT set_config('request.jwt.claim.sub', ${tag.userId}, true)`;
    if (tag.role) await tx`SELECT set_config('request.jwt.claim.role', ${tag.role}, true)`;
  }
  await tx`SELECT set_config('audit.origin', ${safeOrigin(tag.origin)}, true)`;
  if (tag.originActor && UUID_RE.test(tag.originActor)) await tx`SELECT set_config('audit.origin_actor', ${tag.originActor}, true)`;
}
