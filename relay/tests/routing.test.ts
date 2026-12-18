import { describe, expect, test } from "bun:test";
import type { Endpoint, Model } from "../src/packages/catalog/index.ts";
import { Health, planAttempts, type PlanInput } from "../src/packages/routing/index.ts";

function endpoint(id: number, slug: string, prompt: bigint, completion: bigint, extra: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    modelId: 1,
    modelSlug: "m/x",
    providerModelId: slug,
    tag: slug,
    prices: { prompt, completion, cacheRead: null, cacheWrite: null, reasoning: null, request: 0n },
    contextLength: 10_000,
    maxCompletionTokens: null,
    supportedParameters: [],
    quantization: null,
    enabled: true,
    provider: { id, slug, name: slug, adapter: "openai", baseUrl: "http://x", apiKeyEnv: "K", retainsPrompts: false, enabled: true },
    ...extra,
  };
}

const model = (endpoints: Endpoint[]): Model => ({
  id: 1,
  slug: "m/x",
  name: "X",
  author: { slug: "m", name: "M" },
  description: "",
  contextLength: 10_000,
  inputModalities: ["text"],
  outputModalities: ["text"],
  createdAt: new Date(),
  endpoints,
});

// cheap costs half as much per request as pricey, so it carries 1/1² : 1/2² = 4 : 1 of the weight (80%).
const cheap = endpoint(1, "cheap", 1000n, 2000n);
const pricey = endpoint(2, "pricey", 2000n, 4000n);

function plan(random: number, extra: Partial<PlanInput> = {}) {
  return planAttempts({
    models: [{ model: model([pricey, cheap]) }],
    prefs: {},
    usedParams: [],
    estPromptTokens: 100,
    isAvailable: () => true,
    health: new Health(),
    now: 0,
    random: () => random,
    ...extra,
  }).attempts.map((a) => a.endpoint.provider.slug);
}

describe("default routing", () => {
  test("weights endpoints by 1/price²: the cheaper one takes 80% of the random range", () => {
    // Catalog order is [pricey, cheap]: pricey owns draws in [0, 0.2), cheap owns [0.2, 1).
    expect(plan(0.1)).toEqual(["pricey", "cheap"]);
    expect(plan(0.25)).toEqual(["cheap", "pricey"]);
    expect(plan(0.95)).toEqual(["cheap", "pricey"]);
  });

  test("endpoints with an open breaker go last until the cooldown passes", () => {
    const health = new Health({ minSamples: 2 });
    health.record(1, { at: 0, ok: false });
    health.record(1, { at: 1, ok: false });
    expect(plan(0.5, { health, now: 2 })).toEqual(["pricey", "cheap"]);
    expect(plan(0.5, { health, now: 60_000 })).toEqual(["cheap", "pricey"]);
  });

  test("unavailable providers and too-small context windows are skipped", () => {
    expect(plan(0.1, { isAvailable: (e) => e.id !== 1 })).toEqual(["pricey"]);
    const tiny = endpoint(3, "tiny", 1n, 1n, { contextLength: 50 });
    const result = planAttempts({
      models: [{ model: model([tiny]) }],
      prefs: {},
      usedParams: [],
      estPromptTokens: 100,
      isAvailable: () => true,
      health: new Health(),
      now: 0,
      random: () => 0,
    });
    expect(result.attempts).toEqual([]);
    expect(result.excludedByRequest).toBe(true);
  });

  test("throughput sort prefers the fastest measured endpoint", () => {
    const health = new Health();
    health.record(2, { at: 0, ok: true, tps: 120 });
    health.record(1, { at: 0, ok: true, tps: 40 });
    expect(plan(0.1, { health, now: 1, models: [{ model: model([pricey, cheap]), sort: "throughput" }] })).toEqual(["pricey", "cheap"]);
  });
});
