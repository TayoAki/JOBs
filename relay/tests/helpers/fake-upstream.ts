/**
 * A local server that imitates OpenAI-compatible, Anthropic and Gemini streaming APIs.
 * Each (dialect, model) gets a queue of behaviours; the last one repeats.
 */

export type Dialect = "openai" | "anthropic" | "google";

export type TokenUsage = { prompt: number; completion: number; reasoning?: number; cached?: number; cacheWrite?: number };

export type Behaviour =
  | {
      reply: string;
      reasoning?: string;
      toolCall?: { name: string; arguments: string };
      usage?: TokenUsage;
      finish?: "stop" | "length" | "tool_calls" | "error";
      /** Wait before the first chunk. */
      delayMs?: number;
      /** Wait between chunks. */
      chunkDelayMs?: number;
    }
  | { status: number; message: string }
  | { failAfter: string }
  | { hang: true };

type Seen = { dialect: Dialect; model: string; body: any; headers: Record<string, string> };

const DEFAULT_USAGE: TokenUsage = { prompt: 10, completion: 5 };

export class FakeUpstream {
  readonly requests: Seen[] = [];
  aborted = 0;
  private behaviours = new Map<string, Behaviour[]>();
  private server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (req) => this.handle(req) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  set(dialect: Dialect, model: string, ...behaviours: Behaviour[]): void {
    this.behaviours.set(`${dialect}:${model}`, behaviours);
  }

  count(dialect: Dialect, model: string): number {
    return this.requests.filter((r) => r.dialect === dialect && r.model === model).length;
  }

  reset(): void {
    this.behaviours.clear();
    this.requests.length = 0;
    this.aborted = 0;
  }

  stop(): void {
    this.server.stop(true);
  }

  private next(dialect: Dialect, model: string): Behaviour {
    const queue = this.behaviours.get(`${dialect}:${model}`);
    if (!queue || queue.length === 0) return { reply: `Hello from ${model}` };
    return queue.length > 1 ? queue.shift()! : queue[0]!;
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const body = await req.json();
    let dialect: Dialect;
    let model: string;
    if (url.pathname.endsWith("/embeddings")) {
      this.requests.push({ dialect: "openai", model: body.model, body, headers: Object.fromEntries(req.headers.entries()) });
      const b = this.next("openai", body.model);
      if ("status" in b) return Response.json({ error: { message: b.message } }, { status: b.status });
      const inputs: string[] = Array.isArray(body.input) ? body.input : [body.input];
      const usage = "reply" in b && b.usage ? b.usage.prompt : 4 * inputs.length;
      // Deliberately out of order: clients must sort by index.
      const data = inputs.map((s, index) => ({ object: "embedding", index, embedding: [s.length, index] })).reverse();
      return Response.json({ object: "list", model: body.model, data, usage: { prompt_tokens: usage, total_tokens: usage } });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      dialect = "openai";
      model = body.model;
    } else if (url.pathname.endsWith("/messages")) {
      dialect = "anthropic";
      model = body.model;
    } else {
      dialect = "google";
      model = decodeURIComponent(/models\/([^:]+):/.exec(url.pathname)?.[1] ?? "");
    }
    this.requests.push({ dialect, model, body, headers: Object.fromEntries(req.headers.entries()) });
    const b = this.next(dialect, model);
    if ("status" in b) return Response.json({ error: { message: b.message, type: "error" } }, { status: b.status });

    const frames = "hang" in b ? [] : frameStream(dialect, b);
    const delays = "reply" in b ? { first: b.delayMs ?? 0, between: b.chunkDelayMs ?? 0 } : { first: 0, between: 0 };
    const hang = "hang" in b;
    const encoder = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start: async (ctrl) => {
        if (hang) return;
        await Bun.sleep(delays.first);
        for (const f of frames) {
          if (cancelled) return;
          ctrl.enqueue(encoder.encode(f));
          if (delays.between) await Bun.sleep(delays.between);
        }
        if (!cancelled) ctrl.close();
      },
      cancel: () => {
        cancelled = true;
        this.aborted++;
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }
}

function chunks(text: string, size = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function frameStream(dialect: Dialect, b: Exclude<Behaviour, { status: number } | { hang: true }>): string[] {
  const reply = "reply" in b ? b.reply : b.failAfter;
  const failing = "failAfter" in b;
  const ok = "reply" in b ? b : null;
  const usage = ok?.usage ?? DEFAULT_USAGE;
  const finish = ok?.finish ?? (ok?.toolCall ? "tool_calls" : "stop");
  const d = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;

  if (dialect === "openai") {
    const f: string[] = [];
    const c = (delta: unknown, finish_reason: string | null = null) => d({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] });
    f.push(c({ role: "assistant", content: "" }));
    if (ok?.reasoning) f.push(c({ reasoning: ok.reasoning }));
    for (const t of chunks(reply)) f.push(c({ content: t }));
    if (failing) return [...f, d({ error: { message: "upstream crashed", code: 502 } })];
    if (ok?.toolCall) {
      f.push(c({ tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: ok.toolCall.name, arguments: "" } }] }));
      for (const a of chunks(ok.toolCall.arguments, 6)) f.push(c({ tool_calls: [{ index: 0, function: { arguments: a } }] }));
    }
    f.push(c({}, finish));
    f.push(
      d({
        id: "x",
        object: "chat.completion.chunk",
        choices: [],
        usage: {
          prompt_tokens: usage.prompt,
          completion_tokens: usage.completion,
          prompt_tokens_details: { cached_tokens: usage.cached ?? 0 },
          completion_tokens_details: { reasoning_tokens: usage.reasoning ?? 0 },
        },
      }),
    );
    f.push("data: [DONE]\n\n");
    return f;
  }

  if (dialect === "anthropic") {
    const e = (type: string, o: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
    const cached = usage.cached ?? 0;
    const write = usage.cacheWrite ?? 0;
    const f = [
      e("message_start", {
        message: { id: "m", role: "assistant", content: [], usage: { input_tokens: usage.prompt - cached - write, cache_read_input_tokens: cached, cache_creation_input_tokens: write, output_tokens: 1 } },
      }),
      e("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    ];
    for (const t of chunks(reply)) f.push(e("content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }));
    if (failing) return [...f, e("error", { error: { type: "overloaded_error", message: "Overloaded" } })];
    f.push(e("content_block_stop", { index: 0 }));
    const stop = finish === "length" ? "max_tokens" : finish === "tool_calls" ? "tool_use" : "end_turn";
    f.push(e("message_delta", { delta: { stop_reason: stop }, usage: { output_tokens: usage.completion } }));
    f.push(e("message_stop", {}));
    return f;
  }

  const f: string[] = [];
  const parts = chunks(reply);
  if (ok?.reasoning) f.push(d({ candidates: [{ content: { role: "model", parts: [{ text: ok.reasoning, thought: true }] } }] }));
  parts.forEach((t, i) => {
    const last = i === parts.length - 1 && !failing;
    f.push(
      d({
        candidates: [{ content: { role: "model", parts: [{ text: t }] }, ...(last ? { finishReason: finish === "length" ? "MAX_TOKENS" : "STOP" } : {}) }],
        ...(last
          ? {
              usageMetadata: {
                promptTokenCount: usage.prompt,
                candidatesTokenCount: usage.completion - (usage.reasoning ?? 0),
                thoughtsTokenCount: usage.reasoning ?? 0,
                cachedContentTokenCount: usage.cached ?? 0,
              },
            }
          : {}),
      }),
    );
  });
  if (failing) f.push(d({ error: { code: 503, message: "backend error" } }));
  return f;
}
