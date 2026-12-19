import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { estimateCost, type Catalog, type Endpoint, type Model } from "../catalog/index.ts";
import type { Db } from "../db/index.ts";
import { remainingNano, spendInWindow, type ApiKey, type ApiKeys } from "../keys/index.ts";
import type { Ledger } from "../ledger/index.ts";
import {
  ChatRequestSchema,
  EmbeddingsRequestSchema,
  estimatePromptTokens,
  ProviderError,
  requestedMaxTokens,
  usedParameters,
} from "../llm/index.ts";
import { maxBig, nanoToDecimal, nanoToUsd } from "../money/index.ts";
import type { RateLimiter } from "../ratelimit/index.ts";
import { planAttempts, type Health, type SortBy } from "../routing/index.ts";
import { handleEmbeddings, isEmbeddingModel } from "./lib/embeddings.ts";
import { chunkFor, completionJson, errorChunk, errorResponse, finishChunk, sse, usageChunk } from "./lib/format.ts";
import { ClientCancelled, Run } from "./lib/run.ts";

export type GatewayConfig = {
  /** Abort an attempt (and try the next endpoint) if no output arrives within this time. */
  firstTokenTimeoutMs: number;
  /** Abort a stream that goes quiet for this long after it started. */
  idleTimeoutMs: number;
  /** Output tokens assumed when sizing a hold for a request without max_tokens, and sent to providers that require a cap. */
  defaultMaxTokens: number;
};

export type GatewayDeps = {
  db: Db;
  keys: ApiKeys;
  ledger: Ledger;
  catalog: Catalog;
  health: Health;
  limiter: RateLimiter;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  random: () => number;
  config: GatewayConfig;
  log?: (msg: string, err?: unknown) => void;
};

const VARIANT_SORT: Record<string, SortBy> = { nitro: "throughput", floor: "price" };

type AuthEnv = { Variables: { apiKey: ApiKey } };

