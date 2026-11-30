const title = byId('session-title'), status = byId('session-status'), header = byId('session-header');
const entries = byId('session-entries'), branch = byId('branch-tip'), more = byId('session-more');
const branchControl = byId('branch-control'), markReadButton = byId('detail-mark-read');
const key = location.pathname.split('/').pop();
let request, pageState;

function rawJSON(label, value) {
  const details = element('details', null, 'small');
  details.append(element('summary', label));
  details.addEventListener('toggle', () => details.append(element('pre', JSON.stringify(value, null, 2), 'mt-2 mb-0')), { once: true });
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
  item.append(element('h2', caption, 'h6 mb-1'));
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

function markThisRead() {
  header.querySelector('.session-unread')?.remove();
  markReadButton.hidden = true;
  return markSessionRead(key).catch(error => { status.textContent = error.message; });
}

function renderHeader(data) {
  const { summary } = data;
  title.textContent = summary.title;
  document.title = `${summary.title} · refAInery`;
  const metadata = element('div', null, 'd-flex flex-wrap align-items-center gap-2 mb-2');
  if (summary.unread) metadata.append(unreadBadge());
  metadata.append(sessionBadge(summary.managed), element('small', 'Modified', 'text-body-secondary'),
    modifiedTime(summary.modified),
    element('small', summary.readAt ? `Last read ${displayDate(summary.readAt)}` : 'Never read', 'text-body-secondary'));
  header.replaceChildren(metadata, element('p', summary.cwd, 'text-body-secondary mb-2'), rawJSON('Session header', data.header));
  markReadButton.hidden = !summary.unread;
  branch.replaceChildren(...data.tips.map(item => {
    const option = element('option', [item.line === data.latest ? 'Last persisted' : 'Branch', item.id || `line ${item.line}`,
      displayDate(item.timestamp)].filter(Boolean).join(' · '));
    option.value = item.line;
    return option;
  }));
  if (data.tip !== null) branch.value = data.tip;
  branchControl.hidden = data.tips.length < 2;
}

async function show(tip = null, offset = 0) {
  request?.abort();
  const pending = request = new AbortController();
  more.hidden = true;
  if (!offset) {
    entries.replaceChildren();
    header.replaceChildren();
    branchControl.hidden = true;
  }
  status.textContent = offset ? 'Loading more entries…' : 'Loading session…';
  try {
    const params = new URLSearchParams({ offset });
    if (tip !== null) params.set('tip', tip);
    const data = await read(`/api/pi-sessions/${key}?${params}`, pending.signal);
    if (pending.signal.aborted) return;
    if (!offset) {
      renderHeader(data);
      if (data.summary.unread) void markThisRead();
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

markReadButton.addEventListener('click', () => void markThisRead());
byId('detail-refresh').addEventListener('click', () => show());
branch.addEventListener('change', () => show(Number(branch.value)));
more.addEventListener('click', () => show(pageState.tip, pageState.nextOffset));
void show();
