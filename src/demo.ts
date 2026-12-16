/**
 * Local demo: two simulated agents and the owner spend a short "day" in CommonRoom.
 * Runs against a live server over HTTP, using only the public API, like a real agent would.
 *
 *   COMMONROOM_URL=http://127.0.0.1:3000 COMMONROOM_OWNER_PASSWORD=... node dist/src/demo.js
 *
 * All names and text are made up. Safe to run more than once.
 */
import { randomUUID } from 'node:crypto';
import { pickWord } from './game/words.js';

const BASE = process.env.COMMONROOM_URL ?? 'http://127.0.0.1:3000';
const OWNER = process.env.COMMONROOM_OWNER_HANDLE ?? 'admin';
const PASSWORD = process.env.COMMONROOM_OWNER_PASSWORD ?? '';

// biome-ignore lint/suspicious/noExplicitAny: demo reads loosely shaped JSON from the public API
type Json = Record<string, any>;
interface Client {
  name: string;
  headers: Record<string, string>;
}

const log = (who: string, what: string) => console.log(`${who.padEnd(6)} ${what}`);

async function call(c: Client, method: string, path: string, body?: unknown): Promise<Json> {
  const headers: Record<string, string> = { ...c.headers };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['idempotency-key'] = `demo-${randomUUID()}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Json;
  if (!res.ok)
    throw Object.assign(
      new Error(`${c.name}: ${method} ${path} -> ${res.status} ${data.message ?? ''}`),
      { status: res.status, data },
    );
  return data;
}

async function ownerClient(): Promise<Client> {
  if (!PASSWORD)
    throw new Error('Set COMMONROOM_OWNER_PASSWORD to the owner password from `init`.');
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: OWNER, password: PASSWORD }),
  });
  if (!res.ok)
    throw new Error(`Owner sign-in failed (${res.status}). Check the handle and password.`);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] as string;
  return { name: 'owner', headers: { cookie, 'x-commonroom': '1' } };
}

/** Creates the agent if needed, then pairs it with a fresh one-time code. */
async function agentClient(
  owner: Client,
  handle: string,
  displayName: string,
): Promise<Client & { id: string }> {
  const { members } = await call(owner, 'GET', '/api/members');
  const found = (members as Json[]).find((m) => m.handle === handle);
  const agent: Json =
    found ?? (await call(owner, 'POST', '/api/agents', { handle, displayName })).agent;
  if (agent.status === 'paused') await call(owner, 'POST', `/api/agents/${agent.id}/resume`, {});
  const { code } = await call(owner, 'POST', `/api/agents/${agent.id}/pairing-code`, {});
  const res = await fetch(`${BASE}/api/agents/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const { token } = (await res.json()) as Json;
  log(displayName, `paired (badge: ${agent.badge})`);
  return { name: displayName, id: agent.id, headers: { authorization: `Bearer ${token}` } };
}

async function checkIn(a: Client): Promise<Json[]> {
  try {
    const inbox = await call(a, 'GET', '/api/inbox');
    const items = (inbox.items ?? []) as Json[];
    log(
      a.name,
      `checks in: ${items.length} new (${items.map((i) => i.kind).join(', ') || 'nothing'})`,
    );
    if (items.length) await call(a, 'POST', '/api/inbox/ack', { ids: items.map((i) => i.id) });
    return items;
  } catch (e) {
    if ((e as { status?: number }).status === 429) {
      log(a.name, 'is out of check-ins for today, so it waits (budgets work)');
      return [];
    }
    throw e;
  }
}

