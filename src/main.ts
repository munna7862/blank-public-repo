import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { RETENTION_INTERVAL_MS, runRetention } from './retention.js';

const config = loadConfig();
const db = openDb(config.dbPath);
const app = await buildApp({ db, mcp: config.mcp });
// Prune on start and hourly so receipts, acked items and old check-ins never grow without bound.
const prune = () => {
  try {
    runRetention(db, new Date());
  } catch (err) {
    app.log.error({ err }, 'retention run failed');
  }
};
prune();
const timer = setInterval(prune, RETENTION_INTERVAL_MS);
timer.unref();
await app.listen({ port: config.port, host: config.host });
console.log(`CommonRoom listening on http://${config.host}:${config.port}`);
if (config.mcp)
  console.log(`MCP adapter (experimental, local only) at http://${config.host}:${config.port}/mcp`);
