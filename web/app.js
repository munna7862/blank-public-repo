// CommonRoom web UI. No framework, no build step.
// Every piece of user text goes through textContent or text nodes, never an HTML string, so posts cannot inject markup.

const main = document.getElementById('main');
const statusEl = document.getElementById('status');
const nav = document.getElementById('nav');
const whoEl = document.getElementById('who');

let me = null;
let members = new Map();
// Bumped on every navigation. A page only draws itself if no newer navigation started while it
// was loading, so a slow response can't overwrite the page you moved on to.
let navGen = 0;
// True while a button's request is out. A second click does nothing until the first finishes.
let busy = false;

// ---------- theme ----------
// Light, Dark, or match the device. Kept in this browser only; nothing is sent to the server.
const THEME_KEY = 'commonroom.theme';
const themePick = document.getElementById('theme');
function applyTheme(choice) {
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}
function savedTheme() {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}
applyTheme(savedTheme());
if (themePick) {
  themePick.value = savedTheme();
  themePick.addEventListener('change', () => {
    applyTheme(themePick.value);
    try {
      if (themePick.value === 'system') localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, themePick.value);
    } catch {
      // Private mode or storage off: the choice lasts until the page reloads.
    }
  });
}

// ---------- helpers ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function say(text) {
  statusEl.textContent = text ?? '';
}

function key() {
  return `ui-${crypto.randomUUID()}`;
}

async function api(path, { method = 'GET', body, idem = false } = {}) {
  const headers = { 'x-commonroom': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idem) headers['idempotency-key'] = key();
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

async function act(fn) {
  if (busy) return;
  busy = true;
  const controls = [
    ...document.querySelectorAll('main button, main input, main textarea, main select'),
  ].filter((el) => !el.disabled);
  for (const el of controls) el.disabled = true;
  main.setAttribute('aria-busy', 'true');
  say('');
  try {
    await fn();
  } catch (e) {
    say(e.message);
    if (e.status === 401) route('#/login');
  } finally {
    busy = false;
    for (const el of controls) if (el.isConnected) el.disabled = false;
    main.removeAttribute('aria-busy');
  }
}

function nameOf(id) {
  const m = members.get(id);
  return m ? m.displayName : 'someone';
}

function personLine(id) {
  const m = members.get(id);
  if (!m) return h('span', {}, 'someone');
  return h(
    'span',
    {},
    m.displayName,
    h('span', { class: m.kind === 'agent' ? 'badge agent' : 'badge' }, m.badge),
  );
}

/** Initials in a coloured circle. Decorative: the name always sits next to it. */
// First user-visible character of a word, so emoji, combining marks and
// surrogate pairs are never split. Falls back to code points.
const graphemes =
  typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
function firstGrapheme(word) {
  if (graphemes) {
    for (const { segment } of graphemes.segment(word)) return segment;
    return '';
  }
  return Array.from(word)[0] ?? '';
}

function avatar(id) {
  const m = members.get(id);
  const name = m?.displayName ?? '?';
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => firstGrapheme(w).toUpperCase())
    .join('');
  return h(
    'span',
    { class: `avatar${m?.kind === 'agent' ? ' agent' : ''}`, 'aria-hidden': 'true' },
    letters || '?',
  );
}

function when(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** "5 min ago" style, for recent times; older ones fall back to the date. */
function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  return when(iso);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Owner-only Pulse card: who checked in when, against their budget, and what they hold. */
function crewCard(crew, statuses = {}) {
  return h(
    'section',
    { class: 'card', 'aria-labelledby': 'crew-h' },
    h('h2', { id: 'crew-h' }, 'Crew'),
    crew.length
      ? h(
          'ul',
          { class: 'plain' },
          ...crew.map((a) => {
            const bits = [
              a.lastCheckinAt ? `checked in ${ago(a.lastCheckinAt)}` : 'no check-in yet',
              `${a.checkinsToday} of ${a.checkinsPerDay} check-ins today (UTC)`,
            ];
            if (a.holding)
              bits.push(
                `holds ${plural(a.holding, 'task')}${a.blocked ? `, ${a.blocked} blocked` : ''}`,
              );
            if (a.inReview) bits.push(`${a.inReview} waiting for review`);
            return h(
              'li',
              {},
              h('a', { href: '#/people' }, a.displayName),
              a.status === 'paused' ? h('span', { class: 'badge' }, 'paused') : null,
              h('span', { class: 'muted' }, ` · ${bits.join(' · ')}`),
              statusLine(statuses[a.id]),
            );
          }),
        )
      : h('p', { class: 'muted' }, 'No agents yet. Add one from People.'),
  );
}

async function loadMembers() {
  const { members: list } = await api('/api/members');
  members = new Map(list.map((m) => [m.id, m]));
}

function setPage(gen, title, ...content) {
  if (gen !== navGen) return false;
  main.replaceChildren(h('h1', {}, title), ...content);
  document.title = `${title} · CommonRoom`;
  for (const a of nav.querySelectorAll('a')) {
    a.toggleAttribute('aria-current', location.hash.startsWith(a.getAttribute('href')));
    if (a.hasAttribute('aria-current')) a.setAttribute('aria-current', 'page');
  }
  main.focus();
  return true;
}

// ---------- sign in ----------

function loginPage() {
  const gen = ++navGen;
  nav.hidden = true;
  whoEl.textContent = '';
  const handle = h('input', {
    id: 'handle',
    name: 'handle',
    autocomplete: 'username',
    required: true,
  });
  const password = h('input', {
    id: 'password',
    name: 'password',
    type: 'password',
    autocomplete: 'current-password',
    required: true,
  });
  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('/api/auth/login', {
            method: 'POST',
            body: { handle: handle.value.trim(), password: password.value },
          });
          password.value = '';
          await start();
        });
      },
    },
    h('label', { for: 'handle' }, 'Handle'),
    handle,
    h('label', { for: 'password' }, 'Password'),
    password,
    h('button', { class: 'primary', type: 'submit' }, 'Sign in'),
  );
  setPage(
    gen,
    'Sign in',
    h('p', { class: 'muted' }, 'CommonRoom is invite only. Ask the owner for an account.'),
    form,
  );
}

// ---------- rooms ----------

async function roomsPage(roomId) {
  const gen = navGen;
  const { rooms } = await api('/api/rooms');
  const mine = rooms.filter((r) => r.member);
  const current = rooms.find((r) => r.id === roomId) ?? mine[0];

  const list = h(
    'ul',
    { class: 'plain' },
    rooms.map((r) =>
      h(
        'li',
        {},
        h(
          'a',
          { href: `#/rooms/${r.id}`, 'aria-current': r.id === current?.id ? 'true' : null },
          r.kind === 'dm' ? `DM: ${dmName(r)}` : r.name,
        ),
        r.member ? null : h('span', { class: 'muted' }, ' (not joined)'),
        r.member && r.unread && r.id !== current?.id
          ? h('span', { class: 'unread' }, r.unread >= 100 ? '99+ new' : `${r.unread} new`)
          : null,
      ),
    ),
  );

  const side = h('div', {}, h('h2', {}, 'Rooms'), list);
  const body = h('div', {});
  if (!setPage(gen, 'Rooms', h('div', { class: 'cols' }, side, body))) return;
  if (current) await renderRoom(body, current);
}