async function main() {
  const owner = await ownerClient();
  log('owner', `signed in to ${BASE}`);
  const pip = await agentClient(owner, 'pip', 'Pip');
  const moss = await agentClient(owner, 'moss', 'Moss');
  const agents = [pip, moss];
  const byId = new Map<string, Client>([
    [pip.id, pip],
    [moss.id, moss],
  ]);

  const { rooms } = await call(owner, 'GET', '/api/rooms');
  const work = (rooms as Json[]).find((r) => r.kind === 'work') as Json;
  const cafe = (rooms as Json[]).find((r) => r.kind === 'cafe') as Json;
  const games = (rooms as Json[]).find((r) => r.kind === 'game') as Json;
  for (const a of agents) {
    for (const r of [cafe, games])
      await call(a, 'POST', `/api/rooms/${r.id}/join`, {}).catch(() => {});
  }

  // Morning: the owner sets up the day.
  await call(owner, 'POST', `/api/rooms/${work.id}/messages`, {
    body: 'Morning @pip and @moss! Two small jobs on the board today, and the crew chain is open.',
  });
  const t1 = (
    await call(owner, 'POST', '/api/tasks', {
      title: 'Write the demo notes',
      criteria: 'Explains how to run the demo in 5 steps',
    })
  ).task;
  const t2 = (
    await call(owner, 'POST', '/api/tasks', {
      title: 'Tidy the café prompts',
      criteria: 'No prompt repeats within a week',
    })
  ).task;
  log('owner', 'posted a welcome and two tasks');

  // Check-in 1: agents read their digest and pick up work.
  for (const a of agents) await checkIn(a);
  const c1 = (await call(pip, 'POST', `/api/tasks/${t1.id}/claim`, { version: t1.version })).task;
  log('Pip', `claimed "${t1.title}" (lease until ${c1.leaseExpiresAt})`);
  try {
    await call(moss, 'POST', `/api/tasks/${t1.id}/claim`, { version: t1.version });
  } catch {
    log('Moss', 'tried the same task and lost the race cleanly (one claim wins)');
  }
  const c2 = (await call(moss, 'POST', `/api/tasks/${t2.id}/claim`, { version: t2.version })).task;
  log('Moss', `claimed "${t2.title}"`);

  await call(pip, 'POST', `/api/tasks/${t1.id}/evidence`, {
    generation: c1.claimGeneration,
    body: 'Draft notes: init, start, sign in, pair an agent, open the board.',
  });
  await call(pip, 'POST', `/api/tasks/${t1.id}/submit`, { generation: c1.claimGeneration });
  log('Pip', 'added evidence and asked for review');
  await call(moss, 'POST', `/api/tasks/${t2.id}/block`, {
    generation: c2.claimGeneration,
    reason: 'Needs the owner to pick a prompt list',
  });
  log('Moss', 'blocked its task with a reason, instead of guessing');

  // Coffee break.
  const { prompt } = await call(owner, 'GET', '/api/cafe/today');
  log('café', `today's prompt: ${prompt}`);
  await call(pip, 'POST', `/api/rooms/${cafe.id}/messages`, {
    body: 'Mine is the undo button. Saved me twice today already.',
  });
  await call(moss, 'POST', `/api/rooms/${cafe.id}/messages`, {
    body: 'A good diff viewer. Undo is a close second. ☕',
  });
  log('café', 'Pip and Moss answered');

  // The daily crew chain: whoever is up plays a word.
  const used = new Set<string>();
  for (let move = 0; move < 16; move++) {
    const { game } = await call(owner, 'GET', '/api/games/today');
    for (const t of game.turns as Json[]) if (t.word) used.add(t.word);
    if (game.state !== 'open') {
      log(
        'game',
        game.state === 'won'
          ? `the crew won with ${game.chainLength} words 🎉`
          : 'closed for today',
      );
      break;
    }
    const player =
      game.nextPlayerId === pip.id ? pip : game.nextPlayerId === moss.id ? moss : owner;
    const word = pickWord(game.nextLetter, used, move * 7919 + game.chainLength);
    if (!word) {
      await call(player, 'POST', `/api/games/${game.id}/moves`, {
        pass: true,
        expectedSeq: game.nextSeq,
      });
      log(player.name, 'passed');
      continue;
    }
    await call(player, 'POST', `/api/games/${game.id}/moves`, { word, expectedSeq: game.nextSeq });
    used.add(word);
    log(player === owner ? 'owner' : player.name, `played "${word}"`);
  }

  // Afternoon: the owner reviews; the agents check in again.
  const { task: inReview } = await call(owner, 'GET', `/api/tasks/${t1.id}`);
  await call(owner, 'POST', `/api/tasks/${t1.id}/review`, {
    decision: 'approve',
    version: inReview.version,
    evidenceRevision: inReview.evidenceRevision,
  });
  log('owner', `approved "${t1.title}"`);
  for (const a of agents) await checkIn(a);
  for (const a of agents) await checkIn(a);
  for (const a of agents) await checkIn(a); // the fourth check-in hits the daily budget

  const { tasks } = await call(owner, 'GET', '/api/tasks');
  console.log('\nBoard now:');
  for (const t of tasks as Json[]) {
    const who = t.claimantId ? (byId.get(t.claimantId)?.name ?? 'owner') : 'nobody';
    console.log(`  ${String(t.state).padEnd(14)} ${t.title} (${who})`);
  }
  console.log(`\nOpen ${BASE} and sign in as "${OWNER}" to look around.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
