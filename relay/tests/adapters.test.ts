import { describe, expect, test } from "bun:test";
import type { Provider } from "../src/packages/catalog/index.ts";
import { ChatRequestSchema, ProviderError, type StreamEvent } from "../src/packages/llm/index.ts";
import { anthropicBody, createAdapter, googleBody, type UpstreamRequest } from "../src/packages/providers/index.ts";

// Literal upstream streams, written from each provider's documented wire format.

const OPENAI_STREAM = [
  `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-x","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
  `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-x","choices":[{"index":0,"delta":{"content":"Hel"},"finish_reason":null}]}`,
  `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-x","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":null}]}`,
  `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
  `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-x","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":30,"total_tokens":42,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":20}}}`,
  `data: [DONE]`,
].join("\n\n") + "\n\n";

const OPENAI_TOOL_STREAM = [
  `data: {"choices":[{"index":0,"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}`,
  `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":"}}]},"finish_reason":null}]}`,
  `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Paris\\"}"}}]},"finish_reason":null}]}`,
  `data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
  `data: [DONE]`,
].join("\r\n\r\n") + "\r\n\r\n";

const ANTHROPIC_STREAM = `event: message_start
data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-x","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":25,"cache_creation_input_tokens":100,"cache_read_input_tokens":300,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Let me think"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}

event: ping
data: {"type": "ping"}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\": \\"Par"}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"is\\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":89}}

event: message_stop
data: {"type":"message_stop"}

`;

const ANTHROPIC_OVERLOADED_MIDSTREAM = `event: message_start
data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}

event: error
data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}

`;

const GEMINI_STREAM = [
  `data: {"candidates":[{"content":{"parts":[{"text":"Thinking...","thought":true}],"role":"model"},"index":0}],"usageMetadata":{"promptTokenCount":9,"totalTokenCount":9}}`,
  `data: {"candidates":[{"content":{"parts":[{"text":"Hello"}],"role":"model"},"index":0}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":1,"totalTokenCount":10}}`,
  `data: {"candidates":[{"content":{"parts":[{"text":" world"}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":3,"thoughtsTokenCount":40,"cachedContentTokenCount":4,"totalTokenCount":52}}`,
].join("\r\n\r\n") + "\r\n\r\n";

const GEMINI_TOOL_STREAM = `data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"Paris"}}}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":7,"totalTokenCount":27}}\n\n`;

type Captured = { url: string; headers: Record<string, string>; body: any };

function fakeFetch(status: number, body: string, captured: Captured[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
    return new Response(body, { status, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } });
  }) as typeof fetch;
}

function provider(adapter: Provider["adapter"]): Provider {
  return { id: 1, slug: adapter, name: adapter, adapter, baseUrl: "https://upstream.test/v1/", apiKeyEnv: "KEY", retainsPrompts: false, enabled: true };
}

function upstream(request: unknown, extra: Partial<UpstreamRequest> = {}): UpstreamRequest {
  return { request: ChatRequestSchema.parse(request), providerModelId: "native-model", defaultMaxTokens: 4096, ...extra };
}

