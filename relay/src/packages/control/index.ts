import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { join, normalize } from "node:path";
import { z } from "zod";
import type { Catalog, Endpoint } from "../catalog/index.ts";
import type { Db } from "../db/index.ts";
import { spendInWindow, type ApiKey, type ApiKeys } from "../keys/index.ts";
import type { Ledger } from "../ledger/index.ts";
import { nanoToUsd, perMillionUsd, usdToNano } from "../money/index.ts";
import { RateLimiter } from "../ratelimit/index.ts";
import { createCheckoutSession, verifyStripeSignature } from "./lib/stripe.ts";
import { Sessions } from "./lib/sessions.ts";

export { signStripePayload } from "./lib/stripe.ts";

export type ControlConfig = {
  publicUrl: string;
  secureCookies: boolean;
  topupFeeBps: number;
  minTopupUsd: number;
  maxTopupUsd: number;
  devTopups: boolean;
  stripe: { secretKey: string; webhookSecret: string; apiBase: string } | null;
  /** Directory of the built dashboard, served for every non-API path. */
  webDir?: string;
};

export type ControlDeps = {
  db: Db;
  keys: ApiKeys;
  ledger: Ledger;
  catalog: Catalog;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
  config: ControlConfig;
  log?: (msg: string, err?: unknown) => void;
};

type Env = { Variables: { user: { userId: number; email: string } } };

const COOKIE = "relay_session";
const fail = (c: Context, status: number, message: string) => c.json({ error: { code: status, message } }, status as 400);

const Credentials = z.object({ email: z.email().max(254), password: z.string().min(8).max(200) });
const NewKey = z.object({
  name: z.string().trim().min(1).max(80),
  limit_usd: z.number().positive().max(1_000_000).nullable().optional(),
  limit_reset: z.enum(["daily", "weekly", "monthly"]).nullable().optional(),
});
const KeyPatch = NewKey.partial().extend({ disabled: z.boolean().optional() });
const Checkout = z.object({ amount_usd: z.number().positive() });

function keyJson(k: ApiKey, now: Date) {
  return {
    id: k.id,
    name: k.name,
    label: k.label,
    disabled: k.disabled,
    limit_usd: k.limitNano === null ? null : nanoToUsd(k.limitNano),
    limit_reset: k.limitReset,
    usage_usd: nanoToUsd(k.totalSpendNano),
    usage_in_window_usd: nanoToUsd(spendInWindow(k, now)),
    last_used_at: k.lastUsedAt,
    created_at: k.createdAt,
  };
}

