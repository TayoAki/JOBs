import type { Provider } from "../catalog/index.ts";
import { anthropicAdapter } from "./lib/anthropic.ts";
import { googleAdapter } from "./lib/google.ts";
import { openaiAdapter } from "./lib/openai.ts";
import type { ProviderAdapter } from "./lib/types.ts";

export type { ProviderAdapter, UpstreamRequest } from "./lib/types.ts";
export { anthropicBody } from "./lib/anthropic.ts";
export { googleBody } from "./lib/google.ts";
export { openaiBody } from "./lib/openai.ts";

/**
 * Builds the adapter for a provider, or returns null when its API key is not configured
 * (so routing skips it). Keys are read from the environment variable the provider row names.
 */
export function createAdapter(
  provider: Provider,
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch = fetch,
): ProviderAdapter | null {
  const apiKey = env[provider.apiKeyEnv];
  if (!apiKey) return null;
  const cfg = { baseUrl: provider.baseUrl.replace(/\/+$/, ""), apiKey, fetch: fetchImpl };
  switch (provider.adapter) {
    case "openai":
      return openaiAdapter(cfg);
    case "anthropic":
      return anthropicAdapter(cfg);
    case "google":
      return googleAdapter(cfg);
  }
}
