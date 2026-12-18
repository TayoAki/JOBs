import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createApp, createServices, loadConfig } from "../src/app.ts";
import { seedCatalog } from "../src/packages/catalog/index.ts";
import { signStripePayload } from "../src/packages/control/index.ts";
import { createTestDb, type Db } from "../src/packages/db/index.ts";
import { FakeUpstream } from "./helpers/fake-upstream.ts";
import { testSeed } from "./helpers/harness.ts";

const STRIPE = "https://stripe.test";
const WEBHOOK_SECRET = "whsec_test";

type App = ReturnType<typeof createApp>;

let db: Db;
let drop: () => Promise<void>;
let upstream: FakeUpstream;
const stripeCalls: { url: string; form: URLSearchParams }[] = [];

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith(STRIPE)) {
    stripeCalls.push({ url, form: new URLSearchParams(String(init?.body)) });
    return Response.json({ id: `cs_test_${stripeCalls.length}`, url: `https://checkout.stripe.test/pay/${stripeCalls.length}` });
  }
  return fetch(input, init);
}) as typeof fetch;

function makeApp(env: Record<string, string>): App {
  const config = loadConfig({ KEY_CACHE_TTL_MS: "0", CATALOG_TTL_MS: "0", WEB_DIR: "/nonexistent", PUBLIC_URL: "https://relay.test", ...env });
  return createApp(createServices(db, config), config, { env: { ALPHA_KEY: "a", BETA_KEY: "b" }, fetch: fakeFetch });
}

/** A tiny browser: keeps the session cookie and sends the CSRF header. */
function browser(app: App) {
  let cookie = "";
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.fetch(
      new Request(`https://relay.test${path}`, {
        method,
        headers: { cookie, "content-type": "application/json", "x-relay-csrf": "1", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0]!;
    return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
  };
}

beforeAll(async () => {
  ({ db, drop } = await createTestDb());
  upstream = new FakeUpstream();
  await seedCatalog(db, testSeed(upstream.url));
});
afterAll(async () => {
  upstream.stop();
  await drop();
});

describe("accounts", () => {
  test("sign up starts a session; sign out ends it; sign in needs the right password", async () => {
    const app = makeApp({});
    const b = browser(app);
    const signup = await b("POST", "/app/api/auth/signup", { email: "Ada@Example.com", password: "correct horse" });
    expect(signup.status).toBe(201);
    expect(signup.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await b("GET", "/app/api/me")).body).toMatchObject({ email: "ada@example.com", balance_usd: 0 });

    expect((await b("POST", "/app/api/auth/signup", { email: "ada@example.com", password: "another pass" })).status).toBe(409);
    await b("POST", "/app/api/auth/signout");
    expect((await b("GET", "/app/api/me")).status).toBe(401);
    expect((await b("POST", "/app/api/auth/signin", { email: "ada@example.com", password: "wrong password" })).status).toBe(401);
    expect((await b("POST", "/app/api/auth/signin", { email: "ada@example.com", password: "correct horse" })).status).toBe(200);
    expect((await b("GET", "/app/api/me")).status).toBe(200);
  });

  test("mutations without the CSRF header are refused", async () => {
    const res = await makeApp({}).fetch(
      new Request("https://relay.test/app/api/auth/signup", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "x@y.z", password: "12345678" }) }),
    );
    expect(res.status).toBe(403);
  });
});

