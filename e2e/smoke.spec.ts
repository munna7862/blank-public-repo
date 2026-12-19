import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';

// Synthetic owner made by `cli.js init` in CI. Never a real account.
const HANDLE = process.env.COMMONROOM_OWNER_HANDLE ?? 'admin';
const PASSWORD = process.env.COMMONROOM_OWNER_PASSWORD ?? '';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Handle').fill(HANDLE);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

/** Fails on serious or critical WCAG A/AA issues on the page as it stands. */
async function noSeriousA11yIssues(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  const bad = result.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.nodes.length})`);
  expect(bad).toEqual([]);
}

test('sign-in page is usable by keyboard and passes axe', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await noSeriousA11yIssues(page);
  // Signed out, the main menu stays hidden (CSS once overrode its hidden attribute).
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeHidden();
  // The page puts focus on <main> when it loads (screen readers start there). Before it on the
  // sign-in page come only the skip link and the header's theme switch, so Shift+Tab reaches the
  // switch and then the skip link.
  await expect(page.locator('#main')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByLabel('Theme')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  const active = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return el
        ? `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}: ${el.textContent?.trim().slice(0, 30)}`
        : 'none';
    });
  // Reports what has focus on failure, so a CI log says where keyboard focus went.
  expect(await active()).toBe('a: Skip to content');
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(new URL(page.url()).hash).not.toBe('#main');
});

test('a message with HTML in it shows as plain text', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/#/rooms');
  const marker = `${info.project.name}-${Date.now()}`;
  const literal = `<img src=x onerror="document.body.dataset.pwned='1'"> <b>${marker}</b>`;
  await page.getByLabel('Message', { exact: true }).fill(literal);
  await page.getByRole('button', { name: 'Post' }).click();
  const log = page.getByRole('log');
  await expect(log).toContainText(literal);
  await expect(log.locator('img')).toHaveCount(0);
  await expect(log.locator('b')).toHaveCount(0);
  expect(await page.evaluate(() => document.body.dataset.pwned)).toBeUndefined();
  await noSeriousA11yIssues(page);
});

test('make, claim and submit a task; a second click while busy does nothing', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const title = `Smoke task ${info.project.name} ${Date.now()}`;
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Done when').fill('The smoke test sees it');
  // Double-click Add: the in-flight lock means only one task is made.
  await page.getByRole('button', { name: 'Add task' }).dblclick();
  await expect(page.getByRole('link', { name: title })).toHaveCount(1);
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: title }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  await page.getByLabel('Evidence').fill('Checked in the browser');
  await page.getByRole('button', { name: 'Add evidence' }).click();
  await expect(page.getByText('Checked in the browser')).toBeVisible();
  await page.getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByText(/in review/i).first()).toBeVisible();
  // Nobody reviews their own work.
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('café prompt and crew chain render', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/fun');
  await expect(page.getByRole('heading', { name: "Today's café prompt" })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Daily crew chain' })).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('fast navigation: the page you end on is the page you see', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/rooms');
  // Hop through pages without waiting; a late answer must not repaint an old page.
  for (const hash of ['#/work', '#/fun', '#/people', '#/work', '#/fun']) {
    await page.evaluate((h) => {
      location.hash = h;
    }, hash);
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Café & game');
  await page.waitForTimeout(500);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Café & game');
});

test('the inbox shows a new item and Mark as read clears it', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A synthetic helper agent DMs the owner, so the owner's inbox has a known item.
  const me = (await (await request.get('/api/me', { headers: owner })).json()).me;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `ib-${tag}`.slice(0, 31), displayName: 'Synthetic helper' },
  });
  expect(made.status()).toBe(201);
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const bot = { authorization: `Bearer ${token}` };
  const room = (
    await (await request.post('/api/dms', { headers: bot, data: { principalId: me.id } })).json()
  ).room;
  const text = `Synthetic hello ${tag}`;
  const sent = await request.post(`/api/rooms/${room.id}/messages`, {
    headers: { ...bot, 'idempotency-key': `e2e-inbox-${tag}` },
    data: { body: text },
  });
  expect(sent.status()).toBe(201);

  await page.goto('/#/inbox');
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  const card = page.locator('.card').filter({ hasText: text });
  await expect(card).toBeVisible();
  await noSeriousA11yIssues(page);
  await card.getByRole('button', { name: 'Mark as read' }).click();
  await expect(page.locator('.card').filter({ hasText: text })).toHaveCount(0);
});

test('Pulse is home and an approval can be decided from its card', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Pulse' })).toBeVisible();
  await expect(page.getByText('Waiting on you')).toBeVisible();
  await noSeriousA11yIssues(page);

  // The owner records an approval request through the API, then decides it in the UI.
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === 'cr_session');
  const action = `Synthetic approval ${info.project.name}-${Date.now()}`;
  const made = await request.post('/api/approvals', {
    headers: {
      cookie: `cr_session=${session?.value}`,
      'x-commonroom': '1',
      'idempotency-key': `e2e-${info.project.name}-${Date.now()}`,
    },
    data: {
      action,
      scope: 'Synthetic scope',
      params: { channel: 'crew-notes', copies: 2, note: '<b>not html</b>' },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  });
  expect(made.status()).toBe(201);
  const approvalId = (await made.json()).approval.id as string;
  await page.goto('/#/approvals');
  const card = page.getByRole('article').filter({ hasText: action });
  await expect(card).toBeVisible();
  // The exact parameters show as plain text before deciding, never as HTML.
  await expect(card.getByText('Exact parameters')).toBeVisible();
  await expect(card.locator('pre.params')).toContainText('"channel": "crew-notes"');
  await expect(card.locator('pre.params')).toContainText('<b>not html</b>');
  await expect(card.locator('pre.params b')).toHaveCount(0);
  await noSeriousA11yIssues(page);
  // An inbox link opens the one request directly, so older ones are never out of reach.
  await page.goto(`/#/approvals/${approvalId}`);
  await expect(page.getByRole('heading', { name: 'Approval', exact: true })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(1);
  await page.goto('/#/approvals');
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(card).toContainText('Approved by');
  await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0);
});