async function collect(gen: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

const hello = { model: "x/y", messages: [{ role: "user", content: "Hi" }] };

describe("OpenAI-compatible adapter", () => {
  test("normalizes text, finish and usage (cached and reasoning tokens)", async () => {
    const captured: Captured[] = [];
    const adapter = createAdapter(provider("openai"), { KEY: "sk-up" }, fakeFetch(200, OPENAI_STREAM, captured))!;
    const events = await collect(adapter.stream(upstream({ ...hello, temperature: 0.2, max_tokens: 50 }, { maxTokens: 50 }), new AbortController().signal));
    expect(events).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "usage", usage: { promptTokens: 12, completionTokens: 30, reasoningTokens: 20, cachedTokens: 4, cacheWriteTokens: 0 } },
      { type: "finish", reason: "stop", nativeReason: "stop" },
    ]);
    expect(captured[0]!.url).toBe("https://upstream.test/v1/chat/completions");
    expect(captured[0]!.headers.authorization).toBe("Bearer sk-up");
    expect(captured[0]!.body).toEqual({
      model: "native-model",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 50,
      temperature: 0.2,
    });
  });

  test("streams tool calls (CRLF framing)", async () => {
    const adapter = createAdapter(provider("openai"), { KEY: "k" }, fakeFetch(200, OPENAI_TOOL_STREAM))!;
    const events = await collect(adapter.stream(upstream(hello), new AbortController().signal));
    expect(events).toEqual([
      { type: "tool_call", index: 0, id: "call_1", name: "get_weather", arguments: "" },
      { type: "tool_call", index: 0, id: undefined, name: undefined, arguments: '{"city":' },
      { type: "tool_call", index: 0, id: undefined, name: undefined, arguments: '"Paris"}' },
      { type: "finish", reason: "tool_calls", nativeReason: "tool_calls" },
    ]);
  });

  test("drops empty tool-call fragments (Vane's stream parser throws on them)", async () => {
    const stream = [
      `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"toolu_1","type":"function","function":{"name":"web_search","arguments":""}}]},"finish_reason":null}]}`,
      `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":""}}]},"finish_reason":null}]}`,
      `data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]},"finish_reason":null}]}`,
      `data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
      `data: [DONE]`,
    ].join("\n\n") + "\n\n";
    const adapter = createAdapter(provider("openai"), { KEY: "k" }, fakeFetch(200, stream))!;
    const events = await collect(adapter.stream(upstream(hello), new AbortController().signal));
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", index: 0, id: "toolu_1", name: "web_search", arguments: "" },
      { type: "tool_call", index: 0, id: undefined, name: undefined, arguments: "{}" },
    ]);
  });

  test("classifies upstream HTTP errors", async () => {
    const cases: [number, string, string][] = [
      [429, `{"error":{"message":"Rate limit reached"}}`, "rate_limited"],
      [503, `{"error":{"message":"down"}}`, "server"],
      [401, `{"error":{"message":"bad key"}}`, "auth"],
      [400, `{"error":{"message":"This model's maximum context length is 8192 tokens"}}`, "context_length"],
      [400, `{"error":{"message":"Unsupported parameter: seed"}}`, "bad_request"],
    ];
    for (const [status, body, kind] of cases) {
      const adapter = createAdapter(provider("openai"), { KEY: "k" }, fakeFetch(status, body))!;
      const err = await collect(adapter.stream(upstream(hello), new AbortController().signal)).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe(kind as ProviderError["kind"]);
    }
  });

  test("a stream that ends without [DONE] or a finish reason is a server error", async () => {
    const cut = `data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n`;
    const adapter = createAdapter(provider("openai"), { KEY: "k" }, fakeFetch(200, cut))!;
    const events: StreamEvent[] = [];
    const err = await (async () => {
      for await (const e of adapter.stream(upstream(hello), new AbortController().signal)) events.push(e);
    })().catch((e) => e);
    expect(events).toEqual([{ type: "text", text: "partial" }]);
    expect((err as ProviderError).kind).toBe("server");
  });

  test("is unavailable without an API key", () => {
    expect(createAdapter(provider("openai"), {}, fetch)).toBeNull();
  });
});

describe("Anthropic adapter", () => {
  test("normalizes thinking, text, tool use, stop reason and cache usage", async () => {
    const captured: Captured[] = [];
    const adapter = createAdapter(provider("anthropic"), { KEY: "sk-ant" }, fakeFetch(200, ANTHROPIC_STREAM, captured))!;
    const events = await collect(adapter.stream(upstream(hello), new AbortController().signal));
    expect(events).toEqual([
      { type: "reasoning", text: "Let me think" },
      { type: "text", text: "Hi" },
      { type: "tool_call", index: 0, id: "toolu_1", name: "get_weather", arguments: "" },
      { type: "tool_call", index: 0, arguments: '{"city": "Par' },
      { type: "tool_call", index: 0, arguments: 'is"}' },
      { type: "usage", usage: { promptTokens: 425, completionTokens: 89, reasoningTokens: 0, cachedTokens: 300, cacheWriteTokens: 100 } },
      { type: "finish", reason: "tool_calls", nativeReason: "tool_use" },
    ]);
    expect(captured[0]!.url).toBe("https://upstream.test/v1/messages");
    expect(captured[0]!.headers["x-api-key"]).toBe("sk-ant");
    expect(captured[0]!.headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("a mid-stream overloaded error is retryable", async () => {
    const adapter = createAdapter(provider("anthropic"), { KEY: "k" }, fakeFetch(200, ANTHROPIC_OVERLOADED_MIDSTREAM))!;
    const err = await collect(adapter.stream(upstream(hello), new AbortController().signal)).catch((e) => e);
    expect((err as ProviderError).kind).toBe("server");
    expect((err as ProviderError).retryable).toBe(true);
  });

  test("translates system, images, tool calls and tool results into the Messages API", () => {
    const body = anthropicBody(
      upstream({
        model: "x/y",
        temperature: 1.5,
        stop: "END",
        tool_choice: "required",
        parallel_tool_calls: false,
        tools: [{ type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
        messages: [
          { role: "system", content: "Be brief." },
          { role: "developer", content: "Use metric units." },
          {
            role: "user",
            content: [
              { type: "text", text: "Weather here?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
          { role: "assistant", content: null, tool_calls: [{ id: "toolu_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
          { role: "tool", tool_call_id: "toolu_1", content: "21C" },
          { role: "user", content: "Thanks" },
        ],
      }),
    );
    expect(body).toEqual({
      model: "native-model",
      max_tokens: 4096,
      stream: true,
      system: "Be brief.\n\nUse metric units.",
      temperature: 1,
      stop_sequences: ["END"],
      tools: [{ name: "get_weather", description: "Weather", input_schema: { type: "object", properties: { city: { type: "string" } } } }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Weather here?" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
          ],
        },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "21C" },
            { type: "text", text: "Thanks" },
          ],
        },
      ],
    });
  });
});

describe("Google Gemini adapter", () => {
  test("bills thinking tokens as output and reports cached prompt tokens", async () => {
    const captured: Captured[] = [];
    const adapter = createAdapter(provider("google"), { KEY: "g-key" }, fakeFetch(200, GEMINI_STREAM, captured))!;
    const events = await collect(adapter.stream(upstream(hello), new AbortController().signal));
    expect(events).toEqual([
      { type: "reasoning", text: "Thinking..." },
      { type: "text", text: "Hello" },
      { type: "text", text: " world" },
      { type: "usage", usage: { promptTokens: 9, completionTokens: 43, reasoningTokens: 40, cachedTokens: 4, cacheWriteTokens: 0 } },
      { type: "finish", reason: "stop", nativeReason: "STOP" },
    ]);
    expect(captured[0]!.url).toBe("https://upstream.test/v1/models/native-model:streamGenerateContent?alt=sse");
    expect(captured[0]!.headers["x-goog-api-key"]).toBe("g-key");
  });

  test("reports function calls as tool calls", async () => {
    const adapter = createAdapter(provider("google"), { KEY: "k" }, fakeFetch(200, GEMINI_TOOL_STREAM))!;
    const events = await collect(adapter.stream(upstream(hello), new AbortController().signal));
    expect(events[0]).toMatchObject({ type: "tool_call", index: 0, name: "get_weather", arguments: '{"city":"Paris"}' });
    expect(events.at(-1)).toEqual({ type: "finish", reason: "tool_calls", nativeReason: "STOP" });
  });

  test("maps assistant to model and tool results to functionResponse", () => {
    const body = googleBody(
      upstream(
        {
          model: "x/y",
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "Be brief." },
            { role: "user", content: "Weather?" },
            { role: "assistant", content: "Checking.", tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] },
            { role: "tool", tool_call_id: "c1", content: '{"temp":21}' },
          ],
        },
        { maxTokens: 100 },
      ),
    );
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: "Be brief." }] },
      generationConfig: { maxOutputTokens: 100, responseMimeType: "application/json" },
      contents: [
        { role: "user", parts: [{ text: "Weather?" }] },
        { role: "model", parts: [{ text: "Checking." }, { functionCall: { name: "get_weather", args: { city: "Paris" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { result: { temp: 21 } } } }] },
      ],
    });
  });

  test("rejects remote image URLs, which Gemini can't fetch", () => {
    expect(() =>
      googleBody(upstream({ model: "x/y", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/cat.png" } }] }] })),
    ).toThrow(ProviderError);
  });
});

describe("Anthropic structured output", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  const jsonSchemaRequest = { model: "x/y", messages: [{ role: "user", content: "Hi" }], response_format: { type: "json_schema", json_schema: { name: "object", schema, strict: true } } };

  test("json_schema forces a tool whose input schema is the requested schema", () => {
    const body = anthropicBody(upstream(jsonSchemaRequest));
    expect(body.tools).toEqual([{ name: "structured_output", description: "Give your final answer by calling this tool. Its input is the answer.", input_schema: schema }]);
    expect(body.tool_choice).toEqual({ type: "tool", name: "structured_output" });
    expect(body.system).toBeUndefined();
  });

  test("the forced tool's arguments stream back as the reply text, finishing with stop", async () => {
    const stream = `event: message_start
data: {"type":"message_start","message":{"usage":{"input_tokens":40,"output_tokens":1}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_9","name":"structured_output","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"answer\\": "}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"Paris\\"}"}}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":12}}

event: message_stop
data: {"type":"message_stop"}

`;
    const adapter = createAdapter(provider("anthropic"), { KEY: "k" }, fakeFetch(200, stream))!;
    const events = await collect(adapter.stream(upstream(jsonSchemaRequest), new AbortController().signal));
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe('{"answer": "Paris"}');
    expect(events.some((e) => e.type === "tool_call")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "finish", reason: "stop", nativeReason: "tool_use" });
  });

  test("json_object, or json_schema alongside the client's own tools, asks for JSON in the system prompt", () => {
    const objectBody = anthropicBody(upstream({ model: "x/y", messages: [{ role: "user", content: "Hi" }], response_format: { type: "json_object" } }));
    expect(objectBody.system).toBe("Respond with only a valid JSON object, with no other text.");
    expect(objectBody.tool_choice).toBeUndefined();
    const withTools = anthropicBody(upstream({ ...jsonSchemaRequest, tools: [{ type: "function", function: { name: "lookup" } }] }));
    expect(String(withTools.system)).toStartWith("Respond with only a JSON value that matches this JSON schema");
    expect((withTools.tools as { name: string }[]).map((t) => t.name)).toEqual(["lookup"]);
  });
});
