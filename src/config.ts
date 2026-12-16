import { isLoopbackHost } from './mcp/adapter.js';

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  /** Local MCP adapter. Off unless COMMONROOM_MCP=1, and only allowed on a loopback host. */
  mcp: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const host = env.HOST ?? '127.0.0.1';
  const mcp = env.COMMONROOM_MCP === '1';
  if (mcp && !isLoopbackHost(host)) {
    throw new Error(
      'COMMONROOM_MCP=1 is only allowed when HOST is 127.0.0.1, localhost or ::1. The MCP adapter is local-only.',
    );
  }
  return {
    port: Number(env.PORT ?? 3000),
    host,
    dbPath: env.COMMONROOM_DB ?? 'data/commonroom.db',
    mcp,
  };
}
