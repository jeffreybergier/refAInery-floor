const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const managed = byId('managed-only'), unreadOnly = byId('unread-only');
const refresh = byId('session-refresh'), markAll = byId('mark-all-read');
let sessions = [], liveVersion = 0, connected = () => false;
const items = new Map(), rows = new Map();

// @relation(RF-SW-FLOOR-061, scope=range_start, role=Implementation)
function sessionRow(item) {
  const row = element('article', null, 'session-row');
  row.dataset.key = item.key;
  const identity = element('div', null, 'session-identity');
  const heading = element('h2', null, 'h6 mb-1');
  const link = element('a', item.title, 'session-link stretched-link');
  link.href = sessionURL(item.key);
  heading.append(link);
  identity.append(heading, element('small', item.cwd, 'text-body-secondary'));

  const metadata = element('div', null, 'session-metadata');
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  if (item.unread) metadata.append(unreadBadge());
  metadata.append(sessionBadge(item.managed), modifiedTime(item.modified));

  const actions = element('div', null, 'session-actions');
  // @relation(RF-SW-FLOOR-063, scope=range_start, role=Implementation)
  if (item.unread) {
    const mark = element('button', 'Mark read', 'btn btn-sm btn-outline-secondary');
    mark.type = 'button';
    mark.setAttribute('aria-label', `Mark ${item.title} as read`);
    mark.addEventListener('click', async () => {
      mark.disabled = true;
      try { await markSessionRead(item.key); }
      catch (error) { listStatus.textContent = error.message; }
      finally { mark.disabled = false; }
      if (!connected()) void updateSessionList().catch(() => {});
    });
    actions.append(mark);
  }

  // @relation(RF-SW-FLOOR-063, scope=range_end)
  const arrow = element('span', '›', 'session-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  row.append(identity, metadata, actions, arrow);
  return row;
}

function renderList() {
  const focused = document.activeElement;
  const focusedRow = list.contains(focused) ? focused.closest('.session-row') : null;
  const focusKey = focusedRow?.dataset.key;
  const query = search.value.trim().toLowerCase();
  const visible = sessions.filter(item => (!managed.checked || item.managed) && (!unreadOnly.checked || item.unread) &&
    `${item.title} ${item.cwd}`.toLowerCase().includes(query));
  listStatus.textContent = statusText(sessions, visible);
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  markAll.hidden = !sessions.some(item => item.unread);
  const keys = new Set(visible.map(item => item.key));
  for (const [key, row] of rows) if (!keys.has(key)) {
    row.node.remove();
    rows.delete(key);
  }
  let next = list.firstElementChild;
  for (const item of visible) {
    let row = rows.get(item.key);
    if (!row || row.item !== item) {
      const node = sessionRow(item);
      if (row) {
        if (row.node === next) next = node;
        row.node.replaceWith(node);
      }
      row = { item, node };
      rows.set(item.key, row);
    }
    if (row.node !== next) list.insertBefore(row.node, next);
    next = row.node.nextElementSibling;
  }
  if (focusKey && document.activeElement !== focused) {
    const row = rows.get(focusKey)?.node;
    (row?.querySelector(focused.matches('button') ? 'button' : 'a') ?? row?.querySelector('a') ?? search).focus({ preventScroll: true });
  }
}

// @relation(RF-SW-FLOOR-061, scope=range_end)

// @relation(RF-SW-FLOOR-062, scope=range_start, role=Implementation)
function applySessions(upserts, removals = []) {
  let changed = false;
  for (const key of removals) changed = items.delete(key) || changed;
  for (const item of upserts) {
    if (JSON.stringify(items.get(item.key)) === JSON.stringify(item)) continue;
    items.set(item.key, item);
    changed = true;
  }
  if (changed) sessions = [...items.values()].sort((a, b) => b.modified - a.modified || a.key.localeCompare(b.key));
  if (changed || !listStatus.dataset.loaded) renderList();
  listStatus.dataset.loaded = 'true';
  if (changed) window.dispatchEvent(new Event('refainery-sessions'));
}

function applySnapshot(next) {
  const keys = new Set(next.map(item => item.key));
  applySessions(next, [...items.keys()].filter(key => !keys.has(key)));
}

async function updateSessionList() {
  const version = liveVersion;
  const { sessions: next } = await read('/api/pi-sessions');
  if (version === liveVersion) applySnapshot(next);
}

// @relation(RF-SW-FLOOR-062, scope=range_end)

async function reload() {
  refresh.disabled = true;
  try { await updateSessionList(); }
  catch (error) { listStatus.textContent = error.message; delete listStatus.dataset.loaded; }
  finally { refresh.disabled = false; }
}

// @relation(RF-SW-FLOOR-063, scope=range_start, role=Implementation)
async function markEverythingRead() {
  markAll.disabled = true;
  try {
    await markAllSessionsRead();
    if (!connected()) await updateSessionList();
  } catch (error) { listStatus.textContent = error.message; }
  finally { markAll.disabled = false; }
}

// @relation(RF-SW-FLOOR-063, scope=range_end)
// @relation(RF-SW-FLOOR-061, scope=range_start, role=Implementation)
search.addEventListener('input', renderList);
managed.addEventListener('change', renderList);
unreadOnly.addEventListener('change', renderList);
// @relation(RF-SW-FLOOR-061, scope=range_end)
refresh.addEventListener('click', reload);
// @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
markAll.addEventListener('click', markEverythingRead);
const redirectLegacySession = () => {
  const key = location.hash.slice(1);
  if (!sessionKeyPattern.test(key)) return false;
  location.replace(sessionURL(key));
  return true;
};

window.addEventListener('hashchange', redirectLegacySession);
if (!redirectLegacySession()) {
  void reload();
  const queueEvent = requests => window.dispatchEvent(new CustomEvent('refainery-queue', { detail: requests }));
  // @relation(RF-SW-FLOOR-062, scope=range_start, role=Implementation)
  connected = visibleSessionStream('/api/pi-sessions/events', 'snapshot', {
    snapshot({ sessions: next, requests }) {
      liveVersion++;
      applySnapshot(next);
      queueEvent(requests);
    },
    sessions({ upserts, removals }) {
      liveVersion++;
      applySessions(upserts, removals);
    },
    queue: queueEvent,
  }, () => {
    void updateSessionList().catch(() => {});
    window.dispatchEvent(new Event('refainery-queue-fallback'));
  });
  // @relation(RF-SW-FLOOR-062, scope=range_end)
}
