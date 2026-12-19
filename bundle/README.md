# Relay + Vane

A self-hosted AI answer engine on your own LLM gateway. [Vane](https://github.com/ItzCrazyKns/Vane) searches the web and writes answers with citations. Every model call it makes, for both chat and embeddings, goes through [Relay](../relay), which routes the call to your providers and records its cost.

```
browser ──▶ Vane :3000 ──search──▶ SearxNG ──▶ web search engines
                │
                └──chat + embeddings──▶ Relay :8080 ──▶ OpenRouter / OpenAI / Anthropic / Gemini
                                            │
                                            └── Postgres: accounts, keys, credit, usage
```

What you get over running Vane alone:
- One place for provider keys, with fallback between providers.
- A per-call cost log. Every Vane request appears in Relay's Activity page, labelled "Vane".
- Spending limits on Vane's key.
- Relay's catalog appears in Vane automatically. You don't add models by hand.

## Requirements

- Docker with the Compose plugin (`docker compose version`).
- About 4 GB of free RAM and 10 GB of disk for the first build (the finished images are about 3 GB).
- An API key for at least one provider. One OpenRouter key covers every model in Relay's catalog.

## Quick start

```bash
cd bundle
```

```bash
cp .env.example .env
```

Put at least one provider key in `.env`, for example `OPENROUTER_API_KEY=...`.

```bash
./setup.sh you@example.com
```

The first run builds two images (about 5–10 minutes). The script then:
- creates your Relay account and prints its password once
- grants the account `INITIAL_CREDIT_USD` of credit (default $10)
- creates an API key for Vane and saves it to `.env`
- starts everything

Then open:
- **Vane** at http://localhost:3000. The first-run screen already has the "Relay" connection set up. Pick a chat model and an embedding model and search.
- **Relay's dashboard** at http://localhost:8080, to watch activity and spend, manage keys and set limits.

## Choosing models in Vane

- **Chat model:** any of Relay's models works. Fast, cheap models (Claude Haiku, Gemini Flash, GPT-5.4 Nano) are good for speed mode.
- **Embedding model:** Vane uses embeddings to de-duplicate search results and to search uploaded files.
  - **Relay** (e.g. `openai/text-embedding-3-small`) costs a fraction of a cent per search.
  - **Transformers** runs a small model inside Vane for free, but it's slower, and Vane downloads the model from Hugging Face on first use.

## What it costs

Measured on this bundle: one speed-mode search with Claude Haiku 5.5 and `text-embedding-3-small` made 4 chat calls and 82 embedding calls, costing **$0.0031**. Quality mode does more research steps and costs more. Bigger models cost more per token. The Activity page shows exact costs.

Because each search makes dozens of small embedding calls, the bundle raises Relay's per-key rate limit to 6,000 requests a minute (`RATE_LIMIT_PER_MINUTE`).

## Day to day

Add credit to your account. Credit is Relay's own accounting; your providers bill you directly.

```bash
docker compose exec relay bun run bootstrap --email you@example.com --grant-usd 20 --no-key
```

To cap Vane's spending, open the dashboard's **API keys** page and set a daily, weekly or monthly limit on the `vane` key.

View logs:

```bash
docker compose logs -f vane relay
```

Stop. Data is kept in Docker volumes:

```bash
docker compose down
```

Data lives in the `pgdata` volume (Relay's accounts and usage) and in `vane-data` and `vane-uploads` (Vane's chats and files). `docker compose down -v` deletes them.

## Updating

Vane is built from a pinned upstream commit (`VANE_REF` in `vane/Dockerfile`), with the Relay provider added by `vane/apply-relay-provider.mjs`. To move to a newer Vane, change `VANE_REF`, then:

```bash
docker compose build vane && docker compose up -d
```

If upstream reorganizes its provider registry, the apply script stops with a clear error instead of building a broken image.

To pick up Relay changes:

```bash
docker compose build relay && docker compose up -d
```

## Exposing it beyond this machine

Both services listen on 127.0.0.1 only.

- **Vane has no login.** Anyone who can reach it searches on your credit. Before changing `VANE_BIND`, put Vane behind something that authenticates, such as a reverse proxy with sign-in or a private network like Tailscale.
- **Relay's dashboard requires sign-in.** Serve it over HTTPS before exposing it, and set `RELAY_PUBLIC_URL` to its `https://` address, which also turns on secure cookies.
- **SearxNG** is never published. Only Vane reaches it, over the Compose network.

## Building behind a TLS-inspecting proxy

If your network intercepts HTTPS, the image builds need the proxy and its CA certificate. Both Dockerfiles accept an optional `ca_cert` build secret: with it, npm, yarn and apt trust that CA, and apt switches to HTTPS mirrors. Build the images first, then run `./setup.sh`, which reuses them:

```bash
docker build --build-arg HTTPS_PROXY --secret id=ca_cert,src=/path/to/ca-bundle.pem -t relay-search/relay:local ../relay
```

```bash
docker build --build-arg HTTPS_PROXY --secret id=ca_cert,src=/path/to/ca-bundle.pem -t relay-search/vane:local vane
```

## Troubleshooting

| Symptom | Check |
|---|---|
| Vane lists no Relay models | `RELAY_API_KEY` in `.env`, then `docker compose logs vane` for "Could not load models from Relay" |
| Answers have no sources | `docker compose logs searxng`. Some engines rate-limit; SearxNG tries the others |
| Vane errors mid-answer | Relay's Activity page shows the failing call. A 402 means the account is out of credit |
| 429 errors | Raise `RATE_LIMIT_PER_MINUTE` in `.env`, then `docker compose up -d` |

## Licences

- **Relay** is in this repository.
- **Vane** is © ItzCrazyKns, MIT licence. It is built unmodified from upstream except for the added Relay provider, and its LICENSE ships in the image.
- **SearxNG** is AGPL-3.0, used unmodified as its official container image.
