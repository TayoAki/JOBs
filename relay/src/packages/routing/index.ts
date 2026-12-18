import { estimateCost, type Endpoint, type Model } from "../catalog/index.ts";
import type { ProviderPrefs } from "../llm/index.ts";
import { perMillionUsd } from "../money/index.ts";

export type SortBy = "price" | "throughput" | "latency";

export type EndpointHealth = { open: boolean; ttftP50Ms: number | null; tpsP50: number | null };

export interface HealthView {
  get(endpointId: number, now: number): EndpointHealth;
}

/** One endpoint to try, tagged with the position of its model in the fallback list. */
export type PlannedAttempt = { endpoint: Endpoint; modelIndex: number };

export type PlanInput = {
  /** Models in fallback order. */
  models: { model: Model; sort?: SortBy }[];
  prefs: ProviderPrefs;
  usedParams: string[];
  estPromptTokens: number;
  maxTokens?: number;
  /** True when the provider has a configured API key. */
  isAvailable: (e: Endpoint) => boolean;
  health: HealthView;
  now: number;
  random: () => number;
};

export type PlanResult = {
  attempts: PlannedAttempt[];
  /** When empty: did the request's own requirements rule everything out (a client error), or is nothing available? */
  excludedByRequest: boolean;
  reasons: string[];
};

function matches(e: Endpoint, slug: string): boolean {
  const s = slug.toLowerCase();
  return e.provider.slug === s || e.tag === s || `${e.provider.slug}/${e.tag}` === s;
}

/**
 * Decides which endpoints to try, in order. Filters by availability, provider preferences, required
 * parameters, data policy, context and price limits; breaker-open endpoints go last. Then orders by the
 * request's `order`, an explicit sort, or by default a random pick weighted by 1/price² (cheaper endpoints
 * get most traffic, others still get some). With allow_fallbacks=false only the first endpoint per model is kept.
 */
export function planAttempts(input: PlanInput): PlanResult {
  const { prefs } = input;
  const attempts: PlannedAttempt[] = [];
  const reasons: string[] = [];
  let excludedByRequest = false;
  const outputForPrice = input.maxTokens ?? 500;

  input.models.forEach(({ model, sort: variantSort }, modelIndex) => {
    const live = model.endpoints.filter((e) => e.enabled && e.provider.enabled && input.isAvailable(e));
    if (live.length === 0) {
      reasons.push(`${model.slug}: no provider is currently available`);
      return;
    }
    const why = new Set<string>();
    const fits = live.filter((e) => {
      if (prefs.only?.length && !prefs.only.some((s) => matches(e, s))) return void why.add("not in provider.only");
      if (prefs.ignore?.some((s) => matches(e, s))) return void why.add("in provider.ignore");
      if (prefs.data_collection === "deny" && e.provider.retainsPrompts) return void why.add("data_collection is deny");
      if (prefs.require_parameters && !input.usedParams.every((p) => e.supportedParameters.includes(p)))
        return void why.add("does not support every requested parameter");
      if (input.maxTokens !== undefined && e.maxCompletionTokens !== null && input.maxTokens > e.maxCompletionTokens)
        return void why.add("max_tokens exceeds the endpoint's output limit");
      if (Math.floor(input.estPromptTokens * 0.75) + (input.maxTokens ?? 0) > e.contextLength)
        return void why.add("request exceeds the context length");
      const mp = prefs.max_price;
      if (mp?.prompt !== undefined && (perMillionUsd(e.prices.prompt) ?? 0) > mp.prompt) return void why.add("prompt price above max_price");
      if (mp?.completion !== undefined && (perMillionUsd(e.prices.completion) ?? 0) > mp.completion)
        return void why.add("completion price above max_price");
      return true;
    });
    if (fits.length === 0) {
      excludedByRequest = true;
      reasons.push(`${model.slug}: no endpoint fits (${[...why].join("; ")})`);
      return;
    }

    const healthy = fits.filter((e) => !input.health.get(e.id, input.now).open);
    const tripped = fits.filter((e) => input.health.get(e.id, input.now).open);
    const sort = prefs.sort === undefined ? variantSort : typeof prefs.sort === "string" ? prefs.sort : prefs.sort.by;

    let ordered: Endpoint[];
    if (prefs.order?.length) {
      const first: Endpoint[] = [];
      for (const slug of prefs.order) for (const e of healthy) if (matches(e, slug) && !first.includes(e)) first.push(e);
      const rest = prefs.allow_fallbacks === false ? [] : order(healthy.filter((e) => !first.includes(e)), sort, input, outputForPrice);
      ordered = [...first, ...rest];
    } else {
      ordered = order(healthy, sort, input, outputForPrice);
    }
    ordered.push(...order(tripped, "price", input, outputForPrice));
    if (prefs.allow_fallbacks === false) ordered = ordered.slice(0, 1);
    for (const endpoint of ordered) attempts.push({ endpoint, modelIndex });
  });

  return { attempts, excludedByRequest: attempts.length === 0 && excludedByRequest, reasons };
}

