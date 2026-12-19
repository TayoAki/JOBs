import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHarness, readSse, type Harness } from "./helpers/harness.ts";

const USD = 1_000_000_000n;
const hi = (model = "test/chat", extra: object = {}) => ({ model, messages: [{ role: "user", content: "Hi" }], ...extra });

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.close());
beforeEach(() => {
  h.upstream.reset();
  h.health.clear();
});

async function generation(id: string) {
  const [g] = await h.db`select * from generations where id = ${id}`;
  return g;
}

async function waitForSettled(id: string) {
  for (let i = 0; i < 100; i++) {
    const g = await generation(id);
    if (g && g.status !== "in_progress") return g;
    await Bun.sleep(20);
  }
  throw new Error("generation never settled");
}

describe("chat completions (non-streaming)", () => {
  test("returns an OpenAI-shaped completion and charges the exact provider-reported cost", async () => {
    const { userId, secret } = await h.newUser(USD);
    const res = await h.chat(secret, hi());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      object: "chat.completion",
      model: "test/chat",
      provider: "Alpha",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Hello from alpha-chat" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.00002 },
    });
    expect(body.id).toStartWith("gen-");
    expect(res.headers.get("x-generation-id")).toBe(body.id);
    // 10 prompt × 1000 + 5 completion × 2000 nano-USD
    expect(await h.ledger.balance(userId)).toEqual({ balanceNano: USD - 20_000n, heldNano: 0n, availableNano: USD - 20_000n });
    expect(h.upstream.requests[0]!.headers.authorization).toBe("Bearer a");
  });

  test("rejects missing, unknown and disabled keys with 401", async () => {
    const { userId, apiKey, secret } = await h.newUser(USD);
    expect((await h.app.fetch(new Request("http://relay.test/api/v1/chat/completions", { method: "POST", body: "{}" }))).status).toBe(401);
    expect((await h.chat("sk-relay-v1-" + "0".repeat(64), hi())).status).toBe(401);
    await h.keys.update(userId, apiKey.id, { disabled: true });
    expect((await h.chat(secret, hi())).status).toBe(401);
    expect(h.upstream.requests).toHaveLength(0);
  });

  test("rejects invalid bodies and unknown models with 400", async () => {
    const { secret } = await h.newUser(USD);
    const bad = await h.chat(secret, { model: "test/chat", messages: [] });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toContain("messages");
    const unknown = await h.chat(secret, hi("nope/missing"));
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.message).toBe("nope/missing is not a valid model ID");
  });

  test("returns 402 without calling a provider when credit can't cover the hold", async () => {
    const { secret } = await h.newUser(1_000n);
    const res = await h.chat(secret, hi());
    expect(res.status).toBe(402);
    expect(h.upstream.requests).toHaveLength(0);
  });

  test("returns 503 when no provider for the model is configured", async () => {
    const { secret } = await h.newUser(USD);
    const res = await h.chat(secret, hi("test/ghost"));
    expect(res.status).toBe(503);
  });

  test("returns tool calls", async () => {
    const { secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { reply: "", toolCall: { name: "get_weather", arguments: '{"city":"Paris"}' } });
    const body = await (await h.chat(secret, hi("test/chat", { tools: [{ type: "function", function: { name: "get_weather" } }] }))).json();
    expect(body.choices[0]).toMatchObject({
      finish_reason: "tool_calls",
      message: { content: null, tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
    });
  });
});

