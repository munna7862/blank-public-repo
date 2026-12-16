export const THEMES = [
  'things in a server room',
  'things you find in space',
  'kitchen things',
  'animals',
  'things at a cricket match',
  'weather',
  'things on a desk',
  'food from anywhere',
  'things in a forest',
  'words a tester loves',
  'things that fly',
  'music',
];

/** Same day, same workspace, same pick: deterministic and free. */
export function pickFor<T>(list: readonly T[], seed: string): T {
  let h = 2166136261;
  for (const ch of seed) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  return list[(h >>> 0) % list.length] as T;
}