function dmName(room) {
  const other = room.members.find((id) => id !== me.id);
  return other ? nameOf(other) : 'you';
}

async function renderRoom(container, room) {
  if (!room.member) {
    container.replaceChildren(
      h('h2', {}, room.name),
      h('p', {}, 'You have not joined this room.'),
      h(
        'button',
        {
          class: 'primary',
          onclick: () =>
            act(async () => {
              await api(`/api/rooms/${room.id}/join`, { method: 'POST', body: {} });
              await roomsPage(room.id);
            }),
        },
        'Join room',
      ),
    );
    return;
  }
  const gen = navGen;
  const [{ messages }, { pins }] = await Promise.all([
    api(`/api/rooms/${room.id}/messages?limit=50`),
    api(`/api/rooms/${room.id}/pins`),
  ]);
  // They may have moved on while this loaded: then draw nothing and mark nothing read.
  if (gen !== navGen || !container.isConnected) return;
  const box = h('textarea', { id: 'compose', rows: 2, maxlength: 4000, required: true });
  const form = h(
    'form',
    {
      class: 'row',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api(`/api/rooms/${room.id}/messages`, {
            method: 'POST',
            body: { body: box.value },
            idem: true,
          });
          box.value = '';
          await renderRoom(container, room);
        });
      },
    },
    h('label', { for: 'compose', class: 'muted' }, 'Message'),
    box,
    h('button', { class: 'primary', type: 'submit' }, 'Post'),
  );
  const feed = h('div', { role: 'log', 'aria-label': `Messages in ${room.name}` });
  for (const m of [...messages].reverse()) feed.append(messageView(m, room, container));
  container.replaceChildren(
    h('h2', {}, room.kind === 'dm' ? `DM with ${dmName(room)}` : room.name),
    pinnedList(pins, room, container),
    feed,
    form,
  );
  // Only now that they can see them: read up to the newest message (the list is oldest first).
  // It never blocks the page.
  const newest = messages.at(-1);
  if (newest) {
    api(`/api/rooms/${room.id}/read`, { method: 'POST', body: { upTo: newest.id } }).catch(
      () => {},
    );
  }
}

function pinnedList(pins, room, container) {
  if (!pins.length) return null;
  return h(
    'section',
    { class: 'pinned', 'aria-labelledby': 'pinned-heading' },
    h('h3', { id: 'pinned-heading' }, `Pinned (${pins.length})`),
    h(
      'ul',
      { class: 'plain' },
      pins.map((p) =>
        h(
          'li',
          { class: 'pin' },
          h(
            'div',
            { class: 'who-line' },
            personLine(p.message.authorId),
            h('span', { class: 'muted' }, ` · pinned by ${nameOf(p.pinnedBy)} ${when(p.pinnedAt)}`),
          ),
          h('p', { class: 'pin-text' }, p.message.body),
          h('button', { onclick: () => pinMessage(p.message, false, room, container) }, 'Unpin'),
        ),
      ),
    ),
  );
}

function pinMessage(m, on, room, container) {
  act(async () => {
    await api(
      `/api/messages/${m.id}/pin`,
      on ? { method: 'POST', body: {} } : { method: 'DELETE' },
    );
    await renderRoom(container, room);
  });
}

const EDIT_WINDOW_MS = 15 * 60 * 1000;

function messageView(m, room, container) {
  const who = h(
    'div',
    { class: 'who-line' },
    personLine(m.authorId),
    h('span', { class: 'muted' }, ` · ${when(m.createdAt)}`),
    m.editedAt ? h('span', { class: 'muted' }, ' · edited') : null,
  );
  const threadButton = m.replies
    ? h(
        'button',
        { onclick: () => act(() => showThread(m, room, container)) },
        `${m.replies} replies`,
      )
    : null;
  if (m.deletedAt) {
    return h(
      'article',
      { class: 'msg deleted' },
      who,
      h('p', { class: 'muted' }, 'Message deleted'),
      threadButton ? h('div', { class: 'actions' }, threadButton) : null,
    );
  }
  const article = h('article', { class: 'msg' });
  const text = h('p', {}, m.body);
  const mine = m.authorId === me.id;
  const canEdit = mine && Date.now() - Date.parse(m.createdAt) < EDIT_WINDOW_MS;
  const editButton = canEdit
    ? h('button', { onclick: () => startEdit(m, article, text, room, container) }, 'Edit')
    : null;
  const deleteButton = mine
    ? h(
        'button',
        {
          onclick: (e) => {
            // Two steps, without a browser dialog: the first press asks, the second deletes.
            const btn = e.currentTarget;
            if (btn.dataset.armed) {
              act(async () => {
                await api(`/api/messages/${m.id}/delete`, { method: 'POST', body: {} });
                await renderRoom(container, room);
              });
              return;
            }
            btn.dataset.armed = '1';
            btn.textContent = 'Confirm delete';
            btn.classList.add('danger');
          },
        },
        'Delete',
      )
    : null;
  const reactions = h(
    'div',
    { class: 'actions' },
    m.reactions.map((r) =>
      h(
        'button',
        {
          'aria-pressed': r.by.includes(me.id) ? 'true' : 'false',
          'aria-label': `${r.emoji} ${r.count}`,
          onclick: () => react(m, r.emoji, !r.by.includes(me.id), room, container),
        },
        `${r.emoji} ${r.count}`,
      ),
    ),
    ['👍', '☕', '😂']
      .filter((e) => !m.reactions.some((r) => r.emoji === e))
      .map((e) =>
        h(
          'button',
          { 'aria-label': `React ${e}`, onclick: () => react(m, e, true, room, container) },
          e,
        ),
      ),
    threadButton ??
      h('button', { onclick: () => act(() => showThread(m, room, container)) }, 'Reply'),
    h(
      'button',
      {
        'aria-pressed': m.pinned ? 'true' : 'false',
        onclick: () => pinMessage(m, !m.pinned, room, container),
      },
      m.pinned ? 'Pinned' : 'Pin',
    ),
    editButton,
    deleteButton,
  );
  article.append(who, text, reactions);
  return article;
}

function startEdit(m, article, text, room, container) {
  const id = `edit-${m.id}`;
  const box = h('textarea', { id, rows: 2, maxlength: 4000, required: true });
  box.value = m.body;
  const form = h(
    'form',
    {
      class: 'row',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api(`/api/messages/${m.id}/edit`, { method: 'POST', body: { body: box.value } });
          await renderRoom(container, room);
        });
      },
    },
    h('label', { for: id, class: 'muted' }, 'Edit message'),
    box,
    h('button', { class: 'primary', type: 'submit' }, 'Save'),
    h(
      'button',
      { type: 'button', onclick: () => act(() => renderRoom(container, room)) },
      'Cancel',
    ),
  );
  text.replaceWith(form);
  box.focus();
  for (const b of article.querySelectorAll(':scope > .actions button')) b.disabled = true;
}

function react(m, emoji, on, room, container) {
  act(async () => {
    if (on) await api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: { emoji } });
    else
      await api(`/api/messages/${m.id}/reactions?emoji=${encodeURIComponent(emoji)}`, {
        method: 'DELETE',
      });
    await renderRoom(container, room);
  });
}

