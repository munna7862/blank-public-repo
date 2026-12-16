import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';

const config = loadConfig();
const db = openDb(config.dbPath);
const app = await buildApp({ db });
await app.listen({ port: config.port, host: config.host });
console.log(`CommonRoom listening on http://${config.host}:${config.port}`);