describe("streaming", () => {
  test("streams chunks, then a finish chunk, a usage chunk with cost, and [DONE]", async () => {
    const { userId, secret } = await h.newUser(USD);
    const res = await h.chat(secret, hi("test/chat", { stream: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const chunks = await readSse(res);
    expect(chunks.at(-1)).toBe("[DONE]");
    const content = chunks.filter((c) => c !== "[DONE]" && c.choices[0]?.delta?.content).map((c) => c.choices[0].delta.content).join("");
    expect(content).toBe("Hello from alpha-chat");
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    expect(chunks.at(-3).choices[0]).toMatchObject({ delta: {}, finish_reason: "stop" });
    expect(chunks.at(-2)).toMatchObject({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.00002 } });
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD - 20_000n);
    expect((await generation(chunks[0].id)).status).toBe("completed");
  });

  test("a failure mid-stream sends an error chunk and bills only the estimated tokens delivered", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { failAfter: "partial answer" });
    const chunks = await readSse(await h.chat(secret, hi("test/chat", { stream: true })));
    const errorChunk = chunks.find((c) => c !== "[DONE]" && c.error);
    expect(errorChunk).toMatchObject({ error: { code: 502 }, choices: [{ finish_reason: "error" }] });
    expect(chunks.at(-1)).toBe("[DONE]");
    const g = await generation(errorChunk.id);
    expect(g.status).toBe("failed");
    expect(g.usage_estimated).toBe(true);
    // 13 estimated prompt tokens × 1000 + ceil(14 chars / 4) = 4 completion tokens × 2000
    expect(g.cost_nano).toBe(21_000n);
    expect(await h.ledger.balance(userId)).toEqual({ balanceNano: USD - 21_000n, heldNano: 0n, availableNano: USD - 21_000n });
  });

  test("a client that disconnects stops the upstream request and releases the hold", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { reply: "abcdefghij".repeat(20), chunkDelayMs: 30 });
    const res = await h.chat(secret, hi("test/chat", { stream: true }));
    const id = res.headers.get("x-generation-id")!;
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    const g = await waitForSettled(id);
    expect(g.status).toBe("cancelled");
    expect(g.usage_estimated).toBe(true);
    await Bun.sleep(100);
    expect(h.upstream.aborted).toBeGreaterThanOrEqual(1);
    const balance = await h.ledger.balance(userId);
    expect(balance.heldNano).toBe(0n);
    expect(balance.balanceNano).toBe(USD - g.cost_nano);
  });
});

describe("routing and fallbacks", () => {
  test("falls back to the next provider when one fails, and bills the one that answered", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { status: 503, message: "overloaded" });
    const res = await h.chat(secret, hi());
    const body = await res.json();
    expect(body.provider).toBe("Beta");
    expect(body.usage.cost).toBe(0.00004);
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD - 40_000n);
    const g = await (await h.get(`/api/v1/generation?id=${body.id}`, secret)).json();
    expect(g.data.attempts.map((a: any) => [a.provider, a.ok, a.errorKind ?? null])).toEqual([
      ["alpha", false, "server"],
      ["beta", true, null],
    ]);
  });

  test("allow_fallbacks: false returns the provider error and charges nothing", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { status: 503, message: "overloaded" });
    const res = await h.chat(secret, hi("test/chat", { provider: { allow_fallbacks: false } }));
    expect(res.status).toBe(502);
    expect(h.upstream.count("openai", "beta-chat")).toBe(0);
    expect(await h.ledger.balance(userId)).toEqual({ balanceNano: USD, heldNano: 0n, availableNano: USD });
  });

  test("a provider that stalls is abandoned for the next one", async () => {
    const slow = await createHarness({ config: { firstTokenTimeoutMs: 200 } });
    try {
      const { secret } = await slow.newUser(USD);
      slow.upstream.set("openai", "alpha-chat", { hang: true });
      const body = await (await slow.chat(secret, hi())).json();
      expect(body.provider).toBe("Beta");
      await Bun.sleep(50);
      expect(slow.upstream.aborted).toBe(1);
    } finally {
      await slow.close();
    }
  });

  test("honours provider order, only, ignore and data_collection", async () => {
    const { secret } = await h.newUser(USD);
    const providerOf = async (provider: object) => (await (await h.chat(secret, hi("test/chat", { provider }))).json()).provider;
    expect(await providerOf({ order: ["beta"] })).toBe("Beta");
    expect(await providerOf({ only: ["beta"] })).toBe("Beta");
    expect(await providerOf({ ignore: ["alpha"] })).toBe("Beta");
    expect(await providerOf({ data_collection: "deny", order: ["beta"] })).toBe("Alpha");
  });

  test("require_parameters skips endpoints that don't support a parameter, or rejects with 400", async () => {
    const { secret } = await h.newUser(USD);
    const viaOrder = await h.chat(secret, hi("test/chat", { seed: 7, provider: { order: ["beta"], require_parameters: true } }));
    expect((await viaOrder.json()).provider).toBe("Alpha");
    const impossible = await h.chat(secret, hi("test/chat", { seed: 7, provider: { only: ["beta"], require_parameters: true } }));
    expect(impossible.status).toBe(400);
    expect((await impossible.json()).error.message).toContain("does not support every requested parameter");
  });

  test("a request error is not retried on other providers of the same model", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { status: 400, message: "Unsupported parameter: logit_bias" });
    const res = await h.chat(secret, hi());
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("Unsupported parameter: logit_bias");
    expect(h.upstream.count("openai", "beta-chat")).toBe(0);
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD);
  });

  test("models[] falls back to the next model and reports the model used", async () => {
    const { secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-small", { status: 400, message: "This model's maximum context length is 50 tokens" });
    const body = await (await h.chat(secret, { models: ["test/small", "test/chat"], messages: [{ role: "user", content: "Hi" }] })).json();
    expect(body.model).toBe("test/chat");
  });

  test("the :floor variant sorts by price", async () => {
    const { secret } = await h.newUser(USD);
    const body = await (await h.chat(secret, hi("test/chat:floor", { provider: { ignore: [] } }))).json();
    expect(body.provider).toBe("Alpha");
  });

  test("a provider that keeps failing is moved to the back until it recovers", async () => {
    const tripped = await createHarness();
    try {
      const { secret } = await tripped.newUser(USD);
      tripped.upstream.set("openai", "alpha-chat", { status: 500, message: "boom" });
      for (let i = 0; i < 5; i++) expect((await (await tripped.chat(secret, hi())).json()).provider).toBe("Beta");
      expect(tripped.upstream.count("openai", "alpha-chat")).toBe(5);
      expect((await (await tripped.chat(secret, hi())).json()).provider).toBe("Beta");
      expect(tripped.upstream.count("openai", "alpha-chat")).toBe(5);
    } finally {
      await tripped.close();
    }
  });
});

