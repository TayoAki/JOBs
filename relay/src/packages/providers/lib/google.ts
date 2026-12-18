import { ProviderError, textOf, type ChatMessage, type FinishReason, type Usage } from "../../llm/index.ts";
import { parseDataUrl, parseJson, parseSse, postJson } from "./http.ts";
import type { AdapterConfig, ProviderAdapter, UpstreamRequest } from "./types.ts";

type Part =
  | { text: string; thought?: boolean }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: unknown; id?: string } }
  | { functionResponse: { name: string; response: unknown } };

type Content = { role: "user" | "model"; parts: Part[] };

const FINISH: Record<string, FinishReason> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  IMAGE_SAFETY: "content_filter",
  MALFORMED_FUNCTION_CALL: "error",
};

function partsOf(content: ChatMessage["content"]): Part[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ text: content }] : [];
  return content.map((p): Part => {
    if (p.type === "text") return { text: p.text };
    const data = parseDataUrl(p.image_url.url);
    if (!data) throw new ProviderError("bad_request", "Google endpoints accept images only as base64 data: URLs");
    return { inlineData: { mimeType: data.mediaType, data: data.data } };
  });
}

/** Translates Chat Completions into Gemini generateContent: assistant → model, tool results → functionResponse. */
export function googleBody(req: UpstreamRequest): Record<string, unknown> {
  const r = req.request;
  const toolNames = new Map<string, string>();
  const contents: Content[] = [];
  const push = (role: Content["role"], parts: Part[]) => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const system: string[] = [];
  for (const m of r.messages) {
    if (m.role === "system" || m.role === "developer") system.push(textOf(m.content));
    else if (m.role === "user") push("user", partsOf(m.content));
    else if (m.role === "assistant") {
      const parts = partsOf(m.content ?? null);
      for (const tc of m.tool_calls ?? []) {
        toolNames.set(tc.id, tc.function.name);
        parts.push({ functionCall: { name: tc.function.name, args: safeParse(tc.function.arguments) } });
      }
      push("model", parts);
    } else if (m.role === "tool") {
      const text = textOf(m.content);
      push("user", [{ functionResponse: { name: toolNames.get(m.tool_call_id) ?? m.tool_call_id, response: { result: safeParse(text, text) } } }]);
    }
  }

  const generationConfig: Record<string, unknown> = {};
  if (r.temperature !== undefined) generationConfig.temperature = r.temperature;
  if (r.top_p !== undefined) generationConfig.topP = r.top_p;
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
  if (r.stop !== undefined) generationConfig.stopSequences = typeof r.stop === "string" ? [r.stop] : r.stop;
  if (r.seed !== undefined) generationConfig.seed = r.seed;
  if (r.presence_penalty !== undefined) generationConfig.presencePenalty = r.presence_penalty;
  if (r.frequency_penalty !== undefined) generationConfig.frequencyPenalty = r.frequency_penalty;
  if (r.response_format?.type === "json_object") generationConfig.responseMimeType = "application/json";
  if (r.response_format?.type === "json_schema") {
    generationConfig.responseMimeType = "application/json";
    if (r.response_format.json_schema.schema) generationConfig.responseJsonSchema = r.response_format.json_schema.schema;
  }
  if (r.reasoning && !r.reasoning.exclude) {
    generationConfig.thinkingConfig = { includeThoughts: true, ...(r.reasoning.max_tokens ? { thinkingBudget: r.reasoning.max_tokens } : {}) };
  }

  const body: Record<string, unknown> = { contents };
  if (system.length) body.systemInstruction = { parts: [{ text: system.join("\n\n") }] };
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  if (r.tools?.length) {
    body.tools = [
      {
        functionDeclarations: r.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parametersJsonSchema: t.function.parameters ?? { type: "object", properties: {} },
        })),
      },
    ];
  }
  if (r.tool_choice !== undefined) {
    const tc = r.tool_choice;
    body.toolConfig = {
      functionCallingConfig:
        tc === "auto"
          ? { mode: "AUTO" }
          : tc === "none"
            ? { mode: "NONE" }
            : tc === "required"
              ? { mode: "ANY" }
              : { mode: "ANY", allowedFunctionNames: [tc.function.name] },
    };
  }
  return body;
}

function safeParse(text: string, fallback: unknown = {}): unknown {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

type GeminiChunk = {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
    toolUsePromptTokenCount?: number;
  };
  error?: { code?: number; message?: string };
};

export function googleAdapter(cfg: AdapterConfig): ProviderAdapter {
  return {
    async *stream(req, signal) {
      const url = `${cfg.baseUrl}/models/${encodeURIComponent(req.providerModelId)}:streamGenerateContent?alt=sse`;
      const res = await postJson(cfg.fetch, url, { "x-goog-api-key": cfg.apiKey }, googleBody(req), signal);
      let usage: Usage | null = null;
      let finish: FinishReason | null = null;
      let native: string | undefined;
      let toolCalls = 0;
      for await (const msg of parseSse(res.body, signal)) {
        const chunk = parseJson<GeminiChunk>(msg.data);
        if (chunk.error) {
          const code = chunk.error.code ?? 500;
          throw new ProviderError(code === 429 ? "rate_limited" : code >= 500 ? "server" : "bad_request", chunk.error.message ?? "Upstream error", code);
        }
        if (chunk.promptFeedback?.blockReason) {
          native = chunk.promptFeedback.blockReason;
          finish = "content_filter";
        }
        const cand = chunk.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          if ("text" in part && part.text) yield part.thought ? { type: "reasoning", text: part.text } : { type: "text", text: part.text };
          else if ("functionCall" in part) {
            yield {
              type: "tool_call",
              index: toolCalls,
              id: part.functionCall.id ?? `call_${toolCalls}_${crypto.randomUUID().slice(0, 8)}`,
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            };
            toolCalls++;
          }
        }
        if (cand?.finishReason) {
          native = cand.finishReason;
          finish = FINISH[cand.finishReason] ?? "stop";
        }
        const u = chunk.usageMetadata;
        if (u) {
          const thoughts = u.thoughtsTokenCount ?? 0;
          usage = {
            promptTokens: (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0),
            completionTokens: (u.candidatesTokenCount ?? 0) + thoughts,
            reasoningTokens: thoughts,
            cachedTokens: u.cachedContentTokenCount ?? 0,
            cacheWriteTokens: 0,
          };
        }
      }
      if (finish === null) throw new ProviderError("server", "Upstream stream ended before completing");
      if (finish === "stop" && toolCalls > 0) finish = "tool_calls";
      if (usage) yield { type: "usage", usage };
      yield { type: "finish", reason: finish, nativeReason: native };
    },
  };
}
