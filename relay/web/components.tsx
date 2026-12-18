import { useMemo, useState, type ReactNode } from "react";
import { compact, usd, type Usage } from "./api.ts";

export function StatTile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {note && <div className="tile-note">{note}</div>}
    </div>
  );
}

/** Status is never color alone: an icon and a word go with the dot. */
export function Status({ kind, children }: { kind: "good" | "critical" | "neutral" | "pending"; children: ReactNode }) {
  const icon = kind === "good" ? "✓" : kind === "critical" ? "✕" : kind === "pending" ? "…" : "–";
  return (
    <span className={`status status-${kind}`}>
      <span className="status-icon" aria-hidden>
        {icon}
      </span>
      {children}
    </span>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={() => {
        void navigator.clipboard?.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

export function Notice({ kind = "info", children }: { kind?: "info" | "error" | "success"; children: ReactNode }) {
  return (
    <div className={`notice notice-${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** Round tick steps (1, 2 or 5 × 10ⁿ) covering 0…max in at most ~4 intervals. */
function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 0.01];
  const raw = max / 4;
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 5, 10].map((m) => m * exp).find((s) => s >= raw)!;
  const ticks: number[] = [];
  for (let t = 0; t < max + step * 0.999; t += step) ticks.push(Number(t.toPrecision(12)));
  return ticks;
}

/**
 * Daily spend: one series, so no legend. Bars ≤ 24px with 4px rounded tops and square bases,
 * hairline gridlines, a tooltip on hover/focus per day, and a table view of the same numbers.
 */
export function SpendChart({ usage }: { usage: Usage }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const days = useMemo(() => {
    const byDay = new Map(usage.daily.map((d) => [d.day, d]));
    const out: { day: string; cost: number; requests: number; tokens: number }[] = [];
    const today = new Date();
    for (let i = usage.days - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
      const key = d.toISOString().slice(0, 10);
      const row = byDay.get(key);
      out.push({ day: key, cost: row?.cost_usd ?? 0, requests: row?.requests ?? 0, tokens: row?.tokens ?? 0 });
    }
    return out;
  }, [usage]);

  const W = 760;
  const H = 220;
  const ticks = niceTicks(Math.max(...days.map((d) => d.cost)));
  const max = ticks.at(-1)!;
  // Size the left margin to the longest tick label (about 6.5px per character at 11px).
  const pad = { top: 12, right: 8, bottom: 26, left: 14 + Math.max(...ticks.map((t) => usd(t).length)) * 6.5 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const band = plotW / days.length;
  const barW = Math.min(24, band - 2);
  const y = (v: number) => pad.top + plotH - (v / max) * plotH;
  const label = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

  return (
    <div className="chart">
      <div className="chart-head">
        <h3>Daily spend, last {usage.days} days</h3>
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setAsTable((t) => !t)}>
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {asTable ? (
        <table className="table">
          <thead>
            <tr>
              <th>Day (UTC)</th>
              <th className="num">Requests</th>
              <th className="num">Tokens</th>
              <th className="num">Spend</th>
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((d) => (
              <tr key={d.day}>
                <td>{label(d.day)}</td>
                <td className="num">{d.requests.toLocaleString("en-US")}</td>
                <td className="num">{compact(d.tokens)}</td>
                <td className="num">{usd(d.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="chart-plot">
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Daily spend for the last ${usage.days} days`}>
            {ticks.map((t) => (
              <g key={t}>
                <line x1={pad.left} x2={W - pad.right} y1={y(t)} y2={y(t)} className="grid" />
                <text x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="axis">
                  {usd(t)}
                </text>
              </g>
            ))}
            {days.map((d, i) => {
              const x = pad.left + i * band + (band - barW) / 2;
              const top = y(d.cost);
              const h = pad.top + plotH - top;
              const r = Math.min(4, h, barW / 2);
              return (
                <g key={d.day}>
                  {h > 0.5 && (
                    <path
                      className={hover === i ? "bar bar-active" : "bar"}
                      d={`M${x},${top + h} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${top + h} Z`}
                    />
                  )}
                  {i % 7 === (days.length - 1) % 7 && (
                    <text x={x + barW / 2} y={H - 8} textAnchor="middle" className="axis">
                      {label(d.day)}
                    </text>
                  )}
                  <rect
                    x={pad.left + i * band}
                    y={pad.top}
                    width={band}
                    height={plotH}
                    className="hit"
                    tabIndex={0}
                    aria-label={`${label(d.day)}: ${usd(d.cost)}, ${d.requests} requests`}
                    onMouseEnter={() => setHover(i)}
                    onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(i)}
                    onBlur={() => setHover(null)}
                  />
                </g>
              );
            })}
          </svg>
          {hover !== null && (
            <div
              className={hover > days.length * 0.7 ? "tooltip tooltip-left" : "tooltip"}
              style={{ left: `${((pad.left + hover * band + band / 2) / W) * 100}%`, top: `${(Math.max(y(days[hover]!.cost), pad.top + 30) / H) * 100}%` }}
            >
              <div className="tooltip-title">{label(days[hover]!.day)}</div>
              <div>
                <strong>{usd(days[hover]!.cost)}</strong> spend
              </div>
              <div>{days[hover]!.requests.toLocaleString("en-US")} requests</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