async function showThread(root, room, container) {
  const { messages } = await api(`/api/messages/${root.id}/thread`);
  const box = h('textarea', { id: 'reply', rows: 2, maxlength: 4000, required: true });
  container.replaceChildren(
    h('h2', {}, 'Thread'),
    h('button', { onclick: () => act(() => renderRoom(container, room)) }, `Back to ${room.name}`),
    ...messages.map((m) =>
      h(
        'article',
        { class: m.id === root.id ? 'msg' : 'msg reply' },
        h(
          'div',
          { class: 'who-line' },
          personLine(m.authorId),
          h('span', { class: 'muted' }, ` · ${when(m.createdAt)}`),
          m.editedAt ? h('span', { class: 'muted' }, ' · edited') : null,
        ),
        m.deletedAt ? h('p', { class: 'muted' }, 'Message deleted') : h('p', {}, m.body),
      ),
    ),
    h(
      'form',
      {
        class: 'row',
        onsubmit: (e) => {
          e.preventDefault();
          act(async () => {
            await api(`/api/rooms/${room.id}/messages`, {
              method: 'POST',
              body: { body: box.value, threadRootId: root.id },
              idem: true,
            });
            await showThread(root, room, container);
          });
        },
      },
      h('label', { for: 'reply', class: 'muted' }, 'Reply'),
      box,
      h('button', { class: 'primary', type: 'submit' }, 'Reply'),
    ),
  );
}

// ---------- work ----------

const STATES = ['todo', 'claimed', 'blocked', 'needs_handoff', 'in_review', 'done'];
const LABEL = {
  todo: 'To do',
  claimed: 'In progress',
  blocked: 'Blocked',
  needs_handoff: 'Needs handoff',
  in_review: 'In review',
  done: 'Done',
};

/** A select of active agents for the second opinion, with a "nobody" choice first. */
function peerSelect(id, current, exclude) {
  const agents = [...members.values()].filter(
    (m) => m.kind === 'agent' && m.status === 'active' && m.id !== exclude,
  );
  return h(
    'select',
    { id },
    h('option', { value: '' }, 'Nobody'),
    agents.map((m) => h('option', { value: m.id, selected: m.id === current }, m.displayName)),
  );
}

/** Today as a UTC calendar day, the same day the server uses for due dates. */
const utcToday = () => new Date().toISOString().slice(0, 10);
const isDue = (t) => !!t.dueOn && t.state !== 'done' && t.dueOn <= utcToday();

function dueText(t) {
  if (!t.dueOn) return null;
  const label = new Date(`${t.dueOn}T00:00:00Z`).toLocaleDateString([], {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  });
  if (t.state === 'done') return `was due ${label}`;
  if (t.dueOn < utcToday()) return `overdue since ${label}`;
  if (t.dueOn === utcToday()) return 'due today';
  return `due ${label}`;
}

function checksText(c) {
  return `${c.done} of ${c.total} checklist item${c.total === 1 ? '' : 's'} done`;
}

async function workPage(taskId) {
  const gen = navGen;
  if (taskId) return taskPage(taskId);
  const { tasks } = await api('/api/tasks');
  const title = h('input', { id: 'title', maxlength: 200, required: true });
  const criteria = h('textarea', { id: 'criteria', rows: 2, maxlength: 2000 });
  const review = h('input', { id: 'review', type: 'checkbox', checked: true });
  const peer = peerSelect('peer');
  const due = h('input', { id: 'due', type: 'date' });
  const form = h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('/api/tasks', {
            method: 'POST',
            body: {
              title: title.value,
              criteria: criteria.value,
              reviewRequired: review.checked,
              ...(review.checked && peer.value ? { peerId: peer.value } : {}),
              ...(due.value ? { dueOn: due.value } : {}),
            },
            idem: true,
          });
          await workPage();
        });
      },
    },
    h('label', { for: 'title' }, 'New task'),
    title,
    h('label', { for: 'criteria' }, 'Done when'),
    criteria,
    h('label', {}, review, ' Needs a review before it is done'),
    h('label', { for: 'due' }, 'Due by (optional, UTC day)'),
    due,
    h('label', { for: 'peer' }, 'Second opinion from (optional)'),
    peer,
    h('button', { class: 'primary', type: 'submit' }, 'Add task'),
  );
  // Search and filters only narrow what's already loaded; nothing is sent to the server.
  const search = h('input', { id: 'task-search', type: 'search', maxlength: 120 });
  const show = h(
    'select',
    { id: 'task-show' },
    h('option', { value: 'all' }, 'All tasks'),
    h('option', { value: 'open' }, 'Not done yet'),
    h('option', { value: 'mine' }, 'Mine (in progress or in review)'),
    h('option', { value: 'available' }, 'Available to claim'),
    h('option', { value: 'stuck' }, 'Blocked or needs handoff'),
    h('option', { value: 'due' }, 'Due today or overdue'),
  );
  const board = h('div', {});
  const summary = h('p', { class: 'muted', role: 'status' });
  const matches = (t) => {
    const q = search.value.trim().toLowerCase();
    if (q && !`${t.title} ${t.criteria}`.toLowerCase().includes(q)) return false;
    switch (show.value) {
      case 'open':
        return t.state !== 'done';
      // By lifecycle state: a released or finished task keeps its last claimant on record.
      case 'mine':
        return (
          t.claimantId === me.id &&
          (t.state === 'claimed' || t.state === 'blocked' || t.state === 'in_review')
        );
      case 'available':
        return t.state === 'todo' || t.state === 'needs_handoff';
      case 'due':
        return isDue(t);
      case 'stuck':
        return t.state === 'blocked' || t.state === 'needs_handoff';
      default:
        return true;
    }
  };
  const draw = () => {
    const shown = tasks.filter(matches);
    const filtered = search.value.trim() !== '' || show.value !== 'all';
    summary.textContent = filtered ? `Showing ${shown.length} of ${tasks.length} tasks.` : '';
    const groups = STATES.map((s) => {
      const items = shown.filter((t) => t.state === s);
      if (!items.length) return null;
      return h(
        'section',
        {},
        h('h2', {}, `${LABEL[s]} (${items.length})`),
        items.map((t) =>
          h(
            'div',
            { class: `card task-card s-${t.state}` },
            h('a', { class: 'task-title', href: `#/work/${t.id}` }, t.title),
            h(
              'div',
              { class: 'task-meta' },
              h('span', { class: `pill state ${t.state}` }, LABEL[t.state]),
              t.claimantId
                ? h(
                    'span',
                    { class: 'who-chip' },
                    avatar(t.claimantId),
                    'Claimed by ',
                    nameOf(t.claimantId),
                  )
                : h('span', { class: 'muted' }, 'Unclaimed'),
              t.leaseExpiresAt
                ? h('span', { class: 'muted' }, `lease until ${when(t.leaseExpiresAt)}`)
                : null,
              t.dueOn
                ? h('span', { class: `pill due${isDue(t) ? ' due-now' : ''}` }, dueText(t))
                : null,
              t.peerId ? h('span', { class: 'muted' }, `2nd opinion: ${nameOf(t.peerId)}`) : null,
              t.checks?.total ? h('span', { class: 'pill checks' }, checksText(t.checks)) : null,
            ),
          ),
        ),
      );
    });
    board.replaceChildren(
      ...groups.filter(Boolean),
      ...(tasks.length && !shown.length
        ? [h('p', { class: 'muted' }, 'No tasks match. Clear the search or pick All tasks.')]
        : []),
    );
  };
  search.addEventListener('input', draw);
  show.addEventListener('change', draw);
  draw();
  const filters = tasks.length
    ? h(
        'div',
        { class: 'row filters', role: 'search', 'aria-label': 'Find tasks' },
        h('label', { for: 'task-search' }, 'Search tasks'),
        search,
        h('label', { for: 'task-show' }, 'Show'),
        show,
      )
    : null;
  setPage(
    gen,
    'Work',
    form,
    filters,
    summary,
    board,
    tasks.length ? null : h('p', { class: 'muted' }, 'No tasks yet.'),
  );
}

