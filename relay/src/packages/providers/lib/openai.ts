import { ProviderError, type FinishReason, type StreamEvent, type Usage } from "../../llm/index.ts";
import { parseJson, parseSse, postJson } from "./http.ts";
import type { AdapterConfig, ProviderAdapter, UpstreamRequest } from "./types.ts";

type Chunk = {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
    completion_tokens_details?: { reasoning_tokens?: number } | null;
  } | null;
  error?: { message?: string; code?: number | string };
};

const FINISH: Record<string, FinishReason> = {
  stop: "stop",
  length: "length",
  tool_calls: "tool_calls",
  function_call: "tool_calls",
  content_filter: "content_filter",
  error: "error",
};

/** Builds the upstream body. Most fields pass straight through; `developer` becomes `system` for wider host support. */
export function openaiBody(req: UpstreamRequest): Record<string, unknown> {
  const r = req.request;
  const body: Record<string, unknown> = {
    model: req.providerModelId,
    messages: r.messages.map((m) => (m.role === "developer" ? { ...m, role: "system" } : m)),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.maxTokens !== undefined) body[r.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens"] = req.maxTokens;
  const passthrough = [
    "temperature",
    "top_p",
    "stop",
    "seed",
    "frequency_penalty",
    "presence_penalty",
    "response_format",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "user",
  ] as const;
  for (const k of passthrough) if (r[k] !== undefined) body[k] = r[k];
  const effort = r.reasoning?.effort ?? r.reasoning_effort;
  if (effort !== undefined) body.reasoning_effort = effort;
  return body;
}

export function openaiAdapter(cfg: AdapterConfig): ProviderAdapter {
  return {
    async *stream(req, signal) {
      const res = await postJson(cfg.fetch, `${cfg.baseUrl}/chat/completions`, { authorization: `Bearer ${cfg.apiKey}` }, openaiBody(req), signal);
      let finish: FinishReason | null = null;
      let native: string | undefined;
      let done = false;
      for await (const msg of parseSse(res.body, signal)) {
        if (msg.data === "[DONE]") {
          done = true;
          break;
        }
        const chunk = parseJson<Chunk>(msg.data);
        if (chunk.error) {
          const code = Number(chunk.error.code);
          throw new ProviderError(code === 429 ? "rate_limited" : "server", chunk.error.message ?? "Upstream stream error", code || undefined);
        }
        for (const choice of chunk.choices ?? []) {
          const d = choice.delta ?? {};
          const reasoning = d.reasoning ?? d.reasoning_content;
          if (reasoning) yield { type: "reasoning", text: reasoning };
          if (d.content) yield { type: "text", text: d.content };
          for (const tc of d.tool_calls ?? [])
            yield { type: "tool_call", index: tc.index, id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? "" };
          if (choice.finish_reason) {
            native = choice.finish_reason;
            finish = FINISH[choice.finish_reason] ?? "stop";
          }
        }
        if (chunk.usage) yield { type: "usage", usage: openaiUsage(chunk.usage) } satisfies StreamEvent;
      }
      if (!done && finish === null) throw new ProviderError("server", "Upstream stream ended before completing");
      yield { type: "finish", reason: finish ?? "stop", nativeReason: native };
    },
  };
}

function openaiUsage(u: NonNullable<Chunk["usage"]>): Usage {
  return {
    promptTokens: u.prompt_tokens ?? 0,
    completionTokens: u.completion_tokens ?? 0,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
    cachedTokens: u.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: u.prompt_tokens_details?.cache_write_tokens ?? 0,
  };
}
