import { ProviderError, textOf, type ChatMessage, type FinishReason, type Usage } from "../../llm/index.ts";
import { parseDataUrl, parseJson, parseSse, postJson } from "./http.ts";
import type { AdapterConfig, ProviderAdapter, UpstreamRequest } from "./types.ts";

type Block =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string } }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

type AnthropicMessage = { role: "user" | "assistant"; content: Block[] };

const FINISH: Record<string, FinishReason> = {
  end_turn: "stop",
  stop_sequence: "stop",
  pause_turn: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

function blocksOf(content: ChatMessage["content"]): Block[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  return content.map((p): Block => {
    if (p.type === "text") return { type: "text", text: p.text };
    const data = parseDataUrl(p.image_url.url);
    return data
      ? { type: "image", source: { type: "base64", media_type: data.mediaType, data: data.data } }
      : { type: "image", source: { type: "url", url: p.image_url.url } };
  });
}

/** Name of the tool used to force structured output. */
export const STRUCTURED_TOOL = "structured_output";

/**
 * How a response_format request is honoured: "tool" forces a call to a tool whose input schema is the requested
 * JSON schema (its arguments become the reply text); "instruction" asks for JSON in the system prompt, used for
 * json_object and when forcing a tool isn't possible (the request has its own tools, uses extended thinking, or
 * the schema's root isn't an object).
 */
export function structuredMode(req: UpstreamRequest): "tool" | "instruction" | null {
  const rf = req.request.response_format;
  if (!rf || rf.type === "text") return null;
  if (rf.type === "json_schema") {
    const schema = rf.json_schema.schema;
    const objectRoot = !schema || schema.type === undefined || schema.type === "object";
    if (objectRoot && !req.request.tools?.length && !req.request.reasoning?.max_tokens) return "tool";
  }
  return "instruction";
}

/** Translates Chat Completions into the Messages API: system split out, tool results as user turns, same-role turns merged. */
export function anthropicBody(req: UpstreamRequest): Record<string, unknown> {
  const r = req.request;
  const mode = structuredMode(req);
  const systemParts = r.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content));
  if (mode === "instruction") {
    const schema = r.response_format?.type === "json_schema" ? r.response_format.json_schema.schema : undefined;
    systemParts.push(
      schema
        ? `Respond with only a JSON value that matches this JSON schema, with no other text:\n${JSON.stringify(schema)}`
        : "Respond with only a valid JSON object, with no other text.",
    );
  }
  const system = systemParts.join("\n\n");
  const messages: AnthropicMessage[] = [];
  const push = (role: AnthropicMessage["role"], blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = messages.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const m of r.messages) {
    if (m.role === "user") push("user", blocksOf(m.content));
    else if (m.role === "assistant") {
      const blocks = blocksOf(m.content ?? null);
      for (const tc of m.tool_calls ?? [])
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: safeParse(tc.function.arguments) });
      push("assistant", blocks);
    } else if (m.role === "tool") push("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: textOf(m.content) }]);
  }

  const body: Record<string, unknown> = {
    model: req.providerModelId,
    max_tokens: req.maxTokens ?? req.defaultMaxTokens,
    messages,
    stream: true,
  };
  if (system) body.system = system;
  if (r.temperature !== undefined) body.temperature = Math.min(r.temperature, 1);
  if (r.top_p !== undefined) body.top_p = r.top_p;
  if (r.stop !== undefined) body.stop_sequences = typeof r.stop === "string" ? [r.stop] : r.stop;
  if (r.tools?.length) {
    body.tools = r.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
  }
  if (r.tool_choice !== undefined || r.parallel_tool_calls === false) {
    const tc = r.tool_choice;
    const choice: Record<string, unknown> =
      tc === undefined || tc === "auto"
        ? { type: "auto" }
        : tc === "required"
          ? { type: "any" }
          : tc === "none"
            ? { type: "none" }
            : { type: "tool", name: tc.function.name };
    if (r.parallel_tool_calls === false && choice.type !== "none") choice.disable_parallel_tool_use = true;
    body.tool_choice = choice;
  }
  if (mode === "tool" && r.response_format?.type === "json_schema") {
    const js = r.response_format.json_schema;
    body.tools = [
      {
        name: STRUCTURED_TOOL,
        description: `Give your final answer by calling this tool. Its input is the answer${js.description ? `: ${js.description}` : ""}.`,
        input_schema: js.schema ?? { type: "object", properties: {} },
      },
    ];
    body.tool_choice = { type: "tool", name: STRUCTURED_TOOL };
  }
  if (r.reasoning?.max_tokens) body.thinking = { type: "enabled", budget_tokens: r.reasoning.max_tokens };
  if (r.user) body.metadata = { user_id: r.user };
  return body;
}