/** The public API (`/api/v1/*`), authenticated by API key. */
export function createGateway(deps: GatewayDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const log = deps.log ?? ((msg, err) => console.error(`[gateway] ${msg}`, err ?? ""));
  const available = (e: Endpoint) => Boolean(deps.env[e.provider.apiKeyEnv]);

  app.use("/api/v1/*", cors({ origin: "*", allowHeaders: ["Authorization", "Content-Type", "HTTP-Referer", "X-Title"], maxAge: 86400 }));

  const requireKey = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    const header = c.req.header("authorization") ?? "";
    const secret = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!secret) return errorResponse(401, "No API key provided. Send it as: Authorization: Bearer <key>");
    const key = await deps.keys.authenticate(secret);
    if (!key) return errorResponse(401, "Invalid, disabled or deleted API key");
    c.set("apiKey", key);
    await next();
  };

  // ------------------------------------------------------------------ chat completions
  app.post("/api/v1/chat/completions", requireKey, async (c) => {
    const startedAt = deps.now();
    const key = c.get("apiKey");

    const limited = deps.limiter.take(`key:${key.id}`, startedAt);
    if (!limited.ok)
      return errorResponse(429, "Rate limit exceeded for this API key", { headers: { "retry-after": String(limited.retryAfterSec) } });

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return errorResponse(400, "Request body must be JSON");
    }
    const parsed = ChatRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
      return errorResponse(400, `Invalid request: ${issues.join("; ")}`, { metadata: { issues: parsed.error.issues.slice(0, 20) } });
    }
    const request = parsed.data;

    // Resolve model names (with :nitro / :floor variants) in fallback order.
    const names = request.models ? [...(request.model && !request.models.includes(request.model) ? [request.model] : []), ...request.models] : [request.model!];
    const resolved: { model: Model; sort?: SortBy }[] = [];
    for (const name of names) {
      const found = await resolveModel(deps.catalog, name);
      if (!found) return errorResponse(400, `${name} is not a valid model ID`);
      if (isEmbeddingModel(found.model)) return errorResponse(400, `${name} is an embedding model. Use /api/v1/embeddings`);
      resolved.push(found);
    }

    if (key.limitNano !== null) {
      const fresh = await deps.keys.get(key.id);
      if (!fresh || remainingNano(fresh, new Date(startedAt))! <= 0n) return errorResponse(403, "Key limit exceeded");
    }

    const promptEstimate = estimatePromptTokens(request);
    const maxTokens = requestedMaxTokens(request);
    const plan = planAttempts({
      models: resolved,
      prefs: request.provider ?? {},
      usedParams: usedParameters(request),
      estPromptTokens: promptEstimate,
      maxTokens,
      isAvailable: available,
      health: deps.health,
      now: startedAt,
      random: deps.random,
    });
    if (plan.attempts.length === 0) {
      return plan.excludedByRequest
        ? errorResponse(400, `No endpoint can serve this request: ${plan.reasons.join(" | ")}`)
        : errorResponse(503, `No provider is available: ${plan.reasons.join(" | ")}`);
    }

    // Hold enough for the priciest endpoint in the plan, so fallbacks never need a second hold.
    const holdOutput = (e: Endpoint) => maxTokens ?? Math.min(e.maxCompletionTokens ?? deps.config.defaultMaxTokens, deps.config.defaultMaxTokens);
    const holdNano = maxBig(...plan.attempts.map(({ endpoint: e }) => estimateCost(promptEstimate, holdOutput(e), e.prices)));
    const generationId = `gen-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const started = await deps.ledger.startGeneration({
      id: generationId,
      userId: key.userId,
      apiKeyId: key.id,
      requestedModel: names.join(","),
      holdNano,
      streamed: request.stream === true,
      appTitle: c.req.header("x-title")?.slice(0, 200) ?? null,
      appUrl: c.req.header("http-referer")?.slice(0, 500) ?? null,
      now: new Date(startedAt),
    });
    if (!started) return errorResponse(402, "Insufficient credits. Add credits to keep making requests.");

    const run = new Run(
      {
        ledger: deps.ledger,
        health: deps.health,
        env: deps.env,
        fetch: deps.fetch,
        now: deps.now,
        firstTokenTimeoutMs: deps.config.firstTokenTimeoutMs,
        idleTimeoutMs: deps.config.idleTimeoutMs,
        defaultMaxTokens: deps.config.defaultMaxTokens,
      },
      { generationId, request, plan: plan.attempts, promptEstimate, maxTokens, startedAt },
    );
    c.req.raw.signal?.addEventListener("abort", () => run.cancel());
    const includeReasoning = request.reasoning?.exclude !== true;
    const created = Math.floor(startedAt / 1000);

    const ok = await run.open(request.stream ? "first" : "full");
    if (!ok) {
      if (run.isCancelled) {
        await run.finalize("cancelled").catch((e) => log("finalize failed", e));
        return errorResponse(499, "Client closed the request");
      }
      const failure = failureOf(run);
      await run.finalize("failed", failure).catch((e) => log("finalize failed", e));
      return errorResponse(failure.code, failure.message, {
        metadata: { generation_id: generationId, attempts: run.attempts.map(({ provider, errorKind, status, message }) => ({ provider, error: errorKind, status, message })) },
      });
    }

    const meta = { id: generationId, created, endpoint: run.endpoint! };
    if (!request.stream) {
      const s = await run.finalize("completed");
      return Response.json(completionJson(meta, run.acc, s.usage, s.costNano, includeReasoning), { headers: { "x-generation-id": generationId } });
    }

    let closed = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const send = (data: unknown) => {
      if (closed) return;
      try {
        controller.enqueue(sse(data));
      } catch {
        closed = true;
      }
    };
    const pump = async () => {
      let first = true;
      const emit = (ev: Parameters<typeof chunkFor>[1]) => {
        const chunk = chunkFor(meta, ev, first, includeReasoning);
        if (chunk) {
          send(chunk);
          first = false;
        }
      };
      try {
        for (const ev of run.pending) emit(ev);
        for await (const ev of run.rest()) emit(ev);
        if (run.isCancelled) throw new ClientCancelled();
        const s = await run.finalize("completed");
        send(finishChunk(meta, s.finish ?? "stop", run.acc.nativeFinish));
        send(usageChunk(meta, s.usage, s.costNano));
        send("[DONE]");
      } catch (err) {
        if (run.isCancelled || err instanceof ClientCancelled) {
          await run.finalize("cancelled").catch((e) => log("finalize failed", e));
          return;
        }
        const pe = err instanceof ProviderError ? err : new ProviderError("server", err instanceof Error ? err.message : String(err));
        run.lastError = pe;
        const code = pe.kind === "timeout" ? 408 : 502;
        const s = await run.finalize("failed", { code, message: pe.message }).catch((e) => log("finalize failed", e));
        send(errorChunk(meta, code, pe.message));
        if (s) send(usageChunk(meta, s.usage, s.costNano));
        send("[DONE]");
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        controller = ctrl;
        void pump();
      },
      cancel() {
        closed = true;
        run.cancel();
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-generation-id": generationId,
      },
    });
  });

  // ------------------------------------------------------------------ embeddings
  app.post("/api/v1/embeddings", requireKey, async (c) => {
    const key = c.get("apiKey");
    const limited = deps.limiter.take(`key:${key.id}`, deps.now());
    if (!limited.ok)
      return errorResponse(429, "Rate limit exceeded for this API key", { headers: { "retry-after": String(limited.retryAfterSec) } });
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return errorResponse(400, "Request body must be JSON");
    }
    const parsed = EmbeddingsRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "body"}: ${i.message}`);
      return errorResponse(400, `Invalid request: ${issues.join("; ")}`);
    }
    const model = await deps.catalog.get(parsed.data.model);
    if (!model) return errorResponse(400, `${parsed.data.model} is not a valid model ID`);
    if (!isEmbeddingModel(model)) return errorResponse(400, `${model.slug} is not an embedding model. Use /api/v1/chat/completions`);
    if (key.limitNano !== null) {
      const fresh = await deps.keys.get(key.id);
      if (!fresh || remainingNano(fresh, new Date(deps.now()))! <= 0n) return errorResponse(403, "Key limit exceeded");
    }
    return handleEmbeddings(
      { ledger: deps.ledger, health: deps.health, env: deps.env, fetch: deps.fetch, now: deps.now, random: deps.random, timeoutMs: deps.config.firstTokenTimeoutMs },
      key,
      model,
      parsed.data,
      { appTitle: c.req.header("x-title")?.slice(0, 200) ?? null, appUrl: c.req.header("http-referer")?.slice(0, 500) ?? null },
    );
  });

  // ------------------------------------------------------------------ catalog
  const listed = async (embeddings: boolean) =>
    (await deps.catalog.list()).filter((m) => isEmbeddingModel(m) === embeddings && m.endpoints.some((e) => e.enabled && e.provider.enabled && available(e)));

  /** Text models. Embedding models are listed separately, as on OpenRouter. */
  app.get("/api/v1/models", async () => Response.json({ data: (await listed(false)).map((m) => modelJson(m, available)) }));
  app.get("/api/v1/embeddings/models", async () => Response.json({ data: (await listed(true)).map((m) => modelJson(m, available)) }));

  app.get("/api/v1/models/:author/:slug/endpoints", async (c) => {
    const model = await deps.catalog.get(`${c.req.param("author")}/${c.req.param("slug")}`);
    if (!model) return errorResponse(404, "Model not found");
    const stats = await endpointStats(deps.db, new Date(deps.now() - 30 * 60_000));
    const now = deps.now();
    return Response.json({
      data: {
        ...modelJson(model, available),
        endpoints: model.endpoints
          .filter((e) => e.enabled && e.provider.enabled)
          .map((e) => {
            const s = stats.get(e.id);
            const h = deps.health.get(e.id, now);
            return {
              name: `${e.provider.name} | ${e.providerModelId}`,
              provider_name: e.provider.name,
              tag: e.tag,
              context_length: e.contextLength,
              max_completion_tokens: e.maxCompletionTokens,
              quantization: e.quantization,
              pricing: pricingJson(e),
              supported_parameters: e.supportedParameters,
              status: !available(e) ? "unavailable" : h.open ? "degraded" : "ok",
              uptime_last_30m: s && s.total > 0 ? Math.round((s.ok / s.total) * 1000) / 10 : null,
              latency_last_30m: s ? { p50: s.ttftP50, p90: s.ttftP90 } : null,
              throughput_last_30m: s ? { p50: s.tpsP50 } : null,
            };
          }),
      },
    });
  });

  // ------------------------------------------------------------------ account lookups (by API key)
  app.get("/api/v1/generation", requireKey, async (c) => {
    const id = c.req.query("id");
    if (!id) return errorResponse(400, "Missing id query parameter");
    const [g] = await deps.db`
      select g.*, m.slug as model_slug, p.name as provider_name from generations g
      left join models m on m.id = g.model_id
      left join endpoints e on e.id = g.endpoint_id left join providers p on p.id = e.provider_id
      where g.id = ${id} and g.user_id = ${c.get("apiKey").userId}`;
    if (!g) return errorResponse(404, "Generation not found");
    return Response.json({
      data: {
        id: g.id,
        model: g.model_slug,
        requested_model: g.requested_model,
        provider_name: g.provider_name,
        status: g.status,
        streamed: g.streamed,
        created_at: g.created_at,
        tokens_prompt: g.prompt_tokens,
        tokens_completion: g.completion_tokens,
        native_tokens_reasoning: g.reasoning_tokens,
        native_tokens_cached: g.cached_tokens,
        usage_estimated: g.usage_estimated,
        total_cost: nanoToUsd(g.cost_nano),
        finish_reason: g.finish_reason,
        latency: g.ttft_ms,
        generation_time: g.latency_ms,
        app_title: g.app_title,
        error: g.error_message ? { code: g.error_code, message: g.error_message } : null,
        attempts: g.attempts,
      },
    });
  });

  app.get("/api/v1/key", requireKey, async (c) => {
    const key = (await deps.keys.get(c.get("apiKey").id))!;
    const now = new Date(deps.now());
    const remaining = remainingNano(key, now);
    return Response.json({
      data: {
        label: key.label,
        name: key.name,
        limit: key.limitNano === null ? null : nanoToUsd(key.limitNano),
        limit_reset: key.limitReset,
        limit_remaining: remaining === null ? null : nanoToUsd(remaining),
        usage: nanoToUsd(key.totalSpendNano),
        usage_in_window: nanoToUsd(spendInWindow(key, now)),
        rate_limit: { requests: deps.limiter.limitPerMinute, interval: "1m" },
      },
    });
  });

  app.get("/api/v1/credits", requireKey, async (c) => {
    const userId = c.get("apiKey").userId;
    const [sums] = await deps.db`
      select coalesce(sum(amount_nano) filter (where kind <> 'usage'), 0)::bigint as credits,
             coalesce(-sum(amount_nano) filter (where kind = 'usage'), 0)::bigint as usage
      from ledger_entries where user_id = ${userId}`;
    const balance = await deps.ledger.balance(userId);
    return Response.json({
      data: {
        total_credits: nanoToUsd(sums.credits),
        total_usage: nanoToUsd(sums.usage),
        balance: nanoToUsd(balance.balanceNano),
        held: nanoToUsd(balance.heldNano),
      },
    });
  });

  app.notFound(() => errorResponse(404, "Not found"));
  app.onError((err) => {
    log("unhandled error", err);
    return errorResponse(500, "Internal error");
  });
  return app;
}