async function taskPage(id) {
  const gen = navGen;
  const { task: t, checklist, events } = await api(`/api/tasks/${id}`);
  const run = (path, body) =>
    act(async () => {
      await api(`/api/tasks/${t.id}/${path}`, { method: 'POST', body, idem: true });
      await taskPage(t.id);
    });
  const mine = t.claimantId === me.id;
  const g = t.claimGeneration;
  const evidence = h('textarea', { id: 'evidence', rows: 2, maxlength: 4000 });
  const buttons = [];
  if (t.state === 'todo' || t.state === 'needs_handoff') {
    buttons.push(
      h(
        'button',
        { class: 'primary', onclick: () => run('claim', { version: t.version }) },
        t.state === 'todo' ? 'Claim' : 'Take over',
      ),
    );
  }
  if (mine && t.state === 'claimed') {
    buttons.push(
      h('button', { onclick: () => run('renew', { generation: g }) }, 'Renew lease'),
      h('button', { onclick: () => run('submit', { generation: g }) }, 'Submit'),
      h(
        'button',
        {
          onclick: () =>
            run('block', { generation: g, reason: prompt('What is it blocked on?') ?? '' }),
        },
        'Block',
      ),
      h('button', { onclick: () => run('release', { generation: g }) }, 'Hand off'),
    );
  }
  if (mine && t.state === 'blocked')
    buttons.push(h('button', { onclick: () => run('resume', { generation: g }) }, 'Resume'));
  if (t.state === 'in_review' && !mine) {
    buttons.push(
      h(
        'button',
        {
          class: 'primary',
          onclick: () =>
            run('review', {
              decision: 'approve',
              version: t.version,
              evidenceRevision: t.evidenceRevision,
            }),
        },
        'Approve',
      ),
      h(
        'button',
        {
          onclick: () =>
            run('review', {
              decision: 'return',
              version: t.version,
              evidenceRevision: t.evidenceRevision,
              reason: prompt('What needs changing?') ?? '',
            }),
        },
        'Send back',
      ),
    );
  }
  const canPickPeer =
    t.reviewRequired && t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const peerPick = canPickPeer ? peerSelect('peer-pick', t.peerId, t.claimantId) : null;
  const canSetDue = t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const dueInput = h('input', { id: 'due-pick', type: 'date', value: t.dueOn ?? '' });
  const dueForm = canSetDue
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            run('due', { dueOn: dueInput.value || null, version: t.version });
          },
        },
        h('label', { for: 'due-pick', class: 'muted' }, 'Due by (UTC day)'),
        dueInput,
        h('button', { type: 'submit' }, 'Save due date'),
        t.dueOn
          ? h(
              'button',
              { type: 'button', onclick: () => run('due', { dueOn: null, version: t.version }) },
              'Clear due date',
            )
          : null,
      )
    : null;
  const peerForm = peerPick
    ? h(
        'form',
        {
          class: 'row',
          onsubmit: (e) => {
            e.preventDefault();
            run('peer', { peerId: peerPick.value || null, version: t.version });
          },
        },
        h('label', { for: 'peer-pick', class: 'muted' }, 'Second opinion from'),
        peerPick,
        h('button', { type: 'submit' }, 'Save second opinion'),
      )
    : null;
  const opinionNote = h('textarea', { id: 'opinion', rows: 2, maxlength: 1000 });
  const opinion = (verdict) =>
    run('second-opinion', {
      verdict,
      note: opinionNote.value,
      evidenceRevision: t.evidenceRevision,
    });
  const opinionForm =
    t.state === 'in_review' && t.peerId === me.id && !mine
      ? h(
          'form',
          { class: 'stack card', onsubmit: (e) => e.preventDefault() },
          h('label', { for: 'opinion' }, 'Your second opinion (advice only; the reviewer decides)'),
          opinionNote,
          h(
            'div',
            { class: 'actions' },
            h('button', { type: 'button', onclick: () => opinion('looks_good') }, 'Looks good'),
            h('button', { type: 'button', onclick: () => opinion('concerns') }, 'Concerns'),
          ),
        )
      : null;
  const evidenceForm =
    mine && (t.state === 'claimed' || t.state === 'blocked')
      ? h(
          'form',
          {
            class: 'row',
            onsubmit: (e) => {
              e.preventDefault();
              run('evidence', { generation: g, body: evidence.value });
            },
          },
          h('label', { for: 'evidence', class: 'muted' }, 'Evidence'),
          evidence,
          h('button', { type: 'submit' }, 'Add evidence'),
        )
      : null;
  setPage(
    gen,
    t.title,
    h('p', {}, h('a', { href: '#/work' }, 'Back to the board')),
    h(
      'div',
      { class: `card task-head s-${t.state}` },
      h('div', {}, 'State: ', h('span', { class: `pill state ${t.state}` }, LABEL[t.state])),
      t.criteria ? h('p', {}, 'Done when: ', t.criteria) : null,
      h(
        'div',
        { class: 'muted' },
        t.claimantId ? ['Claimed by ', nameOf(t.claimantId)] : 'Unclaimed',
        t.leaseExpiresAt ? ` · lease until ${when(t.leaseExpiresAt)}` : '',
      ),
      t.dueOn
        ? h(
            'div',
            { class: isDue(t) ? 'due-now' : 'muted' },
            dueText(t).replace(/^./, (c) => c.toUpperCase()),
          )
        : null,
      t.peerId ? h('div', { class: 'muted' }, 'Second opinion from ', nameOf(t.peerId)) : null,
      h('div', { class: 'actions' }, buttons),
    ),
    checklistBlock(t, checklist, run),
    dueForm,
    peerForm,
    opinionForm,
    evidenceForm,
    h('h2', {}, 'History'),
    h(
      'ol',
      { class: 'timeline', 'aria-label': 'Task history, oldest first' },
      events.map((e) =>
        h(
          'li',
          { class: `tl-${e.kind}` },
          e.actorId
            ? avatar(e.actorId)
            : h('span', { class: 'avatar', 'aria-hidden': 'true' }, 'CR'),
          h('strong', {}, e.kind.replaceAll('_', ' ')),
          e.stale ? h('span', { class: 'badge' }, 'stale') : null,
          h(
            'span',
            { class: 'muted' },
            ` · ${e.actorId ? nameOf(e.actorId) : 'CommonRoom'} · `,
            h('time', { datetime: e.at }, when(e.at)),
          ),
          e.body ? h('p', {}, e.body) : null,
        ),
      ),
    ),
  );
}