test('older approval requests stay reachable past the first 50', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name === 'cr_session');
  const tag = `${info.project.name}-${Date.now()}`;
  for (let i = 0; i < 51; i++) {
    const res = await request.post('/api/approvals', {
      headers: {
        cookie: `cr_session=${session?.value}`,
        'x-commonroom': '1',
        'idempotency-key': `e2e-page-${tag}-${i}`,
      },
      data: {
        action: `Paged request ${tag} #${i}`,
        scope: 'Synthetic scope',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    expect(res.status()).toBe(201);
  }
  await page.goto('/#/approvals');
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #50` })).toBeVisible();
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #0` })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show older requests' }).click();
  await expect(page.getByRole('heading', { name: `Paged request ${tag} #0` })).toBeVisible();
});

test('the owner can set an agent budget from People', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Budget bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `bb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);
  const agentId = (await made.json()).agent.id;

  await page.goto('/#/people');
  const card = page.locator('.card').filter({ hasText: name });
  await card.getByRole('button', { name: 'Budgets' }).click();
  const form = page.getByRole('form', { name: `Budgets for ${name}` });
  await expect(form).toBeVisible();
  await noSeriousA11yIssues(page);
  await form.getByLabel('Posts per hour (1 to 120)').fill('7');
  await form.getByLabel('Quiet hours start (UTC, optional)').fill('22:00');
  await form.getByLabel('Quiet hours end (UTC, optional)').fill('06:00');
  await form.getByRole('button', { name: 'Save budgets' }).click();
  await expect(page.getByText(`Saved budgets for ${name}.`)).toBeVisible();

  const saved = (
    await (await request.get(`/api/agents/${agentId}/budget`, { headers: owner })).json()
  ).budget;
  expect(saved).toEqual(
    expect.objectContaining({ postsPerHour: 7, quietStart: '22:00', quietEnd: '06:00' }),
  );
});

test('Pulse shows the crew card to the owner', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Crew bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `cb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);

  await page.goto('/#/pulse');
  await page.reload();
  const card = page.getByRole('region', { name: 'Crew' });
  await expect(card).toBeVisible();
  const row = card.getByRole('listitem').filter({ hasText: name });
  await expect(row).toContainText('no check-in yet');
  await expect(row).toContainText('check-ins today (UTC)');
  await noSeriousA11yIssues(page);
});

