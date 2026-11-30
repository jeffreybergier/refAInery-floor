const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const managed = byId('managed-only'), unreadOnly = byId('unread-only');
const refresh = byId('session-refresh'), markAll = byId('mark-all-read');
let sessions = [];

function rowMarkedRead(row) {
  row.querySelector('.session-unread')?.remove();
  row.querySelector('.session-actions button')?.remove();
}

function sessionRow(item) {
  const row = element('article', null, 'session-row');
  const identity = element('div', null, 'session-identity');
  const heading = element('h2', null, 'h6 mb-1');
  const link = element('a', item.title, 'session-link stretched-link');
  link.href = sessionURL(item.key);
  heading.append(link);
  identity.append(heading, element('small', item.cwd, 'text-body-secondary'));

  const metadata = element('div', null, 'session-metadata');
  if (item.unread) metadata.append(unreadBadge());
  metadata.append(sessionBadge(item.managed), modifiedTime(item.modified));

  const actions = element('div', null, 'session-actions');
  if (item.unread) {
    const mark = element('button', 'Mark read', 'btn btn-sm btn-outline-secondary');
    mark.type = 'button';
    mark.setAttribute('aria-label', `Mark ${item.title} as read`);
    mark.addEventListener('click', async () => {
      rowMarkedRead(row);
      try { await markSessionRead(item.key); }
      catch (error) { listStatus.textContent = error.message; }
      void updateSessionList();
    });
    actions.append(mark);
  }

  const arrow = element('span', '›', 'session-arrow');
  arrow.setAttribute('aria-hidden', 'true');
  row.append(identity, metadata, actions, arrow);
  return row;
}

function renderList() {
  // Replacing rows while the reader is inside the list would steal their focus.
  if (document.activeElement && list.contains(document.activeElement)) return;
  const query = search.value.trim().toLowerCase();
  const visible = sessions.filter(item => (!managed.checked || item.managed) && (!unreadOnly.checked || item.unread) &&
    `${item.title} ${item.cwd}`.toLowerCase().includes(query));
  listStatus.textContent = statusText(sessions, visible);
  markAll.hidden = !sessions.some(item => item.unread);
  list.replaceChildren(...visible.map(sessionRow));
}

async function updateSessionList() {
  const { sessions: next } = await read('/api/pi-sessions');
  // Background polling must not replace unchanged rows or steal keyboard focus.
  const changed = JSON.stringify(sessions) !== JSON.stringify(next);
  sessions = next;
  if (changed || !listStatus.dataset.loaded) renderList();
  listStatus.dataset.loaded = 'true';
  return sessions;
}

async function reload() {
  refresh.disabled = true;
  try { await updateSessionList(); }
  catch (error) { listStatus.textContent = error.message; delete listStatus.dataset.loaded; }
  finally { refresh.disabled = false; }
}

async function markEverythingRead() {
  markAll.disabled = true;
  try {
    await markAllSessionsRead();
    list.querySelectorAll('.session-row').forEach(rowMarkedRead);
    await updateSessionList();
  } catch (error) { listStatus.textContent = error.message; }
  finally { markAll.disabled = false; }
}

search.addEventListener('input', renderList);
managed.addEventListener('change', renderList);
unreadOnly.addEventListener('change', renderList);
refresh.addEventListener('click', reload);
markAll.addEventListener('click', markEverythingRead);
list.addEventListener('focusout', event => { if (!list.contains(event.relatedTarget)) renderList(); });

const redirectLegacySession = () => {
  const key = location.hash.slice(1);
  if (!sessionKeyPattern.test(key)) return false;
  location.replace(sessionURL(key));
  return true;
};

window.addEventListener('hashchange', redirectLegacySession);
if (!redirectLegacySession()) {
  void reload();
  setInterval(() => { if (!document.hidden) void updateSessionList().catch(() => {}); }, 5000);
}
