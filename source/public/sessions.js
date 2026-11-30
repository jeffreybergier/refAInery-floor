const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const managed = byId('managed-only'), refresh = byId('session-refresh');
let sessions = [];

function renderList() {
  const query = search.value.trim().toLowerCase();
  const visible = sessions.filter(item => (!managed.checked || item.managed) &&
    `${item.title} ${item.cwd}`.toLowerCase().includes(query));
  listStatus.textContent = !sessions.length ? 'No saved Pi sessions.' : !visible.length ? 'No matching sessions.' :
    `${visible.length} of ${sessions.length} sessions`;
  list.replaceChildren(...visible.map(item => {
    const link = element('a', null, 'session-row');
    link.href = sessionURL(item.key);
    const identity = element('span', null, 'session-identity');
    identity.append(element('strong', item.title), element('small', item.cwd, 'text-body-secondary'));
    const metadata = element('span', null, 'session-metadata');
    metadata.append(sessionBadge(item.managed), modifiedTime(item.modified));
    const arrow = element('span', '›', 'session-arrow');
    arrow.setAttribute('aria-hidden', 'true');
    link.append(identity, metadata, arrow);
    return link;
  }));
}

async function updateSessionList() {
  const { sessions: next } = await read('/api/pi-sessions');
  // Background goal polling should not replace unchanged rows or steal keyboard focus.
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

function redirectLegacySession() {
  const key = location.hash.slice(1);
  if (!sessionKeyPattern.test(key)) return false;
  location.replace(sessionURL(key));
  return true;
}

window.addEventListener('hashchange', redirectLegacySession);
if (!redirectLegacySession()) {
  search.addEventListener('input', renderList);
  managed.addEventListener('change', renderList);
  refresh.addEventListener('click', reload);
  void reload();
}
