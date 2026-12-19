import type { Db } from './db/index.js';
import { IDEMPOTENCY_RETENTION_MS } from './idempotency.js';
import { STATUS_MIN_GAP_MS, STATUS_TTL_MS } from './status/service.js';

const DAY = 24 * 3600 * 1000;
/** Acked inbox items are kept a week for the record, then removed. */
export const ACKED_DELIVERY_RETENTION_MS = 7 * DAY;
/** Check-ins only matter for today's budget; two days covers any UTC day boundary. */
export const CHECKIN_RETENTION_MS = 2 * DAY;
/** How often a running server prunes. */
export const RETENTION_INTERVAL_MS = 3600 * 1000;

export interface RetentionResult {
  receipts: number;
  deliveries: number;
  checkins: number;
  sessions: number;
  pairingCodes: number;
  statuses: number;
}

/**
 * Removes what has outlived its purpose, so nothing grows without bound: idempotency receipts
 * past their 7-day replay window, acked inbox items after a week, old check-in records, and
 * expired sessions and pairing codes, and status lines past their 24 hours. Open deliveries and all workspace history stay.
 */
export function runRetention(db: Db, now: Date): RetentionResult {
  const t = now.getTime();
  const before = (ms: number) => new Date(t - ms).toISOString();
  const iso = now.toISOString();
  return db.transaction(() => ({
    receipts: db
      .prepare('DELETE FROM idempotency_receipts WHERE created_at <= ?')
      .run(before(IDEMPOTENCY_RETENTION_MS)).changes,
    deliveries: db
      .prepare('DELETE FROM deliveries WHERE acked_at IS NOT NULL AND acked_at <= ?')
      .run(before(ACKED_DELIVERY_RETENTION_MS)).changes,
    checkins: db.prepare('DELETE FROM checkins WHERE at <= ?').run(before(CHECKIN_RETENTION_MS))
      .changes,
    sessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(iso).changes,
    pairingCodes: db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ?').run(iso).changes,
    // Expired status lines, and the empty markers left by a clear once their pacing has passed.
    statuses: db
      .prepare("DELETE FROM statuses WHERE set_at <= ? OR (text = '' AND set_at <= ?)")
      .run(before(STATUS_TTL_MS), before(STATUS_MIN_GAP_MS)).changes,
  }))();
}
