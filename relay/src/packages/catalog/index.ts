import type { Db } from "../db/index.ts";
import type { Usage } from "../llm/index.ts";
import { usdToNano } from "../money/index.ts";

export type AdapterKind = "openai" | "anthropic" | "google";

export type Provider = {
  id: number;
  slug: string;
  name: string;
  adapter: AdapterKind;
  baseUrl: string;
  apiKeyEnv: string;
  retainsPrompts: boolean;
  enabled: boolean;
};

/** Nano-USD per token; `request` is per request. Null cache/reasoning prices fall back to prompt/completion. */
export type Prices = {
  prompt: bigint;
  completion: bigint;
  cacheRead: bigint | null;
  cacheWrite: bigint | null;
  reasoning: bigint | null;
  request: bigint;
};

/** One provider's offering of one model. */
export type Endpoint = {
  id: number;
  modelId: number;
  modelSlug: string;
  provider: Provider;
  providerModelId: string;
  tag: string;
  prices: Prices;
  contextLength: number;
  maxCompletionTokens: number | null;
  supportedParameters: string[];
  quantization: string | null;
  enabled: boolean;
};

export type Model = {
  id: number;
  slug: string;
  name: string;
  author: { slug: string; name: string };
  description: string;
  contextLength: number;
  inputModalities: string[];
  outputModalities: string[];
  createdAt: Date;
  endpoints: Endpoint[];
};

/** Exact cost of a generation from provider-reported usage. */
export function computeCost(usage: Usage, prices: Prices): bigint {
  const cached = BigInt(usage.cachedTokens);
  const cacheWrite = BigInt(usage.cacheWriteTokens);
  const uncachedPrompt = BigInt(Math.max(0, usage.promptTokens - usage.cachedTokens - usage.cacheWriteTokens));
  const reasoning = BigInt(usage.reasoningTokens);
  const output = BigInt(Math.max(0, usage.completionTokens - usage.reasoningTokens));
  return (
    uncachedPrompt * prices.prompt +
    cached * (prices.cacheRead ?? prices.prompt) +
    cacheWrite * (prices.cacheWrite ?? prices.prompt) +
    output * prices.completion +
    reasoning * (prices.reasoning ?? prices.completion) +
    prices.request
  );
}

/** Upper-bound cost for sizing a hold. */
export function estimateCost(promptTokens: number, completionTokens: number, prices: Prices): bigint {
  const completionPrice = prices.reasoning !== null && prices.reasoning > prices.completion ? prices.reasoning : prices.completion;
  return BigInt(promptTokens) * prices.prompt + BigInt(completionTokens) * completionPrice + prices.request;
}

type ModelRow = {
  id: bigint;
  slug: string;
  name: string;
  description: string;
  context_length: number;
  input_modalities: string[];
  output_modalities: string[];
  created_at: Date;
  author_slug: string;
  author_name: string;
};

type EndpointRow = {
  id: bigint;
  model_id: bigint;
  model_slug: string;
  provider_model_id: string;
  tag: string;
  prompt_nano: bigint;
  completion_nano: bigint;
  cache_read_nano: bigint | null;
  cache_write_nano: bigint | null;
  reasoning_nano: bigint | null;
  request_nano: bigint;
  context_length: number;
  max_completion_tokens: number | null;
  supported_parameters: string[];
  quantization: string | null;
  enabled: boolean;
  p_id: bigint;
  p_slug: string;
  p_name: string;
  p_adapter: AdapterKind;
  p_base_url: string;
  p_api_key_env: string;
  p_retains_prompts: boolean;
  p_enabled: boolean;
};

