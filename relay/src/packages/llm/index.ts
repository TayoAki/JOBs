import { z } from "zod";

// ---------------------------------------------------------------------------
// The external contract: OpenAI Chat Completions, plus Relay's routing fields.
// It is also the internal request format every provider adapter translates from.
// ---------------------------------------------------------------------------

const TextPart = z.object({ type: z.literal("text"), text: z.string() });
const ImagePart = z.object({
  type: z.literal("image_url"),
  image_url: z.object({ url: z.string().min(1), detail: z.string().optional() }),
});
const ContentPart = z.union([TextPart, ImagePart]);
const Content = z.union([z.string(), z.array(ContentPart)]);

const ToolCall = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

const Message = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: Content, name: z.string().optional() }),
  z.object({ role: z.literal("developer"), content: Content, name: z.string().optional() }),
  z.object({ role: z.literal("user"), content: Content, name: z.string().optional() }),
  z.object({
    role: z.literal("assistant"),
    content: Content.nullable().optional(),
    tool_calls: z.array(ToolCall).optional(),
    name: z.string().optional(),
  }),
  z.object({ role: z.literal("tool"), content: Content, tool_call_id: z.string() }),
]);

const Tool = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().nullable().optional(),
  }),
});

const ToolChoice = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({ type: z.literal("function"), function: z.object({ name: z.string() }) }),
]);

const ResponseFormat = z.union([
  z.object({ type: z.literal("text") }),
  z.object({ type: z.literal("json_object") }),
  z.object({
    type: z.literal("json_schema"),
    json_schema: z.object({
      name: z.string(),
      description: z.string().optional(),
      schema: z.record(z.string(), z.unknown()).optional(),
      strict: z.boolean().nullable().optional(),
    }),
  }),
]);

const SortBy = z.enum(["price", "throughput", "latency"]);

export const ProviderPrefsSchema = z.object({
  order: z.array(z.string()).optional(),
  allow_fallbacks: z.boolean().optional(),
  only: z.array(z.string()).optional(),
  ignore: z.array(z.string()).optional(),
  sort: z.union([SortBy, z.object({ by: SortBy })]).optional(),
  require_parameters: z.boolean().optional(),
  data_collection: z.enum(["allow", "deny"]).optional(),
  max_price: z
    .object({ prompt: z.number().nonnegative().optional(), completion: z.number().nonnegative().optional() })
    .optional(),
});

const Effort = z.enum(["xhigh", "high", "medium", "low", "minimal", "none"]);

export const ChatRequestSchema = z
  .object({
    model: z.string().min(1).optional(),
    models: z.array(z.string().min(1)).min(1).max(10).optional(),
    messages: z.array(Message).min(1),
    stream: z.boolean().optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
    seed: z.number().int().optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
    response_format: ResponseFormat.optional(),
    tools: z.array(Tool).optional(),
    tool_choice: ToolChoice.optional(),
    parallel_tool_calls: z.boolean().optional(),
    reasoning: z
      .object({ effort: Effort.optional(), max_tokens: z.number().int().positive().optional(), exclude: z.boolean().optional() })
      .optional(),
    reasoning_effort: Effort.optional(),
    provider: ProviderPrefsSchema.optional(),
    user: z.string().optional(),
    stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  })
  .refine((r) => r.model !== undefined || r.models !== undefined, { message: "model or models is required" });

export type ChatRequest = z.infer<typeof ChatRequestSchema>;

/** OpenAI Embeddings request (text inputs only), plus Relay's provider preferences. */
export const EmbeddingsRequestSchema = z.object({
  model: z.string().min(1),
  input: z.union([z.string(), z.array(z.string()).min(1).max(2048)]),
  dimensions: z.number().int().positive().optional(),
  encoding_format: z.enum(["float", "base64"]).optional(),
  provider: ProviderPrefsSchema.optional(),
  user: z.string().optional(),
});

export type EmbeddingsRequest = z.infer<typeof EmbeddingsRequestSchema>;
export type ChatMessage = ChatRequest["messages"][number];
export type ProviderPrefs = z.infer<typeof ProviderPrefsSchema>;

/** Parameters a request uses that an endpoint must list in supported_parameters when require_parameters is set. */
export function usedParameters(req: ChatRequest): string[] {
  const used: string[] = [];
  const keys = [
    "temperature",
    "top_p",
    "stop",
    "seed",
    "frequency_penalty",
    "presence_penalty",
    "response_format",
    "tools",
    "tool_choice",
    "reasoning",
  ] as const;
  for (const k of keys) if (req[k] !== undefined) used.push(k);
  if (req.reasoning_effort !== undefined && !used.includes("reasoning")) used.push("reasoning");
  if (req.response_format?.type === "json_schema") used.push("structured_outputs");
  return used;
}

/** Requested output cap, from either spelling. */
export function requestedMaxTokens(req: ChatRequest): number | undefined {
  return req.max_completion_tokens ?? req.max_tokens;
}

export function textOf(content: ChatMessage["content"]): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  return content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

/**
 * A deliberately high estimate of prompt tokens (about 3 characters per token, plus overheads),
 * used to size credit holds and to bill cancelled requests that never reported usage.
 */
export function estimatePromptTokens(req: ChatRequest): number {
  let chars = 0;
  let images = 0;
  for (const m of req.messages) {
    if (typeof m.content === "string") chars += m.content.length;
    else if (Array.isArray(m.content))
      for (const p of m.content) {
        if (p.type === "text") chars += p.text.length;
        else images += 1;
      }
    if (m.role === "assistant" && m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (req.tools) chars += JSON.stringify(req.tools).length;
  return Math.ceil(chars / 3) + req.messages.length * 4 + images * 1500 + 8;
}

/** Rough token count of generated text, for billing streams cut off before the provider reported usage. */
export function estimateCompletionTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------------------
// What every provider adapter produces.
// ---------------------------------------------------------------------------

/** promptTokens includes cached and cache-write tokens; completionTokens includes reasoning tokens. */
export type Usage = {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
};

export const ZERO_USAGE: Usage = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
};

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; arguments: string }
  | { type: "usage"; usage: Usage }
  | { type: "finish"; reason: FinishReason; nativeReason?: string };

export type ProviderErrorKind =
  | "rate_limited"
  | "server"
  | "timeout"
  | "network"
  | "auth"
  | "not_found"
  | "bad_request"
  | "context_length";

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(["rate_limited", "server", "timeout", "network", "auth", "not_found"]);

/** An upstream failure, classified so routing knows whether another endpoint might succeed. */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
  /** Another endpoint of the same model might succeed. */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

const CONTEXT_LENGTH = /context|too long|too many tokens|maximum.*tokens|token limit|prompt is too long|exceeds/i;

export function classifyHttpError(status: number, body: string): ProviderError {
  const message = extractMessage(body) ?? `Upstream returned HTTP ${status}`;
  if (status === 429) return new ProviderError("rate_limited", message, status);
  if (status === 401 || status === 403) return new ProviderError("auth", message, status);
  if (status === 404) return new ProviderError("not_found", message, status);
  if (status === 408 || status === 504) return new ProviderError("timeout", message, status);
  if ((status === 400 || status === 413 || status === 422) && CONTEXT_LENGTH.test(message))
    return new ProviderError("context_length", message, status);
  if (status >= 400 && status < 500) return new ProviderError("bad_request", message, status);
  return new ProviderError("server", message, status);
}

function extractMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") return parsed.error;
    return parsed.error?.message ?? parsed.message;
  } catch {
    return body ? body.slice(0, 500) : undefined;
  }
}
