# OpenRouter clone: build plan

Prepared 18 Dec 2026.

> **Built:** the MVP is in [`relay/`](relay/README.md). It covers tickets 01–14 of §9.6. Where it departs from this plan (Hono and plain SQL instead of Elysia and Prisma, in-process health and rate limits instead of Redis), the reasons are in [`relay/docs/adr/`](relay/docs/adr).

**Sources**
- Video: Harkirat Singh, [I Built OpenRouter From Scratch in 4 Hours](https://www.youtube.com/watch?v=AuN2KlBqli4) (17 Feb 2026, 4h40m). Reviewed from the full YouTube caption transcript.
- The video's code: [code100x/openrouter](https://github.com/code100x/openrouter), commit `c3b617d`. Read in full.
- [mattpocock/skills](https://github.com/mattpocock/skills), commit `349eb10`. The skills this plan uses were read in full.
- OpenRouter's public API (`/api/v1/models`, `/api/v1/models/{id}/endpoints`) and docs (provider routing, traffic routing, model fallbacks, zero completion insurance, key limits, error codes), read 18 Dec 2026.

---

## 1. Summary

- **What we're building:** an API that works like OpenAI's. Developers buy credit and get an API key. Each request goes to one of several providers that serve the requested model, falls back to another provider if that one fails, and is billed per token from the usage the provider reports. A dashboard covers sign-up, keys, credit, and an activity log.
- **What to keep from the video:** the architecture. It separates the dashboard backend from the completions API and puts prices on the model-and-provider pair, not on the model. Both are right.
- **What not to keep:** the code. It's a 4-hour teaching build. It has no streaming, it picks providers at random with no fallback, its credit maths rounds small requests to zero, and parallel requests can overspend a balance. Section 3 lists 15 problems.
- **How to run the build:** with Matt Pocock's skills.
  1. `/wayfinder` settles the open decisions: the money model, launch providers, routing policy and privacy.
  2. `/to-spec` and `/to-tickets` turn those decisions into 17 tracer-bullet tickets.
  3. `/implement` (or `/implement-spec`) builds them, test-first with `/tdd`, with `/code-review` on every ticket.
- **Rough size:** 6–9 weeks to a paid beta for one developer working with an agent. This depends on the decisions in §9.2.

---

## 2. What the video builds

### Architecture (6:55–8:54)

```
dashboard-frontend (React + Bun + shadcn)  ──▶  primary-backend (Elysia, :3000)  ──▶  Postgres (Prisma)
client apps ──Bearer key──▶  api-backend (Elysia, :4000)  POST /api/v1/chat/completions
                                   ├──▶ Postgres (same DB)
                                   └──▶ OpenAI / Anthropic / Gemini SDKs
(planned, never built) time-series DB for usage and model performance metrics
```

**Stack:** Turborepo monorepo, Bun, ElysiaJS (typed end to end via Eden), Prisma + Postgres, React + Tailwind + shadcn/ui, and React Query.

**Data model (13:49–21:22):** `User`, `ApiKey`, `OnrampTransaction`, `Company`, `Model`, `Provider`, `ModelProviderMapping` and `Conversation`.

The key insight is at 17:45: the same model can cost different amounts at different providers, so prices belong on `ModelProviderMapping`, not on `Model`. At 19:42 he stores the mapping ID on each conversation, so each request records which provider served it.

**Request flow, as coded:**
1. Look up the bearer key and check that credits are above 0.
2. Find the model by its slug.
3. Pick one of its providers at random.
4. Call that provider's SDK, chosen by a chain of `if` checks on the provider's name.
5. Compute `cost = (in×inCost + out×outCost)/10`.
6. Subtract the cost from the user's credits, add it to the key's total spend, and return the response.

**Product points worth keeping:**
- OpenRouter's value is one API, one bill, and routing across providers by cost, throughput and availability (1:58–3:56). The video says OpenRouter takes 5% on top.
- The hard part is the business layer (accounts, keys, credit, billing), not the proxy (4:56).
- Rankings and model performance pages are a nice-to-have that need a time-series store (5:55).

**What he says is missing (4:36:20–4:38:19):**
- usage and throughput metrics
- streaming
- real payments (Razorpay or Stripe) and correct credit maths ("cost plus ~5%")
- SDKs generated from an OpenAPI spec
- docs
- Vercel AI SDK integration

> YouTube's chapter markers stop at 1:45:30, but the video runs 4:40:10, so the chapter times don't match what's on screen. Every timestamp in this plan comes from the transcript.

---

## 3. What's wrong with the video's code, so we don't copy it

| # | Problem | Where | Effect |
|---|---|---|---|
| 1 | `.use(openapi());` ends the chain before `.post(...)`, and `openapi` is never imported or installed | `apps/api-backend/src/index.ts` | The API backend doesn't parse as committed |
| 2 | Imports `./llms/Openai`, but the file is `OpenAi.ts` | same | Fails on Linux, where file names are case-sensitive |
| 3 | Credits and prices are integers, and cost is divided by 10 | schema, `index.ts` | Small requests cost 0, which he runs into at 4:26:35. A real price like $0.075 per million tokens can't be stored at all |
| 4 | The balance is checked before the call and debited after it, outside a transaction | `index.ts` | Parallel requests can overspend. Failed debits are lost: "if it gets missed it gets missed" (4:28:32) |
| 5 | The provider is chosen at random. Any provider error becomes a 500, with no fallback | `index.ts` | One bad provider fails its share of every request |
| 6 | The provider's model name is taken as the text after `/` in our slug | `index.ts` | Breaks for providers that name models differently (Bedrock, Vertex, Azure deployments) |
| 7 | The "Google Vertex" branch calls the same Gemini API client as "Google API" | `index.ts` | Two "providers" that are really one |
| 8 | The response isn't shaped like OpenAI's: no `id`, `model`, `usage` or `finish_reason`, and each Claude content block becomes its own "choice" | `llms/*.ts` | OpenAI SDKs and tools can't read it |
| 9 | Only `user`/`assistant` text messages are accepted: no system messages, tools, images or parameters. Claude's `max_tokens` is fixed at 2048. Gemini is sent the role `assistant` where its API expects `model` | `types.ts`, `llms/*` | Most real requests fail or are silently changed |
| 10 | Gemini cost uses only `candidatesTokenCount`, which leaves out thinking tokens | `Gemini.ts` | Reasoning models are underbilled |
| 11 | The `Conversation` table is never written, and `lastUsed` is never set | api-backend | The activity log and "last used" are always empty |
| 12 | API keys come from `Math.random`, which isn't a secure random source, and are stored and listed in plain text | `apiKeys/service.ts` | Keys are predictable, and anyone with dashboard or database access can read them |
| 13 | The disable-key call isn't awaited | `apiKeys/index.ts` | Always reports success, even when it fails |
| 14 | "Top up" adds 1,000 free credits, and new users start with 1,000 | `payments`, schema | Free money |
| 15 | No tests, rate limits, request logs or metrics | everywhere | Nothing catches the problems above |

---

## 4. What OpenRouter is today, and what we clone

From OpenRouter's public API and docs on 18 Dec 2026:

- **Size:** 444 models in `/api/v1/models`, served through four API styles: `/chat/completions`, `/completions`, `/messages` (Anthropic-style) and `/responses` (OpenAI Responses-style).
- **Per-model endpoints:** each model lists its endpoints, meaning each provider (and region) serving it. Each one has its own price (input, output, cache read and write, web search), context length, maximum output, supported parameters, quantization, uptime over 5 minutes, 30 minutes and 1 day, and latency and throughput percentiles.
- **Default routing:** weighs effective price (adjusted for cache hits), throughput, time to first token, 429s, reliability and tool-call quality. Each request is a weighted random pick.
  - A breaker stops traffic to providers that are far worse than their peers.
  - A burst of 429s or a latency jump briefly lowers a provider's share.
  - A failed request is retried among the remaining providers.
  - Follow-up requests stay with the same provider while its prompt cache is warm.
- **Request controls:**
  - `models: [...]` model fallbacks. Any error can trigger one, and the request is billed at the model actually used.
  - A `provider` object: `order`, `allow_fallbacks`, `only`, `ignore`, `sort`, `require_parameters`, `data_collection`, `zdr`, `quantizations`, `max_price`, and throughput/latency thresholds.
  - Variants: `:free`, `:nitro`, `:floor`, `:online`, `:thinking`, `:extended`, `:exacto`.
- **Billing rules:**
  - Zero completion insurance: no charge when a response has no output tokens and a blank or error finish reason.
  - Per-key credit limits, with an optional daily, weekly or monthly reset. Over the limit, the key gets `403 Key limit exceeded`.
  - Errors: 400, 401, 402 (insufficient credit), 403, 408, 429, 502 and 503.
- **Also:** routers (Auto, Pareto, Fusion and others), guardrails, presets, workspaces, BYOK, a batch API, image/video/TTS, and an agent SDK.

We clone the core, not all of that:

| Tier | Includes |
|---|---|
| **MVP** (this plan's spec) | **API:** OpenAI-compatible `POST /api/v1/chat/completions` (normal and streaming), `GET /api/v1/models` plus per-model endpoints, `GET /api/v1/generation`, `GET /api/v1/key`<br>**Providers:** OpenAI-compatible hosts, Anthropic, Google Gemini<br>**Routing:** fallback across providers, `models[]` fallbacks, `provider.order / only / ignore / allow_fallbacks / sort / require_parameters`<br>**Billing:** prepaid credit through Stripe, exact per-request cost from provider-reported usage, zero completion insurance, per-key limits<br>**Dashboard:** keys, credit, activity, model catalog |
| **v2** | Health-aware routing with a breaker and cache stickiness; rate limiting; public model pages (uptime, latency, throughput) and rankings; tool calling, structured outputs and images passed through to every adapter; prompt-cache pricing; Anthropic `/messages` and OpenAI `/responses` compatibility; OpenAPI spec, TS SDK and docs; BYOK; auto top-up |
| **Out of scope** | Routers (auto/fusion), plugins and server tools (web search, shell), guardrails, presets, workspaces/orgs, batch API, image/video/audio, agent SDK, private endpoints |

---

## 5. Target architecture

```mermaid
flowchart LR
  App["Client apps / OpenAI SDK"] -->|"Bearer API key"| GW["Gateway<br/>/api/v1/*"]
  Web["Dashboard (React)"] --> CP["Control plane API"]
  Stripe["Stripe"] -->|"webhooks"| CP
  GW --> R[("Redis<br/>key cache, rate limits, endpoint health")]
  GW --> PG[("Postgres<br/>users, keys, ledger, catalog, generations")]
  CP --> PG
  GW --> P1["OpenAI-compatible providers"]
  GW --> P2["Anthropic"]
  GW --> P3["Google Gemini / Vertex"]
  WK["Workers<br/>catalog sync, rollups, reconciliation, hold expiry"] --> PG
  GW -. "generation events" .-> M[("Metrics rollups")]
  WK --> M
  CP --> M
```

- **Gateway:** the only code on the hot path. It holds no state of its own; it reads Redis and Postgres. The video saw responses slow down from database calls (4:29:30), so key lookups come from a cache, and reserving credit takes one SQL statement.
- **Control plane:** auth, keys, top-ups, the Stripe webhook, the activity log, and catalog admin. This is the video's "primary backend".
- **Workers:**
  - sync model and price catalogs from providers
  - roll up metrics
  - reconcile our usage against providers' usage reports
  - release stale holds left by crashed requests

### 5.1 The gateway pipeline (one request)

1. **Authenticate.** Hash the key, then look it up in Redis (with a short TTL) or in Postgres on a cache miss. A disabled or deleted key gets 401. A key over its limit gets 403.
2. **Validate.** Check the body against the Chat Completions schema. An unknown model gets 400.
3. **Plan.** Expand `model`, `models[]` and any variant suffix into an ordered list of candidate endpoints. Filter that list by:
   - supported parameters
   - context length
   - `provider` preferences
   - data policy
   - breaker state
4. **Hold.** Estimate the worst-case cost of the first candidate (estimated prompt tokens plus `max_tokens`) and reserve it atomically. Not enough credit gets 402.
5. **Attempt.** Call the provider adapter with a timeout and an abort signal.
   - On a retryable failure **before the first token**, release or adjust the hold and try the next candidate.
   - After the first token has been streamed, no retry is possible.
6. **Translate.** Convert the provider's stream into OpenAI chunks, forward them to the client, and collect usage.
7. **Settle.** Run this in a `finally` block, keyed on the generation ID so it is safe to run twice:
   - work out the cost from provider-reported usage × endpoint prices (plus a fee, if per request)
   - turn the hold into a ledger entry
   - release whatever is left of the hold
   - write the generation record
   - add the cost to the key's spend, and set `last_used_at`
   - apply zero completion insurance
8. **Emit.** Send a generation event to the metrics store and update the endpoint's health window.

### 5.2 Money

- **Unit:** store every amount as an integer count of **nano-USD** (10⁻⁹ USD) in a `BigInt` column, never as floats.
  - OpenRouter's catalog shows why: real prices look like `0.000000075` USD per token, which is 75 nano-USD per token.
  - The 64-bit range tops out at about $9.2B, which is plenty.
- **Platform fee:** either charge a fee on each top-up or add a markup to each request. The video suggests "+5% per request". This is decided in wayfinder ticket W5.
- **Holds:** reserve credit atomically, so parallel requests can't overspend:

```sql
UPDATE balances
SET held_nano = held_nano + $hold
WHERE user_id = $user AND balance_nano - held_nano >= $hold;
-- 0 rows updated → insufficient credit → 402
```

- **Hold size is a trade-off.** A strict worst-case hold can block users with small balances; a 128k-token completion on an expensive model needs a large hold. The alternative is a small hold plus allowing a slightly negative balance. Decide in W5.

### 5.3 Provider adapters (the main seam)

Every adapter implements one streaming interface. A non-streaming response is just the stream collected.

```ts
interface ProviderAdapter {
  stream(req: NormalizedRequest, endpoint: Endpoint, signal: AbortSignal): AsyncIterable<NormalizedEvent>;
}
// NormalizedEvent: text delta | reasoning delta | tool-call delta | usage | finish | error
```

- **One OpenAI-compatible adapter, configured by base URL and key,** covers most hosts: OpenAI, DeepSeek, xAI, Mistral, Groq, Together, Fireworks and DeepInfra. Anthropic and Google each need their own adapter. Bedrock and Anthropic-on-Vertex come later.
- **Why this shape:** this replaces the video's `BaseLlm` static class and its `if` chain on provider names. In `/codebase-design` terms it is a deep module behind a real seam: two or more adapters means the seam is real, not hypothetical.

**Failure handling:**

| Failure | Action |
|---|---|
| 429, 5xx, timeout or dropped connection before the first token | Try the next endpoint, if `allow_fallbacks` is on |
| Context-length 400 | Try the next model in `models[]` |
| Provider 401/403 (our credentials are broken) | Alert, open the breaker, try the next endpoint |
| Any failure after the first token was streamed | Send an error chunk to the client. How much to bill is a W5 decision |

**Usage reporting:** always bill from what the provider reports.
- OpenAI-compatible hosts: `stream_options.include_usage`.
- Anthropic: `message_start` / `message_delta` usage.
- Gemini: `usageMetadata`, including thinking tokens.

### 5.4 Routing

- **MVP:** filter the candidates, then honour `provider.order` or `sort` if given. Otherwise pick at random among healthy endpoints, weighted by 1/price². That was OpenRouter's earlier documented default.
- **v2:** keep a rolling health window per endpoint in Redis (error rate, 429s, time to first token, tokens per second). Add:
  - a breaker with a test request to check recovery
  - weights based on price adjusted for speed
  - cache stickiness, so follow-ups in one conversation stay with one provider

  Tune it with the routing simulator from W9.

### 5.5 Streaming

- Use Server-Sent Events: OpenAI-format chunks, keep-alive comment lines while waiting, a final chunk with `usage`, then `data: [DONE]`.
- If the client disconnects, abort the upstream request and still settle the cost.
- A mid-stream error goes out as a final chunk with `finish_reason: "error"`.

### 5.6 Model catalog

- Seed the catalog by hand at first, then sync prices per provider with a worker job.
- Keep one row per endpoint, holding that provider's own model name, prices, limits and supported parameters.
- OpenRouter's endpoint schema in §4 is a good reference for the fields. Take prices from the providers themselves, not from OpenRouter.

---

## 6. Data model (draft; settle in grilling)

| Table | Key fields | Change from the video |
|---|---|---|
| `users` | id, email, password_hash, created_at | No more 1,000 free credits |
| `api_keys` | id, user_id, name, prefix (shown in the UI), hash (unique), limit_nano?, limit_reset (daily/weekly/monthly)?, window_spend_nano, window_started_at, disabled_at, deleted_at, last_used_at | Stored as a hash, shown once; per-key limits |
| `balances` | user_id, balance_nano, held_nano | New |
| `ledger_entries` | id, user_id, amount_nano (±), kind (top_up/usage/refund/adjustment), generation_id?, payment_id?, created_at | Replaces the integer `credits` column |
| `payments` | id, user_id, stripe_session_id (unique), stripe_event_id (unique), amount_cents, fee_nano, status | Replaces `OnrampTransaction`; idempotent webhook |
| `authors` | id, slug, name, website | Was `Company` |
| `models` | id, slug (unique, `author/name`), name, author_id, context_length, input/output modalities, description | Unique slug, more metadata |
| `providers` | id, slug, name, adapter (openai_compatible/anthropic/google), base_url, secret_ref, data_policy, enabled | Adapter type instead of an `if` chain on names |
| `endpoints` | id, model_id, provider_id, provider_model_id, tag/region, prompt/completion/cache_read/cache_write/reasoning/request prices (nano per unit), context_length, max_completion_tokens, supported_params, quantization, enabled | Was `ModelProviderMapping`; adds the provider's own model name; BigInt prices |
| `generations` | id (`gen-…`), user_id, api_key_id, requested_model, model_id, endpoint_id, attempts (json), prompt/completion/reasoning/cached tokens, cost_nano, finish_reason, status, streamed, ttft_ms, latency_ms, app_title, app_url, created_at | Was `Conversation`; prompt and output text not stored by default |
| `endpoint_stats_minute` | endpoint_id, minute, requests, errors, rate_limited, ttft p50/p90, tokens/s p50, tokens | New, for metrics and v2 routing |

---

## 7. API contract (MVP)

**Gateway (`api.<domain>`)**
- `POST /api/v1/chat/completions`: OpenAI Chat Completions request and response, plus:
  - `models[]`, `provider{}` and `user`
  - `stream` with SSE as in §5.5
  - app attribution through the `HTTP-Referer` and `X-Title` headers
- `GET /api/v1/models` and `GET /api/v1/models/{author}/{slug}/endpoints`
- `GET /api/v1/generation?id=`: tokens, cost, the provider used, and timings
- `GET /api/v1/key`: usage and limit for the calling key
- **Errors:** `{ "error": { "code", "message", "metadata" } }`
  - 400 bad request
  - 401 bad key
  - 402 not enough credit
  - 403 key limit or forbidden
  - 408 timeout
  - 429 rate limited
  - 502 provider error
  - 503 no endpoint available

**Control plane (`app.<domain>/api`)**
- Sign up, sign in and sign out (httpOnly secure cookie)
- Keys: create (the key is shown once), list, rename, disable, delete, set a limit
- Credit: balance, ledger, and Stripe Checkout session
- Stripe webhook
- Activity: a paged list of generations
- Catalog admin for authors, models, providers and endpoints

---

## 8. Security, privacy, abuse

- **API keys:** generate 32 random bytes from a secure random source, with an `sk-…` prefix. Store a SHA-256 hash, show the full key once, and display only the prefix plus the last 4 characters after that.
- **Provider credentials:** keep them in a secret manager or the environment. Never log them or return them to clients.
- **Prompts and outputs:** don't store them by default, and redact them from logs. If an opt-in "log my prompts" setting is added later, it needs a retention period. Decided in W10.
- **Dashboard sessions:** httpOnly + Secure + SameSite cookie, CSRF protection, and rate limits on sign-in.
- **Stripe:** verify webhook signatures and process each event once, by event ID. No free credits at sign-up. Stripe Radar handles stolen cards.
- **Rate limits:** a token bucket per key and per user in Redis, returning 429 with `Retry-After`.

---

## 9. Building it with Matt Pocock's skills

### 9.1 Setup

```bash
claude plugin install mattpocock-skills@claude-plugins-official
```

In the new repo, run `/setup-matt-pocock-skills` once. Recommended answers:
- **Tracker:** GitHub Issues.
- **Labels:** the default triage labels.
- **Domain docs:** single-context, meaning one `GLOSSARY.md` plus `docs/adr/`.

Use `/ask-matt` any time you're unsure which skill comes next.

### 9.2 Chart the decisions with `/wayfinder`

This is a greenfield build too big for one session, with several open decisions, so the README's flow starts at `/wayfinder` rather than `/grill-with-docs`.
- **Chart once** with `/wayfinder` plus your loose idea.
- **Then resolve one ticket per session.** Research tickets are the exception: they run in parallel as background `/research` agents.

**Destination:** a spec for the MVP gateway, billing and dashboard (§4 tier 1), ready for `/to-spec`.

| # | Decision ticket | Type | Blocked by |
|---|---|---|---|
| W1 | What does "done" look like for the MVP, who is the first customer, and in which countries and currencies? | grilling | – |
| W2 | How does each candidate provider report usage (cached, reasoning and tool tokens), format its stream events, and signal errors and 429s? | research | – |
| W3 | Do each provider's terms allow reselling access through our API? What account tiers and rate limits apply? | research | – |
| W4 | Which OpenAI/OpenRouter fields, streaming behaviour and error shapes do common clients rely on (OpenAI SDK, Vercel AI SDK, LangChain, coding tools)? | research | – |
| W5 | Money model: the unit, the fee (on top-up or per request), strict holds or a small negative balance, what a cancelled or failed stream costs, and the zero-completion rule | grilling | W1 |
| W6 | Does the hold/settle ledger stay correct under concurrent requests, crashes and retries? | prototype (logic) | W5 |
| W7 | Which providers and models do we launch with? | grilling | W2, W3 |
| W8 | Default routing and fallback rules: which errors retry where, and the MVP weighting | grilling | W2, W7 |
| W9 | Do the routing weights and breaker behave well when a provider degrades? Use a simulator. | prototype (logic) | W8 |
| W10 | What do we store about prompts and outputs, for how long, and who can see it? | grilling | W1 |
| W11 | Stack and hosting: keep Bun/Elysia/Prisma? Redis? Metrics in Postgres rollups or ClickHouse? | grilling | W1 |
| W12 | Open provider and Stripe test accounts and capture the keys, using `/wizard` | task (human in the loop) | W7 |

- **Not yet specified:** public rankings and stats, BYOK, Anthropic `/messages` and OpenAI `/responses` compatibility, SDK and docs, teams and organizations.
- **Out of scope:** the last row of the table in §4.

> W4 is partly done: §4 and §7 summarise OpenRouter's current contract. Paste them into the ticket.

**Prototypes:** W6 and W9 are logic questions, so `/prototype` produces a single HTML file each, showing every state change. Keep them on `prototype/*` branches, as the skill says.

### 9.3 Seed glossary (for `/grill-with-docs` and `/domain-modeling` to refine)

Several of the video's names need replacing; for example "Conversation" is really one request, and "ModelProviderMapping" is a mouthful. A shared vocabulary is the README's "single coolest technique" for keeping agent output tight.

```md
# OpenRouter clone

An OpenAI-compatible gateway that sells prepaid credit and routes each request to one of several providers serving the requested model.

## Language

**Author**:
The company that made a **Model**.
_Avoid_: company, vendor, lab

**Model**:
An LLM clients ask for by slug (`author/name`), served by one or more **Endpoints**.
_Avoid_: engine

**Provider**:
A company the gateway sends requests to, serving one or more **Models**.
_Avoid_: vendor, backend, host

**Endpoint**:
One **Provider**'s offering of one **Model** in one region or variant, with its own prices, limits and supported parameters.
_Avoid_: model-provider mapping, deployment, route

**Generation**:
One client request through the gateway, with its tokens, cost and timing.
_Avoid_: conversation, completion, call

**Attempt**:
One try of a **Generation** against one **Endpoint**.
_Avoid_: retry, hop

**Fallback**:
Moving a **Generation** to the next **Endpoint** or **Model** after a failed **Attempt**.

**Credit**:
Prepaid USD balance that **Generations** draw down.
_Avoid_: tokens, points

**Hold**:
**Credit** reserved before an **Attempt** and settled to the real cost afterwards.
_Avoid_: lock, reservation, pre-auth

**Ledger entry**:
One signed change to a user's **Credit**.
_Avoid_: transaction

**Top-up**:
Buying **Credit** with a card.
_Avoid_: onramp, deposit

**Key limit**:
The most **Credit** one API key may spend, optionally resetting daily, weekly or monthly.

**Breaker**:
A switch that stops routing to an **Endpoint** whose errors or 429s are far worse than its peers' until it recovers.
```

### 9.4 ADRs to expect

Each of these passes the skill's three-part test: hard to reverse, surprising without context, and the result of a real trade-off.

1. Money is stored as integer nano-USD, never floats.
2. Credit is held before an attempt and settled after it, never debited only afterwards.
3. OpenAI Chat Completions is the external contract. Internal normalized request and stream types sit between client-facing APIs and provider adapters, so `/messages` and `/responses` can be added later.
4. The gateway and control plane are separate deployables that share one Postgres.
5. Prompts and outputs aren't stored by default.
6. Metrics start as Postgres rollups and move to ClickHouse when a named threshold is reached.

### 9.5 Spec and test seams (`/to-spec`)

Run `/to-spec` in the same session as the last wayfinder decision, or point it at the map. Step 2 of the skill asks for test seams; the fewer the better, and one is ideal. Proposed:

- **Primary seam: the gateway's HTTP interface.** Tests run against a real test Postgres, with fake provider servers that replay recorded responses, including streams, 429s, timeouts and mid-stream errors.
  - **Catches:** auth, routing, fallback, holds and settlement, SSE translation, and error codes.
  - **Misses:** providers changing their APIs.
- **Provider contract tests.** A small nightly suite calls each real provider with tiny prompts and checks the recordings still match. `/tdd` calls the problem this prevents "mock drift".
- **Control plane HTTP seam,** plus a few Playwright smoke tests for the dashboard.

### 9.6 Draft tracer-bullet tickets (`/to-tickets`)

`/to-tickets` will ask you to approve the granularity and blocking edges. Use this list as the starting point.

| # | Ticket: what works end to end | Blocked by |
|---|---|---|
| 01 | **Walking skeleton.** Monorepo, Postgres and CI (typecheck + tests). The gateway answers `/chat/completions` in OpenAI shape for one seeded model and seeded key, through a fake provider | – |
| 02 | **Accounts and API keys.** Sign-up and sign-in in the dashboard. Keys can be created (hashed, shown once), listed (prefix only), disabled and deleted. The gateway returns 401 for bad or disabled keys | 01 |
| 03 | **Credit ledger with holds.** Hold, then settle from provider-reported usage, and write a generation record. Returns 402 when the hold fails. Parallel requests can't overspend | 02 |
| 04 | **Real OpenAI-compatible adapter**, without streaming. Supports system, user and assistant messages and common parameters. Exact cost, including cached and reasoning tokens | 03 |
| 05 | **Streaming.** SSE chunks, a final usage chunk and `[DONE]`. A client disconnect aborts upstream and still settles. Mid-stream errors are sent as a chunk | 04 |
| 06 | **Anthropic adapter,** with and without streaming, translated to OpenAI shapes | 05 |
| 07 | **Gemini adapter,** with and without streaming. Roles mapped correctly, thinking tokens billed | 05 |
| 08 | **Several endpoints per model, with provider fallback.** Retries before the first token on 429, 5xx or timeout. Attempts are recorded, and only the attempt that answered is billed | 05 |
| 09 | **Routing controls.** `models[]` fallbacks, and `provider` {order, only, ignore, allow_fallbacks, sort, require_parameters} | 08 |
| 10 | **Stripe top-ups.** Checkout, an idempotent webhook that writes a ledger entry, and a credit page with history | 03 |
| 11 | **Activity and key limits.** Activity log, `GET /generation`, `GET /key`, per-key limits with resets (403), and `last_used_at` | 03 |
| 12 | **Model catalog.** Seed and admin for authors, models, providers and endpoints. `GET /models` and endpoint listings, and a public models page | 01 |
| 13 | **Health-aware routing.** Rolling endpoint health, a breaker, and weighting by price among healthy endpoints | 08 |
| 14 | **Rate limiting.** Per key and per user, returning 429 with `Retry-After` | 02 |
| 15 | **Metrics and public stats.** Per-minute rollups, model pages showing uptime, latency and throughput, and rankings by tokens and by app | 12, 13 |
| 16 | **Developer experience.** OpenAPI spec, a generated TS SDK, a docs site, and compatibility tests with the OpenAI SDK and Vercel AI SDK | 09 |
| 17 | **Staging deploy.** Infrastructure, secrets set up with `/wizard`, logs and alerts, and a reconciliation job against provider usage | 05, 10 |

```mermaid
flowchart LR
  T01 --> T02 --> T03 --> T04 --> T05
  T05 --> T06 & T07 & T08
  T08 --> T09 & T13
  T03 --> T10 & T11
  T01 --> T12
  T02 --> T14
  T12 & T13 --> T15
  T09 --> T16
  T05 & T10 --> T17
```

### 9.7 Implementing

- **Foundation (01–05):** run `/implement` per ticket, clearing context between tickets. These five set the shapes everything else depends on, so review each one closely. `/implement` drives `/tdd` (red, then green, one slice at a time), commits, then runs `/code-review`, which reviews against the repo's coding standards and against the spec as two separate passes.
- **Then parallelise:** once 05 is merged, many tickets become ready at once (06, 07, 08, 10, 11, 12, 14). `/implement-spec` can work the rest of the task graph with implementer subagents in parallel worktrees, landing everything on one integration branch. It runs `/code-review` at the end.
- **Along the way:**
  - `/pr` writes PR bodies with before/after evidence and an assessment of how hard the change would be to undo.
  - `/diagnosing-bugs` handles hard bugs. Billing and streaming bugs are typically intermittent, like the failed credit debit the video hits at 4:28–4:32. It builds a command that reliably reproduces the bug before trying any fix.
  - `/wizard` turns provider and Stripe key setup, and later deploy secrets, into a script you run once.
- **Upkeep:**
  - Run `/retro` after each milestone to turn mistakes into checks and coding standards.
  - Run `/improve-codebase-architecture` every few days.
- **Optional:** `setup-ts-deep-modules` uses dependency-cruiser to enforce that packages are only imported through their entry points. It is still in the repo's `in-progress` folder, so treat it as experimental.

### 9.8 Context hygiene

The skills' guidance:
- Keep grilling → spec → tickets in one unbroken context, and don't compact before `/to-tickets`.
- Start each `/implement` fresh from its ticket and the spec.
- The "smart zone" is about 150k tokens. Near it, `/compact` at the nearest phase boundary.

---

## 10. Milestones (rough)

| Milestone | Contents | Rough time |
|---|---|---|
| M0 Decisions | Wayfinder map resolved; spec, glossary, ADRs and tickets | ~1 week |
| M1 Paid MVP | Tickets 01–12 | 3–4 weeks |
| M2 Reliability | 13, 14, 17 | 1–2 weeks |
| M3 Stats and developer experience | 15, 16 | 1–2 weeks |

These estimates assume one developer working with an agent. They move most with W5 (money model) and W7 (number of providers at launch).

---

## 11. Risks and open questions

1. **Provider terms.** Several providers' terms may restrict reselling or "competing services". This could block the business, so research W3 first.
2. **Billing accuracy.** Cached, reasoning and tool tokens, plus price changes, all need care. Reconcile our usage against provider usage monthly and alert when they drift apart.
3. **Cash flow and provider limits.** You prepay or are invoiced by providers before users pay you. New accounts start with low rate limits, so request tier upgrades early.
4. **Payment fraud and chargebacks.** Stolen cards will try top-ups. Give no free credit, use Stripe Radar, and consider a review step for large first top-ups.
5. **Prepaid-credit rules and tax.** Check whether prepaid credit counts as a regulated stored-value product where you operate, and how sales tax or VAT applies. This matters if you use Razorpay in India, as the video suggests.
6. **Keeping the catalog current.** Models launch weekly, so catalog sync (§5.6) is part of the MVP.
7. **Latency overhead.** Every hot-path database call adds latency. Cache keys and keep the hold to one statement.

---

## Appendix A. Video timestamp index (from the transcript)

| Time | Topic |
|---|---|
| 0:00 | Intro: two backends, one frontend, ElysiaJS, credit management |
| 1:58 | What OpenRouter is; the 5% fee |
| 2:56 | One completions endpoint; routing across providers by throughput, cost and availability |
| 4:56 | The B2B layer (sign-up, keys, credit, debits) is the hard part |
| 5:55 | Rankings and model performance metrics |
| 6:55 | Architecture: frontend, primary backend, API backend, Postgres, time-series DB |
| 9:52 | Turborepo + Bun setup; apps and the `db` package |
| 13:49 | Schema design |
| 17:45 | Prices move from `Model` to `ModelProviderMapping` |
| 19:42 | Conversations store the mapping ID |
| 1:24:32 | API keys module |
| 2:30:42 | Model/provider endpoints; AI-generated code that needed fixing |
| 3:10:10 | Dashboard frontend |
| 3:40:37 | LLM adapter base class |
| 4:25:37 | End-to-end credit testing |
| 4:26:35 | Integer credits round small costs to zero |
| 4:28:32 | Debit transaction failure: "if it gets missed it gets missed" |
| 4:36:20 | What's missing: metrics, streaming, payments, SDKs, docs, Vercel AI SDK |

## Appendix B. Links

- Video: https://www.youtube.com/watch?v=AuN2KlBqli4
- Video code: https://github.com/code100x/openrouter
- Skills: https://github.com/mattpocock/skills (`/ask-matt` for the flow; `skills/engineering/*/SKILL.md` for each skill)
- OpenRouter docs index: https://openrouter.ai/docs/llms.txt
- Provider routing: https://openrouter.ai/docs/guides/routing/provider-selection.md
- Traffic routing: https://openrouter.ai/docs/guides/providers/traffic-routing.md
- Model fallbacks: https://openrouter.ai/docs/guides/routing/model-fallbacks.md
- Zero completion insurance: https://openrouter.ai/docs/guides/features/zero-completion-insurance.md
