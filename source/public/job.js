import { jsonPresentation } from './json-preview.js';

const timeline = document.querySelector('#timeline');
const loadStatus = document.querySelector('#load-status');
const more = document.querySelector('#load-more');
const runId = location.pathname.split('/').at(-1);
let snapshot;
let nextOffset = 0;
let loading = false;
const agents = new Map();
const groups = new Map();
const pendingLinks = [];
function node(tag, className, value) {
  const element = document.createElement(tag);
  element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}
function date(value) { return new Date(value).toLocaleString(); }
function code(value, highlight = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const element = node('pre', 'item-code', text);
  if (highlight) jsonPresentation(text, true)?.render(element);
  return element;
}
function disclosure(label, content, className = '') {
  const details = node('details', className);
  details.append(node('summary', '', label), content);
  return details;
}
function statusLabel(status) { return status.charAt(0).toUpperCase() + status.slice(1); }
function depthClass(agent) { return `depth-${Math.min(agent?.depth ?? 0, 4)}`; }
function renderHeader(data) {
  document.querySelector('#job-request').textContent = data.request.prompt;
  const badge = document.querySelector('#job-status');
  badge.hidden = false;
  badge.textContent = data.archived ? `Archived · ${statusLabel(data.status)}` : statusLabel(data.status);
  badge.classList.add(data.status === 'completed' ? 'badge-completed' : data.status === 'running' ? 'badge-running' : 'badge-attention');
  document.querySelector('#job-meta').textContent = `${data.environment === 'prod' ? 'Production' : 'Test'} · ${data.runId} · Started ${date(data.startedAt)}${data.endedAt ? ` · Ended ${date(data.endedAt)}` : ''}`;
  document.querySelector('#snapshot-note').textContent = `Saved ${date(data.savedAt)}. Manual reload only. Status is a saved checkpoint, not proof that a worker is alive.`;
  const warnings = [];
  if (data.incomplete) warnings.push('The journal has an unpublished tail. Only committed events are shown; recovery may be required.');
  if (data.legacy) warnings.push('Historical two-role job: worker attempts appear as children of the orchestrator. No deeper tree was recorded.');
  if (warnings.length) {
    document.querySelector('#job-warning').hidden = false;
    document.querySelector('#job-warning').textContent = warnings.join(' ');
  }
  for (const agent of data.agents) {
    agents.set(agent.id, agent);
    const row = node('div', `agent-directory-row ${depthClass(agent)}`);
    row.append(node('p', 'agent-name', `${agent.name} · ${agent.id} · ${statusLabel(agent.status)}`));
    row.append(node('p', 'agent-path', agent.ancestry.join(' › ')));
    row.append(node('p', 'text-body-secondary small', `Definition: ${agent.definition} · ${agent.sessions.length} conversation(s) · ${agent.title}`));
    row.append(disclosure('Frozen Instructions', code(agent.instructions || 'No instructions recorded.')));
    document.querySelector('#agent-tree').append(row);
  }
  document.querySelector('#agent-directory').hidden = false;
  for (const session of data.sessions) {
    const li = node('li', '');
    const link = node('a', '', session.sessionId);
    link.href = session.url;
    li.append(link); document.querySelector('#session-links').append(li);
  }
  document.querySelector('#session-downloads').hidden = data.sessions.length === 0;
}
// Local layout observation only: no polling or additional storage reads.
const previewUpdates = new Map();
const previewObserver = new ResizeObserver(entries => {
  for (const entry of entries) previewUpdates.get(entry.target)?.();
});
function preview(text, id, formatted, highlight = false) {
  const json = highlight ? jsonPresentation(text, formatted) : null;
  if (json) text = json.text;
  const wrapper = node('div', 'block-preview');
  const clipped = Array.from(text).slice(0, 1600).join('');
  const characterLimit = clipped.length < text.length;
  const content = node(formatted ? 'pre' : 'p', `preview-text${formatted || json ? ' preview-code' : ''}`, clipped || 'Empty text block.');
  if (json) json.render(content, 1600);
  content.id = id;
  const toggle = node('button', 'preview-toggle', 'Show More');
  toggle.type = 'button'; toggle.hidden = true;
  toggle.setAttribute('aria-controls', id); toggle.setAttribute('aria-expanded', 'false');
  let expanded = false;
  const update = () => {
    if (expanded) return;
    const truncated = characterLimit || content.scrollHeight > content.clientHeight + 1;
    toggle.hidden = !truncated;
    wrapper.classList.toggle('is-truncated', truncated);
  };
  toggle.addEventListener('click', () => {
    expanded = !expanded;
    if (json) json.render(content, expanded ? Infinity : 1600);
    else content.textContent = (expanded ? text : clipped) || 'Empty text block.';
    content.classList.toggle('preview-expanded', expanded);
    toggle.textContent = expanded ? 'Show Less' : 'Show More';
    toggle.setAttribute('aria-expanded', String(expanded));
    wrapper.classList.toggle('is-expanded', expanded);
    if (!expanded) requestAnimationFrame(update);
  });
  wrapper.append(content, toggle);
  previewUpdates.set(content, update); previewObserver.observe(content);
  return wrapper;
}
function related(target, id, label) {
  const link = node('a', 'related-item', label);
  link.href = `#${id}`;
  const unavailable = node('span', 'text-body-secondary small', 'Related record is on a page not yet loaded.');
  target.append(link, unavailable);
  pendingLinks.push({ link, unavailable, target: id });
}
function renderBlock(block, item, index) {
  const section = node('li', `record-block block-${block.kind}`);
  section.id = `${item.id}-block-${index}`;
  section.dataset.kind = block.kind;
  if (block.contentIndex !== undefined) section.dataset.contentIndex = String(block.contentIndex);
  const heading = node('div', 'block-heading');
  const location = block.contentIndex !== undefined ? `content[${block.contentIndex}]` : block.field;
  if (location) heading.append(node('span', 'block-location', location));
  heading.append(node('h5', 'block-title', block.title));
  section.append(heading);
  const formatted = item.kind === 'tool-result' || !['text', 'reasoning', 'notice', 'workflow'].includes(block.kind);
  section.append(preview(block.text, `${section.id}-preview`, formatted,
    !['reasoning', 'shell', 'notice', 'workflow', 'image'].includes(block.kind)));
  if (block.image) {
    const image = node('img', 'item-attachment');
    image.alt = 'Image attached to the saved Pi record'; image.loading = 'lazy';
    image.src = `data:${block.image.mimeType};base64,${block.image.data}`;
    section.append(image);
  }
  if (block.callId) section.append(node('p', 'block-call-id', `Call ${block.callId}`));
  if (block.relatedItemId) related(section, block.relatedItemId, 'View Recorded Result');
  else if (block.kind === 'tool-call') section.append(node('p', 'text-body-secondary small mb-0', 'No matching result in this saved snapshot.'));
  return section;
}
function renderItem(item) {
  const article = node('article', `timeline-item item-${item.kind}${item.isError ? ' item-error' : ''}${item.source.annotation ? ' workflow-annotation' : ''}`);
  article.id = item.id; article.dataset.kind = item.kind;
  if (item.source.entryId) article.dataset.entryId = item.source.entryId;
  const heading = node('div', 'item-heading');
  const headingText = node('h4', 'item-title', `${item.title}${item.isError ? ' · Needs Attention' : ''}`);
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString());
  time.dateTime = item.at; time.title = date(item.at);
  heading.append(headingText, time); article.append(heading);
  const count = item.blocks.filter(block => block.contentIndex !== undefined).length;
  const description = item.source.annotation ? 'Workflow annotation · not a Pi message'
    : `${item.payload.type} record${count ? ` · ${count} content block${count === 1 ? '' : 's'}` : ''}`;
  article.append(node('p', 'record-description', description));
  if (item.source.activeBranch === false) article.append(node('p', 'branch-note', 'Off the current Pi branch · preserved history'));
  const blocks = node('ol', 'record-blocks');
  for (const [index, block] of item.blocks.entries()) blocks.append(renderBlock(block, item, index));
  article.append(blocks);
  if (item.callId) article.append(node('p', 'block-call-id', `Call ${item.callId}`));
  if (item.relatedItemId) related(article, item.relatedItemId, 'View Tool Call');
  else if (item.kind === 'tool-result') article.append(node('p', 'text-body-secondary small', 'No matching call on this saved session branch.'));
  const footer = node('footer', 'record-footer');
  footer.append(node('p', 'item-source', `${item.source.path}${item.source.line ? `:${item.source.line}` : ''} · Journal #${item.source.sequence}${item.source.entryId ? ` · Entry ${item.source.entryId}` : ''}`));
  const payload = node('details', 'json-payload');
  payload.append(node('summary', '', 'JSON Payload'));
  payload.addEventListener('toggle', () => {
    if (payload.open && !payload.querySelector('pre')) {
      // Exact parsed source record, pretty-printed as text. No filtering, HTML,
      // signature decoding, or duplicate per-block payloads. Build only on demand.
      payload.append(code(item.payload, true));
    }
  });
  footer.append(payload); article.append(footer);
  return article;
}
function appendGroup(group) {
  let target = groups.get(group.id);
  if (!target) {
    const agent = agents.get(group.agentId);
    target = node('section', `activity-group ${group.ordinal % 2 ? 'group-b' : 'group-a'} ${depthClass(agent)}`);
    target.id = group.id;
    target.dataset.agentId = group.agentId ?? '';
    const heading = node('header', 'activity-group-header');
    heading.append(node('h3', 'agent-name', agent ? `${agent.name} · ${agent.id}${group.resumed ? ' · Resumed' : ''}` : 'Workflow'));
    if (agent) heading.append(node('p', 'agent-path', agent.ancestry.join(' › ')));
    if (group.sessionId) heading.append(node('p', 'group-session', `Conversation ${group.sessionId}`));
    target.append(heading);
    groups.set(group.id, target);
    timeline.append(target);
  }
  for (const item of group.items) target.append(renderItem(item));
}
async function loadPage() {
  if (loading || nextOffset === null) return;
  loading = true; more.disabled = true;
  loadStatus.hidden = false; loadStatus.textContent = 'Loading saved activity…';
  try {
    const query = new URLSearchParams({ offset: String(nextOffset), limit: '100' });
    if (snapshot) query.set('revision', snapshot);
    const response = await fetch(`/api/jobs/${encodeURIComponent(runId)}?${query}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Saved job unavailable.');
    if (data.schemaVersion !== 2) throw new Error('The server is using an older timeline format. Restart it before reloading.');
    if (!snapshot) { renderHeader(data); snapshot = data.revision; }
    for (const group of data.groups) appendGroup(group);
    for (const { link, unavailable, target } of pendingLinks) {
      const loaded = !!document.getElementById(target);
      link.hidden = !loaded; unavailable.hidden = loaded;
    }
    nextOffset = data.nextOffset;
    const count = timeline.querySelectorAll('.timeline-item').length;
    document.querySelector('#item-count').textContent = `${count} of ${data.totalItems} records / annotations`;
    requestAnimationFrame(() => { for (const update of previewUpdates.values()) update(); });
    loadStatus.textContent = count ? '' : 'No published activity yet.';
    loadStatus.hidden = count > 0;
    more.hidden = nextOffset === null;
  } catch (error) {
    loadStatus.textContent = `${error.message} Reload manually to try again. Existing items remain the original snapshot.`;
    // Never silently blend pages from different snapshots or retry uncertain reads.
    nextOffset = null; more.hidden = true;
  } finally { loading = false; more.disabled = false; }
}
more.addEventListener('click', loadPage);
void loadPage();
