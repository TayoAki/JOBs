// Adds the Relay provider to a Vane checkout: copies relay-provider/ into
// src/lib/models/providers/relay and registers it first in the provider list.
// Usage: node apply-relay-provider.mjs <path-to-vane>. Safe to run twice.
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const vane = process.argv[2];
if (!vane) {
  console.error('Usage: node apply-relay-provider.mjs <path-to-vane>');
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
cpSync(join(here, 'relay-provider'), join(vane, 'src/lib/models/providers/relay'), { recursive: true });

const registry = join(vane, 'src/lib/models/providers/index.ts');
let src = readFileSync(registry, 'utf8');
if (!src.includes("from './relay'")) {
  const importAnchor = "import OpenAIProvider from './openai';";
  const mapAnchor = 'export const providers: Record<string, ProviderConstructor<any>> = {';
  if (!src.includes(importAnchor) || !src.includes(mapAnchor)) {
    console.error(`Vane's provider registry changed shape; update apply-relay-provider.mjs (${registry})`);
    process.exit(1);
  }
  src = src.replace(importAnchor, `${importAnchor}\nimport RelayProvider from './relay';`);
  src = src.replace(mapAnchor, `${mapAnchor}\n  relay: RelayProvider,`);
  writeFileSync(registry, src);
}
console.log('Relay provider added to Vane');
