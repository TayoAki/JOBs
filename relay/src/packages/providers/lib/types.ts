import type { ChatRequest, StreamEvent } from "../../llm/index.ts";

export type UpstreamRequest = {
  request: ChatRequest;
  /** The provider's own name for the model. */
  providerModelId: string;
  /** Output cap the client asked for, if any. */
  maxTokens?: number;
  /** Output cap to send to providers that require one (Anthropic) when the client gave none. */
  defaultMaxTokens: number;
};

export type EmbedRequest = {
  providerModelId: string;
  input: string[];
  dimensions?: number;
  encodingFormat?: "float" | "base64";
};

/** Vectors in input order (base64 strings when requested), and prompt tokens if the provider reported them. */
export type EmbedResult = { embeddings: (number[] | string)[]; promptTokens: number | null };

/**
 * Every provider is reached through this one interface: always streaming upstream, emitting normalized
 * events, and throwing a ProviderError (or the abort reason) on failure. Non-streaming responses are the
 * same events collected. Adapters that can embed text also implement `embed`.
 */
export interface ProviderAdapter {
  stream(req: UpstreamRequest, signal: AbortSignal): AsyncGenerator<StreamEvent>;
  embed?(req: EmbedRequest, signal: AbortSignal): Promise<EmbedResult>;
}

export type AdapterConfig = { baseUrl: string; apiKey: string; fetch: typeof fetch };