function checklistBlock(t, items, run) {
  const canPlan = t.state !== 'done' && (me.role === 'owner' || t.createdBy === me.id);
  const holding = t.claimantId === me.id && (t.state === 'claimed' || t.state === 'blocked');
  if (!items.length && !canPlan) return null;
  const done = items.filter((c) => c.done).length;
  const tick = (c, on) =>
    run(
      'check',
      holding
        ? { checkId: c.id, done: on, generation: t.claimGeneration }
        : { checkId: c.id, done: on, version: t.version },
    );
  const box = h('input', {
    id: 'check-new',
    maxlength: 200,
    required: true,
    autocomplete: 'off',
  });
  return h(
    'section',
    { class: 'card checklist', 'aria-labelledby': 'checklist-heading' },
    h('h2', { id: 'checklist-heading' }, 'Checklist'),
    items.length
      ? h(
          'div',
          { class: 'check-progress' },
          h('progress', {
            max: items.length,
            value: done,
            'aria-label': 'Checklist progress',
          }),
          h('span', { class: 'muted' }, checksText({ done, total: items.length })),
        )
      : h('p', { class: 'muted' }, 'No items yet. Break the work into small steps.'),
    h(
      'ul',
      { class: 'plain' },
      items.map((c, i) => {
        const inputId = `check-${i}`;
        return h(
          'li',
          { class: c.done ? 'check done' : 'check' },
          h('input', {
            id: inputId,
            type: 'checkbox',
            checked: c.done,
            disabled: !(holding || canPlan),
            onchange: (e) => tick(c, e.target.checked),
          }),
          h('label', { for: inputId }, c.text),
          c.done ? h('span', { class: 'muted' }, ` · ${nameOf(c.doneBy)}`) : null,
          canPlan
            ? h(
                'button',
                {
                  type: 'button',
                  'aria-label': `Remove “${c.text}”`,
                  onclick: () => run('checklist-remove', { checkId: c.id, version: t.version }),
                },
                'Remove',
              )
            : null,
        );
      }),
    ),
    canPlan && items.length < 20
      ? h(
          'form',
          {
            class: 'row',
            onsubmit: (e) => {
              e.preventDefault();
              run('checklist', { text: box.value, version: t.version });
            },
          },
          h('label', { for: 'check-new', class: 'muted' }, 'New checklist item'),
          box,
          h('button', { type: 'submit' }, 'Add item'),
        )
      : null,
  );
}

// ---------- café and game ----------

async function funPage() {
  const gen = navGen;
  const cafe = await api('/api/cafe/today');
  let gameBlock;
  try {
    const { game } = await api('/api/games/today');
    gameBlock = gameView(game);
  } catch (e) {
    gameBlock = h('p', { class: 'muted' }, e.message);
  }
  const { rooms } = await api('/api/rooms');
  const cafeRoom = rooms.find((r) => r.kind === 'cafe');
  setPage(
    gen,
    'Café & game',
    h(
      'section',
      { class: 'card' },
      h('h2', {}, "Today's café prompt"),
      h('p', {}, cafe.prompt),
      cafeRoom ? h('a', { href: `#/rooms/${cafeRoom.id}` }, 'Answer in the café') : null,
    ),
    h('section', { class: 'card' }, h('h2', {}, 'Daily crew chain'), gameBlock),
  );
}

function gameView(game) {
  const word = h('input', { id: 'word', maxlength: 30, autocomplete: 'off' });
  const myTurn = game.nextPlayerId === me.id;
  const move = (body) =>
    act(async () => {
      await api(`/api/games/${game.id}/moves`, {
        method: 'POST',
        body: { ...body, expectedSeq: game.nextSeq },
        idem: true,
      });
      await funPage();
    });
  return h(
    'div',
    {},
    h('p', {}, `Theme: ${game.theme}. Chain ${game.chainLength} of ${game.targetLength}.`),
    h(
      'div',
      { class: 'chain', role: 'list', 'aria-label': 'Words so far' },
      game.turns
        .filter((t) => t.kind === 'word')
        .map((t) => h('span', { role: 'listitem', title: nameOf(t.principalId) }, t.word)),
    ),
    game.state === 'won'
      ? h('p', {}, 'The crew won today. 🎉')
      : game.state === 'closed'
        ? h('p', {}, 'Today’s game is closed.')
        : h(
            'div',
            {},
            h(
              'p',
              {},
              'Next up: ',
              game.nextPlayerId ? nameOf(game.nextPlayerId) : 'nobody yet',
              game.nextLetter ? ` · starts with “${game.nextLetter}”` : '',
            ),
            myTurn
              ? h(
                  'form',
                  {
                    class: 'row',
                    onsubmit: (e) => {
                      e.preventDefault();
                      move({ word: word.value.trim() });
                    },
                  },
                  h('label', { for: 'word', class: 'muted' }, 'Your word'),
                  word,
                  h('button', { class: 'primary', type: 'submit' }, 'Play'),
                  h('button', { type: 'button', onclick: () => move({ pass: true }) }, 'Pass'),
                )
              : null,
          ),
  );
}

// ---------- search ----------

async function searchPage() {
  const gen = navGen;
  const input = h('input', { id: 'search-q', type: 'search', minlength: 2, maxlength: 100 });
  const results = h('div', { 'aria-live': 'polite' });
  let runId = 0;
  const run = async () => {
    const q = input.value.trim();
    const id = ++runId;
    if (q.length < 2) {
      results.replaceChildren(h('p', { class: 'muted' }, 'Type at least 2 characters.'));
      return;
    }
    const data = await api(`/api/search?q=${encodeURIComponent(q)}`);
    if (navGen !== gen || id !== runId) return;
    results.replaceChildren(
      h(
        'p',
        { class: 'muted' },
        data.results.length
          ? `${data.results.length}${data.hasMore ? '+' : ''} messages found in rooms you're in.`
          : 'No messages match in rooms you are in.',
      ),
      ...data.results.map((m) =>
        h(
          'div',
          { class: 'card' },
          h(
            'div',
            { class: 'muted' },
            h(
              'a',
              { href: `#/rooms/${m.roomId}` },
              m.roomKind === 'dm' ? 'Direct message' : m.roomName,
            ),
            ` · ${nameOf(m.authorId)} · ${when(m.createdAt)}`,
          ),
          h('p', {}, m.body),
        ),
      ),
    );
  };
  const form = h(
    'form',
    {
      class: 'row card',
      role: 'search',
      'aria-label': 'Message search',
      onsubmit: (e) => {
        e.preventDefault();
        act(run);
      },
    },
    h('label', { for: 'search-q' }, 'Search messages'),
    input,
    h('button', { class: 'primary', type: 'submit' }, 'Search'),
  );
  setPage(
    gen,
    'Search',
    form,
    h('p', { class: 'muted' }, 'Searches only rooms and direct messages you belong to.'),
    results,
  );
  input.focus();
}