describe("keys, credits and activity through the dashboard", () => {
  test("a key created in the dashboard works at the gateway until it is disabled", async () => {
    const app = makeApp({ DEV_TOPUPS: "1" });
    const b = browser(app);
    await b("POST", "/app/api/auth/signup", { email: "keys@example.com", password: "password1" });

    expect((await b("POST", "/app/api/credits/checkout", { amount_usd: 10 })).body).toEqual({ credited: true, amount_usd: 10 });
    const created = await b("POST", "/app/api/keys", { name: "prod", limit_usd: 5, limit_reset: "monthly" });
    expect(created.status).toBe(201);
    const secret: string = created.body.key;
    expect(created.body.api_key).toMatchObject({ name: "prod", limit_usd: 5, limit_reset: "monthly", disabled: false });

    const listed = await b("GET", "/app/api/keys");
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    expect(listed.body.keys[0].label).toBe(`${secret.slice(0, 16)}…${secret.slice(-4)}`);

    const call = () =>
      app.fetch(
        new Request("https://relay.test/api/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "x-title": "My App" },
          // Pin the provider: the app routes with real randomness, which could otherwise pick Beta.
          body: JSON.stringify({ model: "test/chat", provider: { order: ["alpha"] }, messages: [{ role: "user", content: "Hi" }] }),
        }),
      );
    expect((await call()).status).toBe(200);

    const activity = await b("GET", "/app/api/activity");
    expect(activity.body.generations[0]).toMatchObject({ model: "test/chat", provider: "Alpha", key_name: "prod", status: "completed", cost_usd: 0.00002, app_title: "My App" });
    const usage = await b("GET", "/app/api/usage");
    expect(usage.body.by_model[0]).toEqual({ model: "test/chat", requests: 1, cost_usd: 0.00002, tokens: 15 });
    const credits = await b("GET", "/app/api/credits");
    expect(credits.body.balance_usd).toBe(9.99998);
    expect(credits.body.entries.map((e: any) => e.kind)).toEqual(["usage", "top_up"]);

    await b("PATCH", `/app/api/keys/${created.body.api_key.id}`, { disabled: true });
    expect((await call()).status).toBe(401);
    await b("PATCH", `/app/api/keys/${created.body.api_key.id}`, { disabled: false });
    expect((await call()).status).toBe(200);
    expect((await b("DELETE", `/app/api/keys/${created.body.api_key.id}`)).status).toBe(200);
    expect((await call()).status).toBe(401);
    expect((await b("GET", "/app/api/keys")).body.keys).toHaveLength(0);
  });

  test("one user can't touch another user's keys", async () => {
    const app = makeApp({});
    const a = browser(app);
    const z = browser(app);
    await a("POST", "/app/api/auth/signup", { email: "owner@example.com", password: "password1" });
    await z("POST", "/app/api/auth/signup", { email: "other@example.com", password: "password1" });
    const { body } = await a("POST", "/app/api/keys", { name: "mine" });
    expect((await z("PATCH", `/app/api/keys/${body.api_key.id}`, { disabled: true })).status).toBe(404);
    expect((await z("DELETE", `/app/api/keys/${body.api_key.id}`)).status).toBe(404);
  });

  test("without Stripe or dev top-ups, checkout is unavailable", async () => {
    const b = browser(makeApp({}));
    await b("POST", "/app/api/auth/signup", { email: "nopay@example.com", password: "password1" });
    expect((await b("GET", "/app/api/config")).body.payments).toBe("none");
    expect((await b("POST", "/app/api/credits/checkout", { amount_usd: 10 })).status).toBe(503);
  });
});

describe("Stripe top-ups", () => {
  const stripeEnv = { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, STRIPE_API_BASE: STRIPE, TOPUP_FEE_BPS: "500" };

  test("checkout charges credit plus fee; a verified webhook credits once", async () => {
    const app = makeApp(stripeEnv);
    const b = browser(app);
    await b("POST", "/app/api/auth/signup", { email: "payer@example.com", password: "password1" });
    const checkout = await b("POST", "/app/api/credits/checkout", { amount_usd: 20 });
    expect(checkout.body).toEqual({ url: expect.stringContaining("checkout.stripe.test"), fee_usd: 1, total_usd: 21 });
    const form = stripeCalls.at(-1)!.form;
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("2000");
    expect(form.get("line_items[1][price_data][unit_amount]")).toBe("100");
    expect(form.get("success_url")).toBe("https://relay.test/#/credits?checkout=success");
    expect((await b("GET", "/app/api/me")).body.balance_usd).toBe(0);

    const sessionId = `cs_test_${stripeCalls.length}`;
    const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { id: sessionId, payment_status: "paid" } } });
    const deliver = (sig: string) =>
      app.fetch(new Request("https://relay.test/app/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": sig }, body: payload }));

    expect((await deliver(signStripePayload(payload, "whsec_wrong", Math.floor(Date.now() / 1000)))).status).toBe(400);
    expect((await deliver(signStripePayload(payload, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600))).status).toBe(400);
    expect((await b("GET", "/app/api/me")).body.balance_usd).toBe(0);

    const good = signStripePayload(payload, WEBHOOK_SECRET, Math.floor(Date.now() / 1000));
    expect((await deliver(good)).status).toBe(200);
    expect((await deliver(good)).status).toBe(200);
    expect((await b("GET", "/app/api/me")).body.balance_usd).toBe(20);
  });

  test("rejects amounts outside the allowed range", async () => {
    const b = browser(makeApp(stripeEnv));
    await b("POST", "/app/api/auth/signup", { email: "range@example.com", password: "password1" });
    expect((await b("POST", "/app/api/credits/checkout", { amount_usd: 1 })).status).toBe(400);
    expect((await b("POST", "/app/api/credits/checkout", { amount_usd: 5000 })).status).toBe(400);
  });
});

test("lists models with per-million prices and availability", async () => {
  const res = await makeApp({}).fetch(new Request("https://relay.test/app/api/models"));
  const { models } = (await res.json()) as any;
  const chat = models.find((m: any) => m.slug === "test/chat");
  expect(chat.available).toBe(true);
  expect(chat.endpoints[0]).toMatchObject({ provider: "Alpha", prompt_per_million_usd: 1, completion_per_million_usd: 2 });
  expect(models.find((m: any) => m.slug === "test/claude").available).toBe(false);
});
