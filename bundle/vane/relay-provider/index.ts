import { UIConfigField } from '@/lib/config/types';
import { getConfiguredModelProviderById } from '@/lib/config/serverRegistry';
import { Model, ModelList, ProviderMetadata } from '../../types';
import BaseEmbedding from '../../base/embedding';
import BaseModelProvider from '../../base/provider';
import BaseLLM from '../../base/llm';
import RelayLLM from './relayLLM';
import RelayEmbedding from './relayEmbedding';
import { RELAY_HEADERS } from './headers';

interface RelayConfig {
  apiKey: string;
  baseURL: string;
}

const providerConfigFields: UIConfigField[] = [
  {
    type: 'password',
    name: 'API Key',
    key: 'apiKey',
    description: 'A Relay API key. Create one on the API keys page of your Relay dashboard.',
    required: true,
    placeholder: 'sk-relay-v1-…',
    env: 'RELAY_API_KEY',
    scope: 'server',
  },
  {
    type: 'string',
    name: 'Base URL',
    key: 'baseURL',
    description: "Your Relay server's API address, ending in /api/v1",
    required: true,
    placeholder: 'http://localhost:8080/api/v1',
    default: 'http://localhost:8080/api/v1',
    env: 'RELAY_BASE_URL',
    scope: 'server',
  },
];

const MODEL_CACHE_MS = 60_000;
const modelCache = new Map<string, { at: number; models: ModelList }>();

/**
 * Vane provider for Relay, an OpenAI-compatible gateway in front of many LLM
 * providers. Chat and embedding models are read from Relay's catalog
 * (/models and /embeddings/models), so whatever Relay offers appears in Vane
 * without adding models by hand. Models can still be added manually.
 */
class RelayProvider extends BaseModelProvider<RelayConfig> {
  constructor(id: string, name: string, config: RelayConfig) {
    super(id, name, config);
  }

  private async fetchModels(path: string): Promise<Model[]> {
    const res = await fetch(`${this.config.baseURL}${path}`, {
      headers: { Authorization: `Bearer ${this.config.apiKey}`, ...RELAY_HEADERS },
    });
    if (!res.ok) throw new Error(`Relay returned HTTP ${res.status} for ${path}`);
    const data = (await res.json()) as { data: { id: string; name: string }[] };
    return data.data.map((m) => ({ key: m.id, name: m.name }));
  }

  async getDefaultModels(): Promise<ModelList> {
    const cached = modelCache.get(this.config.baseURL);
    if (cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached.models;
    try {
      const [chat, embedding] = await Promise.all([this.fetchModels('/models'), this.fetchModels('/embeddings/models')]);
      const models = { chat, embedding };
      modelCache.set(this.config.baseURL, { at: Date.now(), models });
      return models;
    } catch (err) {
      console.error(`Could not load models from Relay at ${this.config.baseURL}:`, err);
      return { chat: [], embedding: [] };
    }
  }

  async getModelList(): Promise<ModelList> {
    const defaultModels = await this.getDefaultModels();
    const configProvider = getConfiguredModelProviderById(this.id)!;

    return {
      embedding: [...defaultModels.embedding, ...configProvider.embeddingModels],
      chat: [...defaultModels.chat, ...configProvider.chatModels],
    };
  }

  async loadChatModel(key: string): Promise<BaseLLM<any>> {
    const modelList = await this.getModelList();
    if (!modelList.chat.find((m) => m.key === key)) {
      throw new Error(`Error loading Relay chat model: ${key} is not in Relay's catalog`);
    }
    return new RelayLLM({ apiKey: this.config.apiKey, model: key, baseURL: this.config.baseURL });
  }

  async loadEmbeddingModel(key: string): Promise<BaseEmbedding<any>> {
    const modelList = await this.getModelList();
    if (!modelList.embedding.find((m) => m.key === key)) {
      throw new Error(`Error loading Relay embedding model: ${key} is not in Relay's catalog`);
    }
    return new RelayEmbedding({ apiKey: this.config.apiKey, model: key, baseURL: this.config.baseURL });
  }

  static parseAndValidate(raw: any): RelayConfig {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid config provided. Expected object');
    if (!raw.apiKey || !raw.baseURL) throw new Error('Invalid config provided. API key and base URL must be provided');

    return {
      apiKey: String(raw.apiKey),
      baseURL: String(raw.baseURL).replace(/\/+$/, ''),
    };
  }

  static getProviderConfigFields(): UIConfigField[] {
    return providerConfigFields;
  }

  static getProviderMetadata(): ProviderMetadata {
    return { key: 'relay', name: 'Relay' };
  }
}

export default RelayProvider;
