import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { computeCost, seedCatalog, Catalog } from "../src/packages/catalog/index.ts";
import { createTestDb, type Db } from "../src/packages/db/index.ts";
import { ApiKeys, remainingNano, windowStart } from "../src/packages/keys/index.ts";
import { Ledger } from "../src/packages/ledger/index.ts";
import { formatUsd, usdToNano } from "../src/packages/money/index.ts";

describe("money", () => {
  test("parses provider price strings exactly", () => {
    expect(usdToNano("0.000000075")).toBe(75n);
    expect(usdToNano("0.0000015")).toBe(1500n);
    expect(usdToNano("12.5")).toBe(12_500_000_000n);
    expect(usdToNano("7.5e-8")).toBe(75n);
    expect(usdToNano(0.25)).toBe(250_000_000n);
  });

  test("rounds fractions of a nano up so prices never undercharge", () => {
    expect(usdToNano("0.0000000416666666666667")).toBe(42n);
  });

  test("formats nano-USD", () => {
    expect(formatUsd(1_234_567_891n)).toBe("$1.234567");
    expect(formatUsd(-500_000_000n, 2)).toBe("-$0.50");
  });

  test("costs cached, cache-write and reasoning tokens at their own prices", () => {
    const prices = { prompt: 1000n, completion: 4000n, cacheRead: 100n, cacheWrite: 1250n, reasoning: null, request: 0n };
    const usage = { promptTokens: 1000, cachedTokens: 600, cacheWriteTokens: 100, completionTokens: 50, reasoningTokens: 20 };
    // 300 uncached*1000 + 600*100 + 100*1250 + 30*4000 + 20*4000
    expect(computeCost(usage, prices)).toBe(300_000n + 60_000n + 125_000n + 120_000n + 80_000n);
  });
});

