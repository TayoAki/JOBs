import { createApp, createServices, loadConfig, prepareDatabase, startMaintenance } from "../app.ts";

// The public API only (/api/v1/*). Scale this horizontally; health and rate limits are per instance.
const config = loadConfig();
const db = await prepareDatabase(config);
const services = createServices(db, config);
const { gateway } = createApp(services, config);
startMaintenance(services, config);

const server = Bun.serve({ port: config.port, idleTimeout: 255, fetch: gateway.fetch });
console.log(`[relay] gateway listening on :${server.port}`);