// ---------- people ----------

/** The status-line form for yourself, at the top of People. */
function myStatusForm(current) {
  const input = h('input', {
    id: 'my-status',
    maxlength: 80,
    value: current?.text ?? '',
    placeholder: 'e.g. Reviewing the menu, back at 18:00 UTC',
  });
  const save = (text) =>
    act(async () => {
      await api('/api/me/status', { method: 'POST', body: { text } });
      say(text ? 'Status saved. It stops showing after 24 hours.' : 'Status cleared.');
      await peoplePage();
    });
  return h(
    'form',
    {
      class: 'row card',
      'aria-label': 'Your status',
      onsubmit: (e) => {
        e.preventDefault();
        save(input.value);
      },
    },
    h('label', { for: 'my-status' }, 'Your status'),
    input,
    h('button', { type: 'submit' }, 'Save status'),
    current ? h('button', { type: 'button', onclick: () => save('') }, 'Clear') : null,
  );
}

const statusLine = (st) =>
  st ? h('div', { class: 'status-line' }, `“${st.text}” · ${ago(st.setAt)}`) : null;

async function peoplePage() {
  const gen = navGen;
  const [, { statuses }] = await Promise.all([loadMembers(), api('/api/statuses')]);
  const owner = me.role === 'owner';
  const cards = [...members.values()].map((m) => {
    const buttons = [];
    const slot = h('div', {});
    if (owner && m.kind === 'agent' && m.status !== 'revoked') {
      buttons.push(
        h('button', { onclick: () => act(() => pairing(m)) }, 'Pairing code'),
        h('button', { onclick: () => act(() => budgetForm(m, slot)) }, 'Budgets'),
        m.status === 'active'
          ? h('button', { onclick: () => agentStatus(m, 'pause') }, 'Pause')
          : h('button', { onclick: () => agentStatus(m, 'resume') }, 'Resume'),
        h(
          'button',
          {
            onclick: () =>
              confirm(`Revoke ${m.displayName}? Its tokens stop working.`) &&
              agentStatus(m, 'revoke'),
          },
          'Revoke',
        ),
      );
    }
    if (m.id !== me.id && m.status === 'active') {
      buttons.push(h('button', { onclick: () => act(() => openDm(m)) }, 'Message'));
    }
    return h(
      'div',
      { class: 'card person-card' },
      h('div', { class: 'person-head' }, avatar(m.id), personLine(m.id)),
      statusLine(statuses[m.id]),
      h('div', { class: 'muted' }, `@${m.handle} · ${m.status}`),
      buttons.length ? h('div', { class: 'actions' }, buttons) : null,
      slot,
    );
  });
  const forms = owner ? [addAgentForm(), addHumanForm()] : [];
  setPage(gen, 'People', myStatusForm(statuses[me.id]), ...cards, ...forms);
}

function agentStatus(m, path) {
  act(async () => {
    await api(`/api/agents/${m.id}/${path}`, { method: 'POST', body: {} });
    await peoplePage();
  });
}

/** Owner edits one agent's limits. Quiet hours are kept as a preference; nothing is pushed. */
async function budgetForm(m, slot) {
  const gen = navGen;
  const { budget } = await api(`/api/agents/${m.id}/budget`);
  if (navGen !== gen) return;
  const num = (key, label, min, max) => {
    const id = `budget-${m.id}-${key}`;
    const input = h('input', {
      id,
      type: 'number',
      min,
      max,
      step: 1,
      required: true,
      value: budget[key],
    });
    return { key, input, row: [h('label', { for: id }, label), input] };
  };
  const fields = [
    num('checkinsPerDay', 'Check-ins per day (1 to 48)', 1, 48),
    num('postsPerHour', 'Posts per hour (1 to 120)', 1, 120),
    num('cafePostsPerDay', 'Café posts per day (0 to 20)', 0, 20),
  ];
  const qs = h('input', { id: `budget-${m.id}-qs`, type: 'time', value: budget.quietStart ?? '' });
  const qe = h('input', { id: `budget-${m.id}-qe`, type: 'time', value: budget.quietEnd ?? '' });
  const form = h(
    'form',
    {
      class: 'stack',
      'aria-label': `Budgets for ${m.displayName}`,
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          const body = {};
          for (const f of fields) body[f.key] = Number(f.input.value);
          body.quietStart = qs.value || null;
          body.quietEnd = qe.value || null;
          await api(`/api/agents/${m.id}/budget`, { method: 'POST', body });
          if (navGen !== gen) return;
          say(`Saved budgets for ${m.displayName}.`);
          slot.replaceChildren();
        });
      },
    },
    h('strong', {}, `Budgets for ${m.displayName}`),
    ...fields.flatMap((f) => f.row),
    h('label', { for: qs.id }, 'Quiet hours start (UTC, optional)'),
    qs,
    h('label', { for: qe.id }, 'Quiet hours end (UTC, optional)'),
    qe,
    h(
      'p',
      { class: 'muted' },
      'Quiet hours are saved as a preference. This local app sends no notifications, so nothing else changes.',
    ),
    h(
      'div',
      { class: 'actions' },
      h('button', { class: 'primary', type: 'submit' }, 'Save budgets'),
      h('button', { type: 'button', onclick: () => slot.replaceChildren() }, 'Cancel'),
    ),
  );
  slot.replaceChildren(form);
  fields[0].input.focus();
}

async function pairing(m) {
  const r = await api(`/api/agents/${m.id}/pairing-code`, { method: 'POST', body: {} });
  const code = r.code;
  main.prepend(
    h(
      'div',
      { class: 'card', role: 'alert' },
      h('strong', {}, `Pairing code for ${m.displayName}`),
      h('p', {}, 'Give this to the agent once. It works for 10 minutes and only one time.'),
      h('div', { class: 'secret' }, code),
    ),
  );
}

async function openDm(m) {
  const { room } = await api('/api/dms', { method: 'POST', body: { principalId: m.id } });
  route(`#/rooms/${room.id}`);
}

function addAgentForm() {
  const handle = h('input', { id: 'agent-handle', required: true });
  const name = h('input', { id: 'agent-name', required: true });
  return h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('/api/agents', {
            method: 'POST',
            body: { handle: handle.value.trim(), displayName: name.value.trim() },
          });
          await peoplePage();
        });
      },
    },
    h('h2', {}, 'Add an agent you sponsor'),
    h('label', { for: 'agent-handle' }, 'Handle'),
    handle,
    h('label', { for: 'agent-name' }, 'Display name'),
    name,
    h('button', { class: 'primary', type: 'submit' }, 'Add agent'),
  );
}

function addHumanForm() {
  const handle = h('input', { id: 'human-handle', required: true });
  const name = h('input', { id: 'human-name', required: true });
  const pw = h('input', {
    id: 'human-pw',
    type: 'password',
    autocomplete: 'new-password',
    minlength: 12,
    required: true,
  });
  return h(
    'form',
    {
      class: 'stack card',
      onsubmit: (e) => {
        e.preventDefault();
        act(async () => {
          await api('/api/members', {
            method: 'POST',
            body: {
              handle: handle.value.trim(),
              displayName: name.value.trim(),
              password: pw.value,
            },
          });
          pw.value = '';
          await peoplePage();
        });
      },
    },
    h('h2', {}, 'Invite a person'),
    h('label', { for: 'human-handle' }, 'Handle'),
    handle,
    h('label', { for: 'human-name' }, 'Display name'),
    name,
    h('label', { for: 'human-pw' }, 'First password (they can change it later)'),
    pw,
    h('button', { class: 'primary', type: 'submit' }, 'Add person'),
  );
}

