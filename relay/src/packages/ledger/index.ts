import type { Db } from "../db/index.ts";
import type { Usage } from "../llm/index.ts";

/**
 * Credit and the lifecycle of each Generation, in one place so money can't drift.
 *
 * A Generation starts by placing a Hold (reserved credit) and ends by settling the Hold to the real
 * cost in one transaction. Settling is idempotent per generation id. See docs/adr/0002.
 */

export type Balance = { balanceNano: bigint; heldNano: bigint; availableNano: bigint };

export type Attempt = {
  endpointId: number;
  provider: string;
  ok: boolean;
  errorKind?: string;
  status?: number;
  message?: string;
  ttftMs?: number;
  latencyMs: number;
};

export type GenerationStart = {
  id: string;
  userId: number;
  apiKeyId: number;
  requestedModel: string;
  holdNano: bigint;
  streamed: boolean;
  appTitle?: string | null;
  appUrl?: string | null;
  now: Date;
};

export type GenerationOutcome = {
  status: "completed" | "failed" | "cancelled";
  modelId?: number | null;
  endpointId?: number | null;
  providerSlug?: string | null;
  usage: Usage;
  usageEstimated?: boolean;
  costNano: bigint;
  finishReason?: string | null;
  errorCode?: number | null;
  errorMessage?: string | null;
  attempts: Attempt[];
  ttftMs?: number | null;
  latencyMs?: number | null;
  now: Date;
};

export type LedgerEntry = {
  id: number;
  amountNano: bigint;
  kind: "top_up" | "usage" | "refund" | "adjustment";
  generationId: string | null;
  note: string | null;
  createdAt: Date;
};

export class Ledger {
  constructor(private readonly db: Db) {}

  /** Creates the user's balance row. Call once at sign-up. */
  async openAccount(userId: number): Promise<void> {
    await this.db`insert into balances (user_id) values (${userId}) on conflict do nothing`;
  }

  async balance(userId: number): Promise<Balance> {
    const [row] = await this.db`select balance_nano, held_nano from balances where user_id = ${userId}`;
    const balanceNano: bigint = row?.balance_nano ?? 0n;
    const heldNano: bigint = row?.held_nano ?? 0n;
    return { balanceNano, heldNano, availableNano: balanceNano - heldNano };
  }

  /**
   * Reserves `holdNano` and records the generation as in progress, atomically.
   * Returns false, changing nothing, when available credit is below the hold.
   */
  async startGeneration(g: GenerationStart): Promise<boolean> {
    return this.db.begin(async (tx) => {
      const held = await tx`
        update balances set held_nano = held_nano + ${g.holdNano}
        where user_id = ${g.userId} and balance_nano - held_nano >= ${g.holdNano}
        returning user_id`;
      if (held.length === 0) return false;
      await tx`
        insert into generations (id, user_id, api_key_id, requested_model, status, streamed, hold_nano, app_title, app_url, created_at)
        values (${g.id}, ${g.userId}, ${g.apiKeyId}, ${g.requestedModel}, 'in_progress', ${g.streamed}, ${g.holdNano},
                ${g.appTitle ?? null}, ${g.appUrl ?? null}, ${g.now})`;
      return true;
    });
  }

  /**
   * Releases the hold, charges `costNano` (which may exceed the hold; the balance can then go negative,
   * which blocks further requests until a top-up), records the usage entry and the key's spend.
   * Returns false if the generation was already finished.
   */
  async finishGeneration(id: string, o: GenerationOutcome): Promise<boolean> {
    return this.db.begin(async (tx) => {
      const [gen] = await tx`
        update generations set
          status = ${o.status}, model_id = ${o.modelId ?? null}, endpoint_id = ${o.endpointId ?? null},
          provider_slug = ${o.providerSlug ?? null}, cost_nano = ${o.costNano},
          prompt_tokens = ${o.usage.promptTokens}, completion_tokens = ${o.usage.completionTokens},
          reasoning_tokens = ${o.usage.reasoningTokens}, cached_tokens = ${o.usage.cachedTokens},
          cache_write_tokens = ${o.usage.cacheWriteTokens}, usage_estimated = ${o.usageEstimated ?? false},
          finish_reason = ${o.finishReason ?? null}, error_code = ${o.errorCode ?? null}, error_message = ${o.errorMessage ?? null},
          attempts = ${o.attempts}, ttft_ms = ${o.ttftMs ?? null}, latency_ms = ${o.latencyMs ?? null}, completed_at = ${o.now}
        where id = ${id} and status = 'in_progress'
        returning user_id, api_key_id, hold_nano`;
      if (!gen) return false;
      await tx`
        update balances set held_nano = held_nano - ${gen.hold_nano}, balance_nano = balance_nano - ${o.costNano}
        where user_id = ${gen.user_id}`;
      if (o.costNano > 0n) {
        await tx`
          insert into ledger_entries (user_id, amount_nano, kind, generation_id, created_at)
          values (${gen.user_id}, ${-o.costNano}, 'usage', ${id}, ${o.now})`;
      }
      // Window spend restarts when the key's limit window has rolled over (UTC day, ISO week, or month).
      await tx`
        update api_keys set
          window_spend_nano = case when ws.start is not null and window_started_at < ws.start then ${o.costNano}
                                   else window_spend_nano + ${o.costNano} end,
          window_started_at = case when ws.start is not null and window_started_at < ws.start then ws.start
                                   else window_started_at end,
          total_spend_nano = total_spend_nano + ${o.costNano},
          last_used_at = ${o.now}
        from (select case limit_reset
                when 'daily' then date_trunc('day', ${o.now}::timestamptz at time zone 'UTC') at time zone 'UTC'
                when 'weekly' then date_trunc('week', ${o.now}::timestamptz at time zone 'UTC') at time zone 'UTC'
                when 'monthly' then date_trunc('month', ${o.now}::timestamptz at time zone 'UTC') at time zone 'UTC'
              end as start
              from api_keys where id = ${gen.api_key_id}) ws
        where api_keys.id = ${gen.api_key_id}`;
      return true;
    });
  }

