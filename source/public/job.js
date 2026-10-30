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
function code(value) { return node('pre', 'item-code', typeof value === 'string' ? value : JSON.stringify(value, null, 2)); }
function disclosure(label, content, className = '') {
  const details = node('details', className);
  details.append(node('summary', '', label), content);
  return details;
}
function depthClass(agent) { return `depth-${Math.min(agent?.depth ?? 0, 4)}`; }
function renderHeader(data) {
  document.querySelector('#job-request').textContent = data.request.prompt;
  const badge = document.querySelector('#job-status');
  badge.hidden = false;
  badge.textContent = data.archived ? `Archived · ${data.status}` : data.status;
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
    row.append(node('p', 'agent-name', `${agent.name} · ${agent.id} · ${agent.status}`));
    row.append(node('p', 'agent-path', agent.ancestry.join(' › ')));
    row.append(node('p', 'text-body-secondary small', `Definition: ${agent.definition} · ${agent.sessions.length} conversation(s) · ${agent.title}`));
    row.append(disclosure('Frozen instructions', code(agent.instructions || 'No instructions recorded.')));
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
function renderItem(item) {
  const article = node('article', `timeline-item item-${item.kind}${item.isError ? ' item-error' : ''}`);
  article.id = item.id;
  article.dataset.kind = item.kind;
  const heading = node('div', 'item-heading');
  const headingText = node('h4', 'item-title', `${item.title}${item.isError ? ' · needs attention' : ''}`);
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString());
  time.dateTime = item.at; time.title = date(item.at);
  heading.append(headingText, time); article.append(heading);
  if (item.source.activeBranch === false) article.append(node('p', 'branch-note', 'Off the current Pi branch · preserved history'));
  const body = node('div', 'item-body');
  const formatted = ['tool-call', 'tool-result', 'nested-tool', 'shell', 'system', 'developer', 'unknown', 'usage', 'session', 'extension', 'context'].includes(item.kind);
  if (item.text) body.append(formatted ? code(item.text) : node('p', 'item-text', item.text));
  if (item.image) {
    const image = node('img', 'item-attachment');
    image.alt = 'Image attached to the saved Pi event';
    image.loading = 'lazy';
    // The server only emits validated inline raster formats, never URLs or SVG.
    image.src = `data:${item.image.mimeType};base64,${item.image.data}`;
    body.append(image);
  }
  const longText = !item.collapsed && item.text.length > 1600;
  if (longText) article.append(node('p', 'item-text item-preview', `${item.text.slice(0, 320)}…`));
  article.append(item.collapsed || longText ? disclosure(longText ? 'Show full content' : 'Show content', body, 'item-content') : body);
  const source = node('p', 'item-source', `Journal #${item.source.sequence}${item.source.entryId ? ` · Entry ${item.source.entryId}` : ''}${item.callId ? ` · Call ${item.callId}` : ''}`);
  article.append(source);
  if (item.relatedItemId) {
    const link = node('a', 'related-item', item.kind === 'tool-call' ? 'View recorded result' : 'View tool call');
    link.href = `#${item.relatedItemId}`;
    const unavailable = node('span', 'text-body-secondary small', 'Related item is on a page not yet loaded.');
    article.append(link, unavailable);
    pendingLinks.push({ link, unavailable, target: item.relatedItemId });
  } else if (item.kind === 'tool-call') {
    article.append(node('p', 'text-body-secondary small', 'No matching result in this saved snapshot.'));
  } else if (item.kind === 'tool-result') {
    article.append(node('p', 'text-body-secondary small', 'No matching call in this saved session.'));
  }
  if (item.details) article.append(disclosure('Stored metadata', code(item.details), 'item-inspector'));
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
    heading.append(node('h3', 'agent-name', agent ? `${agent.name} · ${agent.id}${group.resumed ? ' · resumed' : ''}` : 'Workflow'));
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
    if (!snapshot) { renderHeader(data); snapshot = data.revision; }
    for (const group of data.groups) appendGroup(group);
    for (const { link, unavailable, target } of pendingLinks) {
      const loaded = !!document.getElementById(target);
      link.hidden = !loaded; unavailable.hidden = loaded;
    }
    nextOffset = data.nextOffset;
    const count = timeline.querySelectorAll('.timeline-item').length;
    document.querySelector('#item-count').textContent = `${count} of ${data.totalItems} saved items`;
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