function safeParse(text: string): unknown {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
}

type Event = {
  type: string;
  message?: { usage?: RawUsage };
  index?: number;
  content_block?: { type: string; id?: string; name?: string; text?: string; thinking?: string };
  delta?: { type?: string; text?: string; partial_json?: string; thinking?: string; stop_reason?: string | null };
  usage?: RawUsage;
  error?: { type?: string; message?: string };
};
type RawUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

export function anthropicAdapter(cfg: AdapterConfig): ProviderAdapter {
  return {
    async *stream(req, signal) {
      const res = await postJson(
        cfg.fetch,
        `${cfg.baseUrl}/messages`,
        { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" },
        anthropicBody(req),
        signal,
      );
      const raw: Required<RawUsage> = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const toolIndexByBlock = new Map<number, number>();
      // In forced-tool structured mode, the tool's JSON arguments are the reply, so they stream out as text.
      const structured = structuredMode(req) === "tool";
      let structuredBlock: number | null = null;
      let finish: FinishReason | null = null;
      let native: string | undefined;
      let stopped = false;
      const absorb = (u?: RawUsage) => {
        if (!u) return;
        for (const k of Object.keys(raw) as (keyof RawUsage)[]) if (typeof u[k] === "number") raw[k] = u[k]!;
      };
      for await (const msg of parseSse(res.body, signal)) {
        const ev = parseJson<Event>(msg.data);
        switch (ev.type) {
          case "message_start":
            absorb(ev.message?.usage);
            break;
          case "content_block_start": {
            const b = ev.content_block;
            if (b?.type === "tool_use" && structured && b.name === STRUCTURED_TOOL) structuredBlock = ev.index ?? 0;
            else if (b?.type === "tool_use") {
              const toolIndex = toolIndexByBlock.size;
              toolIndexByBlock.set(ev.index ?? 0, toolIndex);
              yield { type: "tool_call", index: toolIndex, id: b.id, name: b.name, arguments: "" };
            } else if (b?.type === "text" && b.text) yield { type: "text", text: b.text };
            else if (b?.type === "thinking" && b.thinking) yield { type: "reasoning", text: b.thinking };
            break;
          }
          case "content_block_delta": {
            const d = ev.delta;
            if (d?.type === "text_delta" && d.text) yield { type: "text", text: d.text };
            else if (d?.type === "thinking_delta" && d.thinking) yield { type: "reasoning", text: d.thinking };
            else if (d?.type === "input_json_delta" && d.partial_json !== undefined) {
              if (structuredBlock !== null && (ev.index ?? 0) === structuredBlock) {
                if (d.partial_json) yield { type: "text", text: d.partial_json };
              } else if (d.partial_json) yield { type: "tool_call", index: toolIndexByBlock.get(ev.index ?? 0) ?? 0, arguments: d.partial_json };
            }
            break;
          }
          case "message_delta":
            absorb(ev.usage);
            if (ev.delta?.stop_reason) {
              native = ev.delta.stop_reason;
              finish = FINISH[ev.delta.stop_reason] ?? "stop";
              if (finish === "tool_calls" && structuredBlock !== null && toolIndexByBlock.size === 0) finish = "stop";
            }
            break;
          case "message_stop":
            stopped = true;
            break;
          case "error": {
            const type = ev.error?.type ?? "api_error";
            const kind = type === "rate_limit_error" ? "rate_limited" : type === "invalid_request_error" ? "bad_request" : "server";
            throw new ProviderError(kind, ev.error?.message ?? type);
          }
        }
      }
      if (!stopped && finish === null) throw new ProviderError("server", "Upstream stream ended before completing");
      const usage: Usage = {
        promptTokens: raw.input_tokens + raw.cache_read_input_tokens + raw.cache_creation_input_tokens,
        completionTokens: raw.output_tokens,
        reasoningTokens: 0,
        cachedTokens: raw.cache_read_input_tokens,
        cacheWriteTokens: raw.cache_creation_input_tokens,
      };
      yield { type: "usage", usage };
      yield { type: "finish", reason: finish ?? "stop", nativeReason: native };
    },
  };
}