describe("key limit windows", () => {
  const now = new Date("2026-12-18T15:30:00Z"); // a Friday
  test("daily, weekly (Monday) and monthly windows start at UTC midnight", () => {
    expect(windowStart("daily", now).toISOString()).toBe("2026-12-18T00:00:00.000Z");
    expect(windowStart("weekly", now).toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(windowStart("monthly", now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("ledger and keys (Postgres)", () => {
  let db: Db;
  let drop: () => Promise<void>;
  let ledger: Ledger;
  let keys: ApiKeys;
  let userId: number;

  beforeAll(async () => {
    ({ db, drop } = await createTestDb());
    ledger = new Ledger(db);
    keys = new ApiKeys(db);
    const [u] = await db`insert into users (email, password_hash) values ('a@example.com', 'x') returning id`;
    userId = Number(u.id);
    await ledger.openAccount(userId);
  });
  afterAll(async () => drop());

  const zero = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };

  test("keys are shown once and stored hashed; disabled keys stop authenticating", async () => {
    const { apiKey, secret } = await keys.create(userId, "prod");
    expect(secret).toStartWith("sk-relay-v1-");
    expect(apiKey.label).toBe(`${secret.slice(0, 16)}…${secret.slice(-4)}`);
    const [row] = await db`select key_hash from api_keys where id = ${apiKey.id}`;
    expect(row.key_hash).not.toContain(secret.slice(12));
    expect((await keys.authenticate(secret))?.id).toBe(apiKey.id);
    await keys.update(userId, apiKey.id, { disabled: true });
    expect(await keys.authenticate(secret)).toBeNull();
    expect(await keys.authenticate("sk-relay-v1-nope")).toBeNull();
  });

  test("holds never let parallel generations spend more than the balance", async () => {
    await ledger.credit(userId, 1_000n, { note: "test" });
    const { apiKey } = await keys.create(userId, "race");
    const now = new Date();
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        ledger.startGeneration({ id: `gen-race-${i}`, userId, apiKeyId: apiKey.id, requestedModel: "m", holdNano: 100n, streamed: false, now }),
      ),
    );
    expect(results.filter(Boolean).length).toBe(10);
    expect(await ledger.balance(userId)).toEqual({ balanceNano: 1_000n, heldNano: 1_000n, availableNano: 0n });

    // Settle every started generation at a cost of 60 each.
    for (let i = 0; i < 25; i++) {
      if (!results[i]) continue;
      await ledger.finishGeneration(`gen-race-${i}`, { status: "completed", usage: zero, costNano: 60n, attempts: [], now });
    }
    expect(await ledger.balance(userId)).toEqual({ balanceNano: 400n, heldNano: 0n, availableNano: 400n });
  });

  test("settling twice charges once", async () => {
    const { apiKey } = await keys.create(userId, "idem");
    const now = new Date();
    await ledger.startGeneration({ id: "gen-idem", userId, apiKeyId: apiKey.id, requestedModel: "m", holdNano: 50n, streamed: false, now });
    const outcome = { status: "completed" as const, usage: zero, costNano: 30n, attempts: [], now };
    expect(await ledger.finishGeneration("gen-idem", outcome)).toBe(true);
    expect(await ledger.finishGeneration("gen-idem", outcome)).toBe(false);
    expect((await ledger.balance(userId)).balanceNano).toBe(370n);
    expect((await keys.get(apiKey.id))?.totalSpendNano).toBe(30n);
  });

  test("a key's daily spend resets when a new UTC day starts", async () => {
    const { apiKey } = await keys.create(userId, "limited", { limitNano: 100n, limitReset: "daily" });
    const day1 = new Date("2026-12-18T10:00:00Z");
    await db`update api_keys set window_started_at = ${windowStart("daily", day1)} where id = ${apiKey.id}`;
    await ledger.startGeneration({ id: "gen-d1", userId, apiKeyId: apiKey.id, requestedModel: "m", holdNano: 0n, streamed: false, now: day1 });
    await ledger.finishGeneration("gen-d1", { status: "completed", usage: zero, costNano: 80n, attempts: [], now: day1 });
    expect(remainingNano((await keys.get(apiKey.id))!, day1)).toBe(20n);

    const day2 = new Date("2026-12-19T09:00:00Z");
    expect(remainingNano((await keys.get(apiKey.id))!, day2)).toBe(100n);
    await ledger.startGeneration({ id: "gen-d2", userId, apiKeyId: apiKey.id, requestedModel: "m", holdNano: 0n, streamed: false, now: day2 });
    await ledger.finishGeneration("gen-d2", { status: "completed", usage: zero, costNano: 15n, attempts: [], now: day2 });
    const after = (await keys.get(apiKey.id))!;
    expect(after.windowSpendNano).toBe(15n);
    expect(after.windowStartedAt.toISOString()).toBe("2026-12-19T00:00:00.000Z");
    expect(after.totalSpendNano).toBe(95n);
  });

  test("stale holds are released without charging", async () => {
    const { apiKey } = await keys.create(userId, "stale");
    const before = await ledger.balance(userId);
    const old = new Date(Date.now() - 60 * 60_000);
    await ledger.startGeneration({ id: "gen-stale", userId, apiKeyId: apiKey.id, requestedModel: "m", holdNano: 40n, streamed: true, now: old });
    expect((await ledger.balance(userId)).heldNano).toBe(before.heldNano + 40n);
    expect(await ledger.releaseStaleHolds(new Date(), 15 * 60_000)).toBe(1);
    expect(await ledger.balance(userId)).toEqual(before);
  });

  test("the catalog seed round-trips prices and parameters", async () => {
    await seedCatalog(db, {
      providers: [{ slug: "acme", name: "Acme", adapter: "openai", base_url: "http://x", api_key_env: "ACME_KEY" }],
      authors: [{ slug: "acme", name: "Acme" }],
      models: [
        {
          slug: "acme/one",
          name: "Acme One",
          author: "acme",
          context_length: 1000,
          input_modalities: ["text", "image"],
          endpoints: [
            {
              provider: "acme",
              provider_model_id: "one-2026",
              pricing: { prompt: "0.000001", completion: "0.000002", cache_read: "0.0000001" },
              supported_parameters: ["temperature", "tools"],
            },
          ],
        },
      ],
    });
    const model = await new Catalog(db).get("acme/one");
    expect(model?.inputModalities).toEqual(["text", "image"]);
    expect(model?.endpoints[0]?.prices).toEqual({ prompt: 1000n, completion: 2000n, cacheRead: 100n, cacheWrite: null, reasoning: null, request: 0n });
    expect(model?.endpoints[0]?.supportedParameters).toEqual(["temperature", "tools"]);
  });
});