  /** Adds credit (or removes it, for a negative adjustment). */
  async credit(
    userId: number,
    amountNano: bigint,
    opts: { kind?: "top_up" | "refund" | "adjustment"; paymentId?: number | null; note?: string | null; now?: Date } = {},
  ): Promise<void> {
    await this.db.begin(async (tx) => {
      await tx`insert into balances (user_id) values (${userId}) on conflict do nothing`;
      await tx`update balances set balance_nano = balance_nano + ${amountNano} where user_id = ${userId}`;
      await tx`
        insert into ledger_entries (user_id, amount_nano, kind, payment_id, note, created_at)
        values (${userId}, ${amountNano}, ${opts.kind ?? "top_up"}, ${opts.paymentId ?? null}, ${opts.note ?? null},
                ${opts.now ?? new Date()})`;
    });
  }

  /** Records a top-up that has been started (e.g. a Stripe Checkout session). Returns its id. */
  async createPayment(p: { userId: number; provider: string; amountCents: number; creditNano: bigint; feeNano: bigint; now?: Date }): Promise<number> {
    const [row] = await this.db`
      insert into payments (user_id, provider, amount_cents, credit_nano, fee_nano, status, created_at)
      values (${p.userId}, ${p.provider}, ${p.amountCents}, ${p.creditNano}, ${p.feeNano}, 'pending', ${p.now ?? new Date()})
      returning id`;
    return Number(row.id);
  }

  async setPaymentExternalId(paymentId: number, externalId: string): Promise<void> {
    await this.db`update payments set external_id = ${externalId} where id = ${paymentId}`;
  }

  /**
   * Marks a pending payment completed and credits the user, in one transaction.
   * Idempotent: returns null if the payment is unknown or already completed.
   */
  async completePayment(match: { id: number } | { externalId: string }, now = new Date()): Promise<{ userId: number; creditNano: bigint } | null> {
    return this.db.begin(async (tx) => {
      const [p] =
        "id" in match
          ? await tx`update payments set status = 'completed', completed_at = ${now} where id = ${match.id} and status = 'pending' returning id, user_id, credit_nano, provider`
          : await tx`update payments set status = 'completed', completed_at = ${now} where external_id = ${match.externalId} and status = 'pending' returning id, user_id, credit_nano, provider`;
      if (!p) return null;
      await tx`insert into balances (user_id) values (${p.user_id}) on conflict do nothing`;
      await tx`update balances set balance_nano = balance_nano + ${p.credit_nano} where user_id = ${p.user_id}`;
      await tx`
        insert into ledger_entries (user_id, amount_nano, kind, payment_id, note, created_at)
        values (${p.user_id}, ${p.credit_nano}, 'top_up', ${p.id}, ${p.provider === "dev" ? "Test credit (dev mode)" : "Card top-up"}, ${now})`;
      return { userId: Number(p.user_id), creditNano: p.credit_nano as bigint };
    });
  }

  async failPayment(externalId: string): Promise<void> {
    await this.db`update payments set status = 'failed' where external_id = ${externalId} and status = 'pending'`;
  }

  async entries(userId: number, opts: { limit?: number; beforeId?: number } = {}): Promise<LedgerEntry[]> {
    const limit = Math.min(opts.limit ?? 50, 200);
    const rows = await this.db`
      select id, amount_nano, kind, generation_id, note, created_at from ledger_entries
      where user_id = ${userId} and (${opts.beforeId ?? null}::bigint is null or id < ${opts.beforeId ?? null}::bigint)
      order by id desc limit ${limit}`;
    return rows.map((r: { id: bigint; amount_nano: bigint; kind: LedgerEntry["kind"]; generation_id: string | null; note: string | null; created_at: Date }) => ({
      id: Number(r.id),
      amountNano: r.amount_nano,
      kind: r.kind,
      generationId: r.generation_id,
      note: r.note,
      createdAt: r.created_at,
    }));
  }

  /** Fails generations stuck in progress (e.g. after a crash) and releases their holds without charging. */
  async releaseStaleHolds(now: Date, olderThanMs: number): Promise<number> {
    const cutoff = new Date(now.getTime() - olderThanMs);
    const stale = await this.db`select id from generations where status = 'in_progress' and created_at < ${cutoff}`;
    let released = 0;
    for (const { id } of stale as { id: string }[]) {
      const done = await this.finishGeneration(id, {
        status: "failed",
        usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 },
        costNano: 0n,
        errorCode: 500,
        errorMessage: "Released a stale hold: the generation never finished",
        attempts: [],
        now,
      });
      if (done) released++;
    }
    return released;
  }
}
