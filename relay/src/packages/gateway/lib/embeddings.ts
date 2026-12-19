import { computeCost, estimateCost, type Endpoint, type Model } from "../../catalog/index.ts";
import type { ApiKey } from "../../keys/index.ts";
import type { Attempt, Ledger } from "../../ledger/index.ts";
import { ProviderError, type EmbeddingsRequest, type Usage } from "../../llm/index.ts";
import { maxBig, nanoToUsd } from "../../money/index.ts";
import { createAdapter } from "../../providers/index.ts";
import { planAttempts, type Health } from "../../routing/index.ts";
import { errorResponse } from "./format.ts";

export type EmbedDeps = {
  ledger: Ledger;
  health: Health;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  random: () => number;
  timeoutMs: number;
};

/** True when the model's output is embeddings rather than text. */
export function isEmbeddingModel(m: Model): boolean {
  return m.outputModalities.includes("embeddings");
}

/** An endpoint can embed when its provider's key is set and its adapter style supports embeddings. */
function canEmbed(e: Endpoint, env: Record<string, string | undefined>): boolean {
  return Boolean(env[e.provider.apiKeyEnv]) && e.provider.adapter === "openai";
}

const estimate = (text: string) => Math.ceil(text.length / 3) + 1;

/** OpenAI's base64 format: little-endian float32 bytes. The official SDKs request this by default. */
function toBase64(vector: number[] | string): string {
  if (typeof vector === "string") return vector;
  return Buffer.from(new Float32Array(vector).buffer).toString("base64");
}

/**
 * Handles one embeddings request for an already-authenticated key: plan endpoints, hold credit, try endpoints
 * in order (retryable failures move on), then settle at the endpoint's prompt price.
 */
export async function handleEmbeddings(
  deps: EmbedDeps,
  key: ApiKey,
  model: Model,
  req: EmbeddingsRequest,
  meta: { appTitle: string | null; appUrl: string | null },
): Promise<Response> {
  const startedAt = deps.now();
  const inputs = typeof req.input === "string" ? [req.input] : req.input;
  const perInput = inputs.map(estimate);
  const totalEstimate = perInput.reduce((a, b) => a + b, 0);

  // Context limits apply per input, so plan with the largest single input.
  const plan = planAttempts({
    models: [{ model }],
    prefs: req.provider ?? {},
    usedParams: [],
    estPromptTokens: Math.max(...perInput),
    isAvailable: (e) => canEmbed(e, deps.env),
    health: deps.health,
    now: startedAt,
    random: deps.random,
  });
  if (plan.attempts.length === 0) {
    return plan.excludedByRequest
      ? errorResponse(400, `No endpoint can serve this request: ${plan.reasons.join(" | ")}`)
      : errorResponse(503, `No provider is available: ${plan.reasons.join(" | ")}`);
  }

  const holdNano = maxBig(...plan.attempts.map(({ endpoint: e }) => estimateCost(totalEstimate, 0, e.prices)));
  const generationId = `gen-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const started = await deps.ledger.startGeneration({
    id: generationId,
    userId: key.userId,
    apiKeyId: key.id,
    requestedModel: model.slug,
    holdNano,
    streamed: false,
    appTitle: meta.appTitle,
    appUrl: meta.appUrl,
    now: new Date(startedAt),
  });
  if (!started) return errorResponse(402, "Insufficient credits. Add credits to keep making requests.");

  const attempts: Attempt[] = [];
  let lastError: ProviderError | null = null;
  for (const { endpoint } of plan.attempts) {
    const adapter = createAdapter(endpoint.provider, deps.env, deps.fetch);
    if (!adapter?.embed) continue;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new ProviderError("timeout", `${endpoint.provider.name} took longer than ${deps.timeoutMs} ms`)), deps.timeoutMs);
    const t0 = deps.now();
    try {
      // Always fetch floats; encode to base64 here when asked, so it works whatever the upstream supports.
      const result = await adapter.embed({ providerModelId: endpoint.providerModelId, input: inputs, dimensions: req.dimensions }, controller.signal);
      if (req.encoding_format === "base64") result.embeddings = result.embeddings.map(toBase64);
      clearTimeout(timer);
      const done = deps.now();
      const usage: Usage = { promptTokens: result.promptTokens ?? totalEstimate, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
      const costNano = computeCost(usage, endpoint.prices);
      attempts.push({ endpointId: endpoint.id, provider: endpoint.provider.slug, ok: true, ttftMs: done - t0, latencyMs: done - t0 });
      deps.health.record(endpoint.id, { at: done, ok: true, ttftMs: done - t0 });
      await deps.ledger.finishGeneration(generationId, {
        status: "completed",
        modelId: model.id,
        endpointId: endpoint.id,
        providerSlug: endpoint.provider.slug,
        usage,
        usageEstimated: result.promptTokens === null,
        costNano,
        finishReason: "stop",
        attempts,
        ttftMs: done - startedAt,
        latencyMs: done - startedAt,
        now: new Date(done),
      });
      return Response.json(
        {
          object: "list",
          id: generationId,
          model: model.slug,
          provider: endpoint.provider.name,
          data: result.embeddings.map((embedding, index) => ({ object: "embedding", index, embedding })),
          usage: { prompt_tokens: usage.promptTokens, total_tokens: usage.promptTokens, cost: nanoToUsd(costNano) },
        },
        { headers: { "x-generation-id": generationId } },
      );
    } catch (err) {
      clearTimeout(timer);
      const pe = err instanceof ProviderError ? err : new ProviderError("server", err instanceof Error ? err.message : String(err));
      lastError = pe;
      const now = deps.now();
      attempts.push({ endpointId: endpoint.id, provider: endpoint.provider.slug, ok: false, errorKind: pe.kind, status: pe.status, message: pe.message.slice(0, 300), latencyMs: now - t0 });
      if (!pe.retryable) break;
      deps.health.record(endpoint.id, { at: now, ok: false });
    }
  }

  const code = !lastError ? 503 : lastError.kind === "bad_request" || lastError.kind === "context_length" ? 400 : lastError.kind === "rate_limited" ? 429 : lastError.kind === "timeout" ? 408 : 502;
  const message = lastError?.message ?? "No provider could serve this request";
  const zero = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
  await deps.ledger.finishGeneration(generationId, {
    status: "failed",
    modelId: model.id,
    usage: zero,
    costNano: 0n,
    errorCode: code,
    errorMessage: message,
    attempts,
    latencyMs: deps.now() - startedAt,
    now: new Date(deps.now()),
  });
  return errorResponse(code, code === 502 ? `Provider error: ${message}` : message, {
    metadata: { generation_id: generationId, attempts: attempts.map(({ provider, errorKind, status }) => ({ provider, error: errorKind, status })) },
  });
}
