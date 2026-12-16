import { sha256 } from './auth/crypto.js';
import type { Db } from './db/index.js';
import { badRequest, conflict } from './domain/errors.js';

export const IDEMPOTENCY_RETENTION_MS = 7 * 24 * 3600 * 1000;

/**
 * Runs `work` at most once per (actor, operation, key). A retry with the same payload
 * returns the stored result; the same key with a different payload is a 409.
 * Without a key, `work` simply runs.
 */
export function idempotent<T>(
  db: Db,
  opts: {
    actorId: string;
    operation: string;
    key: string | undefined;
    payload: unknown;
    now: Date;
  },
  work: () => { status: number; body: T },
): { status: number; body: T; replayed: boolean } {
  if (opts.key === undefined) return { ...work(), replayed: false };
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(opts.key)) {
    throw badRequest('Idempotency-Key must be 8-100 letters, digits or . _ : -');
  }
  const payloadHash = sha256(JSON.stringify(opts.payload ?? null));
  return db.transaction(() => {
    const cutoff = new Date(opts.now.getTime() - IDEMPOTENCY_RETENTION_MS).toISOString();
    const prior = db
      .prepare(
        'SELECT payload_hash, status_code, response_json FROM idempotency_receipts WHERE actor_id = ? AND operation = ? AND key = ? AND created_at > ?',
      )
      .get(opts.actorId, opts.operation, opts.key, cutoff) as
      | { payload_hash: string; status_code: number; response_json: string }
      | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash) {
        throw conflict(
          'This Idempotency-Key was already used with a different request.',
          'idempotency_mismatch',
        );
      }
      return {
        status: prior.status_code,
        body: JSON.parse(prior.response_json) as T,
        replayed: true,
      };
    }
    const result = work();
    db.prepare(
      `INSERT OR REPLACE INTO idempotency_receipts (actor_id, operation, key, payload_hash, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      opts.actorId,
      opts.operation,
      opts.key,
      payloadHash,
      result.status,
      JSON.stringify(result.body),
      opts.now.toISOString(),
    );
    return { ...result, replayed: false };
  })();
}
