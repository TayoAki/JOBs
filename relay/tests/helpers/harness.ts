import { Catalog, seedCatalog, type CatalogSeed } from "../../src/packages/catalog/index.ts";
import { createTestDb, type Db } from "../../src/packages/db/index.ts";
import { createGateway, type GatewayConfig } from "../../src/packages/gateway/index.ts";
import { ApiKeys } from "../../src/packages/keys/index.ts";
import { Ledger } from "../../src/packages/ledger/index.ts";
import { RateLimiter } from "../../src/packages/ratelimit/index.ts";
import { Health } from "../../src/packages/routing/index.ts";
import { FakeUpstream } from "./fake-upstream.ts";

/**
 * Test catalog. Prices are nano-USD per token once parsed:
 *   test/chat     alpha  1000 in / 2000 out     beta  2000 in / 4000 out
 *   test/small    alpha  (context 50)            test/claude claude 3000/15000, cache read 300, write 3750
 *   test/gemini   gem    500 / 3000              test/ghost  ghost (no API key configured)
 */
export function testSeed(upstreamUrl: string): CatalogSeed {
  const openaiParams = ["temperature", "top_p", "stop", "seed", "tools", "tool_choice", "response_format"];
  return {
    providers: [
      { slug: "alpha", name: "Alpha", adapter: "openai", base_url: `${upstreamUrl}/alpha/v1`, api_key_env: "ALPHA_KEY" },
      { slug: "beta", name: "Beta", adapter: "openai", base_url: `${upstreamUrl}/beta/v1`, api_key_env: "BETA_KEY", retains_prompts: true },
      { slug: "claude", name: "Claude Co", adapter: "anthropic", base_url: `${upstreamUrl}/claude/v1`, api_key_env: "CLAUDE_KEY" },
      { slug: "gem", name: "Gem", adapter: "google", base_url: `${upstreamUrl}/gem/v1beta`, api_key_env: "GEM_KEY" },
      { slug: "ghost", name: "Ghost", adapter: "openai", base_url: `${upstreamUrl}/ghost/v1`, api_key_env: "GHOST_KEY" },
    ],
    authors: [{ slug: "test", name: "Test Labs" }],
    models: [
      {
        slug: "test/chat",
        name: "Test Chat",
        author: "test",
        context_length: 100_000,
        endpoints: [
          { provider: "alpha", provider_model_id: "alpha-chat", pricing: { prompt: "0.000001", completion: "0.000002" }, max_completion_tokens: 1000, supported_parameters: openaiParams },
          { provider: "beta", provider_model_id: "beta-chat", pricing: { prompt: "0.000002", completion: "0.000004" }, max_completion_tokens: 1000, supported_parameters: ["temperature"] },
        ],
      },
      {
        slug: "test/small",
        name: "Test Small",
        author: "test",
        context_length: 50,
        endpoints: [{ provider: "alpha", provider_model_id: "alpha-small", pricing: { prompt: "0.000001", completion: "0.000002" } }],
      },
      {
        slug: "test/claude",
        name: "Test Claude",
        author: "test",
        context_length: 100_000,
        endpoints: [
          {
            provider: "claude",
            provider_model_id: "claude-native",
            pricing: { prompt: "0.000003", completion: "0.000015", cache_read: "0.0000003", cache_write: "0.00000375" },
            max_completion_tokens: 2000,
          },
        ],
      },
      {
        slug: "test/gemini",
        name: "Test Gemini",
        author: "test",
        context_length: 100_000,
        endpoints: [{ provider: "gem", provider_model_id: "gem-native", pricing: { prompt: "0.0000005", completion: "0.000003" } }],
      },
      {
        slug: "test/embed",
        name: "Test Embed",
        author: "test",
        context_length: 8192,
        output_modalities: ["embeddings"],
        endpoints: [
          { provider: "alpha", provider_model_id: "alpha-embed", pricing: { prompt: "0.0000001", completion: "0" } },
          { provider: "beta", provider_model_id: "beta-embed", pricing: { prompt: "0.0000002", completion: "0" } },
          { provider: "claude", provider_model_id: "no-embeddings", pricing: { prompt: "0.00000001", completion: "0" } },
        ],
      },
      {
        slug: "test/ghost",
        name: "Test Ghost",
        author: "test",
        context_length: 1000,
        endpoints: [{ provider: "ghost", provider_model_id: "ghost-1", pricing: { prompt: "0.000001", completion: "0.000001" } }],
      },
    ],
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export async function createHarness(opts: { config?: Partial<GatewayConfig>; ratePerMinute?: number; random?: () => number } = {}) {
  const { db, drop } = await createTestDb();
  const upstream = new FakeUpstream();
  await seedCatalog(db, testSeed(upstream.url));
  // Route each provider's path prefix to the fake server, which only looks at the path suffix.
  const env = { ALPHA_KEY: "a", BETA_KEY: "b", CLAUDE_KEY: "c", GEM_KEY: "g" };
  const ledger = new Ledger(db);
  const keys = new ApiKeys(db, { cacheTtlMs: 0 });
  const catalog = new Catalog(db, { ttlMs: 0 });
  const health = new Health();
  const limiter = new RateLimiter(opts.ratePerMinute ?? 0);
  const app = createGateway({
    db,
    keys,
    ledger,
    catalog,
    health,
    limiter,
    env,
    fetch,
    now: Date.now,
    random: opts.random ?? (() => 0),
    config: { firstTokenTimeoutMs: 2000, idleTimeoutMs: 2000, defaultMaxTokens: 1000, ...opts.config },
    log: () => {},
  });

  async function newUser(creditNano: bigint = 0n) {
    const [u] = await db`insert into users (email, password_hash) values (${`u${crypto.randomUUID()}@test.dev`}, 'x') returning id`;
    const userId = Number(u.id);
    await ledger.openAccount(userId);
    if (creditNano > 0n) await ledger.credit(userId, creditNano, { note: "test credit" });
    const { apiKey, secret } = await keys.create(userId, "test");
    return { userId, apiKey, secret };
  }

  function chat(secret: string, body: unknown, init: { signal?: AbortSignal; headers?: Record<string, string> } = {}) {
    return app.fetch(
      new Request("http://relay.test/api/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", ...init.headers },
        body: JSON.stringify(body),
        signal: init.signal,
      }),
    );
  }

  function embed(secret: string, body: unknown) {
    return app.fetch(
      new Request("http://relay.test/api/v1/embeddings", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  function get(path: string, secret?: string) {
    return app.fetch(new Request(`http://relay.test${path}`, { headers: secret ? { authorization: `Bearer ${secret}` } : {} }));
  }

  return {
    db: db as Db,
    app,
    upstream,
    ledger,
    keys,
    health,
    newUser,
    chat,
    embed,
    get,
    async close() {
      upstream.stop();
      await drop();
    },
  };
}

/** Reads an SSE response into its JSON chunks (and "[DONE]"). */
export async function readSse(res: Response): Promise<any[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => block.slice(6))
    .map((data) => (data === "[DONE]" ? data : JSON.parse(data)));
}
