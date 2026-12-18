import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/index.ts";

export const KEY_PREFIX = "sk-relay-v1-";

export type KeyLimitReset = "daily" | "weekly" | "monthly";

export type ApiKey = {
  id: number;
  userId: number;
  name: string;
  /** Safe to display: the start of the key, then "…", then the last four characters. */
  label: string;
  limitNano: bigint | null;
  limitReset: KeyLimitReset | null;
  windowSpendNano: bigint;
  windowStartedAt: Date;
  totalSpendNano: bigint;
  disabled: boolean;
  lastUsedAt: Date | null;
  createdAt: Date;
};

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** A new key: 32 random bytes, hex encoded behind the prefix. Only the hash is ever stored. */
export function generateApiKey(): { key: string; hash: string; prefix: string; last4: string } {
  const key = KEY_PREFIX + randomBytes(32).toString("hex");
  return { key, hash: hashSecret(key), prefix: key.slice(0, KEY_PREFIX.length + 4), last4: key.slice(-4) };
}

/** Start of the current limit window in UTC (weeks start Monday). Null reset means a lifetime limit. */
export function windowStart(reset: KeyLimitReset | null, now: Date): Date {
  if (reset === null) return new Date(0);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (reset === "weekly") d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (reset === "monthly") d.setUTCDate(1);
  return d;
}

/** Spend counted against the key's limit right now. */
export function spendInWindow(key: ApiKey, now: Date): bigint {
  if (key.limitReset !== null && key.windowStartedAt < windowStart(key.limitReset, now)) return 0n;
  return key.windowSpendNano;
}

/** Credit the key may still spend, or null when it has no limit. */
export function remainingNano(key: ApiKey, now: Date): bigint | null {
  if (key.limitNano === null) return null;
  const left = key.limitNano - spendInWindow(key, now);
  return left > 0n ? left : 0n;
}

type Row = {
  id: bigint;
  user_id: bigint;
  name: string;
  prefix: string;
  last4: string;
  limit_nano: bigint | null;
  limit_reset: KeyLimitReset | null;
  window_spend_nano: bigint;
  window_started_at: Date;
  total_spend_nano: bigint;
  disabled_at: Date | null;
  deleted_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
};

function toKey(r: Row): ApiKey {
  return {
    id: Number(r.id),
    userId: Number(r.user_id),
    name: r.name,
    label: `${r.prefix}…${r.last4}`,
    limitNano: r.limit_nano,
    limitReset: r.limit_reset,
    windowSpendNano: r.window_spend_nano,
    windowStartedAt: r.window_started_at,
    totalSpendNano: r.total_spend_nano,
    disabled: r.disabled_at !== null,
    lastUsedAt: r.last_used_at,
    createdAt: r.created_at,
  };
}

export type KeyPatch = {
  name?: string;
  disabled?: boolean;
  limitNano?: bigint | null;
  limitReset?: KeyLimitReset | null;
};

export class ApiKeys {
  private cache = new Map<string, { at: number; key: ApiKey | null }>();

  constructor(
    private readonly db: Db,
    private readonly opts: { cacheTtlMs?: number; now?: () => number } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Creates a key and returns its secret. The secret cannot be retrieved again. */
  async create(userId: number, name: string, limit?: { limitNano: bigint | null; limitReset: KeyLimitReset | null }) {
    const { key, hash, prefix, last4 } = generateApiKey();
    const [row] = await this.db`
      insert into api_keys (user_id, name, prefix, last4, key_hash, limit_nano, limit_reset)
      values (${userId}, ${name}, ${prefix}, ${last4}, ${hash}, ${limit?.limitNano ?? null}, ${limit?.limitReset ?? null})
      returning *`;
    return { apiKey: toKey(row as Row), secret: key };
  }

  async list(userId: number): Promise<ApiKey[]> {
    const rows: Row[] = await this.db`select * from api_keys where user_id = ${userId} and deleted_at is null order by id desc`;
    return rows.map(toKey);
  }

  /** Bypasses the cache: use where spend must be current. Ignores deleted keys. */
  async get(id: number): Promise<ApiKey | null> {
    const [row] = await this.db`select * from api_keys where id = ${id} and deleted_at is null`;
    return row ? toKey(row as Row) : null;
  }

  async update(userId: number, id: number, patch: KeyPatch): Promise<ApiKey | null> {
    const current = await this.get(id);
    if (!current || current.userId !== userId) return null;
    const setDisabled = patch.disabled !== undefined && patch.disabled !== current.disabled;
    const [row] = await this.db`
      update api_keys set
        name = ${patch.name ?? current.name},
        disabled_at = case when ${setDisabled} then ${patch.disabled ? new Date(this.now()) : null}::timestamptz else disabled_at end,
        limit_nano = ${patch.limitNano === undefined ? current.limitNano : patch.limitNano},
        limit_reset = ${patch.limitReset === undefined ? current.limitReset : patch.limitReset}
      where id = ${id} and user_id = ${userId} and deleted_at is null
      returning *`;
    this.cache.clear();
    return row ? toKey(row as Row) : null;
  }

  async delete(userId: number, id: number): Promise<boolean> {
    const rows = await this.db`
      update api_keys set deleted_at = ${new Date(this.now())}
      where id = ${id} and user_id = ${userId} and deleted_at is null returning id`;
    this.cache.clear();
    return rows.length > 0;
  }

  /** The active key for a secret, or null if unknown, disabled or deleted. Cached briefly. */
  async authenticate(secret: string): Promise<ApiKey | null> {
    if (!secret.startsWith(KEY_PREFIX)) return null;
    const hash = hashSecret(secret);
    const now = this.now();
    const hit = this.cache.get(hash);
    if (hit && now - hit.at < (this.opts.cacheTtlMs ?? 10_000)) return hit.key;
    const [row] = await this.db`select * from api_keys where key_hash = ${hash} and deleted_at is null and disabled_at is null`;
    const key = row ? toKey(row as Row) : null;
    this.cache.set(hash, { at: now, key });
    if (this.cache.size > 10_000) this.cache.clear();
    return key;
  }
}
