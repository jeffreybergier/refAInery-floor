const byId = id => document.getElementById(id);
const list = byId('sessions'), listStatus = byId('list-status'), search = byId('session-search');
const title = byId('session-title'), status = byId('session-status'), header = byId('session-header');
const entries = byId('session-entries'), branch = byId('branch-tip'), more = byId('session-more');
const managed = byId('managed-only'), refresh = byId('session-refresh');
let sessions = [], request, pageState;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function displayDate(value) {
  const date = new Date(value);
  return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
}

async function read(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Pi sessions are unavailable.');
  return data;
}

function key() {
  const value = location.hash.slice(1);
  return /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function renderList() {
  const query = search.value.trim().toLowerCase();
  const visible = sessions.filter(item => (!managed.checked || item.managed) &&
    `${item.title} ${item.cwd}`.toLowerCase().includes(query));
  listStatus.textContent = visible.length ? `${visible.length} of ${sessions.length} sessions` : 'No matching sessions.';
  list.replaceChildren(...visible.map(item => {
    const link = element('a', null, 'list-group-item list-group-item-action');
    link.href = `#${item.key}`;
    if (key() === item.key) {
      link.classList.add('active');
      link.setAttribute('aria-current', 'true');
    }
    link.append(element('strong', item.title, 'text-break'));
    if (item.managed) link.append(element('span', 'Managed', 'badge text-bg-secondary ms-2'));
    link.append(element('small', item.cwd, 'd-block text-break'), element('small', displayDate(item.modified), 'd-block'));
    return link;
  }));
}

function rawJSON(label, value, open = false) {
  const details = element('details', null, 'small');
  details.append(element('summary', label));
  details.open = open;
  const render = () => details.append(element('pre', JSON.stringify(value, null, 2), 'mt-2 mb-0'));
  if (open) render();
  else details.addEventListener('toggle', render, { once: true });
  return details;
}

function blockView(block) {
  if (block?.type === 'text' && typeof block.text === 'string') return element('pre', block.text);
  if (block?.type === 'image' && /^image\/(png|jpeg|gif|webp)$/.test(block.mimeType) && typeof block.data === 'string') {
    const image = element('img', null, 'd-block mb-3');
    image.alt = 'Image from Pi session';
    image.loading = 'lazy';
    image.src = `data:${block.mimeType};base64,${block.data}`;
    return image;
  }
  return rawJSON(block?.name ? `${block.type} · ${block.name}` : block?.type || 'Content block', block);
}

function entryView({ line, entry }) {
  const item = element('article', null, 'border rounded p-3 mb-3');
  const message = entry.type === 'message' ? entry.message : null;
  const caption = message?.role ? `${entry.type} · ${message.role}` : entry.type || 'Entry';
  item.append(element('h3', caption, 'h6 mb-1'));
  item.append(element('p', [displayDate(entry.timestamp), `line ${line}`].filter(Boolean).join(' · '), 'text-body-secondary small mb-2'));
  const content = message?.content ?? (entry.type === 'custom_message' ? entry.content : undefined);
  if (typeof content === 'string' && content) item.append(element('pre', content));
  else if (Array.isArray(content)) for (const block of content) item.append(blockView(block));
  if ((entry.type === 'compaction' || entry.type === 'branch_summary') && typeof entry.summary === 'string') {
    item.append(element('pre', entry.summary));
  }
  item.append(rawJSON('Entry JSON', entry));
  return item;
}

async function show(tip = null, offset = 0) {
  const current = key();
  request?.abort();
  const pending = request = new AbortController();
  more.hidden = true;
  if (!offset) {
    entries.replaceChildren();
    header.replaceChildren();
    byId('branch-control').hidden = true;
    const item = sessions.find(item => item.key === current);
    title.textContent = item?.title || 'Session history';
  }
  status.textContent = current ? 'Loading session…' : 'Select a session to read its history.';
  if (!current) return;
  try {
    const params = new URLSearchParams({ offset });
    if (tip !== null) params.set('tip', tip);
    const data = await read(`/api/pi-sessions/${current}?${params}`, pending.signal);
    if (pending.signal.aborted) return;
    if (!offset) {
      header.append(element('p', data.header.cwd, 'text-body-secondary mb-1'), rawJSON('Session header', data.header));
      branch.replaceChildren(...data.tips.map(item => {
        const option = element('option', [item.line === data.latest ? 'Last persisted' : 'Branch', item.id || `line ${item.line}`,
          displayDate(item.timestamp)].filter(Boolean).join(' · '));
        option.value = item.line;
        return option;
      }));
      if (data.tip !== null) branch.value = data.tip;
      byId('branch-control').hidden = data.tips.length < 2;
    }
    entries.append(...data.entries.map(entryView));
    pageState = data;
    more.hidden = data.nextOffset === null;
    status.textContent = data.unreadable ? `${data.unreadable} invalid JSONL record(s) skipped.` :
      entries.childElementCount ? '' : 'No persisted entries.';
  } catch (error) {
    if (!pending.signal.aborted) {
      status.textContent = error.message;
      more.hidden = !offset;
    }
  }
}

async function updateSessionList() {
  ({ sessions } = await read('/api/pi-sessions'));
  renderList();
  return sessions;
}

async function reload() {
  refresh.disabled = true;
  try { await updateSessionList(); }
  catch (error) { listStatus.textContent = error.message; }
  finally { refresh.disabled = false; }
  await show();
}

search.addEventListener('input', renderList);
managed.addEventListener('change', renderList);
refresh.addEventListener('click', reload);
branch.addEventListener('change', () => show(Number(branch.value)));
more.addEventListener('click', () => show(pageState.tip, pageState.nextOffset));
window.addEventListener('hashchange', () => { renderList(); void show(); });
void reload();
