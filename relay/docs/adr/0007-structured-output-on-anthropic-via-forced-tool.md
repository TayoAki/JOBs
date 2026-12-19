# Structured output on Anthropic is a forced tool call

Clients send `response_format: {type: "json_schema"}` and expect the reply text to be JSON matching the schema. The OpenAI SDK's `chat.completions.parse` (used by Vane) rejects anything else. Anthropic's Messages API has no such field, so the Anthropic adapter adds one tool whose input schema is the requested schema and forces it with `tool_choice`. The tool's JSON arguments stream back to the client as ordinary text, and the finish reason is reported as `stop`, not `tool_calls`. A model filling in a tool's input follows the schema far more reliably than one asked to write JSON in prose.

When forcing isn't possible, the adapter asks for JSON in the system prompt instead, which is less reliable. That happens when the request has its own tools, when extended thinking is on (Anthropic refuses forced tool use with thinking), or when the schema's root isn't an object. `json_object` always uses the system-prompt instruction.