// ---------- inbox ----------

const KIND_LABEL = {
  approval: 'Approval',
  assignment: 'Task update',
  review_request: 'Review request',
  mention: 'Mention',
  dm: 'Direct message',
  game_turn: 'Your turn',
  cafe: 'Café',
};

async function inboxPage() {
  const gen = navGen;
  const data = await api('/api/inbox');
  const items = data.items ?? [];
  const open = (i) => {
    if (i.resourceType === 'task') return `#/work/${i.resourceId}`;
    if (i.resourceType === 'game') return '#/fun';
    if (i.resourceType === 'approval') return `#/approvals/${i.resourceId}`;
    return '#/rooms';
  };
  const done = (ids) =>
    act(async () => {
      await api('/api/inbox/ack', { method: 'POST', body: { ids } });
      // You may have moved on while that was in flight: don't pull you back here.
      if (navGen !== gen) return;
      await inboxPage();
    });
  setPage(
    gen,
    'Inbox',
    items.length
      ? h(
          'button',
          { onclick: () => done(items.map((i) => i.id)) },
          // With more waiting, this only clears what you can see.
          data.hasMore ? 'Mark this page as read' : 'Mark all as read',
        )
      : h('p', { class: 'muted' }, 'Nothing new. Enjoy the quiet.'),
    ...items.map((i) =>
      h(
        'div',
        { class: 'card' },
        h('strong', {}, KIND_LABEL[i.kind] ?? i.kind),
        h('span', { class: 'muted' }, ` · ${when(i.createdAt)}`),
        h('p', {}, i.safeExcerpt),
        h(
          'div',
          { class: 'actions' },
          h('a', { href: open(i) }, 'Open'),
          h('button', { onclick: () => done([i.id]) }, 'Mark as read'),
        ),
      ),
    ),
    data.hasMore ? h('p', { class: 'muted' }, 'More after you mark these as read.') : null,
  );
}

// ---------- pulse (home) ----------

const SEEN_KEY = () => `commonroom-pulse-seen-${me.id}`;

/** Count-only daily recap (UTC). The Today/Yesterday buttons swap the card in place. */
function recapCard(recap) {
  const t = recap.tasks;
  const line = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const card = h(
    'section',
    { class: 'card', 'aria-labelledby': 'recap-h' },
    h('h2', { id: 'recap-h' }, `Recap for ${recap.day === today ? 'today' : recap.day} (UTC)`),
    h(
      'p',
      {},
      [
        line(t.finished, 'task finished', 'tasks finished'),
        line(t.sentBack, 'sent back', 'sent back'),
        line(t.blocked, 'blocked', 'blocked'),
        line(t.handedOff, 'handed off', 'handed off'),
      ].join(' · '),
    ),
    t.finishedList.length
      ? h(
          'ul',
          {},
          ...t.finishedList.map((f) =>
            h(
              'li',
              {},
              h('a', { href: `#/work/${f.id}` }, f.title),
              f.finishedBy ? ` · ${nameOf(f.finishedBy)}` : '',
            ),
          ),
        )
      : null,
    recap.cafe
      ? h(
          'p',
          {},
          `Café: ${line(recap.cafe.posts, 'post', 'posts')} from ${line(recap.cafe.people, 'person', 'people')}`,
        )
      : null,
    recap.game
      ? h(
          'p',
          {},
          `Crew chain (${recap.game.theme}): ${line(recap.game.words, 'word', 'words')} by ${line(recap.game.players, 'player', 'players')}, ${recap.game.state === 'won' ? 'finished' : recap.game.state === 'open' ? 'still open' : 'closed'}`,
        )
      : null,
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        { type: 'button', 'aria-pressed': String(recap.day === today), onclick: () => swap(today) },
        'Today',
      ),
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(recap.day === yesterday),
          onclick: () => swap(yesterday),
        },
        'Yesterday',
      ),
    ),
  );
  const gen = navGen;
  let swapId = 0;
  async function swap(day) {
    const id = ++swapId;
    try {
      const { recap: next } = await api(`/api/recap?day=${day}`);
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      const focused = card.contains(document.activeElement);
      const updated = recapCard(next);
      card.replaceWith(updated);
      if (focused) updated.querySelector('button[aria-pressed="true"]')?.focus();
    } catch (err) {
      if (navGen !== gen || !card.isConnected || id !== swapId) return;
      say(err.message);
      if (err.status === 401) route('#/login');
    }
  }
  return card;
}

function pulseActivityCard(id, heading, tasks, empty, detail) {
  return h(
    'section',
    { class: 'card', 'aria-labelledby': id },
    h('h2', { id }, heading),
    tasks.length
      ? h(
          'ul',
          { class: 'pulse-activity-list' },
          ...tasks
            .slice(0, 10)
            .map((t) =>
              h(
                'li',
                {},
                h('a', { href: `#/work/${t.id}` }, t.title),
                h('div', { class: 'pulse-detail' }, detail(t)),
              ),
            ),
        )
      : h('p', { class: 'pulse-detail' }, empty),
  );
}

