import { randomBytes } from "node:crypto";
import type { Db } from "../../db/index.ts";
import { hashSecret } from "../../keys/index.ts";

/** Dashboard sign-in sessions. The cookie holds a random token; only its hash is stored. */
export class Sessions {
  constructor(
    private readonly db: Db,
    private readonly ttlMs = 30 * 24 * 60 * 60_000,
  ) {}

  async create(userId: number, now = new Date()): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.db`insert into sessions (token_hash, user_id, expires_at) values (${hashSecret(token)}, ${userId}, ${new Date(now.getTime() + this.ttlMs)})`;
    return token;
  }

  async resolve(token: string | undefined, now = new Date()): Promise<{ userId: number; email: string } | null> {
    if (!token) return null;
    const [row] = await this.db`
      select s.user_id, u.email from sessions s join users u on u.id = s.user_id
      where s.token_hash = ${hashSecret(token)} and s.expires_at > ${now}`;
    return row ? { userId: Number(row.user_id), email: row.email } : null;
  }

  async destroy(token: string | undefined): Promise<void> {
    if (token) await this.db`delete from sessions where token_hash = ${hashSecret(token)}`;
  }

  get maxAgeSeconds(): number {
    return Math.floor(this.ttlMs / 1000);
  }
}
