/** Money is integer nano-USD (1e-9 USD) held in bigint. See docs/adr/0001. */
export const NANO_PER_USD = 1_000_000_000n;

/**
 * Parses a decimal USD amount ("0.000000075", "12.5", "7.5e-8") into nano-USD.
 * Fractions of a nano round up, so prices never undercharge.
 */
export function usdToNano(usd: string | number): bigint {
  const text = typeof usd === "number" ? numberToPlain(usd) : usd.trim();
  const match = /^(-?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || (match[2] === "" && (match[3] ?? "") === "")) throw new Error(`Not a decimal amount: ${usd}`);
  const negative = match[1] === "-";
  let digits = (match[2] ?? "") + (match[3] ?? "");
  let scale = (match[3] ?? "").length - Number(match[4] ?? 0); // value = digits * 10^-scale
  // value in nano = digits * 10^(9 - scale)
  const shift = 9 - scale;
  let nano: bigint;
  if (shift >= 0) {
    nano = BigInt(digits || "0") * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    const whole = BigInt(digits || "0");
    nano = whole / divisor + (whole % divisor === 0n ? 0n : 1n);
  }
  return negative ? -nano : nano;
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`Not a finite amount: ${n}`);
  return n.toString();
}

/** Nano-USD as a JS number of dollars, for API responses and display only. */
export function nanoToUsd(nano: bigint): number {
  return Number(nano) / 1e9;
}

/** "$1.234567" style formatting with a fixed number of decimals (truncating toward zero). */
export function formatUsd(nano: bigint, decimals = 6): string {
  const negative = nano < 0n;
  const abs = negative ? -nano : nano;
  const whole = abs / NANO_PER_USD;
  const frac = (abs % NANO_PER_USD).toString().padStart(9, "0").slice(0, decimals);
  return `${negative ? "-" : ""}$${whole}${decimals > 0 ? "." + frac : ""}`;
}

/** Exact decimal USD string, e.g. 75n → "0.000000075". Used for prices in API responses. */
export function nanoToDecimal(nano: bigint): string {
  const negative = nano < 0n;
  const abs = negative ? -nano : nano;
  const whole = abs / NANO_PER_USD;
  const frac = (abs % NANO_PER_USD).toString().padStart(9, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** USD per million tokens, from a per-token nano price. For display. */
export function perMillionUsd(nanoPerToken: bigint | null): number | null {
  return nanoPerToken === null ? null : Number(nanoPerToken) / 1000;
}

export function maxBig(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b > a ? b : a));
}