async function resolveModel(catalog: Catalog, name: string): Promise<{ model: Model; sort?: SortBy } | null> {
  const exact = await catalog.get(name);
  if (exact) return { model: exact };
  const at = name.lastIndexOf(":");
  if (at > 0) {
    const sort = VARIANT_SORT[name.slice(at + 1)];
    const model = await catalog.get(name.slice(0, at));
    if (sort && model) return { model, sort };
  }
  return null;
}

function failureOf(run: Run): { code: number; message: string } {
  const e = run.lastError;
  if (!e) return { code: 503, message: "No provider could serve this request" };
  const failures = run.attempts.filter((a) => !a.ok);
  if (failures.length > 0 && failures.every((a) => a.errorKind === "rate_limited"))
    return { code: 429, message: `All providers are rate limited: ${e.message}` };
  if (e.kind === "bad_request" || e.kind === "context_length") return { code: 400, message: e.message };
  if (e.kind === "timeout") return { code: 408, message: e.message };
  return { code: 502, message: `Provider error: ${e.message}` };
}

function pricingJson(e: Endpoint) {
  return {
    prompt: nanoToDecimal(e.prices.prompt),
    completion: nanoToDecimal(e.prices.completion),
    request: nanoToDecimal(e.prices.request),
    ...(e.prices.cacheRead !== null ? { input_cache_read: nanoToDecimal(e.prices.cacheRead) } : {}),
    ...(e.prices.cacheWrite !== null ? { input_cache_write: nanoToDecimal(e.prices.cacheWrite) } : {}),
    ...(e.prices.reasoning !== null ? { internal_reasoning: nanoToDecimal(e.prices.reasoning) } : {}),
  };
}

