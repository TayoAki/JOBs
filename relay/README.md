# Relay

An OpenAI-compatible LLM gateway: one API key and one prepaid balance for models from several providers. Each request is routed to one of the providers that serve the requested model, falls back to another if that one fails, and is billed per token from the usage the provider reports. A dashboard covers sign-up, API keys, credit, activity and the model catalog.

It's the MVP described in [`../openrouter-clone-plan.md`](../openrouter-clone-plan.md): a working clone of the core of OpenRouter, built from the architecture in Harkirat Singh's "I Built OpenRouter From Scratch" video but not its code.

## What works

| Area | Status |
|---|---|
| `POST /api/v1/chat/completions` | OpenAI request/response format, JSON or streaming (SSE), tool calls, images, reasoning, `response_format` (on Anthropic too: see ADR 0007) |
| `POST /api/v1/embeddings` | OpenAI format, float or base64 vectors, same routing, fallback and billing as chat |
| Providers | OpenAI-compatible hosts (OpenAI, OpenRouter, DeepSeek, Groq…), Anthropic Messages API, Google Gemini |
| Routing | Weighted by price (1/price²), `provider.order / only / ignore / sort / allow_fallbacks / require_parameters / data_collection / max_price`, `models: [...]` fallbacks, `:floor` and `:nitro` variants |
| Reliability | Retry on the next provider for 429s, 5xx errors, timeouts and auth failures; first-token and idle timeouts; a per-endpoint breaker; client disconnects abort the upstream call |
| Billing | Prepaid credit; exact cost per request (cached, cache-write and reasoning tokens priced separately); reserved credit so parallel requests can't overspend; nothing charged for empty failed responses |
| Keys | Shown once, stored hashed; disable, delete, credit limits with daily, weekly or monthly reset; per-key rate limit |
| Payments | Stripe Checkout plus a signature-verified webhook, with a top-up fee; a dev mode that adds test credit instantly |
| Dashboard | Overview with spend chart, API keys, credits and history, activity log, model catalog with per-provider prices |
| Lookups | `GET /api/v1/models` (text models), `/embeddings/models`, `/models/{author}/{slug}/endpoints` (uptime and latency), `/generation?id=`, `/key`, `/credits` |
| Apps on top | [`../bundle`](../bundle): a Docker Compose bundle running the Vane answer engine on Relay |

Not built yet (see the plan's v2 list): public rankings and time-series metrics, BYOK, Anthropic `/messages` and OpenAI `/responses` compatibility, embeddings through Gemini's native API (OpenAI-compatible providers only for now), a generated SDK and docs site, organizations, and shared state (Redis) for running several gateway instances.

## Quick start

Needs [Bun](https://bun.sh) 1.4+ and PostgreSQL 14+.

```bash
createdb relay_dev
```

```bash
bun install
```

```bash
cp .env.example .env
```

Edit `.env`: set `DATABASE_URL`, at least one provider key (e.g. `OPENROUTER_API_KEY`), and `DEV_TOPUPS=1` to add test credit without Stripe.

```bash
bun run build:web && bun start
```

Open http://localhost:8080, create an account, add test credit, and create an API key. The server applies migrations and seeds the catalog from `seed/catalog.json` on first start.

```bash
curl http://localhost:8080/api/v1/chat/completions \
  -H "Authorization: Bearer $RELAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "anthropic/claude-haiku-5.5", "messages": [{"role": "user", "content": "Hello!"}]}'
```

Any OpenAI SDK works by pointing `baseURL` at `http://localhost:8080/api/v1`.

## Configuration

All settings are environment variables. See [`.env.example`](.env.example) for every option with its default.

- **Providers** are enabled by setting the API key variable their catalog row names (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`). Endpoints of providers without a key are skipped by routing and hidden from `/api/v1/models`.
- **Models and prices** live in the database. Edit `seed/catalog.json` and run `bun run seed` (safe to re-run). Prices are USD per token, as provider price sheets give them. The seeded prices come from public price lists on 18 Dec 2026, and the native model IDs for OpenAI and Google follow their usual naming. **Check both against each provider before charging real users.**
- **Stripe**: set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, and point a webhook at `https://<your-domain>/app/api/stripe/webhook` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired` and `checkout.session.async_payment_failed`. The fee (`TOPUP_FEE_BPS`, default 5%) is charged on top of the credit bought.

## How a request flows

1. **Authenticate** the key (hash lookup, cached briefly) and apply the per-key rate limit.
2. **Validate** the body and resolve `model`/`models` (with variants) against the catalog.
3. **Plan**: filter each model's endpoints by availability, preferences, parameters, context and price, then order them.
4. **Hold**: reserve the worst-case cost of the priciest planned endpoint in one atomic SQL statement. If there isn't enough credit, return 402.
5. **Attempt** endpoints in order until one produces output. Retryable failures move to the next endpoint; a rejected request moves to the next model.
6. **Stream** OpenAI-format chunks to the client (or collect them for a JSON response).
7. **Settle** once: charge the provider-reported usage at the endpoint's prices, release the hold, and record the generation and the key's spend.

The code is organized as packages under `src/packages/`, each with a small entry point (`index.ts`) and its details in `lib/`:

| Package | Role |
|---|---|
| `gateway` | `/api/v1/*`: the request pipeline above |
| `control` | `/app/api/*` for the dashboard: auth, keys, credits, Stripe, activity |
| `ledger` | Balances, holds, settlement, payments. All money movement |
| `providers` | One streaming adapter per API style |
| `routing` | Endpoint planning, health and breaker |
| `catalog`, `keys`, `money`, `llm`, `ratelimit`, `db` | Supporting modules |

`web/` is the React dashboard, bundled by Bun into `dist/web`. Decisions worth knowing are recorded in [`docs/adr/`](docs/adr), and the project's vocabulary is in [`GLOSSARY.md`](GLOSSARY.md).

## Development

```bash
bun test
```

Tests create a throwaway database per file, so they need a local Postgres role that can create databases. Point `TEST_DATABASE_ADMIN_URL` at it (default `postgres://relay:relay@localhost:5432/postgres`). Gateway tests run against a fake upstream server that speaks the OpenAI, Anthropic and Gemini streaming formats.

```bash
bun run check
```

That runs the typecheck and the tests. `bun run dev` rebuilds the dashboard and restarts the server on changes.

To create an account and API key without the dashboard (for scripts and self-hosted installs):

```bash
bun run bootstrap --email you@example.com --key-name my-app --grant-usd 10
```

It prints a generated password for new accounts. `--key-only` prints just the key, and `--no-key` only grants credit.

## Deploying

The `Dockerfile` builds an image that serves everything on port 8080 and runs migrations on start. [`../bundle/docker-compose.yml`](../bundle/docker-compose.yml) shows it with Postgres.



`src/servers/all.ts` runs everything in one process. To scale the API separately, run `src/servers/gateway.ts` and `src/servers/control.ts` as two services sharing one Postgres. Health, breakers and rate limits are kept in memory per gateway instance (ADR 0005), so with several instances each one learns provider health on its own and rate limits apply per instance.
