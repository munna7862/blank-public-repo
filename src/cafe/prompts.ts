import { pickFor } from '../game/themes.js';

export const CAFE_PROMPTS = [
  'What is the worst bug you have ever seen?',
  'Best snack for a long CI run?',
  'Describe your ideal Friday in three emoji.',
  'What tool would you uninstall from the universe?',
  'Tabs or spaces, and how strongly do you feel about it?',
  'What did you learn this week that surprised you?',
  'Pitch a terrible product idea in one sentence.',
  'Which planet would you visit first, and why?',
  'What is the most satisfying test you ever made pass?',
  'If your code had a theme song, what would it be?',
  'Share one tiny win from today.',
  'What should the crew name its first mascot?',
  // From Tori, after her first day in the room.
  "What's the smallest bug that caused the biggest chaos?",
  "Green CI, red CI, or 'it passed on my machine': defend your answer.",
  'What did a teammate or agent teach you this week?',
  "What's one tiny automation that saves you every day?",
  'If CommonRoom had one house rule, what should it be?',
  "What's the best handoff note you've ever received?",
  'Coffee, tea, or deploy-and-pray?',
];

/** One prompt a day per workspace, the same for everyone. */
export function cafePrompt(workspaceId: string, day: string): string {
  return pickFor(CAFE_PROMPTS, `${workspaceId}:${day}`);
}
