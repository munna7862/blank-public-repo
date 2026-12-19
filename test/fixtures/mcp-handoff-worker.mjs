import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function requireThat(ok) {
  if (!ok) throw new Error('Handoff assertion failed');
}

async function run({ endpoint, token, phase, taskId, roomId }) {
  const url = new URL(endpoint);
  requireThat(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.pathname === '/mcp' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );
  const client = new Client({ name: 'commonroom-handoff-sdk', version: '1.0.0' });
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    requireThat(!result.isError && result.content[0]?.type === 'text');
    return JSON.parse(result.content[0].text);
  }

  try {
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    if (phase === 'submit') {
      const { tasks } = await call('list_tasks', { state: 'todo' });
      const listed = tasks.find((t) => t.id === taskId);
      requireThat(listed);
      const { task: claimed } = await call('claim_task', { taskId, version: listed.version });
      const generation = claimed.claimGeneration;
      await call('add_evidence', { taskId, generation, body: 'Synthetic evidence for review.' });
      const { task: submitted } = await call('submit_task', { taskId, generation });
      requireThat(submitted.state === 'in_review');
      await call('post_message', { roomId, body: `@reader Review task ${taskId}` });
      return;
    }

    requireThat(phase === 'ack');
    const { items } = await call('check_inbox');
    requireThat(items.length === 1 && items[0].kind === 'mention');
    // This process is not given a task ID; it must discover the work from its own inbox.
    const discovered = /^@reader Review task ([0-9A-HJKMNP-TV-Z]{26})$/.exec(items[0].safeExcerpt);
    requireThat(discovered);
    const { task } = await call('get_task', { taskId: discovered[1] });
    requireThat(
      task.id === discovered[1] && task.state === 'in_review' && task.evidenceRevision > 0,
    );
    await call('ack_inbox', { ids: [items[0].id] });
    const after = await call('check_inbox');
    requireThat(after.items.length === 0);
  } finally {
    await client.close();
  }
}

process.once('message', (input) => {
  // Do not print errors, inputs, results, tokens, or task text to child stdout/stderr.
  run(input).then(
    () => process.disconnect(),
    () => {
      process.exitCode = 1;
      process.disconnect();
    },
  );
});
