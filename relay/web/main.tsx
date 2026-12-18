import { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, balance, type Config, type Me } from "./api.ts";
import { ActivityPage, AuthPage, CreditsPage, KeysPage, ModelsPage, OverviewPage } from "./pages.tsx";

const ROUTES = [
  { id: "overview", label: "Overview" },
  { id: "keys", label: "API keys" },
  { id: "credits", label: "Credits" },
  { id: "activity", label: "Activity" },
  { id: "models", label: "Models" },
] as const;
type Route = (typeof ROUTES)[number]["id"];

function currentRoute(): Route {
  const id = location.hash.replace(/^#\/?/, "").split("?")[0];
  return (ROUTES.find((r) => r.id === id)?.id ?? "overview") as Route;
}

function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [config, setConfig] = useState<Config | null>(null);
  const [route, setRoute] = useState<Route>(currentRoute);

  const refreshMe = useCallback(() => {
    api<Me>("GET", "/me")
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  useEffect(() => {
    refreshMe();
    api<Config>("GET", "/config").then(setConfig).catch(() => {});
    const onHash = () => setRoute(currentRoute());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [refreshMe]);

  useEffect(() => {
    if (me) refreshMe();
    // Refresh the balance when moving between pages.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  if (me === undefined) return <div className="loading">Loading…</div>;
  if (me === null) return <AuthPage onAuthed={refreshMe} />;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/overview">
          <span className="brand-mark" aria-hidden>
            ⇄
          </span>
          Relay
        </a>
        <nav>
          {ROUTES.map((r) => (
            <a key={r.id} href={`#/${r.id}`} className={route === r.id ? "nav active" : "nav"} aria-current={route === r.id ? "page" : undefined}>
              {r.label}
            </a>
          ))}
        </nav>
        <div className="account">
          <a href="#/credits" className="balance" title="Available credit">
            {balance(me.available_usd)}
          </a>
          <span className="muted email">{me.email}</span>
          <button
            type="button"
            className="btn btn-small btn-ghost"
            onClick={async () => {
              await api("POST", "/auth/signout").catch(() => {});
              setMe(null);
            }}
          >
            Sign out
          </button>
        </div>
      </header>
      <main>
        {route === "overview" && <OverviewPage me={me} config={config} />}
        {route === "keys" && <KeysPage />}
        {route === "credits" && <CreditsPage config={config} onChange={refreshMe} />}
        {route === "activity" && <ActivityPage />}
        {route === "models" && <ModelsPage />}
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
