import { computeCost, type Endpoint } from "../../catalog/index.ts";
import type { Attempt, Ledger } from "../../ledger/index.ts";
import {
  estimateCompletionTokens,
  ProviderError,
  type ChatRequest,
  type FinishReason,
  type StreamEvent,
  type Usage,
} from "../../llm/index.ts";
import { createAdapter, type UpstreamRequest } from "../../providers/index.ts";
import type { Health, PlannedAttempt } from "../../routing/index.ts";

/** The abort reason used when the client goes away. */
export class ClientCancelled extends Error {
  constructor() {
    super("Client cancelled the request");
  }
}

export type RunDeps = {
  ledger: Ledger;
  health: Health;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
  defaultMaxTokens: number;
};

export type RunContext = {
  generationId: string;
  request: ChatRequest;
  plan: PlannedAttempt[];
  promptEstimate: number;
  maxTokens?: number;
  startedAt: number;
};

export type ToolCallAcc = { id: string; name: string; arguments: string };

/** Everything the chosen endpoint has produced so far. */
export class Accumulated {
  text = "";
  reasoning = "";
  toolCalls: ToolCallAcc[] = [];
  usage: Usage | null = null;
  finish: FinishReason | null = null;
  nativeFinish: string | undefined;
  firstTokenAt: number | null = null;

  add(ev: StreamEvent, at: number): void {
    if ((ev.type === "text" || ev.type === "reasoning" || ev.type === "tool_call") && this.firstTokenAt === null) this.firstTokenAt = at;
    if (ev.type === "text") this.text += ev.text;
    else if (ev.type === "reasoning") this.reasoning += ev.text;
    else if (ev.type === "tool_call") {
      const tc = (this.toolCalls[ev.index] ??= { id: ev.id ?? `call_${ev.index}`, name: "", arguments: "" });
      if (ev.id) tc.id = ev.id;
      if (ev.name) tc.name = ev.name;
      tc.arguments += ev.arguments;
    } else if (ev.type === "usage") this.usage = ev.usage;
    else if (ev.type === "finish") {
      this.finish = ev.reason;
      this.nativeFinish = ev.nativeReason;
    }
  }
}

export type Settlement = {
  status: "completed" | "failed" | "cancelled";
  usage: Usage;
  usageEstimated: boolean;
  costNano: bigint;
  finish: FinishReason | null;
};

/** Aborts a controller if not reset in time. */
class Watchdog {
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly ac: AbortController) {}
  arm(ms: number, message: string): void {
    this.clear();
    this.timer = setTimeout(() => this.ac.abort(new ProviderError("timeout", message)), ms);
  }
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/**
 * One generation's journey through its planned endpoints.
 *
 * open() tries endpoints in order until one produces output (streaming) or completes (non-streaming).
 * A retryable failure moves to the next endpoint; a request error (bad_request, context_length) moves to the
 * next model. finalize() settles credit exactly once.
 */
export class Run {
  readonly attempts: Attempt[] = [];
  endpoint: Endpoint | null = null;
  acc = new Accumulated();
  /** Events read while opening, not yet delivered to the client. */
  pending: StreamEvent[] = [];
  lastError: ProviderError | null = null;
  private iterator: AsyncIterator<StreamEvent> | null = null;
  private controller: AbortController | null = null;
  private watchdog: Watchdog | null = null;
  private attemptStartedAt = 0;
  private cancelled = false;
  private settlement: Promise<Settlement> | null = null;

