# OpenAI Chat Completions is the external and internal contract

Clients send OpenAI Chat Completions requests (plus Relay's `models`, `provider` and variant suffixes), and the validated request is also the internal format every adapter translates from. Adapters always call their provider in streaming mode and emit one normalized event stream (text, reasoning, tool-call deltas, usage, finish). A non-streaming response is the same stream collected. That gives one code path for timeouts, time-to-first-token measurement and billing. Supporting Anthropic `/messages` or OpenAI `/responses` later means a translator in front of this format, not changes to adapters.

Streaming responses only start once the chosen provider has produced its first event. Until then a failure can still fall back, or return a proper HTTP status. After that, errors arrive as a final SSE chunk with `finish_reason: "error"`.
