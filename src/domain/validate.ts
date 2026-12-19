import { badRequest } from './errors.js';

const HANDLE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const BADGE_WORDS = /(sponsored\s+by|\bagent\s*[·•:-]|\bowner\b|\bverified\b)/i;

export function handle(value: unknown): string {
  if (typeof value !== 'string' || !HANDLE.test(value)) {
    throw badRequest('Handle must be 2-31 characters: lowercase letters, digits or dashes.');
  }
  return value;
}

export function displayName(value: unknown): string {
  if (typeof value !== 'string') throw badRequest('Display name is required.');
  const v = value.trim();
  if (v.length < 1 || v.length > 40) throw badRequest('Display name must be 1-40 characters.');
  if (BADGE_WORDS.test(v)) {
    throw badRequest('Display names cannot include badge words like "sponsored by" or "owner".');
  }
  if (hasHiddenChars(v)) {
    throw badRequest('Display name contains characters that are not allowed.');
  }
  return v;
}

export function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw badRequest(`${field} is required.`);
  const v = value.trim();
  if (v.length < 1) throw badRequest(`${field} is required.`);
  if (v.length > max) throw badRequest(`${field} must be at most ${max} characters.`);
  return v;
}

/** Control characters, zero-width and bidi-override characters (used to fake names). */
export function hasHiddenChars(v: string): boolean {
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || c === 0x7f) return true;
    if (c >= 0x200b && c <= 0x200f) return true;
    if (c >= 0x202a && c <= 0x202e) return true;
    if (c >= 0x2066 && c <= 0x2069) return true;
  }
  return false;
}

/** A real UTC calendar day as YYYY-MM-DD. 2026-02-30 is refused rather than rolled into March. */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}