  constructor(
    private readonly deps: RunDeps,
    readonly ctx: RunContext,
  ) {}

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Stops the upstream request because the client left. Safe to call repeatedly. */
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.controller?.abort(new ClientCancelled());
  }

  /** mode "first": stop at the first output event. mode "full": read the whole response. */
  async open(mode: "first" | "full"): Promise<boolean> {
    const { plan } = this.ctx;
    for (let i = 0; i < plan.length; i++) {
      if (this.cancelled) return false;
      const { endpoint, modelIndex } = plan[i]!;
      const adapter = createAdapter(endpoint.provider, this.deps.env, this.deps.fetch);
      if (!adapter) continue;
      const controller = new AbortController();
      const watchdog = new Watchdog(controller);
      this.controller = controller;
      this.attemptStartedAt = this.deps.now();
      const acc = new Accumulated();
      const pending: StreamEvent[] = [];
      watchdog.arm(this.deps.firstTokenTimeoutMs, `${endpoint.provider.name} sent nothing for ${this.deps.firstTokenTimeoutMs} ms`);
      const iterator = adapter.stream(this.upstream(endpoint), controller.signal)[Symbol.asyncIterator]();
      try {
        while (true) {
          const r = await iterator.next();
          if (r.done) break;
          acc.add(r.value, this.deps.now());
          if (mode === "first") {
            pending.push(r.value);
            if (r.value.type !== "usage") break;
          } else {
            watchdog.arm(this.deps.idleTimeoutMs, `${endpoint.provider.name} stalled for ${this.deps.idleTimeoutMs} ms`);
          }
        }
        if (mode === "full") watchdog.clear();
        this.endpoint = endpoint;
        this.acc = acc;
        this.pending = pending;
        this.iterator = iterator;
        this.watchdog = watchdog;
        return true;
      } catch (err) {
        watchdog.clear();
        if (this.cancelled || err instanceof ClientCancelled) return false;
        const pe = err instanceof ProviderError ? err : new ProviderError("server", err instanceof Error ? err.message : String(err));
        this.lastError = pe;
        const now = this.deps.now();
        this.attempts.push({
          endpointId: endpoint.id,
          provider: endpoint.provider.slug,
          ok: false,
          errorKind: pe.kind,
          status: pe.status,
          message: pe.message.slice(0, 300),
          latencyMs: now - this.attemptStartedAt,
        });
        // Only provider-side failures count against the endpoint's health; a rejected request is the client's.
        if (pe.retryable) this.deps.health.record(endpoint.id, { at: now, ok: false });
        else {
          // The request itself was rejected: skip this model's other endpoints and go to the next model.
          while (i + 1 < plan.length && plan[i + 1]!.modelIndex === modelIndex) i++;
        }
      }
    }
    return false;
  }

  /** The rest of the chosen endpoint's stream, after open("first"). Each event is also accumulated. */
  async *rest(): AsyncGenerator<StreamEvent> {
    const iterator = this.iterator;
    const watchdog = this.watchdog;
    if (!iterator || !watchdog) return;
    const name = this.endpoint?.provider.name ?? "Provider";
    try {
      while (true) {
        watchdog.arm(this.deps.idleTimeoutMs, `${name} stalled for ${this.deps.idleTimeoutMs} ms`);
        const r = await iterator.next();
        if (r.done) break;
        this.acc.add(r.value, this.deps.now());
        yield r.value;
      }
    } finally {
      watchdog.clear();
    }
  }

  private upstream(endpoint: Endpoint): UpstreamRequest {
    return {
      request: this.ctx.request,
      providerModelId: endpoint.providerModelId,
      maxTokens: this.ctx.maxTokens,
      defaultMaxTokens: Math.min(endpoint.maxCompletionTokens ?? this.deps.defaultMaxTokens, this.deps.defaultMaxTokens),
    };
  }

  /**
   * Charges for what was produced and records the generation. Runs once; later calls return the same result.
   * Usage comes from the provider; if it never arrived (cancel or mid-stream failure) it is estimated from the
   * text. Nothing is charged when no output was produced and the response didn't finish normally.
   */
  finalize(status: Settlement["status"], error?: { code: number; message: string }): Promise<Settlement> {
    this.settlement ??= this.settle(status, error);
    return this.settlement;
  }

  private async settle(status: Settlement["status"], error?: { code: number; message: string }): Promise<Settlement> {
    const now = this.deps.now();
    const endpoint = this.endpoint;
    const acc = this.acc;
    let usage: Usage;
    let usageEstimated = false;
    if (endpoint && acc.usage) usage = acc.usage;
    else if (endpoint) {
      usageEstimated = true;
      usage = {
        promptTokens: this.ctx.promptEstimate,
        completionTokens: estimateCompletionTokens(acc.text + acc.reasoning + acc.toolCalls.map((t) => t.name + t.arguments).join("")),
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheWriteTokens: 0,
      };
    } else usage = { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };

    const finish: FinishReason | null = acc.finish ?? (status === "failed" ? "error" : null);
    const noOutput = usage.completionTokens === 0 && (finish === null || finish === "error");
    const costNano = endpoint && !noOutput ? computeCost(usage, endpoint.prices) : 0n;

    if (endpoint) {
      const ttftMs = acc.firstTokenAt === null ? undefined : acc.firstTokenAt - this.attemptStartedAt;
      const genSeconds = acc.firstTokenAt === null ? 0 : (now - acc.firstTokenAt) / 1000;
      const tps = genSeconds > 0 && usage.completionTokens > 0 ? usage.completionTokens / genSeconds : undefined;
      this.attempts.push({
        endpointId: endpoint.id,
        provider: endpoint.provider.slug,
        ok: status === "completed",
        errorKind: status === "completed" ? undefined : status === "cancelled" ? "cancelled" : (this.lastError?.kind ?? "server"),
        ttftMs,
        latencyMs: now - this.attemptStartedAt,
      });
      if (status !== "cancelled") this.deps.health.record(endpoint.id, { at: now, ok: status === "completed", ttftMs, tps });
    }

    await this.deps.ledger.finishGeneration(this.ctx.generationId, {
      status,
      modelId: endpoint?.modelId ?? null,
      endpointId: endpoint?.id ?? null,
      providerSlug: endpoint?.provider.slug ?? null,
      usage,
      usageEstimated,
      costNano,
      finishReason: finish,
      errorCode: error?.code ?? null,
      errorMessage: error?.message ?? null,
      attempts: this.attempts,
      ttftMs: acc.firstTokenAt === null ? null : acc.firstTokenAt - this.ctx.startedAt,
      latencyMs: now - this.ctx.startedAt,
      now: new Date(now),
    });
    return { status, usage, usageEstimated, costNano, finish };
  }
}