/** The model as listed publicly. Price shown is the cheapest available endpoint's. */
function modelJson(m: Model, available: (e: Endpoint) => boolean) {
  const live = m.endpoints.filter((e) => e.enabled && e.provider.enabled && available(e));
  const pool = live.length ? live : m.endpoints;
  const cheapest = [...pool].sort((a, b) => Number(a.prices.prompt + a.prices.completion - (b.prices.prompt + b.prices.completion)))[0];
  return {
    id: m.slug,
    canonical_slug: m.slug,
    name: m.name,
    created: Math.floor(m.createdAt.getTime() / 1000),
    description: m.description,
    context_length: m.contextLength,
    architecture: {
      modality: `${m.inputModalities.join("+")}->${m.outputModalities.join("+")}`,
      input_modalities: m.inputModalities,
      output_modalities: m.outputModalities,
    },
    pricing: cheapest ? pricingJson(cheapest) : null,
    top_provider: cheapest ? { context_length: cheapest.contextLength, max_completion_tokens: cheapest.maxCompletionTokens } : null,
    supported_parameters: [...new Set(pool.flatMap((e) => e.supportedParameters))].sort(),
    providers: live.map((e) => e.provider.slug),
  };
}

type Stat = { total: number; ok: number; ttftP50: number | null; ttftP90: number | null; tpsP50: number | null };

