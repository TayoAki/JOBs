import { createApp, createServices, loadConfig, prepareDatabase, startMaintenance } from "../app.ts";

// Gateway (/api/v1/*) and dashboard in one process. For separate deployments use gateway.ts and control.ts.
const config = loadConfig();
const db = await prepareDatabase(config);
const services = createServices(db, config);
const app = createApp(services, config);
startMaintenance(services, config);

const server = Bun.serve({ port: config.port, idleTimeout: 255, fetch: app.fetch });
console.log(`[relay] listening on http://localhost:${server.port} (API at ${config.control.publicUrl}/api/v1)`);
