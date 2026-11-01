import { structuredValue, structuredPreview } from './json-preview.js';

const timeline = document.querySelector('#timeline');
const loadStatus = document.querySelector('#load-status');
const runId = location.pathname.split('/').at(-1);
const agents = new Map();
const groups = new Map();
// Index targets from the snapshot, not the DOM: a call block may not exist yet.
const targetRecords = new Map();
const recordDisclosures = new Map();
const lazyBodies = new WeakMap();
const rosterLinks = new Map();
const technicalToggle = document.querySelector('#technical-toggle');
let technicalExpanded = false;
function agentNumber(agent) { return `#${String([...agents.keys()].indexOf(agent.id) + 1).padStart(2, '0')}`; }
function agentLabel(agent) { return agent ? `${agent.name} ${agentNumber(agent)}` : 'Workflow'; }
function snippet(text, limit = 140) {
  const compact = String(text).replace(/\s+/g, ' ').trim();
  const chars = Array.from(compact);
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : compact;
}
function blockSummary(block) {
  if (block.kind === 'tool-call') {
    try {
      const args = JSON.parse(block.text);
      if (args && typeof args === 'object') {
        const value = args.command ?? args.path ?? args.filename ?? args.title ?? args.agent ?? args.status;
        if (typeof value === 'string') return snippet(value);
        return Object.keys(args).length ? snippet(block.text) : 'No arguments';
      }
    } catch { /* Unrecognized arguments remain inspectable as recorded. */ }
  }
  if (block.kind === 'fields') return 'Inspect saved configuration';
  if (block.text.trim().startsWith('{') || block.text.trim().startsWith('[')) {
    try {
      const value = JSON.parse(block.text);
      if (Array.isArray(value)) return `${value.length} saved items`;
      if (value && typeof value === 'object') return snippet(Object.keys(value).join(' · '));
    } catch { /* Plain text fallback. */ }
  }
  return snippet(block.text) || 'No text recorded';
}
function isProminent(item) {
  if (item.isError || ['user', 'developer', 'handoff', 'return', 'rollover', 'lifecycle'].includes(item.kind)) return true;
  return ['agent', 'system', 'extension'].includes(item.kind) && item.blocks.some(block =>
    block.kind === 'image' || (block.kind === 'text' && block.text.trim()));
}
function itemSummary(item) {
  return snippet(item.blocks.map(block => block.kind === 'tool-call'
    ? `${block.title.replace('Tool Call · ', '')}: ${blockSummary(block)}`
    : block.kind === 'fields' ? block.title : blockSummary(block)).join(' · '));
}
function deferBody(details, build) {
  const ensure = () => {
    if (!lazyBodies.has(details)) return;
    details.append(build());
    lazyBodies.delete(details);
  };
  lazyBodies.set(details, ensure);
  details.addEventListener('toggle', () => { if (details.open) ensure(); });
  return details;
}
function openDisclosure(details) {
  if (!details) return;
  // Synchronous construction also supports links into not-yet-built call blocks.
  lazyBodies.get(details)?.();
  details.open = true;
}
function supportDisclosure(summary, build, keepOpen = false) {
  const details = node('details', 'support-disclosure');
  if (keepOpen) details.dataset.keepOpen = 'true';
  details.append(summary);
  deferBody(details, build);
  if (keepOpen || technicalExpanded) openDisclosure(details);
  return details;
}
function node(tag, className, value) {
  const element = document.createElement(tag);
  element.className = className;
  if (value !== undefined) element.textContent = value;
  return element;
}
function date(value) { return new Date(value).toLocaleString(); }
function code(value) {
  return node('pre', 'item-code', typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}
function disclosure(label, build, className = '') {
  const details = node('details', className);
  details.append(node('summary', '', label));
  return deferBody(details, build);
}
function statusLabel(status) { return status.charAt(0).toUpperCase() + status.slice(1); }
function depthClass(agent) { return `depth-${Math.min(agent?.depth ?? 0, 4)}`; }
function renderHeader(data) {
  document.querySelector('#job-request').append(preview(data.request.prompt, 'request-preview', false));
  const stats = document.querySelector('#job-stats');
  for (const [value, label] of [[data.agents.length, 'Agent instances'], [data.sessions.length, 'Conversations'], [data.totalItems, 'Saved records / annotations']]) {
    const stat = node('div', 'job-stat');
    stat.append(node('strong', '', String(value)), node('span', '', label));
    stats.append(stat);
  }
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
  for (const agent of data.agents) agents.set(agent.id, agent);
  for (const agent of data.agents) {
    const entry = node('li', 'roster-entry');
    entry.dataset.agentId = agent.id;
    const link = node('a', 'roster-link');
    link.setAttribute('aria-disabled', 'true');
    const identity = node('div', 'roster-identity');
    identity.append(node('span', 'agent-number', agentNumber(agent)), node('strong', '', agent.name));
    link.append(identity, node('span', 'roster-task', agent.title));
    const parent = agents.get(agent.parentId);
    link.append(node('span', 'roster-parent', parent ? `↳ From ${agentLabel(parent)}` : 'Root agent'));
    link.append(node('span', 'roster-state', `${statusLabel(agent.status)} · ${agent.id}`));
    link.append(node('span', 'roster-availability', 'No published activity'));
    entry.append(link); document.querySelector('#agent-roster').append(entry);
    rosterLinks.set(agent.id, link);
    const row = node('div', 'agent-directory-row');
    row.append(node('p', 'agent-name', `${agent.name} · ${agent.id} · ${statusLabel(agent.status)}`));
    row.append(node('p', 'agent-path', agent.ancestry.join(' › ')));
    row.append(node('p', 'text-body-secondary small', `Definition: ${agent.definition} · ${agent.sessions.length} conversation(s) · ${agent.title}`));
    row.append(disclosure('Frozen Instructions', () => code(agent.instructions || 'No instructions recorded.')));
    document.querySelector('#agent-tree').append(row);
  }
  document.querySelector('#agent-directory').hidden = false;
  document.querySelector('.agent-sidebar').hidden = false;
  document.querySelector('#agent-count').textContent = String(data.agents.length);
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
function preview(text, id, formatted, structured = false) {
  const json = structured ? structuredValue(text) : null;
  if (json) return structuredPreview(json, text, id);
  const wrapper = node('div', 'block-preview');
  const clipped = Array.from(text).slice(0, 1600).join('');
  const characterLimit = clipped.length < text.length;
  const content = node(formatted ? 'pre' : 'p', `preview-text${formatted ? ' preview-code' : ''}`, clipped || 'Empty text block.');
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
    content.textContent = (expanded ? text : clipped) || 'Empty text block.';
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
// Links materialize only the required record/block from the in-memory snapshot.
// A deep link never fetches data or expands unrelated supporting records.
function revealTarget(id) {
  openDisclosure(recordDisclosures.get(targetRecords.get(id)));
  const target = document.getElementById(id);
  if (!target) return;
  for (let parent = target.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') openDisclosure(parent);
  }
  openDisclosure(target.querySelector(':scope > .support-disclosure'));
  requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
}
function revealHash() { revealTarget(location.hash.slice(1)); }
window.addEventListener('hashchange', revealHash);
function related(target, id, label) {
  if (!targetRecords.has(id)) {
    target.append(node('span', 'text-body-secondary small', 'Related record is unavailable in this saved snapshot.'));
    return;
  }
  const link = node('a', 'related-item', label);
  link.href = `#${id}`;
  link.addEventListener('click', () => revealTarget(id));
  target.append(link);
}
function renderBlock(block, item, index) {
  const section = node('li', `record-block block-${block.kind}`);
  section.id = `${item.id}-block-${index}`;
  section.dataset.kind = block.kind;
  if (block.contentIndex !== undefined) section.dataset.contentIndex = String(block.contentIndex);
  // Compact records already have one disclosure. Don't make their tool arguments
  // require a second click; only mixed/prominent messages need inner disclosures.
  const collapsible = isProminent(item) && !['text', 'image', 'notice', 'workflow'].includes(block.kind);
  const heading = node(collapsible ? 'summary' : 'div', 'block-heading');
  heading.append(node('h5', 'block-title', block.title));
  const location = block.contentIndex !== undefined ? `content[${block.contentIndex}]` : block.field;
  if (location) heading.append(node('span', 'block-location', location));
  if (collapsible) {
    heading.append(node('span', 'detail-teaser', blockSummary(block)));
    section.append(supportDisclosure(heading, () => renderBlockBody(block, item, section.id), !!item.isError));
  } else section.append(heading, renderBlockBody(block, item, section.id));
  return section;
}
function renderBlockBody(block, item, id) {
  const body = node('div', 'block-body');
  const formatted = item.kind === 'tool-result' || !['text', 'reasoning', 'notice', 'workflow'].includes(block.kind);
  body.append(preview(block.text, `${id}-preview`, formatted,
    !['reasoning', 'shell', 'notice', 'workflow', 'image'].includes(block.kind)));
  if (block.image) {
    const image = node('img', 'item-attachment');
    image.alt = 'Image attached to the saved Pi record'; image.loading = 'lazy';
    image.src = `data:${block.image.mimeType};base64,${block.image.data}`;
    body.append(image);
  }
  if (block.callId) body.append(node('p', 'block-call-id', `Call ${block.callId}`));
  if (block.relatedItemId) related(body, block.relatedItemId, 'View Recorded Result');
  else if (block.kind === 'tool-call') body.append(node('p', 'text-body-secondary small mb-0', 'No matching result in this saved snapshot.'));
  return body;
}
function renderItem(item) {
  const prominent = isProminent(item);
  const harness = ['user', 'system', 'developer'].includes(item.kind);
  const article = node('article', `timeline-item item-${item.kind} ${prominent ? 'message-card' : 'compact-record'}${harness ? ' harness-message' : ''}${item.isError ? ' item-error' : ''}${item.source.annotation ? ' workflow-annotation' : ''}`);
  article.id = item.id; article.dataset.kind = item.kind;
  if (item.source.entryId) article.dataset.entryId = item.source.entryId;
  const agent = agents.get(item.agentId);
  const heading = node(prominent ? 'div' : 'summary', 'item-heading');
  const identity = node('div', 'item-identity');
  const actor = item.source.annotation ? 'Workflow'
    : item.kind === 'user' ? `Harness / input → ${agentLabel(agent)}`
    : item.kind === 'developer' ? `Recorded developer → ${agentLabel(agent)}`
    : harness ? `Harness → ${agentLabel(agent)}`
    : item.kind === 'tool-result' ? `Tool → ${agentLabel(agent)}` : agentLabel(agent);
  identity.append(node('span', 'item-actor', actor));
  const tools = item.blocks.filter(block => block.kind === 'tool-call').map(block => block.title.replace('Tool Call · ', ''));
  const title = item.kind === 'agent' && !prominent
    ? tools.length ? `Tool Calls · ${[...new Set(tools)].join(', ')}`
      : item.blocks.some(block => block.kind === 'reasoning') ? 'Agent Reasoning' : item.title
    : item.title;
  identity.append(node('h4', 'item-title', `${title}${item.isError ? ' · Needs Attention' : ''}`));
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString());
  time.dateTime = item.at; time.title = date(item.at);
  heading.append(identity, time);
  if (prominent) article.append(heading, renderRecordBody(item));
  else {
    heading.append(node('span', 'record-teaser', itemSummary(item)));
    const details = supportDisclosure(heading, () => renderRecordBody(item));
    details.classList.add('record-disclosure');
    recordDisclosures.set(item.id, details);
    article.append(details);
  }
  return article;
}
function renderRecordBody(item) {
  const body = node('div', 'record-body');
  const count = item.blocks.filter(block => block.contentIndex !== undefined).length;
  const description = item.source.annotation ? 'Workflow annotation · not a Pi message'
    : item.kind === 'user' ? 'User-role input · may be controller-generated'
    : `${item.payload.type} record${count ? ` · ${count} content block${count === 1 ? '' : 's'}` : ''}`;
  if (item.source.activeBranch === false) body.append(node('p', 'branch-note', 'Off the current Pi branch · preserved history'));
  const blocks = node('ol', 'record-blocks');
  for (const [index, block] of item.blocks.entries()) blocks.append(renderBlock(block, item, index));
  body.append(blocks);
  if (item.callId) body.append(node('p', 'block-call-id', `Call ${item.callId}`));
  if (item.relatedItemId) related(body, item.relatedItemId, 'View Tool Call');
  else if (item.kind === 'tool-result') body.append(node('p', 'text-body-secondary small', 'No matching call on this saved session branch.'));
  const footer = node('footer', 'record-footer');
  footer.append(node('p', 'record-description', description));
  const payload = disclosure('JSON Payload', () => {
    const content = document.createDocumentFragment();
    content.append(node('p', 'item-source', `${item.source.path}${item.source.line ? `:${item.source.line}` : ''} · Journal #${item.source.sequence}${item.source.entryId ? ` · Entry ${item.source.entryId}` : ''}`));
    // Exact source record; no filtering, HTML, or duplicate per-block payloads.
    content.append(code(item.payload));
    return content;
  }, 'json-payload');
  footer.append(payload); body.append(footer);
  return body;
}
function appendGroup(group) {
  let target = groups.get(group.id);
  if (!target) {
    const agent = agents.get(group.agentId);
    target = node('section', `activity-group ${group.ordinal % 2 ? 'group-b' : 'group-a'} ${depthClass(agent)}${agent ? '' : 'workflow-group'}`);
    target.id = group.id;
    target.dataset.agentId = group.agentId ?? '';
    const heading = node('header', 'activity-group-header');
    const identity = node('div', 'group-identity');
    identity.append(node('span', 'agent-number', agent ? agentNumber(agent) : '↳'));
    const name = node('div', 'group-name');
    name.append(node('h3', 'agent-name', agent ? `${agent.name}${group.resumed ? ' · Resumed' : ''}` : 'Workflow checkpoint'));
    if (agent) name.append(node('span', 'group-instance', `${agent.id} · ${agent.parentId ? `Delegated by ${agentLabel(agents.get(agent.parentId))}` : 'Root agent'}`));
    identity.append(name);
    if (group.sessionId) {
      const number = agent?.sessions.findIndex(session => session.sessionId === group.sessionId) + 1;
      const session = node('span', 'group-session', `Conversation ${number || '—'}`);
      session.title = group.sessionId;
      identity.append(session);
    }
    heading.append(identity);
    if (agent) {
      heading.append(node('p', 'group-task', agent.title));
      if (agent.parentId) heading.append(node('p', 'agent-path', agent.ancestry.join(' › ')));
    }
    if (agent) target.append(heading);
    const rosterLink = rosterLinks.get(group.agentId);
    if (rosterLink && !rosterLink.hasAttribute('href')) {
      rosterLink.href = `#${group.id}`;
      rosterLink.removeAttribute('aria-disabled');
      rosterLink.querySelector('.roster-availability').textContent = 'Jump to activity ↗';
    }
    groups.set(group.id, target);
    timeline.append(target);
  }
  for (const item of group.items) target.append(renderItem(item));
}
async function loadSnapshot() {
  timeline.setAttribute('aria-busy', 'true');
  try {
    // Exactly one snapshot request per visit: no paging, polling, or detail fetches.
    const response = await fetch(`/api/jobs/${encodeURIComponent(runId)}/snapshot`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Saved job unavailable.');
    if (data.schemaVersion !== 2) throw new Error('The server is using an older timeline format. Restart it before reloading.');
    renderHeader(data);
    for (const group of data.groups) for (const item of group.items) {
      targetRecords.set(item.id, item.id);
      item.blocks.forEach((_, index) => targetRecords.set(`${item.id}-block-${index}`, item.id));
    }
    for (const group of data.groups) appendGroup(group);
    const count = timeline.querySelectorAll('.timeline-item').length;
    document.querySelector('#item-count').textContent = `${count} saved records / annotations · Complete snapshot`;
    technicalToggle.hidden = count === 0;
    revealHash();
    requestAnimationFrame(() => { for (const update of previewUpdates.values()) update(); });
    loadStatus.textContent = count ? '' : 'No published activity yet.';
    loadStatus.hidden = count > 0;
  } catch (error) {
    loadStatus.textContent = `${error.message} Reload manually to try again. No automatic retry was attempted.`;
    // Never fetch a replacement snapshot behind the reader's back.
  } finally { timeline.setAttribute('aria-busy', 'false'); }
}
technicalToggle.addEventListener('click', () => {
  technicalExpanded = !technicalExpanded;
  technicalToggle.setAttribute('aria-pressed', String(technicalExpanded));
  technicalToggle.textContent = technicalExpanded ? 'Collapse Supporting Details' : 'Expand Supporting Details';
  for (const details of timeline.querySelectorAll('.support-disclosure')) {
    if (technicalExpanded || details.dataset.keepOpen === 'true') openDisclosure(details);
    else details.open = false;
  }
});
void loadSnapshot();