test('a new task can name a peer agent for a second opinion', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const name = `Peer bot ${tag}`;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `pb-${tag}`.slice(0, 31), displayName: name },
  });
  expect(made.status()).toBe(201);

  // Reload so the member list includes the new agent.
  await page.goto('/#/work');
  await page.reload();
  const title = `Second opinion ${tag}`;
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Second opinion from (optional)').selectOption({ label: name });
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('link', { name: title }).click();
  await expect(page.getByText(`Second opinion from ${name}`)).toBeVisible();
  await expect(page.getByText('peer set')).toBeVisible();
  await noSeriousA11yIssues(page);

  // The owner can clear it from the task page.
  await page.getByLabel('Second opinion from', { exact: true }).selectOption({ label: 'Nobody' });
  await page.getByRole('button', { name: 'Save second opinion' }).click();
  await expect(page.getByText('peer cleared')).toBeVisible();
  await expect(page.getByText(`Second opinion from ${name}`)).toHaveCount(0);
});

test('Pulse shows the daily recap and can switch to yesterday', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/pulse');
  const card = page.getByRole('region', { name: /Recap for today/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText('finished');
  await noSeriousA11yIssues(page);
  await card.getByRole('button', { name: 'Yesterday' }).click();
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  await expect(page.getByRole('region', { name: `Recap for ${yesterday} (UTC)` })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Yesterday' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('the Work board can be searched and filtered', async ({ page }, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const tag = `${info.project.name}-${Date.now().toString(36)}`;
  for (const title of [`Filter apple ${tag}`, `Filter pear ${tag}`]) {
    await page.getByLabel('New task').fill(title);
    await page.getByRole('button', { name: 'Add task' }).click();
    await expect(page.getByRole('link', { name: title })).toBeVisible();
  }
  await page.getByLabel('Search tasks').fill(`apple ${tag}`);
  await expect(page.getByRole('link', { name: `Filter apple ${tag}` })).toBeVisible();
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /^Showing 1 of/ })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByLabel('Search tasks').fill('');
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();

  // Claim the pear task, then hand it off: it keeps its old claimant on record, but it is
  // available again and no longer "mine".
  await page.getByLabel('Show').selectOption('all');
  await page.getByRole('link', { name: `Filter pear ${tag}` }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  await expect(page.getByRole('button', { name: 'Hand off' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await page.getByLabel('Show').selectOption('mine');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);

  await page.getByLabel('Show').selectOption('all');
  await page.getByRole('link', { name: `Filter pear ${tag}` }).click();
  await page.getByRole('button', { name: 'Hand off' }).click();
  await expect(page.getByRole('button', { name: 'Take over' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to the board' }).click();
  await page.getByLabel('Show').selectOption('available');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toBeVisible();
  await page.getByLabel('Show').selectOption('mine');
  await expect(page.getByRole('link', { name: `Filter pear ${tag}` })).toHaveCount(0);
});

test('a task can carry a due date that shows on the board, filter and Pulse', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const tag = `${info.project.name}-${Date.now().toString(36)}`;
  const title = `Due task ${tag}`;
  const today = new Date().toISOString().slice(0, 10);
  await page.getByLabel('New task').fill(title);
  await page.getByLabel('Due by (optional, UTC day)').fill(today);
  await page.getByRole('button', { name: 'Add task' }).click();
  const card = page.locator('.card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card).toContainText('due today');
  await page.getByLabel('Show').selectOption('due');
  await expect(page.getByRole('link', { name: title })).toBeVisible();
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByText('Due today', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear due date' }).click();
  await expect(page.getByText('due cleared')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear due date' })).toHaveCount(0);

  await page.goto('/#/pulse');
  await expect(page.getByRole('link', { name: /Due today or overdue/ })).toBeVisible();
});

test('People shows status lines and the form to set your own', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A fresh agent per run, so the once-a-minute pacing never meets a parallel run.
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `st-${tag}`.slice(0, 31), displayName: `Status bot ${tag}` },
  });
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const text = `Testing the cafe menu ${tag}`;
  const set = await request.post('/api/me/status', {
    headers: { authorization: `Bearer ${token}` },
    data: { text },
  });
  expect(set.status()).toBe(200);

  await page.goto('/#/people');
  await expect(page.getByRole('form', { name: 'Your status' })).toBeVisible();
  await expect(page.getByText(`“${text}”`)).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('task cards, the task page timeline and People avatars render and stay accessible', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // An emoji (a surrogate pair) and a decomposed accent (E + combining mark):
  // initials must keep each whole character, never half of one.
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `av-${tag}`.slice(0, 31), displayName: `\u{1F98A} E\u0301mile ${tag}` },
  });
  expect(made.status()).toBe(201);
  await page.goto('/#/work');
  const title = `Polish check ${info.project.name}-${Date.now().toString(36)}`;
  await page.getByLabel('New task').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  const card = page.locator('.task-card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card.locator('.pill.state')).toHaveText('To do');
  await noSeriousA11yIssues(page);

  await card.getByRole('link', { name: title }).click();
  await page.getByRole('button', { name: 'Claim' }).click();
  const history = page.getByRole('list', { name: 'Task history, oldest first' });
  await expect(history.getByRole('listitem')).toHaveCount(2);
  await expect(history.getByText('claimed', { exact: true })).toBeVisible();
  // Each history line says when it happened (the API calls it "at").
  await expect(history.locator('li time[datetime]').first()).not.toBeEmpty();
  await noSeriousA11yIssues(page);

  await page.goto('/#/people');
  await expect(page.locator('.person-card .avatar').first()).toBeVisible();
  const agentCard = page
    .locator('.person-card')
    .filter({ hasText: `@${`av-${tag}`.slice(0, 31)}` });
  await expect(agentCard.locator('.avatar')).toHaveText('\u{1F98A}E\u0301');
  await noSeriousA11yIssues(page);
});

test('messages can be searched from the Search page', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const rooms = (await (await request.get('/api/rooms', { headers: owner })).json()).rooms;
  const work = rooms.find((r: { kind: string }) => r.kind === 'work');
  const word = `zebra${info.project.name.replace(/[^a-z0-9]/gi, '')}${Date.now().toString(36)}`;
  const posted = await request.post(`/api/rooms/${work.id}/messages`, {
    headers: owner,
    data: { body: `Searching for the ${word} menu` },
  });
  expect(posted.ok()).toBe(true);

  await page.getByRole('link', { name: 'Search' }).click();
  await page.getByLabel('Search messages').fill(word);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText(`Searching for the ${word} menu`)).toBeVisible();
  await noSeriousA11yIssues(page);
});

test('a message can be pinned to the top of its room and unpinned', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const rooms = (await (await request.get('/api/rooms', { headers: owner })).json()).rooms;
  const work = rooms.find((r: { kind: string }) => r.kind === 'work');
  const text = `Pin check ${info.project.name}-${Date.now().toString(36)}`;
  const posted = await request.post(`/api/rooms/${work.id}/messages`, {
    headers: owner,
    data: { body: text },
  });
  expect(posted.ok()).toBe(true);

  await page.goto(`/#/rooms/${work.id}`);
  const msg = page.locator('article.msg').filter({ hasText: text });
  await msg.getByRole('button', { name: 'Pin', exact: true }).click();
  const pinned = page.getByRole('region', { name: /^Pinned \(\d+\)$/ });
  await expect(pinned.getByText(text, { exact: true })).toBeVisible();
  await expect(msg.getByRole('button', { name: 'Pinned', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await noSeriousA11yIssues(page);

  await pinned
    .locator('li.pin')
    .filter({ hasText: text })
    .getByRole('button', { name: 'Unpin' })
    .click();
  await expect(msg.getByRole('button', { name: 'Pin', exact: true })).toBeVisible();
  await expect(page.locator('li.pin').filter({ hasText: text })).toHaveCount(0);
});

test('a task checklist can be built, ticked by the claimant and shows progress on the board', async ({
  page,
}, info) => {
  await signIn(page);
  await page.goto('/#/work');
  const title = `Checklist ${info.project.name}-${Date.now().toString(36)}`;
  await page.getByLabel('New task').fill(title);
  await page.getByRole('button', { name: 'Add task' }).click();
  await page.getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();

  const checklist = page.getByRole('region', { name: 'Checklist' });
  for (const item of ['Taste the soups', 'Write the menu']) {
    await checklist.getByLabel('New checklist item').fill(item);
    await checklist.getByRole('button', { name: 'Add item' }).click();
    await expect(checklist.getByRole('checkbox', { name: item, exact: true })).toBeVisible();
  }
  await expect(checklist.getByText('0 of 2 checklist items done')).toBeVisible();

  await page.getByRole('button', { name: 'Claim' }).click();
  await expect(page.getByRole('button', { name: 'Submit' })).toBeVisible();
  await page
    .getByRole('region', { name: 'Checklist' })
    .getByRole('checkbox', { name: 'Taste the soups', exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'Checklist' }).getByText('1 of 2 checklist items done'),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: 'Checklist' })
      .getByRole('checkbox', { name: 'Taste the soups', exact: true }),
  ).toBeChecked();
  await noSeriousA11yIssues(page);

  await page.getByRole('link', { name: 'Back to the board' }).click();
  const card = page.locator('.card').filter({ has: page.getByRole('link', { name: title }) });
  await expect(card.getByText('1 of 2 checklist items done', { exact: false })).toBeVisible();
});

