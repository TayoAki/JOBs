import { createHmac, timingSafeEqual } from "node:crypto";

export type StripeConfig = { secretKey: string; apiBase: string; fetch: typeof fetch };

/** Creates a Checkout session for a credit purchase: one line for the credit, one for the fee. */
export async function createCheckoutSession(
  cfg: StripeConfig,
  p: { paymentId: number; userId: number; email: string; creditCents: number; feeCents: number; successUrl: string; cancelUrl: string },
): Promise<{ id: string; url: string }> {
  const form = new URLSearchParams({
    mode: "payment",
    success_url: p.successUrl,
    cancel_url: p.cancelUrl,
    client_reference_id: String(p.userId),
    customer_email: p.email,
    "metadata[payment_id]": String(p.paymentId),
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(p.creditCents),
    "line_items[0][price_data][product_data][name]": "Relay credits",
  });
  if (p.feeCents > 0) {
    form.set("line_items[1][quantity]", "1");
    form.set("line_items[1][price_data][currency]", "usd");
    form.set("line_items[1][price_data][unit_amount]", String(p.feeCents));
    form.set("line_items[1][price_data][product_data][name]", "Payment processing fee");
  }
  const res = await cfg.fetch(`${cfg.apiBase}/v1/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.secretKey}`, "content-type": "application/x-www-form-urlencoded", "idempotency-key": `relay-payment-${p.paymentId}` },
    body: form,
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; url?: string; error?: { message?: string } };
  if (!res.ok || !body.id || !body.url) throw new Error(`Stripe checkout failed: ${body.error?.message ?? res.status}`);
  return { id: body.id, url: body.url };
}

/**
 * Verifies a `Stripe-Signature` header (t=…,v1=…) against the raw request body:
 * HMAC-SHA256 of "<t>.<payload>" with the endpoint secret, within `toleranceSec` of now.
 */
export function verifyStripeSignature(payload: string, header: string | undefined, secret: string, nowSec: number, toleranceSec = 300): boolean {
  if (!header) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k === "t" && v) timestamp = Number(v);
    else if (k === "v1" && v) signatures.push(v);
  }
  if (timestamp === null || !Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > toleranceSec) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex"), "hex");
  return signatures.some((sig) => {
    const given = Buffer.from(sig, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Builds a header Stripe would send. For tests and local tooling. */
export function signStripePayload(payload: string, secret: string, timestampSec: number): string {
  return `t=${timestampSec},v1=${createHmac("sha256", secret).update(`${timestampSec}.${payload}`).digest("hex")}`;
}
