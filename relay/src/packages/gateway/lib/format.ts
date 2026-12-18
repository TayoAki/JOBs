import type { Endpoint } from "../../catalog/index.ts";
import type { StreamEvent, Usage } from "../../llm/index.ts";
import { nanoToUsd } from "../../money/index.ts";
import type { Accumulated } from "./run.ts";

/** Relay's error body, shaped like OpenAI's so SDKs surface the message. */
export function errorResponse(status: number, message: string, extra: { metadata?: unknown; headers?: Record<string, string> } = {}): Response {
  return Response.json(
    { error: { code: status, message, ...(extra.metadata === undefined ? {} : { metadata: extra.metadata }) } },
    { status, headers: extra.headers },
  );
}

export function usageJson(usage: Usage, costNano: bigint) {
  return {
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    total_tokens: usage.promptTokens + usage.completionTokens,
    prompt_tokens_details: { cached_tokens: usage.cachedTokens, cache_write_tokens: usage.cacheWriteTokens },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    cost: nanoToUsd(costNano),
  };
}

type Meta = { id: string; created: number; endpoint: Endpoint };

function base(meta: Meta) {
  return { id: meta.id, created: meta.created, model: meta.endpoint.modelSlug, provider: meta.endpoint.provider.name };
}

/** A complete (non-streaming) chat.completion object. */
export function completionJson(meta: Meta, acc: Accumulated, usage: Usage, costNano: bigint, includeReasoning: boolean) {
  const toolCalls = acc.toolCalls.filter(Boolean).map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } }));
  return {
    ...base(meta),
    object: "chat.completion",
    choices: [
      {
        index: 0,
        logprobs: null,
        finish_reason: acc.finish ?? "stop",
        native_finish_reason: acc.nativeFinish ?? null,
        message: {
          role: "assistant",
          content: acc.text === "" && toolCalls.length ? null : acc.text,
          refusal: null,
          ...(includeReasoning && acc.reasoning ? { reasoning: acc.reasoning } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage: usageJson(usage, costNano),
  };
}

const encoder = new TextEncoder();

export function sse(data: unknown): Uint8Array {
  return encoder.encode(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
}

/** The chat.completion.chunk for one upstream event, or null if the event isn't sent to the client as-is. */
export function chunkFor(meta: Meta, ev: StreamEvent, first: boolean, includeReasoning: boolean) {
  let delta: Record<string, unknown> | null = null;
  if (ev.type === "text") delta = { content: ev.text };
  else if (ev.type === "reasoning" && includeReasoning) delta = { content: "", reasoning: ev.text };
  else if (ev.type === "tool_call") {
    const call: Record<string, unknown> = { index: ev.index, function: { arguments: ev.arguments, ...(ev.name ? { name: ev.name } : {}) } };
    if (ev.id) {
      call.id = ev.id;
      call.type = "function";
    }
    delta = { tool_calls: [call] };
  }
  if (!delta) return null;
  return {
    ...base(meta),
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: first ? { role: "assistant", ...delta } : delta, finish_reason: null, native_finish_reason: null }],
  };
}

export function finishChunk(meta: Meta, finish: string, nativeFinish: string | undefined) {
  return {
    ...base(meta),
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: finish, native_finish_reason: nativeFinish ?? null }],
  };
}

export function usageChunk(meta: Meta, usage: Usage, costNano: bigint) {
  return { ...base(meta), object: "chat.completion.chunk", choices: [], usage: usageJson(usage, costNano) };
}

export function errorChunk(meta: Meta, code: number, message: string) {
  return {
    ...base(meta),
    object: "chat.completion.chunk",
    error: { code, message },
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error", native_finish_reason: null }],
  };
}