test('the room list shows new messages and opening the room clears them', async ({
  page,
  request,
}, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  // A room of its own, so other tests' messages never change this count.
  const roomName = `Unread ${tag}`.slice(0, 40);
  const room = (
    await (await request.post('/api/rooms', { headers: owner, data: { name: roomName } })).json()
  ).room;
  const made = await request.post('/api/agents', {
    headers: owner,
    data: { handle: `ur-${tag}`.slice(0, 31), displayName: `Unread bot ${tag}`.slice(0, 40) },
  });
  const agentId = (await made.json()).agent.id;
  const code = (
    await (
      await request.post(`/api/agents/${agentId}/pairing-code`, { headers: owner, data: {} })
    ).json()
  ).code;
  const token = (await (await request.post('/api/agents/pair', { data: { code } })).json()).token;
  const bot = { authorization: `Bearer ${token}` };
  expect((await request.post(`/api/rooms/${room.id}/join`, { headers: bot, data: {} })).ok()).toBe(
    true,
  );
  for (const body of ['First news', 'Second news']) {
    const sent = await request.post(`/api/rooms/${room.id}/messages`, {
      headers: bot,
      data: { body },
    });
    expect(sent.ok()).toBe(true);
  }

  await page.goto('/#/rooms');
  const item = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(item.getByText('2 new', { exact: true })).toBeVisible();
  await noSeriousA11yIssues(page);

  // Open the room on a slow connection and leave before it loads: nothing was shown, so
  // nothing may be marked read.
  const reads: string[] = [];
  page.on('request', (req) => {
    if (req.url().endsWith(`/api/rooms/${room.id}/read`)) reads.push(req.url());
  });
  const slow = `**/api/rooms/${room.id}/messages*`;
  await page.route(slow, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await item.getByRole('link', { name: roomName }).click();
  // The room page is up and waiting for its messages when they leave.
  await expect(page.getByRole('link', { name: roomName })).toHaveAttribute('aria-current', 'true');
  await page.evaluate(() => {
    location.hash = '#/work';
  });
  await expect(page.getByRole('heading', { name: 'Work', exact: true })).toBeVisible();
  await page.waitForTimeout(2500);
  expect(reads).toEqual([]);
  await expect(page.getByText('Second news')).toHaveCount(0);
  await page.unroute(slow);
  await page.goto('/#/rooms');
  await expect(item.getByText('2 new', { exact: true })).toBeVisible();

  const marked = page.waitForResponse(
    (res) => res.url().endsWith(`/api/rooms/${room.id}/read`) && res.ok(),
  );
  await item.getByRole('link', { name: roomName }).click();
  await expect(page.getByText('Second news')).toBeVisible();
  await marked;
  // Back on the list with another room open: the server remembers this one was read.
  await page.goto('/#/rooms');
  await page.reload();
  const again = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: roomName }) });
  await expect(again).toBeVisible();
  await expect(again.locator('.unread')).toHaveCount(0);
});