/** The dashboard's API (`/app/api/*`, cookie sessions) plus the built dashboard itself. */
export function createControl(deps: ControlDeps): Hono<Env> {
  const app = new Hono<Env>();
  const sessions = new Sessions(deps.db);
  const signinLimiter = new RateLimiter(10);
  const log = deps.log ?? ((msg, err) => console.error(`[control] ${msg}`, err ?? ""));
  const cfg = deps.config;
  const paymentsMode = cfg.stripe ? "stripe" : cfg.devTopups ? "dev" : "none";

  // Mutating requests must carry a custom header, which browsers only send same-origin (CSRF protection).
  app.use("/app/api/*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.path !== "/app/api/stripe/webhook" && c.req.header("x-relay-csrf") !== "1")
      return fail(c, 403, "Missing x-relay-csrf header");
    await next();
  });

  const signedIn = async (c: Context<Env>, next: () => Promise<void>) => {
    const user = await sessions.resolve(getCookie(c, COOKIE), new Date(deps.now()));
    if (!user) return fail(c, 401, "Sign in required");
    c.set("user", user);
    await next();
  };

  const startSession = async (c: Context, userId: number) => {
    const token = await sessions.create(userId, new Date(deps.now()));
    setCookie(c, COOKIE, token, { httpOnly: true, secure: cfg.secureCookies, sameSite: "Lax", path: "/", maxAge: sessions.maxAgeSeconds });
  };

  // ------------------------------------------------------------------ auth
  app.get("/app/api/config", (c) =>
    c.json({
      payments: paymentsMode,
      topup_fee_bps: cfg.topupFeeBps,
      min_topup_usd: cfg.minTopupUsd,
      max_topup_usd: cfg.maxTopupUsd,
      api_base_url: `${cfg.publicUrl}/api/v1`,
    }),
  );

  app.post("/app/api/auth/signup", async (c) => {
    const parsed = Credentials.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "Enter a valid email and a password of at least 8 characters");
    const email = parsed.data.email.toLowerCase();
    const hash = await Bun.password.hash(parsed.data.password);
    const [user] = await deps.db`insert into users (email, password_hash) values (${email}, ${hash}) on conflict (email) do nothing returning id`;
    if (!user) return fail(c, 409, "An account with this email already exists");
    const userId = Number(user.id);
    await deps.ledger.openAccount(userId);
    await startSession(c, userId);
    return c.json({ id: userId, email }, 201);
  });

  app.post("/app/api/auth/signin", async (c) => {
    const parsed = Credentials.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "Enter your email and password");
    const email = parsed.data.email.toLowerCase();
    const allowed = signinLimiter.take(`signin:${email}`, deps.now());
    if (!allowed.ok) return fail(c, 429, `Too many attempts. Try again in ${allowed.retryAfterSec}s`);
    const [user] = await deps.db`select id, password_hash from users where email = ${email}`;
    if (!user || !(await Bun.password.verify(parsed.data.password, user.password_hash))) return fail(c, 401, "Wrong email or password");
    await startSession(c, Number(user.id));
    return c.json({ id: Number(user.id), email });
  });

  app.post("/app/api/auth/signout", async (c) => {
    await sessions.destroy(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/app/api/me", signedIn, async (c) => {
    const { userId, email } = c.get("user");
    const b = await deps.ledger.balance(userId);
    return c.json({ id: userId, email, balance_usd: nanoToUsd(b.balanceNano), held_usd: nanoToUsd(b.heldNano), available_usd: nanoToUsd(b.availableNano) });
  });

  // ------------------------------------------------------------------ API keys
  app.get("/app/api/keys", signedIn, async (c) => {
    const now = new Date(deps.now());
    return c.json({ keys: (await deps.keys.list(c.get("user").userId)).map((k) => keyJson(k, now)) });
  });

  app.post("/app/api/keys", signedIn, async (c) => {
    const parsed = NewKey.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "Give the key a name (and an optional positive limit)");
    const { name, limit_usd, limit_reset } = parsed.data;
    const { apiKey, secret } = await deps.keys.create(c.get("user").userId, name, {
      limitNano: limit_usd == null ? null : usdToNano(limit_usd),
      limitReset: limit_usd == null ? null : (limit_reset ?? null),
    });
    return c.json({ key: secret, api_key: keyJson(apiKey, new Date(deps.now())) }, 201);
  });

  app.patch("/app/api/keys/:id", signedIn, async (c) => {
    const parsed = KeyPatch.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "Invalid key update");
    const p = parsed.data;
    const updated = await deps.keys.update(c.get("user").userId, Number(c.req.param("id")), {
      name: p.name,
      disabled: p.disabled,
      limitNano: p.limit_usd === undefined ? undefined : p.limit_usd === null ? null : usdToNano(p.limit_usd),
      limitReset: p.limit_reset,
    });
    if (!updated) return fail(c, 404, "Key not found");
    return c.json({ api_key: keyJson(updated, new Date(deps.now())) });
  });

  app.delete("/app/api/keys/:id", signedIn, async (c) => {
    const ok = await deps.keys.delete(c.get("user").userId, Number(c.req.param("id")));
    return ok ? c.json({ ok: true }) : fail(c, 404, "Key not found");
  });

  // ------------------------------------------------------------------ credits and payments
  app.get("/app/api/credits", signedIn, async (c) => {
    const userId = c.get("user").userId;
    const b = await deps.ledger.balance(userId);
    const entries = await deps.ledger.entries(userId, { limit: Number(c.req.query("limit") ?? 50) });
    return c.json({
      balance_usd: nanoToUsd(b.balanceNano),
      held_usd: nanoToUsd(b.heldNano),
      available_usd: nanoToUsd(b.availableNano),
      entries: entries.map((e) => ({ id: e.id, amount_usd: nanoToUsd(e.amountNano), kind: e.kind, generation_id: e.generationId, note: e.note, created_at: e.createdAt })),
    });
  });

  app.post("/app/api/credits/checkout", signedIn, async (c) => {
    const parsed = Checkout.safeParse(await c.req.json().catch(() => null));
    const amount = parsed.success ? parsed.data.amount_usd : NaN;
    if (!(amount >= cfg.minTopupUsd && amount <= cfg.maxTopupUsd))
      return fail(c, 400, `Choose an amount between $${cfg.minTopupUsd} and $${cfg.maxTopupUsd}`);
    const creditCents = Math.round(amount * 100);
    const feeCents = paymentsMode === "stripe" ? Math.ceil((creditCents * cfg.topupFeeBps) / 10_000) : 0;
    const { userId, email } = c.get("user");
    const paymentId = await deps.ledger.createPayment({
      userId,
      provider: paymentsMode === "stripe" ? "stripe" : "dev",
      amountCents: creditCents + feeCents,
      creditNano: BigInt(creditCents) * 10_000_000n,
      feeNano: BigInt(feeCents) * 10_000_000n,
      now: new Date(deps.now()),
    });

    if (paymentsMode === "dev") {
      await deps.ledger.completePayment({ id: paymentId }, new Date(deps.now()));
      return c.json({ credited: true, amount_usd: creditCents / 100 });
    }
    if (paymentsMode === "none") return fail(c, 503, "Payments are not configured on this server");

    try {
      const session = await createCheckoutSession(
        { secretKey: cfg.stripe!.secretKey, apiBase: cfg.stripe!.apiBase, fetch: deps.fetch },
        {
          paymentId,
          userId,
          email,
          creditCents,
          feeCents,
          successUrl: `${cfg.publicUrl}/#/credits?checkout=success`,
          cancelUrl: `${cfg.publicUrl}/#/credits?checkout=cancelled`,
        },
      );
      await deps.ledger.setPaymentExternalId(paymentId, session.id);
      return c.json({ url: session.url, fee_usd: feeCents / 100, total_usd: (creditCents + feeCents) / 100 });
    } catch (err) {
      log("stripe checkout failed", err);
      return fail(c, 502, "Could not start checkout. Try again shortly.");
    }
  });

  app.post("/app/api/stripe/webhook", async (c) => {
    if (!cfg.stripe) return fail(c, 404, "Not found");
    const payload = await c.req.text();
    if (!verifyStripeSignature(payload, c.req.header("stripe-signature"), cfg.stripe.webhookSecret, Math.floor(deps.now() / 1000)))
      return fail(c, 400, "Invalid signature");
    const event = JSON.parse(payload) as { id: string; type: string; data: { object: { id: string; payment_status?: string } } };
    const session = event.data.object;
    if ((event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") && session.payment_status === "paid")
      await deps.ledger.completePayment({ externalId: session.id }, new Date(deps.now()));
    else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") await deps.ledger.failPayment(session.id);
    await deps.db`insert into processed_webhook_events (event_id) values (${event.id}) on conflict do nothing`;
    return c.json({ received: true });
  });

  // ------------------------------------------------------------------ activity and usage
  app.get("/app/api/activity", signedIn, async (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 50), 200);
    const before = c.req.query("before");
    const rows = await deps.db`
      select g.id, g.created_at, g.status, g.streamed, g.requested_model, m.slug as model, p.name as provider, k.name as key_name,
             g.prompt_tokens, g.completion_tokens, g.reasoning_tokens, g.cached_tokens, g.cost_nano, g.usage_estimated,
             g.finish_reason, g.ttft_ms, g.latency_ms, g.error_message, g.app_title
      from generations g
      left join models m on m.id = g.model_id
      left join endpoints e on e.id = g.endpoint_id left join providers p on p.id = e.provider_id
      left join api_keys k on k.id = g.api_key_id
      where g.user_id = ${c.get("user").userId} and (${before ?? null}::timestamptz is null or g.created_at < ${before ?? null}::timestamptz)
      order by g.created_at desc limit ${limit}`;
    return c.json({
      generations: rows.map((r: Record<string, any>) => ({ ...r, cost_usd: nanoToUsd(r.cost_nano), cost_nano: undefined })),
    });
  });

  app.get("/app/api/usage", signedIn, async (c) => {
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 30), 1), 365);
    const since = new Date(deps.now() - days * 86_400_000);
    const userId = c.get("user").userId;
    const daily = await deps.db`
      select to_char(date_trunc('day', created_at at time zone 'UTC'), 'YYYY-MM-DD') as day,
             count(*)::int as requests, coalesce(sum(cost_nano), 0)::bigint as cost_nano,
             coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as tokens
      from generations where user_id = ${userId} and created_at >= ${since}
      group by 1 order by 1`;
    const byModel = await deps.db`
      select coalesce(m.slug, g.requested_model) as model, count(*)::int as requests,
             coalesce(sum(g.cost_nano), 0)::bigint as cost_nano, coalesce(sum(g.prompt_tokens + g.completion_tokens), 0)::bigint as tokens
      from generations g left join models m on m.id = g.model_id
      where g.user_id = ${userId} and g.created_at >= ${since}
      group by 1 order by cost_nano desc, requests desc limit 20`;
    const shape = (r: { requests: number; cost_nano: bigint; tokens: bigint }) => ({ requests: r.requests, cost_usd: nanoToUsd(r.cost_nano), tokens: Number(r.tokens) });
    return c.json({
      days,
      daily: daily.map((r: any) => ({ day: r.day, ...shape(r) })),
      by_model: byModel.map((r: any) => ({ model: r.model, ...shape(r) })),
    });
  });

  // ------------------------------------------------------------------ models (public)
  app.get("/app/api/models", async (c) => {
    const available = (e: Endpoint) => Boolean(deps.env[e.provider.apiKeyEnv]) && e.enabled && e.provider.enabled;
    const models = await deps.catalog.list();
    return c.json({
      models: models.map((m) => ({
        slug: m.slug,
        name: m.name,
        author: m.author.name,
        description: m.description,
        context_length: m.contextLength,
        input_modalities: m.inputModalities,
        output_modalities: m.outputModalities,
        available: m.endpoints.some(available),
        endpoints: m.endpoints
          .filter((e) => e.enabled && e.provider.enabled)
          .map((e) => ({
            provider: e.provider.name,
            provider_slug: e.provider.slug,
            available: available(e),
            context_length: e.contextLength,
            max_completion_tokens: e.maxCompletionTokens,
            prompt_per_million_usd: perMillionUsd(e.prices.prompt),
            completion_per_million_usd: perMillionUsd(e.prices.completion),
            cache_read_per_million_usd: perMillionUsd(e.prices.cacheRead),
          })),
      })),
    });
  });

  app.all("/app/api/*", (c) => fail(c, 404, "Not found"));

  // ------------------------------------------------------------------ dashboard (static, SPA fallback)
  if (cfg.webDir) {
    const root = normalize(cfg.webDir);
    app.get("*", async (c) => {
      const path = normalize(join(root, decodeURIComponent(new URL(c.req.url).pathname)));
      if (path.startsWith(root)) {
        const file = Bun.file(path);
        if ((await file.exists()) && !path.endsWith("/")) return new Response(file);
      }
      const index = Bun.file(join(root, "index.html"));
      return (await index.exists()) ? new Response(index, { headers: { "content-type": "text/html; charset=utf-8" } }) : c.text("Dashboard not built. Run: bun run build:web", 404);
    });
  }

  app.onError((err, c) => {
    log("unhandled error", err);
    return fail(c, 500, "Internal error");
  });
  return app;
}
