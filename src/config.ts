export interface Config {
  port: number;
  host: string;
  dbPath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '127.0.0.1',
    dbPath: env.COMMONROOM_DB ?? 'data/commonroom.db',
  };
}