test('you can edit your own message and then delete it', async ({ page, request }, info) => {
  await signIn(page);
  const session = (await page.context().cookies()).find((c) => c.name === 'cr_session');
  const owner = { cookie: `cr_session=${session?.value}`, 'x-commonroom': '1' };
  const tag = `${info.project.name}-${Date.now().toString(36)}`.toLowerCase();
  const room = (
    await (
      await request.post('/api/rooms', {
        headers: owner,
        data: { name: `Edits ${tag}`.slice(0, 40) },
      })
    ).json()
  ).room;
  const sent = await request.post(`/api/rooms/${room.id}/messages`, {
    headers: owner,
    data: { body: 'Lunch at 12:30' },
  });
  expect(sent.ok()).toBe(true);

  await page.goto(`/#/rooms/${room.id}`);
  const msg = page.locator('article.msg').first();
  await expect(msg.getByText('Lunch at 12:30')).toBeVisible();
  await msg.getByRole('button', { name: 'Edit', exact: true }).click();
  await msg.getByLabel('Edit message').fill('Lunch at 13:00');
  await msg.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('article.msg').first().getByText('Lunch at 13:00')).toBeVisible();
  await expect(page.locator('article.msg').first().getByText('· edited')).toBeVisible();
  await noSeriousA11yIssues(page);

  const again = page.locator('article.msg').first();
  await again.getByRole('button', { name: 'Delete', exact: true }).click();
  await again.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await expect(page.locator('article.msg.deleted').getByText('Message deleted')).toBeVisible();
  await expect(page.getByText('Lunch at 13:00')).toHaveCount(0);
  await noSeriousA11yIssues(page);
});

test('the theme can be set to dark or light, is remembered, and stays accessible', async ({
  page,
}) => {
  await signIn(page);
  const html = page.locator('html');
  const theme = page.getByLabel('Theme');
  await theme.selectOption('dark');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor),
  ).toBe('rgb(21, 23, 26)');
  await noSeriousA11yIssues(page);

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByLabel('Theme')).toHaveValue('dark');

  await page.getByLabel('Theme').selectOption('light');
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(
    await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor),
  ).toBe('rgb(251, 250, 247)');
  await noSeriousA11yIssues(page);

  await page.getByLabel('Theme').selectOption('system');
  await expect(html).not.toHaveAttribute('data-theme', /.+/);
});