/** Read-mostly view of models and endpoints, cached for `ttlMs`. */
export class Catalog {
  private cache: { at: number; models: Map<string, Model> } | null = null;
  constructor(
    private readonly db: Db,
    private readonly opts: { ttlMs?: number; now?: () => number } = {},
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  async models(): Promise<Map<string, Model>> {
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.ttlMs ?? 30_000;
    if (this.cache && now - this.cache.at < ttl) return this.cache.models;
    const models = await this.load();
    this.cache = { at: now, models };
    return models;
  }

  async get(slug: string): Promise<Model | undefined> {
    return (await this.models()).get(slug);
  }

  async list(): Promise<Model[]> {
    return [...(await this.models()).values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.slug.localeCompare(b.slug));
  }

  private async load(): Promise<Map<string, Model>> {
    const modelRows: ModelRow[] = await this.db`
      select m.id, m.slug, m.name, m.description, m.context_length, m.input_modalities, m.output_modalities, m.created_at,
             a.slug as author_slug, a.name as author_name
      from models m join authors a on a.id = m.author_id`;
    const endpointRows: EndpointRow[] = await this.db`
      select e.*, m.slug as model_slug,
             p.id as p_id, p.slug as p_slug, p.name as p_name, p.adapter as p_adapter, p.base_url as p_base_url,
             p.api_key_env as p_api_key_env, p.retains_prompts as p_retains_prompts, p.enabled as p_enabled
      from endpoints e join models m on m.id = e.model_id join providers p on p.id = e.provider_id
      order by e.id`;
    const models = new Map<string, Model>();
    for (const r of modelRows) {
      models.set(r.slug, {
        id: Number(r.id),
        slug: r.slug,
        name: r.name,
        author: { slug: r.author_slug, name: r.author_name },
        description: r.description,
        contextLength: r.context_length,
        inputModalities: r.input_modalities,
        outputModalities: r.output_modalities,
        createdAt: r.created_at,
        endpoints: [],
      });
    }
    for (const r of endpointRows) {
      models.get(r.model_slug)?.endpoints.push({
        id: Number(r.id),
        modelId: Number(r.model_id),
        modelSlug: r.model_slug,
        providerModelId: r.provider_model_id,
        tag: r.tag,
        prices: {
          prompt: r.prompt_nano,
          completion: r.completion_nano,
          cacheRead: r.cache_read_nano,
          cacheWrite: r.cache_write_nano,
          reasoning: r.reasoning_nano,
          request: r.request_nano,
        },
        contextLength: r.context_length,
        maxCompletionTokens: r.max_completion_tokens,
        supportedParameters: r.supported_parameters,
        quantization: r.quantization,
        enabled: r.enabled,
        provider: {
          id: Number(r.p_id),
          slug: r.p_slug,
          name: r.p_name,
          adapter: r.p_adapter,
          baseUrl: r.p_base_url,
          apiKeyEnv: r.p_api_key_env,
          retainsPrompts: r.p_retains_prompts,
          enabled: r.p_enabled,
        },
      });
    }
    return models;
  }
}

// ---------------------------------------------------------------------------
// Seeding. Prices in seed files are USD per token as decimal strings, like provider price sheets.
// ---------------------------------------------------------------------------

export type CatalogSeed = {
  providers: {
    slug: string;
    name: string;
    adapter: AdapterKind;
    base_url: string;
    api_key_env: string;
    retains_prompts?: boolean;
    enabled?: boolean;
  }[];
  authors: { slug: string; name: string; website?: string }[];
  models: {
    slug: string;
    name: string;
    author: string;
    description?: string;
    context_length: number;
    input_modalities?: string[];
    output_modalities?: string[];
    endpoints: {
      provider: string;
      provider_model_id: string;
      tag?: string;
      pricing: { prompt: string; completion: string; cache_read?: string; cache_write?: string; reasoning?: string; request?: string };
      context_length?: number;
      max_completion_tokens?: number;
      supported_parameters?: string[];
      quantization?: string;
      enabled?: boolean;
    }[];
  }[];
};

/** Inserts or updates everything in the seed. Safe to run repeatedly. */
export async function seedCatalog(db: Db, seed: CatalogSeed): Promise<{ models: number; endpoints: number }> {
  let endpoints = 0;
  await db.begin(async (tx) => {
    for (const p of seed.providers) {
      await tx`
        insert into providers (slug, name, adapter, base_url, api_key_env, retains_prompts, enabled)
        values (${p.slug}, ${p.name}, ${p.adapter}, ${p.base_url}, ${p.api_key_env}, ${p.retains_prompts ?? false}, ${p.enabled ?? true})
        on conflict (slug) do update set name = excluded.name, adapter = excluded.adapter, base_url = excluded.base_url,
          api_key_env = excluded.api_key_env, retains_prompts = excluded.retains_prompts, enabled = excluded.enabled`;
    }
    for (const a of seed.authors) {
      await tx`
        insert into authors (slug, name, website) values (${a.slug}, ${a.name}, ${a.website ?? null})
        on conflict (slug) do update set name = excluded.name, website = excluded.website`;
    }
    for (const m of seed.models) {
      const [author] = await tx`select id from authors where slug = ${m.author}`;
      if (!author) throw new Error(`Seed model ${m.slug} names unknown author ${m.author}`);
      const [model] = await tx`
        insert into models (slug, name, author_id, description, context_length, input_modalities, output_modalities)
        values (${m.slug}, ${m.name}, ${author.id}, ${m.description ?? ""}, ${m.context_length},
                ${m.input_modalities ?? ["text"]}, ${m.output_modalities ?? ["text"]})
        on conflict (slug) do update set name = excluded.name, author_id = excluded.author_id, description = excluded.description,
          context_length = excluded.context_length, input_modalities = excluded.input_modalities, output_modalities = excluded.output_modalities
        returning id`;
      for (const e of m.endpoints) {
        const [provider] = await tx`select id from providers where slug = ${e.provider}`;
        if (!provider) throw new Error(`Seed endpoint for ${m.slug} names unknown provider ${e.provider}`);
        const p = e.pricing;
        const opt = (v: string | undefined) => (v === undefined ? null : usdToNano(v));
        await tx`
          insert into endpoints (model_id, provider_id, provider_model_id, tag, prompt_nano, completion_nano, cache_read_nano,
            cache_write_nano, reasoning_nano, request_nano, context_length, max_completion_tokens, supported_parameters, quantization, enabled)
          values (${model.id}, ${provider.id}, ${e.provider_model_id}, ${e.tag ?? e.provider}, ${usdToNano(p.prompt)},
            ${usdToNano(p.completion)}, ${opt(p.cache_read)}, ${opt(p.cache_write)}, ${opt(p.reasoning)}, ${opt(p.request) ?? 0n},
            ${e.context_length ?? m.context_length}, ${e.max_completion_tokens ?? null}, ${e.supported_parameters ?? []},
            ${e.quantization ?? null}, ${e.enabled ?? true})
          on conflict (model_id, tag) do update set provider_id = excluded.provider_id, provider_model_id = excluded.provider_model_id,
            prompt_nano = excluded.prompt_nano, completion_nano = excluded.completion_nano, cache_read_nano = excluded.cache_read_nano,
            cache_write_nano = excluded.cache_write_nano, reasoning_nano = excluded.reasoning_nano, request_nano = excluded.request_nano,
            context_length = excluded.context_length, max_completion_tokens = excluded.max_completion_tokens,
            supported_parameters = excluded.supported_parameters, quantization = excluded.quantization, enabled = excluded.enabled`;
        endpoints++;
      }
    }
  });
  return { models: seed.models.length, endpoints };
}
