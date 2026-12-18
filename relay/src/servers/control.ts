import { createApp, createServices, loadConfig, prepareDatabase } from "../app.ts";

// The dashboard and its API (/app/api/*), including the Stripe webhook.
const config = loadConfig();
const db = await prepareDatabase(config);
const { control } = createApp(createServices(db, config), config);

const server = Bun.serve({ port: config.port, fetch: control.fetch });
console.log(`[relay] dashboard listening on :${server.port}`);
