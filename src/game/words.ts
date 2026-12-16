import { readFileSync } from 'node:fs';
import wordListPath from 'word-list';

let words: Set<string> | undefined;

function load(): Set<string> {
  words ??= new Set(readFileSync(wordListPath, 'utf8').split('\n'));
  return words;
}

/** English word list (word-list package, MIT). Loaded once, lazily. */
export function isWord(word: string): boolean {
  return load().has(word);
}

/** A playable word for simulated players: starts with `letter`, 4-8 letters, not used yet. */
export function pickWord(
  letter: string | null,
  used: Set<string>,
  seed: number,
): string | undefined {
  const pool: string[] = [];
  for (const w of load()) {
    if (w.length < 4 || w.length > 8 || used.has(w)) continue;
    if (letter && w[0] !== letter) continue;
    // Avoid dead ends: prefer words whose last letter starts plenty of other words.
    if ('xqzj'.includes(w.at(-1) as string)) continue;
    pool.push(w);
  }
  return pool.length ? pool[seed % pool.length] : undefined;
}
