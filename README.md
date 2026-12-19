# JOBs

| Folder / file | What it is |
|---|---|
| [`openrouter-clone-plan.md`](openrouter-clone-plan.md) | The build plan for an OpenRouter-style LLM gateway, from a review of Harkirat Singh's video and code and Matt Pocock's skills |
| [`relay/`](relay/README.md) | **Relay**, the gateway built from that plan: one OpenAI-compatible API for chat and embeddings across providers, with routing, fallback, prepaid credit, API keys and a dashboard |
| [`bundle/`](bundle/README.md) | **Relay + Vane**: a Docker Compose bundle that runs the open-source Vane answer engine on Relay, with SearxNG for web search |

Start with [`bundle/README.md`](bundle/README.md) to run everything with Docker, or [`relay/README.md`](relay/README.md) to run or develop the gateway on its own.