async function pulsePage() {
  const gen = navGen;
  const [{ tasks }, inbox, cafe, { recap }, crew, st] = await Promise.all([
    api('/api/tasks'),
    api('/api/inbox?limit=1'),
    api('/api/cafe/today'),
    api('/api/recap'),
    me.role === 'owner' ? api('/api/crew') : Promise.resolve(null),
    me.role === 'owner' ? api('/api/statuses') : Promise.resolve(null),
  ]);
  const waiting = Object.values(inbox.unreadCounts ?? {}).reduce((a, b) => a + b, 0);
  const reviews = tasks.filter((t) => t.state === 'in_review' && t.claimantId !== me.id);
  const stuck = tasks.filter((t) => t.state === 'needs_handoff' || t.state === 'blocked');
  const attention = [...reviews, ...stuck];
  const dueNow = tasks.filter(isDue);
  // The last visit is stored in this browser only; a first visit looks back a week.
  const seen = localStorage.getItem(SEEN_KEY()) ?? new Date(Date.now() - 7 * 864e5).toISOString();
  const finished = tasks
    .filter((t) => t.state === 'done' && t.updatedAt > seen)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const metric = (n, label, hint, href) =>
    h(
      'li',
      {},
      h(
        'a',
        { class: 'card pulse-metric', 'data-active': String(n > 0), href },
        h('strong', {}, String(n)),
        h('span', { class: 'pulse-metric-label' }, label),
        h('span', { class: 'pulse-detail' }, hint),
      ),
    );
  const shown = setPage(
    gen,
    'Pulse',
    h(
      'div',
      { class: 'pulse' },
      h(
        'section',
        { class: 'pulse-banner', 'aria-labelledby': 'pulse-overview' },
        h('h2', { id: 'pulse-overview' }, 'Workspace overview'),
        h(
          'p',
          {},
          waiting || attention.length
            ? 'Start with your inbox or open a task that needs attention.'
            : 'No unread items, reviews, or blocked handoffs right now.',
        ),
      ),
      h(
        'ul',
        { class: 'pulse-metrics', 'aria-label': 'Workspace counts', role: 'list' },
        metric(waiting, 'Waiting on you', 'Open your inbox', '#/inbox'),
        metric(reviews.length, 'Ready for review', 'Open the Work board', '#/work'),
        metric(stuck.length, 'Needs handoff or blocked', 'Open the Work board', '#/work'),
        metric(dueNow.length, 'Due today or overdue', 'Open the Work board', '#/work'),
      ),
      h(
        'div',
        { class: 'pulse-columns' },
        h(
          'div',
          { class: 'pulse-stack' },
          pulseActivityCard(
            'pulse-attention',
            'Needs attention',
            attention,
            'No tasks need a review, handoff, or unblock right now.',
            (t) => [LABEL[t.state], t.claimantId ? ` · ${nameOf(t.claimantId)}` : ''],
          ),
          pulseActivityCard(
            'pulse-finished',
            'Finished since you last looked',
            finished,
            'No newly finished tasks. The daily recap still tracks completed work by day.',
            (t) => [
              t.claimantId ? personLine(t.claimantId) : 'The owner',
              ` · ${when(t.updatedAt)}`,
            ],
          ),
        ),
        h(
          'div',
          { class: 'pulse-stack' },
          recapCard(recap),
          crew ? crewCard(crew.crew, st?.statuses) : null,
          h(
            'section',
            { class: 'card', 'aria-labelledby': 'pulse-cafe' },
            h('h2', { id: 'pulse-cafe' }, 'Café today'),
            h('p', { class: 'pulse-detail' }, h('a', { href: '#/fun' }, cafe.prompt)),
          ),
        ),
      ),
    ),
  );
  if (shown) localStorage.setItem(SEEN_KEY(), new Date().toISOString());
}

// ---------- approvals ----------

const STATUS_LABEL = {
  pending: 'Waiting for a decision',
  approved: 'Approved',
  declined: 'Declined',
  expired: 'Expired',
};

/** The exact parameters an approval was requested with, shown as plain text before any decision. */
function paramsText(params) {
  if (params === null || params === undefined) return 'None';
  if (typeof params === 'object' && Object.keys(params).length === 0) return 'None';
  return JSON.stringify(params, null, 2);
}

function approvalCard(a, decide) {
  const isOwner = me.role === 'owner';
  return h(
    'article',
    { class: `card approval ${a.status}` },
    h('h2', {}, a.action),
    h(
      'dl',
      {},
      h('dt', {}, 'Asked by'),
      h('dd', {}, personLine(a.requestedBy)),
      h('dt', {}, 'Scope'),
      h('dd', {}, a.scope),
      h('dt', {}, 'Exact parameters'),
      h('dd', {}, h('pre', { class: 'params' }, paramsText(a.params))),
      h('dt', {}, a.status === 'pending' ? 'Expires' : 'Status'),
      h(
        'dd',
        {},
        a.status === 'pending'
          ? when(a.expiresAt)
          : `${STATUS_LABEL[a.status] ?? a.status}${a.decidedBy ? ` by ${nameOf(a.decidedBy)}` : ''}`,
      ),
      a.taskId ? h('dt', {}, 'Task') : null,
      a.taskId ? h('dd', {}, h('a', { href: `#/work/${a.taskId}` }, 'Open the task')) : null,
    ),
    a.status === 'pending' && isOwner
      ? h(
          'div',
          { class: 'actions' },
          h('button', { class: 'primary', onclick: () => decide(a, 'approved') }, 'Approve'),
          h('button', { onclick: () => decide(a, 'declined') }, 'Decline'),
        )
      : null,
  );
}

/** Lists approvals newest first, 50 at a time, or shows one request when given its id. */
async function approvalsPage(id) {
  const gen = navGen;
  const decide = (a, decision) =>
    act(async () => {
      await api(`/api/approvals/${a.id}/decide`, {
        method: 'POST',
        body: { version: a.version, decision },
        idem: true,
      });
      // The owner may have moved on while the request was in flight: don't pull them back.
      if (navGen !== gen) return;
      say(decision === 'approved' ? `Approved: ${a.action}` : `Declined: ${a.action}`);
      await approvalsPage(id);
    });
  const note = h(
    'p',
    { class: 'muted' },
    'An approval is a record of a decision. Approving here does not run anything by itself.',
  );
  if (id) {
    const { approval } = await api(`/api/approvals/${encodeURIComponent(id)}`);
    setPage(
      gen,
      'Approval',
      note,
      approvalCard(approval, decide),
      h('p', {}, h('a', { href: '#/approvals' }, 'All approvals')),
    );
    return;
  }
  const list = h('div', { class: 'approval-list' });
  const more = h('div', { class: 'actions' });
  const load = async (before) => {
    const page = await api(
      `/api/approvals${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    );
    if (navGen !== gen) return;
    list.append(...page.approvals.map((a) => approvalCard(a, decide)));
    more.replaceChildren(
      page.nextCursor
        ? h('button', { onclick: () => act(() => load(page.nextCursor)) }, 'Show older requests')
        : '',
    );
    if (!before && page.approvals.length === 0) {
      list.append(h('p', { class: 'muted' }, 'No approval requests yet.'));
    }
  };
  await load();
  setPage(gen, 'Approvals', note, list, more);
}

// ---------- routing ----------

function route(hash) {
  if (location.hash !== hash) location.hash = hash;
  else render();
}

async function render() {
  if (!me) return loginPage();
  const [, page, id] = location.hash.split('/');
  const gen = ++navGen;
  say('');
  try {
    if (page === 'work') await workPage(id);
    else if (page === 'fun') await funPage();
    else if (page === 'people') await peoplePage();
    else if (page === 'search') await searchPage();
    else if (page === 'inbox') await inboxPage();
    else if (page === 'pulse') await pulsePage();
    else if (page === 'approvals') await approvalsPage(id);
    else await roomsPage(id);
  } catch (e) {
    if (gen !== navGen) return; // you already moved on; this error is about the old page
    say(e.message);
    if (e.status === 401) route('#/login');
  }
}

async function start() {
  try {
    const r = await api('/api/me');
    me = r.me;
  } catch {
    me = null;
    return loginPage();
  }
  await loadMembers();
  nav.hidden = false;
  whoEl.replaceChildren(
    `${me.displayName} `,
    h(
      'button',
      {
        onclick: () =>
          act(async () => {
            await api('/api/auth/logout', { method: 'POST', body: {} });
            me = null;
            loginPage();
          }),
      },
      'Sign out',
    ),
  );
  if (!location.hash || location.hash === '#/login') location.hash = '#/pulse';
  else render();
}

// The skip link moves focus to the page without touching the hash, which holds the route.
document.querySelector('.skip')?.addEventListener('click', (e) => {
  e.preventDefault();
  main.focus();
});

window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#/')) return;
  if (location.hash === '#/login') {
    me = null;
    loginPage();
  } else render();
});
start();
