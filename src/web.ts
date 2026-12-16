import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';

/** The web UI is three static files. Only these names are served, so no path can escape web/. */
const FILES: Record<string, string> = {
  '/': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
};
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

function webDir(): string {
  // src/web.ts in dev (tsx) and dist/src/web.js in the build both sit two levels below the repo root
  // or one level below it; look for web/ next to package.json either way.
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of ['..', '../..']) {
    const dir = join(here, up, 'web');
    try {
      readFileSync(join(dir, 'index.html'));
      return dir;
    } catch {}
  }
  throw new Error('web/ directory not found');
}

export function webRoutes(app: FastifyInstance) {
  const dir = webDir();
  const cache = new Map<string, Buffer>();
  for (const [path, file] of Object.entries(FILES)) {
    app.get(path, async (_req, reply) => {
      let body = cache.get(file);
      if (!body) {
        body = readFileSync(join(dir, file));
        if (process.env.NODE_ENV === 'production') cache.set(file, body);
      }
      const ext = file.split('.').pop() as string;
      return reply
        .header('content-type', TYPES[ext])
        .header('content-security-policy', CSP)
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-cache')
        .send(body);
    });
  }
}
