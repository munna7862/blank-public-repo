import { describe, expect, it } from 'vitest';
import { CAFE_PROMPTS, cafePrompt } from '../src/cafe/prompts.js';

describe('café prompts', () => {
  it('are unique, short and plain', () => {
    expect(new Set(CAFE_PROMPTS).size).toBe(CAFE_PROMPTS.length);
    for (const p of CAFE_PROMPTS) {
      expect(p.length).toBeLessThanOrEqual(120);
      expect(p).toMatch(/[?!.]$/);
    }
  });

  it('pick the same prompt for everyone in a workspace on a given day', () => {
    expect(cafePrompt('ws-a', '2026-12-17')).toBe(cafePrompt('ws-a', '2026-12-17'));
    expect(CAFE_PROMPTS).toContain(cafePrompt('ws-a', '2026-12-17'));
  });
});