function order(endpoints: Endpoint[], sort: SortBy | undefined, input: PlanInput, outputTokens: number): Endpoint[] {
  const price = (e: Endpoint) => Number(estimateCost(input.estPromptTokens, outputTokens, e.prices));
  if (sort === "price") return [...endpoints].sort((a, b) => price(a) - price(b));
  if (sort === "throughput") {
    const tps = (e: Endpoint) => input.health.get(e.id, input.now).tpsP50 ?? -1;
    return [...endpoints].sort((a, b) => tps(b) - tps(a) || price(a) - price(b));
  }
  if (sort === "latency") {
    const ttft = (e: Endpoint) => input.health.get(e.id, input.now).ttftP50Ms ?? Number.MAX_SAFE_INTEGER;
    return [...endpoints].sort((a, b) => ttft(a) - ttft(b) || price(a) - price(b));
  }
  // Weighted random order without replacement, weight 1/price².
  const pool = endpoints.map((e) => ({ e, w: 1 / Math.max(price(e), 1) ** 2 }));
  const out: Endpoint[] = [];
  while (pool.length) {
    const total = pool.reduce((s, p) => s + p.w, 0);
    let r = input.random() * total;
    let i = 0;
    while (i < pool.length - 1 && (r -= pool[i]!.w) > 0) i++;
    out.push(pool.splice(i, 1)[0]!.e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Endpoint health: a rolling window per endpoint and a simple breaker.
// ---------------------------------------------------------------------------

type Sample = { at: number; ok: boolean; ttftMs?: number; tps?: number };

export type HealthOptions = { windowMs?: number; minSamples?: number; failureRatio?: number; cooldownMs?: number };

/** In-process health. One gateway instance sees its own traffic; share it via Redis when running several. */
export class Health implements HealthView {
  private samples = new Map<number, Sample[]>();
  private openUntil = new Map<number, number>();
  private readonly o: Required<HealthOptions>;

  constructor(opts: HealthOptions = {}) {
    this.o = { windowMs: 5 * 60_000, minSamples: 5, failureRatio: 0.5, cooldownMs: 30_000, ...opts };
  }

  record(endpointId: number, sample: Sample): void {
    const list = this.samples.get(endpointId) ?? [];
    list.push(sample);
    while (list.length > 200 || (list[0] && list[0].at < sample.at - this.o.windowMs)) list.shift();
    this.samples.set(endpointId, list);
    if (!sample.ok) {
      const failures = list.filter((s) => !s.ok).length;
      if (list.length >= this.o.minSamples && failures / list.length >= this.o.failureRatio)
        this.openUntil.set(endpointId, sample.at + this.o.cooldownMs);
    }
  }

  /** Forgets all samples and closes every breaker. */
  clear(): void {
    this.samples.clear();
    this.openUntil.clear();
  }

  get(endpointId: number, now: number): EndpointHealth {
    const recent = (this.samples.get(endpointId) ?? []).filter((s) => s.at >= now - this.o.windowMs && s.ok);
    return {
      open: (this.openUntil.get(endpointId) ?? 0) > now,
      ttftP50Ms: median(recent.map((s) => s.ttftMs)),
      tpsP50: median(recent.map((s) => s.tps)),
    };
  }
}

function median(values: (number | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}
