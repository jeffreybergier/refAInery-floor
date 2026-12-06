// @relation(RF-SW-FLOOR-061,RF-SW-FLOOR-062,RF-SW-FLOOR-063,RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const unreadOnly = byId('unread-only');
const refresh = byId('session-refresh'), markAll = byId('mark-all-read');
let sessions = [], liveVersion = 0, connected = () => false;
const items = new Map(), rows = new Map();
// @relation(RF-SW-FLOOR-061,RF-SW-FLOOR-062,RF-SW-FLOOR-063,RF-SW-FLOOR-085, scope=range_end)

// @relation(RF-SW-FLOOR-063,RF-SW-FLOOR-027, scope=range_start, role=Implementation)
async function markListSession(item, button) {
  button.disabled = true;
  try {
    await markSessionRead(item.key);
    if (!connected()) await updateSessionList();
  } catch (error) { listStatus.textContent = error.message; }
  finally { button.disabled = false; }
}
// @relation(RF-SW-FLOOR-063,RF-SW-FLOOR-027, scope=range_end)

// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const scopeButtons = [...document.querySelectorAll('[data-scope]')];
let scope = 'managed';
try {
  const saved = localStorage.getItem('refainery-session-scope');
  if (scopeButtons.some(button => button.dataset.scope === saved)) scope = saved;
} catch { /* A private browsing context can deny storage. */ }
const showScope = () => scopeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.scope === scope)));
showScope();
for (const button of scopeButtons) button.addEventListener('click', () => {
  scope = button.dataset.scope;
  showScope();
  try { localStorage.setItem('refainery-session-scope', scope); } catch { /* Still switch the current view. */ }
  renderList();
});
// @relation(RF-SW-FLOOR-085, scope=range_end)

// @relation(RF-SW-FLOOR-061,RF-SW-FLOOR-063,RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const sections = new Map();
function renderList() {
  const focused = document.activeElement;
  const focusKey = list.contains(focused) ? focused.closest('.session-row')?.dataset.key : undefined;
  const query = search.value.trim().toLowerCase();
  const units = filterSessionUnits(sessions, scope, query, unreadOnly.checked);
  const matching = units.flatMap(unit => [unit.item, ...unit.children]);
  const shown = units.reduce((count, unit) => count + 1 + (unit.open ? unit.children.length : 0), 0);
  const unread = matching.filter(item => item.unread).length;
  listStatus.textContent = !units.length
    ? query || unreadOnly.checked ? 'No matching sessions.' : scope === 'managed' ? 'No managed runs yet.' : 'No saved Pi sessions.'
    : `${shown} shown${unread ? ` · ${unread} unread` : ''}`;
  // @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
  markAll.hidden = !sessions.some(item => item.unread);
  const groups = new Map((scope === 'managed' ? runSections : ['']).map(label => [label, []]));
  for (const unit of units) groups.get(scope === 'managed' ? runSection(unit.item) : '').push(unit);
  const ids = new Set(units.map(unit => unit.id));
  for (const [id, row] of rows) if (!ids.has(id)) {
    row.node.remove();
    rows.delete(id);
  }
  for (const [label, group] of groups) {
    if (!group.length) continue;
    let section = sections.get(label);
    if (!section) {
      const body = element('div', null, 'session-list');
      const node = label ? element('section', null, 'session-section') : body;
      if (label) node.append(element('h2', label, 'session-section-title'), body);
      section = { node, body };
      sections.set(label, section);
    }
    let next = section.body.firstElementChild;
    for (const unit of group) {
      const { id, item, open, children, forcedOpen } = unit;
      const headingLevel = label ? 3 : 2;
      const signature = JSON.stringify([item, open, open ? children : children.length, forcedOpen, headingLevel]);
      let row = rows.get(id);
      if (!row || row.signature !== signature) {
        const node = sessionUnitNode({ ...unit, headingLevel }, markListSession);
        if (row?.node === next) next = next.nextElementSibling;
        row?.node.remove();
        row = { signature, node };
        rows.set(id, row);
      }
      if (row.node !== next) section.body.insertBefore(row.node, next);
      next = row.node.nextElementSibling;
    }
  }
  for (const [label, section] of sections) if (!groups.get(label)?.length) {
    section.node.remove();
    sections.delete(label);
  }
  let next = list.firstElementChild;
  for (const label of groups.keys()) {
    const node = sections.get(label)?.node;
    if (!node) continue;
    if (node !== next) list.insertBefore(node, next);
    next = node.nextElementSibling;
  }
  if (focusKey && document.activeElement !== focused) {
    const row = list.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
    const control = focused.dataset.action && row?.querySelector(`[data-action="${focused.dataset.action}"]:enabled`);
    (control || row?.querySelector('a') || search).focus({ preventScroll: true });
  }
}
// @relation(RF-SW-FLOOR-061,RF-SW-FLOOR-063,RF-SW-FLOOR-085, scope=range_end)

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

// @relation(RF-SW-FLOOR-171, scope=range_start, role=Implementation)
async function reload() {
  refresh.disabled = true;
  try { await updateSessionList(); }
  catch (error) { listStatus.textContent = error.message; delete listStatus.dataset.loaded; }
  finally { refresh.disabled = false; }
}
// @relation(RF-SW-FLOOR-171, scope=range_end)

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
unreadOnly.addEventListener('change', renderList);
// @relation(RF-SW-FLOOR-061, scope=range_end)
// @relation(RF-SW-FLOOR-062, scope=line, role=Implementation)
refresh.addEventListener('click', reload);
// @relation(RF-SW-FLOOR-063, scope=line, role=Implementation)
markAll.addEventListener('click', markEverythingRead);
// @relation(RF-SW-FLOOR-168, scope=range_start, role=Implementation)
const redirectLegacySession = () => {
  const key = location.hash.slice(1);
  if (!sessionKeyPattern.test(key)) return false;
  location.replace(sessionURL(key));
  return true;
};

window.addEventListener('hashchange', redirectLegacySession);
// @relation(RF-SW-FLOOR-168, scope=range_end)
// @relation(RF-SW-FLOOR-168, scope=line, role=Implementation)
if (!redirectLegacySession()) {
  // @relation(RF-SW-FLOOR-062,RF-SW-FLOOR-085, scope=line, role=Implementation)
  void reload();
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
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
// @relation(RF-SW-FLOOR-062,RF-SW-FLOOR-085, scope=line, role=Implementation)
}
