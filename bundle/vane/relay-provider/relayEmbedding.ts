import OpenAI from 'openai';
import OpenAIEmbedding from '../openai/openaiEmbedding';
import { RELAY_HEADERS } from './headers';

type RelayEmbeddingConfig = { apiKey: string; model: string; baseURL: string };

/** Vane's OpenAI embedding client, pointed at Relay's /embeddings endpoint. */
class RelayEmbedding extends OpenAIEmbedding {
  constructor(config: RelayEmbeddingConfig) {
    super(config);
    this.openAIClient = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      defaultHeaders: RELAY_HEADERS,
    });
  }
}

export default RelayEmbedding;