describe("billing rules", () => {
  test("parallel requests can't spend past the balance", async () => {
    // Hold per request: 13 estimated prompt × 1000 + max_tokens 10 × 2000 = 33,000. Credit covers three.
    const { userId, secret } = await h.newUser(99_000n);
    h.upstream.set("openai", "alpha-chat", { reply: "ok", delayMs: 200 });
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => h.chat(secret, hi("test/chat", { max_tokens: 10, provider: { only: ["alpha"] } }))),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 200, 200, 402, 402, 402, 402, 402]);
    expect(await h.ledger.balance(userId)).toEqual({ balanceNano: 39_000n, heldNano: 0n, availableNano: 39_000n });
  });

  test("an empty response that ends in error is not charged", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-chat", { reply: "", finish: "error", usage: { prompt: 10, completion: 0 } });
    const body = await (await h.chat(secret, hi())).json();
    expect(body.usage.cost).toBe(0);
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD);
  });

  test("a key stops working once it reaches its credit limit", async () => {
    const { userId, secret: _ } = await h.newUser(USD);
    const { secret } = await h.keys.create(userId, "capped", { limitNano: 30_000n, limitReset: null });
    expect((await h.chat(secret, hi())).status).toBe(200);
    expect((await h.chat(secret, hi())).status).toBe(200);
    const blocked = await h.chat(secret, hi());
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error.message).toBe("Key limit exceeded");
    const info = await (await h.get("/api/v1/key", secret)).json();
    expect(info.data).toMatchObject({ limit: 0.00003, limit_remaining: 0, usage: 0.00004 });
  });

  test("rate limits each key", async () => {
    const limited = await createHarness({ ratePerMinute: 2 });
    try {
      const { secret } = await limited.newUser(USD);
      expect((await limited.chat(secret, hi())).status).toBe(200);
      expect((await limited.chat(secret, hi())).status).toBe(200);
      const res = await limited.chat(secret, hi());
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });
});

describe("other provider formats through the gateway", () => {
  test("Anthropic: cache reads and writes are billed at their own prices", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("anthropic", "claude-native", { reply: "Bonjour", usage: { prompt: 1000, cached: 600, cacheWrite: 100, completion: 50 } });
    const body = await (await h.chat(secret, hi("test/claude", { messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Hi" }] }))).json();
    expect(body.choices[0].message.content).toBe("Bonjour");
    expect(body.usage).toMatchObject({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } });
    // 300 × 3000 + 600 × 300 + 100 × 3750 + 50 × 15000
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD - 2_205_000n);
    const sent = h.upstream.requests[0]!;
    expect(sent.headers["x-api-key"]).toBe("c");
    expect(sent.body).toMatchObject({ model: "claude-native", system: "Be brief", max_tokens: 1000 });
  });

  test("Gemini: reasoning streams as reasoning deltas and thinking tokens are billed", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("google", "gem-native", { reply: "Answer", reasoning: "Let me think", usage: { prompt: 20, completion: 45, reasoning: 40 } });
    const chunks = await readSse(await h.chat(secret, hi("test/gemini", { stream: true })));
    expect(chunks.some((c) => c !== "[DONE]" && c.choices[0]?.delta?.reasoning === "Let me think")).toBe(true);
    expect(chunks.at(-2).usage).toMatchObject({ completion_tokens: 45, completion_tokens_details: { reasoning_tokens: 40 } });
    // 20 × 500 + 5 × 3000 + 40 × 3000
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD - 145_000n);
  });
});

