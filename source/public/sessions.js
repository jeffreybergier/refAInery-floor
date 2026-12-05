const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const managed = byId('managed-only'), unreadOnly = byId('unread-only');
const refresh = byId('session-refresh'), markAll = byId('mark-all-read');
let sessions = [], liveVersion = 0, connected = () => false;
const items = new Map(), rows = new Map();

// @relation(RF-SW-FLOOR-061, scope=range_start, role=Implementation)
function sessionRow(item) {
  const run = !!item.managed && !isChildSession(item);
  const child = isChildSession(item);
  const row = element('article', null, `session-row${child ? ' session-row--child' : run ? ' session-row--run' : ''}`);
  if (child) row.style.marginLeft = `calc((var(--child-indent) - .75rem) * ${item.managed.depth ?? 1})`;
  if (child && item.managed.report) row.title = item.managed.report;
  row.dataset.key = item.key;
  const identity = element('div', null, 'session-identity');
  // @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
  // Goal cards lead with the coordinator's objective and outcome, not Pi's file title.
  const headingText = (run && item.managed.run?.objective) || (child && item.managed.title) || item.title;
  const heading = element('h2', null, run ? 'session-run-objective mb-1' : 'h6 mb-1');
  const link = element('a', headingText, 'session-link stretched-link');
  link.href = sessionURL(item.key);
  if (headingText !== item.title) link.title = item.title;
  heading.append(link);
  identity.append(heading);
  if (run && item.managed.report) identity.append(element('p', item.managed.report, 'session-run-report mb-1'));
  identity.append(element('small', child ? [item.managed.kind, item.managed.agentId].filter(Boolean).join(' · ')
    || agentLabel(item) : item.cwd, 'text-body-secondary'));
  // @relation(RF-SW-FLOOR-085, scope=range_end)

  const metadata = element('div', null, 'session-metadata');
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  if (item.unread) metadata.append(unreadBadge());
  // @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
  const status = item.managed && ((run && item.job?.status) || item.managed.status);
  if (status) metadata.append(statusChip(status, isActiveStatus(status)));
  if (item.job?.cancelRequested) metadata.append(element('span', 'Cancelling', 'badge session-status session-status-cancelled'));
  if (!child) metadata.append(sessionBadge(item.managed));
  const duration = run && jobDuration(item.job);
  if (duration) metadata.append(element('span', duration, 'badge session-duration'));
  if (run && item.managed.run?.agent) metadata.append(element('span', item.managed.run.agent, 'badge session-agent'));
  // @relation(RF-SW-FLOOR-085, scope=range_end)
  metadata.append(modifiedTime(item.modified));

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

// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
function statusChip(status, live) {
  return element('span', statusLabel(status), `badge session-status session-status-${status}` +
    `${live ? ' session-status-live' : ''}`);
}

function runCard(unit) {
  const wrap = element('div', null, 'session-run');
  const card = sessionRow(unit.item);
  const tallies = [`${unit.children.length} subagent${unit.children.length === 1 ? '' : 's'}`];
  if (unit.done) tallies.push(`${unit.done} done`);
  if (unit.failed) tallies.push(`${unit.failed} failed`);
  const toggle = element('button', tallies.join(' · '),
    'btn btn-sm btn-outline-secondary session-children-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(!!unit.open));
  toggle.setAttribute('aria-label', `${unit.open ? 'Collapse' : 'Expand'} ${unit.children.length} spawned agent transcripts`);
  toggle.addEventListener('click', () => {
    unit.open ? expandedRuns.delete(unit.id) : expandedRuns.add(unit.id);
    renderList();
  });
  card.querySelector('.session-metadata').append(toggle);
  wrap.append(card);
  if (unit.open) {
    const box = element('div', null, 'session-children');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Spawned agent transcripts');
    box.append(...unit.children.map(child => sessionRow(child)));
    wrap.append(box);
  }
  return wrap;
}

function renderList() {
  const focused = document.activeElement;
  const focusedRow = list.contains(focused) ? focused.closest('.session-row') : null;
  const focusKey = focusedRow?.dataset.key;
  const query = search.value.trim().toLowerCase();
  const visible = sessions.filter(item => (!managed.checked || item.managed) && (!unreadOnly.checked || item.unread) &&
    sessionSearchable(item, query));
  const units = runUnits(visible, query);
  const shown = units.reduce((count, unit) => count + 1 + (unit.children.length && unit.open ? unit.children.length : 0), 0);
  listStatus.textContent = statusText(sessions, visible, shown);
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  markAll.hidden = !sessions.some(item => item.unread);
  const ids = new Set(units.map(unit => unit.id));
  for (const [id, row] of rows) if (!ids.has(id)) {
    row.node.remove();
    rows.delete(id);
  }
  let next = list.firstElementChild;
  for (const unit of units) {
    const signature = JSON.stringify([unit.open, unit.item, unit.children]);
    let row = rows.get(unit.id);
    if (!row || row.signature !== signature) {
      const node = unit.children.length ? runCard(unit) : sessionRow(unit.item);
      if (row) {
        if (row.node === next) next = node;
        row.node.replaceWith(node);
      }
      row = { signature, node };
      rows.set(unit.id, row);
    }
    if (row.node !== next) list.insertBefore(row.node, next);
    next = row.node.nextElementSibling;
  }
  if (focusKey && document.activeElement !== focused) {
    const row = rows.get(focusKey)?.node ?? [...rows.values()].find(row => row.node.contains(focused))?.node;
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
  const queueEvent = next => window.dispatchEvent(new CustomEvent('refainery-queue', { detail: next }));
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
