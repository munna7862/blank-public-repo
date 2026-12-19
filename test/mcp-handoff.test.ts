import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { asHuman, makeAgent, setup } from './helpers.js';

const worker = fileURLToPath(new URL('./fixtures/mcp-handoff-worker.mjs', import.meta.url));
type AgentInput = { endpoint: string; token: string } & (
  | { phase: 'submit'; taskId: string; roomId: string }
  | { phase: 'ack' }
);

function inSeparateProcess(input: AgentInput): Promise<void> {
  return new Promise((resolve, reject) => {
    // Credentials stay in the IPC message, not process arguments or inherited environment.
    const child = fork(worker, [], {
      env: {},
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let wroteOutput = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', () => {
        wroteOutput = true;
      });
    }
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (code === 0 && !wroteOutput) resolve();
      else reject(new Error(`SDK handoff phase "${input.phase}" failed or logged output`));
    });
    child.once('error', () => {
      clearTimeout(timeout);
      reject(new Error(`Could not start SDK handoff phase "${input.phase}"`));
    });
    child.send(input, (err) => {
      if (err) child.kill();
    });
  });
}

it('hands off one review through separate SDK processes and inboxes', async () => {
  const ctx = await setup({ mcp: true });
  try {
    const submitter = await makeAgent(ctx, 'submitter');
    const reader = await makeAgent(ctx, 'reader');
    expect(submitter.id === reader.id || submitter.token === reader.token).toBe(false);
    const headers = asHuman(ctx.ownerCookie);
    const rooms = await ctx.app.inject({ method: 'GET', url: '/api/rooms', headers });
    expect(rooms.statusCode).toBe(200);
    const work = rooms.json().rooms.find((room: { kind: string }) => room.kind === 'work');
    expect(Boolean(work?.id)).toBe(true);
    const seeded = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers,
      payload: { title: 'Synthetic handoff fixture', reviewRequired: true },
    });
    expect(seeded.statusCode).toBe(201);
    const { task } = seeded.json();
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const endpoint = `${address}/mcp`;

    await inSeparateProcess({
      phase: 'submit',
      endpoint,
      token: submitter.token,
      taskId: task.id,
      roomId: work.id,
    });
    // Awaiting close above proves the submitter has exited; no work output is handed to the reader.
    await inSeparateProcess({ phase: 'ack', endpoint, token: reader.token });

    const ownerRequests = async () => {
      const response = await ctx.app.inject({ method: 'GET', url: '/api/inbox', headers });
      expect(response.statusCode).toBe(200);
      return response
        .json()
        .items.filter((item: { kind: string }) => item.kind === 'review_request')
        .map((item: { id: string; resourceId: string }) => ({
          id: item.id,
          isSeededTask: item.resourceId === task.id,
        }));
    };
    const first = await ownerRequests();
    expect(first).toHaveLength(1);
    expect(first[0]?.isSeededTask).toBe(true);
    expect(await ownerRequests()).toEqual(first);
  } finally {
    await ctx.app.close();
    ctx.db.close();
  }
}, 25_000);
