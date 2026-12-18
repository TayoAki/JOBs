import { ProviderError, classifyHttpError } from "../../llm/index.ts";

export type SseMessage = { event: string; data: string };

/** Server-Sent Events from a response body. Comment lines are skipped. Cancels the body if the consumer stops early. */
export async function* parseSse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "message";
  let data: string[] = [];
  try {
    while (true) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (e) {
        throw toProviderError(e, signal);
      }
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          if (data.length > 0) yield { event, data: data.join("\n") };
          event = "message";
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "data") data.push(value);
        else if (field === "event") event = value;
      }
    }
    if (data.length > 0) yield { event, data: data.join("\n") };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** POSTs JSON and returns the response, or throws a classified ProviderError for non-2xx and network failures. */
export async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    throw toProviderError(e, signal);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw classifyHttpError(res.status, text);
  }
  if (!res.body) throw new ProviderError("server", "Upstream returned an empty body");
  return res as Response & { body: ReadableStream<Uint8Array> };
}

/** Aborts surface as whatever reason the caller aborted with (a timeout ProviderError, or a cancellation). */
export function toProviderError(e: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason ?? new ProviderError("timeout", "Request aborted");
  if (e instanceof ProviderError) return e;
  return new ProviderError("network", e instanceof Error ? e.message : String(e));
}

export function parseJson<T>(data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    throw new ProviderError("server", `Upstream sent invalid JSON: ${data.slice(0, 200)}`);
  }
}

/** Splits a data: URL into media type and base64 payload, or returns null for other URLs. */
export function parseDataUrl(url: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(url);
  return m ? { mediaType: m[1]!, data: m[2]! } : null;
}
