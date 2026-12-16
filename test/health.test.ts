import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db/index.js';

describe('health', () => {
  it('reports ok', async () => {
    const app = await buildApp({ db: openDb(':memory:') });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, service: 'commonroom' });
  });
});
