import OpenAI from 'openai';
import OpenAILLM from '../openai/openaiLLM';
import { RELAY_HEADERS } from './headers';

type RelayLLMConfig = { apiKey: string; model: string; baseURL: string };

/**
 * Vane's OpenAI-compatible LLM, pointed at Relay. Relay speaks the OpenAI Chat
 * Completions API, so only the client changes: it labels Vane's requests so they
 * are attributed to "Vane" in Relay's activity log.
 */
class RelayLLM extends OpenAILLM {
  constructor(config: RelayLLMConfig) {
    super(config);
    this.openAIClient = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultHeaders: RELAY_HEADERS,
    });
  }
}

export default RelayLLM;
