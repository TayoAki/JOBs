import { join } from "node:path";
import { Catalog, seedCatalog, type CatalogSeed } from "./packages/catalog/index.ts";
import { createControl, type ControlConfig } from "./packages/control/index.ts";
import { connect, migrate, type Db } from "./packages/db/index.ts";
import { createGateway, type GatewayConfig } from "./packages/gateway/index.ts";
import { ApiKeys } from "./packages/keys/index.ts";
import { Ledger } from "./packages/ledger/index.ts";
import { RateLimiter } from "./packages/ratelimit/index.ts";
import { Health } from "./packages/routing/index.ts";

export const ROOT = join(import.meta.dir, "..");

export type AppConfig = {
  databaseUrl: string;
  port: number;
  autoMigrate: boolean;
  seedFile: string;
  rateLimitPerMinute: number;
  keyCacheTtlMs: number;
  catalogTtlMs: number;
  staleHoldMs: number;
  gateway: GatewayConfig;
  control: ControlConfig;
};

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === "" ? d : ["1", "true", "yes"].includes(v.toLowerCase()));

/** Reads configuration from environment variables. See .env.example for every option. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const port = num(env.PORT, 8080);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const stripe =
    env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET
      ? { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET, apiBase: env.STRIPE_API_BASE ?? "https://api.stripe.com" }
      : null;
  return {
    databaseUrl: env.DATABASE_URL ?? "postgres://relay:relay@localhost:5432/relay_dev",
    port,
    autoMigrate: bool(env.AUTO_MIGRATE, true),
    seedFile: env.SEED_FILE ?? join(ROOT, "seed/catalog.json"),
    rateLimitPerMinute: num(env.RATE_LIMIT_PER_MINUTE, 600),
    keyCacheTtlMs: num(env.KEY_CACHE_TTL_MS, 10_000),
    catalogTtlMs: num(env.CATALOG_TTL_MS, 30_000),
    staleHoldMs: num(env.STALE_HOLD_MS, 15 * 60_000),
    gateway: {
      firstTokenTimeoutMs: num(env.FIRST_TOKEN_TIMEOUT_MS, 60_000),
      idleTimeoutMs: num(env.IDLE_TIMEOUT_MS, 120_000),
      defaultMaxTokens: num(env.DEFAULT_MAX_TOKENS, 4096),
    },
    control: {
      publicUrl,
      secureCookies: bool(env.SECURE_COOKIES, publicUrl.startsWith("https://")),
      topupFeeBps: num(env.TOPUP_FEE_BPS, 500),
      minTopupUsd: num(env.TOPUP_MIN_USD, 5),
      maxTopupUsd: num(env.TOPUP_MAX_USD, 1000),
      devTopups: bool(env.DEV_TOPUPS, false),
      stripe,
      webDir: env.WEB_DIR ?? join(ROOT, "dist/web"),
    },
  };
}

export type Services = {
  db: Db;
  ledger: Ledger;
  keys: ApiKeys;
  catalog: Catalog;
  health: Health;
  limiter: RateLimiter;
};

export function createServices(db: Db, config: AppConfig): Services {
  return {
    db,
    ledger: new Ledger(db),
    keys: new ApiKeys(db, { cacheTtlMs: config.keyCacheTtlMs }),
    catalog: new Catalog(db, { ttlMs: config.catalogTtlMs }),
    health: new Health(),
    limiter: new RateLimiter(config.rateLimitPerMinute),
  };
}

/** Both HTTP surfaces behind one fetch handler: /api/v1/* is the gateway, everything else the dashboard. */
export function createApp(
  services: Services,
  config: AppConfig,
  opts: { env?: Record<string, string | undefined>; fetch?: typeof fetch; now?: () => number } = {},
) {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const gateway = createGateway({ ...services, env, fetch: fetchImpl, now, random: Math.random, config: config.gateway });
  const control = createControl({ ...services, env, fetch: fetchImpl, now, config: config.control });
  return {
    gateway,
    control,
    fetch(req: Request): Response | Promise<Response> {
      const path = new URL(req.url).pathname;
      return path.startsWith("/api/v1/") || path === "/api/v1" ? gateway.fetch(req) : control.fetch(req);
    },
  };
}

/** Connects, migrates and (if the catalog is empty) seeds it. */
export async function prepareDatabase(config: AppConfig): Promise<Db> {
  const db = connect(config.databaseUrl);
  if (config.autoMigrate) {
    const applied = await migrate(db);
    if (applied.length) console.log(`[relay] applied migrations: ${applied.join(", ")}`);
    const [{ count }] = await db`select count(*)::int as count from models`;
    if (count === 0 && (await Bun.file(config.seedFile).exists())) {
      const seed = (await Bun.file(config.seedFile).json()) as CatalogSeed;
      const r = await seedCatalog(db, seed);
      console.log(`[relay] seeded catalog: ${r.models} models, ${r.endpoints} endpoints`);
    }
  }
  return db;
}

/** Releases holds left by generations that never finished (e.g. after a crash). */
export function startMaintenance(services: Services, config: AppConfig): () => void {
  const timer = setInterval(() => {
    services.ledger
      .releaseStaleHolds(new Date(), config.staleHoldMs)
      .then((n) => n && console.log(`[relay] released ${n} stale hold(s)`))
      .catch((e) => console.error("[relay] stale hold release failed", e));
  }, 60_000);
  return () => clearInterval(timer);
}
