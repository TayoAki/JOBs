import { useCallback, useEffect, useState } from "react";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls the dashboard API. Mutations carry the CSRF header the server requires. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/app/api${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-relay-csrf": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) throw new ApiError(res.status, data?.error?.message ?? `Request failed (${res.status})`);
  return data as T;
}

export function useLoad<T>(path: string | null): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    setLoading(true);
    api<T>("GET", path)
      .then((d) => live && (setData(d), setError(null)))
      .catch((e: Error) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [path, tick]);
  return { data, error, loading, reload: useCallback(() => setTick((t) => t + 1), []) };
}

// ---------------------------------------------------------------- types returned by /app/api

export type Me = { id: number; email: string; balance_usd: number; held_usd: number; available_usd: number };
export type Config = { payments: "stripe" | "dev" | "none"; topup_fee_bps: number; min_topup_usd: number; max_topup_usd: number; api_base_url: string };
export type Key = {
  id: number;
  name: string;
  label: string;
  disabled: boolean;
  limit_usd: number | null;
  limit_reset: "daily" | "weekly" | "monthly" | null;
  usage_usd: number;
  usage_in_window_usd: number;
  last_used_at: string | null;
  created_at: string;
};
export type Usage = {
  days: number;
  daily: { day: string; requests: number; cost_usd: number; tokens: number }[];
  by_model: { model: string; requests: number; cost_usd: number; tokens: number }[];
};
export type Generation = {
  id: string;
  created_at: string;
  status: "in_progress" | "completed" | "failed" | "cancelled";
  streamed: boolean;
  requested_model: string;
  model: string | null;
  provider: string | null;
  key_name: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  cost_usd: number;
  usage_estimated: boolean;
  finish_reason: string | null;
  ttft_ms: number | null;
  latency_ms: number | null;
  error_message: string | null;
  app_title: string | null;
};
export type Credits = {
  balance_usd: number;
  held_usd: number;
  available_usd: number;
  entries: { id: number; amount_usd: number; kind: string; generation_id: string | null; note: string | null; created_at: string }[];
};
export type CatalogModel = {
  slug: string;
  name: string;
  author: string;
  description: string;
  context_length: number;
  input_modalities: string[];
  output_modalities: string[];
  available: boolean;
  endpoints: {
    provider: string;
    provider_slug: string;
    available: boolean;
    context_length: number;
    max_completion_tokens: number | null;
    prompt_per_million_usd: number;
    completion_per_million_usd: number;
    cache_read_per_million_usd: number | null;
  }[];
};

// ---------------------------------------------------------------- formatting

/** Money with enough precision for per-request amounts: $12.40, $0.0021, $0.000015. */
export function usd(n: number): string {
  if (n === 0) return "$0.00";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 0.01) return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${sign}$${abs.toFixed(7).replace(/0+$/, "")}`;
}

/** A balance: cents, plus up to two more decimals when small spend would otherwise be hidden ($4.9998). */
export function balance(n: number): string {
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

export function compact(n: number): string {
  if (Math.abs(n) < 10_000) return n.toLocaleString("en-US");
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function when(iso: string | null): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "Just now";
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)} h ago`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: diff > 300 * 86_400 ? "numeric" : undefined });
}

export function dateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