/** Per-endpoint success rate and latency from recent attempts. */
async function endpointStats(db: Db, since: Date): Promise<Map<number, Stat>> {
  const rows: { attempts: { endpointId: number; ok: boolean; errorKind?: string; ttftMs?: number; latencyMs: number }[] }[] = await db`
    select attempts from generations where created_at > ${since} order by created_at desc limit 5000`;
  const acc = new Map<number, { total: number; ok: number; ttft: number[] }>();
  for (const r of rows)
    for (const a of r.attempts) {
      if (a.errorKind === "cancelled") continue;
      const s = acc.get(a.endpointId) ?? { total: 0, ok: 0, ttft: [] };
      s.total++;
      if (a.ok) {
        s.ok++;
        if (typeof a.ttftMs === "number") s.ttft.push(a.ttftMs);
      }
      acc.set(a.endpointId, s);
    }
  const pct = (v: number[], p: number) => (v.length ? [...v].sort((x, y) => x - y)[Math.min(v.length - 1, Math.floor(p * v.length))]! : null);
  const out = new Map<number, Stat>();
  for (const [id, s] of acc) out.set(id, { total: s.total, ok: s.ok, ttftP50: pct(s.ttft, 0.5), ttftP90: pct(s.ttft, 0.9), tpsP50: null });
  return out;
}
