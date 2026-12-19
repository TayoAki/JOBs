import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  api,
  balance,
  compact,
  dateTime,
  usd,
  useLoad,
  when,
  type CatalogModel,
  type Config,
  type Credits,
  type Generation,
  type Key,
  type Me,
  type Usage,
} from "./api.ts";
import { CopyButton, Empty, Notice, SpendChart, StatTile, Status } from "./components.tsx";

// ------------------------------------------------------------------ sign in / sign up

export function AuthPage({ onAuthed }: { onAuthed: () => void }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("POST", mode === "signin" ? "/auth/signin" : "/auth/signup", { email, password });
      onAuthed();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <div className="auth-card">
        <div className="brand brand-large">
          <span className="brand-mark" aria-hidden>
            ⇄
          </span>
          Relay
        </div>
        <p className="muted">One API key for many LLM providers. Pay as you go.</p>
        <div className="tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "tab active" : "tab"} onClick={() => setMode("signin")}>
            Sign in
          </button>
          <button type="button" role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "tab active" : "tab"} onClick={() => setMode("signup")}>
            Create account
          </button>
        </div>
        <form onSubmit={submit} className="stack">
          <label>
            Email
            <input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            Password
            <input
              type="password"
              autoComplete={mode === "signin" ? "current-password" : "new-password"}
              minLength={8}
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            {mode === "signup" && <span className="hint">At least 8 characters</span>}
          </label>
          {error && <Notice kind="error">{error}</Notice>}
          <button className="btn btn-primary" disabled={busy}>
            {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
          </button>
        </form>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ overview

export function OverviewPage({ me, config }: { me: Me; config: Config | null }) {
  const usage = useLoad<Usage>("/usage?days=30");
  const totals = useMemo(() => {
    const d = usage.data?.daily ?? [];
    return { cost: d.reduce((s, r) => s + r.cost_usd, 0), requests: d.reduce((s, r) => s + r.requests, 0), tokens: d.reduce((s, r) => s + r.tokens, 0) };
  }, [usage.data]);
  const base = config?.api_base_url ?? `${location.origin}/api/v1`;

  return (
    <div className="page">
      <section className="hero">
        <div>
          <div className="tile-label">Available credit</div>
          <div className="hero-value">{balance(me.available_usd)}</div>
          {me.held_usd > 0 && <div className="tile-note">{usd(me.held_usd)} reserved for requests in progress</div>}
        </div>
        <a className="btn btn-primary" href="#/credits">
          Add credits
        </a>
      </section>

      <section className="tiles">
        <StatTile label="Spend, last 30 days" value={usd(totals.cost)} />
        <StatTile label="Requests, last 30 days" value={compact(totals.requests)} />
        <StatTile label="Tokens, last 30 days" value={compact(totals.tokens)} />
      </section>

      <section className="card">
        {usage.error ? <Notice kind="error">{usage.error}</Notice> : usage.data ? <SpendChart usage={usage.data} /> : <div className="loading">Loading…</div>}
      </section>

      <div className="grid-2">
        <section className="card">
          <h3>Top models, last 30 days</h3>
          {usage.data && usage.data.by_model.length > 0 ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="num">Requests</th>
                  <th className="num">Tokens</th>
                  <th className="num">Spend</th>
                </tr>
              </thead>
              <tbody>
                {usage.data.by_model.map((m) => (
                  <tr key={m.model}>
                    <td className="mono">{m.model}</td>
                    <td className="num">{m.requests.toLocaleString("en-US")}</td>
                    <td className="num">{compact(m.tokens)}</td>
                    <td className="num">{usd(m.cost_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty>No requests yet. Create a key and send your first request.</Empty>
          )}
        </section>

        <section className="card">
          <h3>Quickstart</h3>
          <p className="muted">
            Relay speaks the OpenAI Chat Completions API. Point any OpenAI SDK at <code>{base}</code> and use a Relay key. <a href="#/keys">Create a key</a>.
          </p>
          <CodeSample base={base} />
        </section>
      </div>
    </div>
  );
}

function CodeSample({ base }: { base: string }) {
  const [lang, setLang] = useState<"curl" | "ts" | "py">("curl");
  const samples = {
    curl: `curl ${base}/chat/completions \\
  -H "Authorization: Bearer $RELAY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "openai/gpt-5.4-nano",
    "messages": [{"role": "user", "content": "Hello!"}]
  }'`,
    ts: `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${base}", apiKey: process.env.RELAY_API_KEY });
const res = await client.chat.completions.create({
  model: "anthropic/claude-haiku-5.5",
  messages: [{ role: "user", content: "Hello!" }],
});
console.log(res.choices[0].message.content);`,
    py: `from openai import OpenAI
import os

client = OpenAI(base_url="${base}", api_key=os.environ["RELAY_API_KEY"])
res = client.chat.completions.create(
    model="google/gemini-3.5-flash",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(res.choices[0].message.content)`,
  };
  return (
    <div className="code">
      <div className="code-head">
        <div className="tabs tabs-small">
          {(["curl", "ts", "py"] as const).map((l) => (
            <button key={l} type="button" className={lang === l ? "tab active" : "tab"} onClick={() => setLang(l)}>
              {l === "curl" ? "curl" : l === "ts" ? "TypeScript" : "Python"}
            </button>
          ))}
        </div>
        <CopyButton text={samples[lang]} />
      </div>
      <pre>{samples[lang]}</pre>
    </div>
  );
}

// ------------------------------------------------------------------ API keys

export function KeysPage() {
  const keys = useLoad<{ keys: Key[] }>("/keys");
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("");
  const [reset, setReset] = useState<"" | "daily" | "weekly" | "monthly">("");
  const [created, setCreated] = useState<{ key: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const limitUsd = limit.trim() === "" ? null : Number(limit);
      const res = await api<{ key: string; api_key: Key }>("POST", "/keys", { name, limit_usd: limitUsd, limit_reset: limitUsd === null || reset === "" ? null : reset });
      setCreated({ key: res.key, name: res.api_key.name });
      setName("");
      setLimit("");
      setReset("");
      keys.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function act(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      keys.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="page">
      <h1>API keys</h1>
      <section className="card">
        <h3>Create a key</h3>
        <form className="row" onSubmit={create}>
          <label className="grow">
            Name
            <input required maxLength={80} placeholder="e.g. production" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Credit limit (USD, optional)
            <input type="number" min="0.01" step="0.01" placeholder="No limit" value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <label>
            Limit resets
            <select value={reset} onChange={(e) => setReset(e.target.value as typeof reset)} disabled={limit.trim() === ""}>
              <option value="">Never</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
            </select>
          </label>
          <button className="btn btn-primary">Create key</button>
        </form>
        {created && (
          <Notice kind="success">
            <div>
              <strong>Copy your new key "{created.name}" now.</strong> You won't be able to see it again.
            </div>
            <div className="secret">
              <code>{created.key}</code>
              <CopyButton text={created.key} />
            </div>
          </Notice>
        )}
        {error && <Notice kind="error">{error}</Notice>}
      </section>

      <section className="card">
        {keys.data && keys.data.keys.length === 0 ? (
          <Empty>No keys yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th className="num">Usage</th>
                <th className="num">Limit</th>
                <th>Last used</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys.data?.keys.map((k) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  <td className="mono">{k.label}</td>
                  <td className="num">{usd(k.usage_usd)}</td>
                  <td className="num">
                    {k.limit_usd === null ? (
                      <span className="muted">None</span>
                    ) : (
                      <>
                        {usd(k.usage_in_window_usd)} of {usd(k.limit_usd)}
                        {k.limit_reset && <span className="muted"> / {k.limit_reset.replace("ly", "").replace("dai", "day")}</span>}
                      </>
                    )}
                  </td>
                  <td>{when(k.last_used_at)}</td>
                  <td>{k.disabled ? <Status kind="neutral">Disabled</Status> : <Status kind="good">Active</Status>}</td>
                  <td className="actions">
                    <button type="button" className="btn btn-small" onClick={() => act(() => api("PATCH", `/keys/${k.id}`, { disabled: !k.disabled }))}>
                      {k.disabled ? "Enable" : "Disable"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small btn-danger"
                      onClick={() => confirm(`Delete the key "${k.name}"? Apps using it will stop working.`) && act(() => api("DELETE", `/keys/${k.id}`))}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ credits

export function CreditsPage({ config, onChange }: { config: Config | null; onChange: () => void }) {
  const credits = useLoad<Credits>("/credits");
  const [amount, setAmount] = useState("25");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "success" | "error" | "info"; text: string } | null>(null);
  const status = new URLSearchParams(location.hash.split("?")[1] ?? "").get("checkout");

  useEffect(() => {
    if (status === "success") setMessage({ kind: "success", text: "Payment received. Your credit appears as soon as the payment is confirmed (usually seconds)." });
    if (status === "cancelled") setMessage({ kind: "info", text: "Checkout cancelled. You weren't charged." });
  }, [status]);

  const value = Number(amount);
  const fee = config?.payments === "stripe" ? Math.ceil(value * 100 * (config.topup_fee_bps / 10_000)) / 100 : 0;

  async function buy(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const res = await api<{ url?: string; credited?: boolean; amount_usd?: number }>("POST", "/credits/checkout", { amount_usd: value });
      if (res.url) location.href = res.url;
      else {
        setMessage({ kind: "success", text: `Added ${usd(res.amount_usd ?? value)} of test credit.` });
        credits.reload();
        onChange();
      }
    } catch (err) {
      setMessage({ kind: "error", text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <h1>Credits</h1>
      <div className="grid-2">
        <section className="card">
          <div className="tile-label">Available credit</div>
          <div className="hero-value">{credits.data ? balance(credits.data.available_usd) : "…"}</div>
          {credits.data && credits.data.held_usd > 0 && <div className="tile-note">{usd(credits.data.held_usd)} reserved for requests in progress</div>}
          {credits.data && credits.data.balance_usd < 0 && <Notice kind="error">Your balance is negative. Requests are paused until you add credit.</Notice>}
        </section>
        <section className="card">
          <h3>Add credits</h3>
          {config?.payments === "none" ? (
            <Notice>Payments aren't configured on this server. Ask the operator to set up Stripe.</Notice>
          ) : (
            <form className="stack" onSubmit={buy}>
              <div className="presets">
                {[10, 25, 100].map((p) => (
                  <button key={p} type="button" className={Number(amount) === p ? "btn btn-small active" : "btn btn-small"} onClick={() => setAmount(String(p))}>
                    ${p}
                  </button>
                ))}
              </div>
              <label>
                Amount (USD)
                <input type="number" min={config?.min_topup_usd ?? 5} max={config?.max_topup_usd ?? 1000} step="1" required value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              {config?.payments === "stripe" && value > 0 && (
                <div className="muted">
                  {usd(value)} credit + {usd(fee)} fee = <strong>{usd(value + fee)}</strong> charged to your card
                </div>
              )}
              {config?.payments === "dev" && <div className="hint">Test mode: credit is added instantly and no card is charged.</div>}
              <button className="btn btn-primary" disabled={busy}>
                {busy ? "Please wait…" : config?.payments === "dev" ? "Add test credit" : "Continue to payment"}
              </button>
            </form>
          )}
          {message && <Notice kind={message.kind}>{message.text}</Notice>}
        </section>
      </div>

      <section className="card">
        <h3>History</h3>
        {credits.data && credits.data.entries.length === 0 ? (
          <Empty>No credit activity yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Type</th>
                <th>Details</th>
                <th className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {credits.data?.entries.map((e) => (
                <tr key={e.id}>
                  <td>{dateTime(e.created_at)}</td>
                  <td>{e.kind === "top_up" ? "Top-up" : e.kind === "usage" ? "Usage" : e.kind === "refund" ? "Refund" : "Adjustment"}</td>
                  <td className="mono muted">{e.generation_id ?? e.note ?? ""}</td>
                  <td className="num">{e.amount_usd > 0 ? `+${usd(e.amount_usd)}` : usd(e.amount_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ activity

export function ActivityPage() {
  const [rows, setRows] = useState<Generation[]>([]);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(before?: string) {
    try {
      const res = await api<{ generations: Generation[] }>("GET", `/activity?limit=50${before ? `&before=${encodeURIComponent(before)}` : ""}`);
      setRows((r) => (before ? [...r, ...res.generations] : res.generations));
      setDone(res.generations.length < 50);
    } catch (err) {
      setError((err as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  const statusOf = (g: Generation) =>
    g.status === "completed" ? (
      <Status kind="good">Done</Status>
    ) : g.status === "failed" ? (
      <Status kind="critical">Failed</Status>
    ) : g.status === "cancelled" ? (
      <Status kind="neutral">Cancelled</Status>
    ) : (
      <Status kind="pending">Running</Status>
    );

  return (
    <div className="page">
      <h1>Activity</h1>
      {error && <Notice kind="error">{error}</Notice>}
      <section className="card">
        {rows.length === 0 ? (
          <Empty>No requests yet.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Model</th>
                <th>Provider</th>
                <th className="num">Tokens in → out</th>
                <th className="num">Cost</th>
                <th className="num">First token / total</th>
                <th>Status</th>
                <th>App / key</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((g) => (
                <tr key={g.id} title={g.error_message ?? g.id}>
                  <td>{dateTime(g.created_at)}</td>
                  <td className="mono">{g.model ?? g.requested_model}</td>
                  <td>{g.provider ?? "–"}</td>
                  <td className="num">
                    {compact(g.prompt_tokens)} → {compact(g.completion_tokens)}
                    {g.usage_estimated && <span className="muted"> (est.)</span>}
                  </td>
                  <td className="num">{usd(g.cost_usd)}</td>
                  <td className="num">
                    {g.ttft_ms === null ? "–" : `${(g.ttft_ms / 1000).toFixed(2)}s`} / {g.latency_ms === null ? "–" : `${(g.latency_ms / 1000).toFixed(2)}s`}
                  </td>
                  <td>{statusOf(g)}</td>
                  <td className="muted">{g.app_title ?? g.key_name ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!done && rows.length > 0 && (
          <button type="button" className="btn" onClick={() => load(rows.at(-1)!.created_at)}>
            Load more
          </button>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ models

export function ModelsPage() {
  const models = useLoad<{ models: CatalogModel[] }>("/models");
  const [q, setQ] = useState("");
  const list = (models.data?.models ?? []).filter((m) => `${m.slug} ${m.name} ${m.author}`.toLowerCase().includes(q.toLowerCase()));
  const price = (n: number | null) => (n === null ? "–" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`);
  return (
    <div className="page">
      <div className="page-head">
        <h1>Models</h1>
        <input className="search" placeholder="Search models" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {models.error && <Notice kind="error">{models.error}</Notice>}
      {list.map((m) => (
        <section className="card model" key={m.slug}>
          <div className="model-head">
            <div>
              <h3>{m.name}</h3>
              <div className="model-meta">
                <code>{m.slug}</code> <CopyButton text={m.slug} label="Copy ID" />
                <span className="muted">
                  {m.output_modalities.includes("embeddings") ? "Embeddings · " : ""}
                  {compact(m.context_length)} context · {m.input_modalities.join(", ")} in
                </span>
              </div>
            </div>
            {m.available ? <Status kind="good">Available</Status> : <Status kind="neutral">No provider configured</Status>}
          </div>
          {m.description && <p className="muted">{m.description}</p>}
          <table className="table">
            <thead>
              <tr>
                <th>Provider</th>
                <th className="num">Input / 1M tokens</th>
                {!m.output_modalities.includes("embeddings") && <th className="num">Output / 1M tokens</th>}
                <th className="num">Cached input / 1M</th>
                <th className="num">Max output</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {m.endpoints.map((e) => (
                <tr key={e.provider_slug}>
                  <td>{e.provider}</td>
                  <td className="num">{price(e.prompt_per_million_usd)}</td>
                  {!m.output_modalities.includes("embeddings") && <td className="num">{price(e.completion_per_million_usd)}</td>}
                  <td className="num">{price(e.cache_read_per_million_usd)}</td>
                  <td className="num">{e.max_completion_tokens === null ? "–" : compact(e.max_completion_tokens)}</td>
                  <td>{e.available ? <Status kind="good">Ready</Status> : <Status kind="neutral">No API key</Status>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