describe("catalog and account endpoints", () => {
  test("lists models that have a configured provider, with prices as decimal strings", async () => {
    const body = await (await h.get("/api/v1/models")).json();
    const ids = body.data.map((m: any) => m.id);
    expect(ids).toContain("test/chat");
    expect(ids).not.toContain("test/ghost");
    const chat = body.data.find((m: any) => m.id === "test/chat");
    expect(chat.pricing).toMatchObject({ prompt: "0.000001", completion: "0.000002" });
    expect(chat.providers).toEqual(["alpha", "beta"]);
  });

  test("lists a model's endpoints with recent uptime", async () => {
    const { secret } = await h.newUser(USD);
    await h.chat(secret, hi());
    const body = await (await h.get("/api/v1/models/test/chat/endpoints")).json();
    expect(body.data.endpoints.map((e: any) => e.provider_name)).toEqual(["Alpha", "Beta"]);
    expect(body.data.endpoints[0].uptime_last_30m).toBeGreaterThan(0);
  });

  test("reports credits and usage for the key's account", async () => {
    const { secret } = await h.newUser(USD);
    await h.chat(secret, hi());
    const body = await (await h.get("/api/v1/credits", secret)).json();
    expect(body.data).toEqual({ total_credits: 1, total_usage: 0.00002, balance: 0.99998, held: 0 });
  });

  test("only shows a generation to the account that made it", async () => {
    const a = await h.newUser(USD);
    const b = await h.newUser(USD);
    const { id } = await (await h.chat(a.secret, hi())).json();
    expect((await h.get(`/api/v1/generation?id=${id}`, a.secret)).status).toBe(200);
    expect((await h.get(`/api/v1/generation?id=${id}`, b.secret)).status).toBe(404);
  });
});

describe("embeddings", () => {
  test("returns vectors in input order and charges prompt tokens at the endpoint's price", async () => {
    const { userId, secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-embed", { reply: "", usage: { prompt: 30, completion: 0 } });
    const res = await h.embed(secret, { model: "test/embed", input: ["first", "second input", "x"] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ object: "list", model: "test/embed", provider: "Alpha", usage: { prompt_tokens: 30, total_tokens: 30, cost: 0.000003 } });
    expect(body.data.map((d: any) => [d.index, d.embedding])).toEqual([
      [0, [5, 0]],
      [1, [12, 1]],
      [2, [1, 2]],
    ]);
    // 30 tokens × 100 nano-USD
    expect((await h.ledger.balance(userId)).balanceNano).toBe(USD - 3_000n);
    expect(h.upstream.requests[0]!.body).toEqual({ model: "alpha-embed", input: ["first", "second input", "x"] });
  });

  test("encodes base64 (as the OpenAI SDKs request by default) without asking the upstream to", async () => {
    const { secret } = await h.newUser(USD);
    const body = await (await h.embed(secret, { model: "test/embed", input: ["four", "a"], encoding_format: "base64" })).json();
    const decode = (b64: string) => Array.from(new Float32Array(Buffer.from(b64, "base64").buffer.slice(0)));
    expect(body.data.map((d: any) => decode(d.embedding))).toEqual([
      [4, 0],
      [1, 1],
    ]);
    expect(h.upstream.requests[0]!.body.encoding_format).toBeUndefined();
  });

  test("falls back to the next provider and skips providers that can't embed", async () => {
    const { secret } = await h.newUser(USD);
    h.upstream.set("openai", "alpha-embed", { status: 503, message: "down" });
    const body = await (await h.embed(secret, { model: "test/embed", input: "hello" })).json();
    expect(body.provider).toBe("Beta");
    expect(h.upstream.requests.map((r) => r.model)).toEqual(["alpha-embed", "beta-embed"]);
  });

  test("keeps chat and embedding models apart", async () => {
    const { secret } = await h.newUser(USD);
    const wrongWay = await h.embed(secret, { model: "test/chat", input: "hello" });
    expect(wrongWay.status).toBe(400);
    expect((await wrongWay.json()).error.message).toContain("not an embedding model");
    const otherWay = await h.chat(secret, hi("test/embed"));
    expect(otherWay.status).toBe(400);
    expect((await otherWay.json()).error.message).toContain("is an embedding model");
  });

  test("lists embedding models separately from text models", async () => {
    const text = (await (await h.get("/api/v1/models")).json()).data.map((m: any) => m.id);
    const embeddings = (await (await h.get("/api/v1/embeddings/models")).json()).data.map((m: any) => m.id);
    expect(text).not.toContain("test/embed");
    expect(embeddings).toEqual(["test/embed"]);
  });
});
