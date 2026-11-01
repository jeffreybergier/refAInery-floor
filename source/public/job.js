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
const toolReferences = new Map();
const adjacentTools = new Map();
const itemPresentations = new WeakMap();
let readingGroups = [];
let readingAgent = null;
let readingFrame = 0;
const technicalToggle = document.querySelector('#technical-toggle');
const orderSelect = document.querySelector('#timeline-order');
// Order is a local presentation choice for this visit, never a storage sort.
orderSelect.value = 'chronological';
let reverseOrder = false;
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
function presentation(item) {
  if (itemPresentations.has(item)) return itemPresentations.get(item);
  // Inspect blocks once, not once per rendered block in a many-call record.
  const calls = item.blocks.filter(block => block.kind === 'tool-call');
  const hasMessage = item.blocks.some(block => block.kind === 'image' ||
    (block.kind === 'text' && block.text.trim()));
  const prominent = !!item.isError || ['user', 'developer', 'handoff', 'return', 'rollover', 'lifecycle'].includes(item.kind) ||
    (['agent', 'system', 'extension'].includes(item.kind) && hasMessage);
  const value = { calls, prominent,
    // Error flags must not change whether a call is presented as a tool row.
    singleCall: item.kind === 'agent' && !hasMessage && calls.length === 1 ? calls[0] : null,
    batch: item.kind === 'agent' && !prominent && calls.length > 1 };
  itemPresentations.set(item, value);
  return value;
}
function isProminent(item) { return presentation(item).prominent; }
function toolCalls(item) { return presentation(item).calls; }
function singleToolCall(item) { return presentation(item).singleCall; }
function toolBatch(item) { return presentation(item).batch; }
function indexTools(data) {
  let number = 0;
  for (const group of data.groups) for (const item of group.items) {
    item.blocks.forEach((block, index) => {
      if (block.kind === 'tool-call') toolReferences.set(`${item.id}-block-${index}`, `T${String(++number).padStart(2, '0')}`);
    });
  }
  // Use the backend's session/branch-scoped links, never raw call IDs or names.
  for (const group of data.groups) for (const [index, item] of group.items.entries()) {
    if (item.kind !== 'tool-result') continue;
    const reference = toolReferences.get(item.relatedItemId);
    if (reference) toolReferences.set(item.id, reference);
    const previous = group.items[index - 1];
    const call = previous && singleToolCall(previous);
    if (call && item.relatedItemId === `${previous.id}-block-${previous.blocks.indexOf(call)}`) {
      adjacentTools.set(previous.id, 'start'); adjacentTools.set(item.id, 'end');
    }
  }
}
function toolHeading(direction, name, text, target, item, block = false) {
  const heading = node('summary', 'tool-row');
  heading.dataset.direction = direction;
  const kind = node('span', 'tool-direction');
  const icon = node('span', 'tool-icon', direction === 'call' ? '↗' : '↙');
  icon.setAttribute('aria-hidden', 'true');
  kind.append(icon, node('span', '', direction === 'call' ? 'Call' : 'Result'));
  const title = node(block ? 'h5' : 'h4', `tool-name ${block ? 'block-title' : 'item-title'}`, name);
  title.title = name;
  const reference = toolReferences.get(target);
  const badge = node('span', `tool-ref${reference ? '' : ' tool-unpaired'}`, reference || 'Unpaired');
  badge.title = reference ? `Tool interaction ${reference}` : 'No matching call in this saved session branch';
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString());
  time.dateTime = item.at; time.title = date(item.at);
  heading.append(kind, title, node('span', 'tool-teaser', text), badge, time);
  if (item.isError) heading.append(node('span', 'tool-attention', 'Needs attention'));
  return heading;
}
// Track the section being read, not a running agent. Passive scroll/resize events
// schedule one local frame, with logarithmic section lookup and no storage reads.
function scheduleReadingUpdate() {
  if (readingFrame) return;
  readingFrame = requestAnimationFrame(() => {
    readingFrame = 0;
    const line = Math.min(160, innerHeight / 3);
    let low = 0, high = readingGroups.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (readingGroups[mid].getBoundingClientRect().top <= line) low = mid + 1;
      else high = mid;
    }
    const group = readingGroups[Math.max(0, low - 1)];
    const rect = group?.getBoundingClientRect();
    const agent = rect && rect.top < innerHeight && rect.bottom > line ? group.dataset.agentId || null : null;
    if (agent === readingAgent) return;
    const previous = rosterLinks.get(readingAgent), current = rosterLinks.get(agent);
    if (previous) {
      previous.removeAttribute('aria-current');
      previous.querySelector('.roster-availability').textContent = 'Jump to activity ↗';
    }
    if (current) {
      current.setAttribute('aria-current', 'location');
      current.querySelector('.roster-availability').textContent = 'Reading this section';
    }
    readingAgent = agent;
  });
}
window.addEventListener('scroll', scheduleReadingUpdate, { passive: true });
window.addEventListener('resize', scheduleReadingUpdate);
function updateActivityNavigation(orderedGroups) {
  readingGroups = orderedGroups;
  const seen = new Set();
  for (const group of readingGroups) {
    const agentId = group.dataset.agentId;
    const link = rosterLinks.get(agentId);
    if (!link || seen.has(agentId)) continue;
    seen.add(agentId);
    // Jump to the first visible stretch: earliest or latest, depending on order.
    link.href = `#${group.id}`;
    link.removeAttribute('aria-disabled');
    if (agentId !== readingAgent) link.querySelector('.roster-availability').textContent = 'Jump to activity ↗';
  }
  scheduleReadingUpdate();
}
function setTimelineOrder(reverse) {
  if (reverse === reverseOrder) return;
  reverseOrder = reverse;
  const orderedGroups = [...groups.values()];
  const orderedAgents = [...rosterLinks.values()];
  if (reverse) { orderedGroups.reverse(); orderedAgents.reverse(); }
  // Move existing nodes in actual reading/tab order. Never rebuild records or
  // reverse content blocks inside a message; open details and lazy bodies survive.
  for (const group of orderedGroups) {
    const items = [...group.querySelectorAll(':scope > .timeline-item')].reverse();
    for (const item of items) group.append(item);
    timeline.append(group);
  }
  const roster = document.querySelector('#agent-roster');
  for (const link of orderedAgents) roster.append(link.parentElement);
  // A result precedes its call in reverse order; brackets still enclose the pair.
  for (const [id, position] of adjacentTools) {
    const item = document.getElementById(id);
    const start = (position === 'start') !== reverse;
    item.classList.toggle('tool-pair-start', start);
    item.classList.toggle('tool-pair-end', !start);
  }
  document.querySelector('#timeline-order-note').textContent = reverse ? 'Newest first.' : 'Oldest first.';
  updateActivityNavigation(orderedGroups);
  // Show the beginning of the new order, rather than leaving scroll anchoring
  // on an arbitrary record halfway through the newly reversed conversation.
  requestAnimationFrame(() => {
    document.querySelector('.activity-column').scrollIntoView({ block: 'start' });
    scheduleReadingUpdate();
  });
}
orderSelect.addEventListener('change', () => setTimelineOrder(orderSelect.value === 'reverse'));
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
  details.addEventListener('toggle', () => {
    if (details.open) ensure();
    scheduleReadingUpdate();
  });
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
  scheduleReadingUpdate();
});
function preview(text, id, formatted, structured = false) {
  const json = structured ? structuredValue(text) : null;
  if (json) return structuredPreview(json, text, id);
  const emptyText = text.length ? '' : 'Empty text block.';
  // Saved narrative often ends in several blank lines. Don't let that padding
  // occupy a whole message preview; formatted tool output and payloads stay exact.
  if (!formatted) text = text.trimEnd();
  const wrapper = node('div', 'block-preview');
  const clipped = Array.from(text).slice(0, 1600).join('');
  const characterLimit = clipped.length < text.length;
  const content = node(formatted ? 'pre' : 'p', `preview-text${formatted ? ' preview-code' : ''}`, clipped || emptyText);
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
    content.textContent = (expanded ? text : clipped) || emptyText;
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
  requestAnimationFrame(() => {
    target.scrollIntoView({ block: 'start' });
    scheduleReadingUpdate();
  });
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
  // Single-call records already have a tool-row disclosure. Mixed messages and
  // batches expose equally styled per-call rows, without moving any content.
  const blockDisclosures = !singleToolCall(item) && item.kind !== 'tool-result' && (isProminent(item) || toolBatch(item));
  if (block.kind === 'tool-call' && blockDisclosures) {
    const heading = toolHeading('call', block.title.replace('Tool Call · ', ''), blockSummary(block), section.id, item, true);
    const details = supportDisclosure(heading, () => renderBlockBody(block, item, section.id), !!item.isError);
    details.classList.add('tool-surface');
    if (item.isError) details.classList.add('tool-failed');
    section.append(details);
    return section;
  }
  const collapsible = blockDisclosures && !['text', 'image', 'notice', 'workflow'].includes(block.kind);
  const heading = node(collapsible ? 'summary' : 'div', 'block-heading');
  heading.append(node('h5', 'block-title', block.kind === 'tool-call' ? 'Arguments' : block.title));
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
  if (block.relatedItemId) related(body, block.relatedItemId, 'Jump to Result');
  else if (block.kind === 'tool-call') body.append(node('p', 'text-body-secondary small mb-0', 'No matching result in this saved snapshot.'));
  return body;
}
function renderItem(item) {
  const prominent = isProminent(item);
  const harness = ['user', 'system', 'developer'].includes(item.kind);
  const batch = toolBatch(item);
  const article = node('article', `timeline-item item-${item.kind} ${prominent ? 'message-card' : batch ? 'batch-record' : 'compact-record'}${harness ? ' harness-message' : ''}${item.isError ? ' item-error' : ''}${item.source.annotation ? ' workflow-annotation' : ''}`);
  article.id = item.id; article.dataset.kind = item.kind;
  if (item.source.entryId) article.dataset.entryId = item.source.entryId;
  const call = singleToolCall(item);
  if (call || item.kind === 'tool-result') {
    article.classList.add('tool-record');
    if (adjacentTools.has(item.id)) article.classList.add(`tool-pair-${adjacentTools.get(item.id)}`);
    const direction = call ? 'call' : 'result';
    const target = call ? `${item.id}-block-${item.blocks.indexOf(call)}` : item.id;
    const heading = toolHeading(direction, call ? call.title.replace('Tool Call · ', '')
      : item.title.replace('Tool Result · ', ''), call ? blockSummary(call) : itemSummary(item), target, item);
    const details = supportDisclosure(heading, () => renderRecordBody(item), !!item.isError);
    details.classList.add('record-disclosure', 'tool-surface');
    if (item.isError) details.classList.add('tool-failed');
    recordDisclosures.set(item.id, details);
    article.append(details);
    return article;
  }
  const heading = node(prominent || batch ? 'div' : 'summary', 'item-heading');
  const identity = node('div', 'item-identity');
  if (item.source.annotation) identity.append(node('span', 'item-actor', 'Workflow'));
  const title = batch ? `${toolCalls(item).length} Tool Calls · One Saved Record`
    : item.kind === 'agent' ? item.blocks.some(block => block.kind === 'text' && block.text.trim()) ? 'Agent Message'
      : item.blocks.some(block => block.kind === 'reasoning') ? 'Reasoning' : item.title
    : item.kind === 'user' ? 'Harness Message'
    : item.kind === 'system' ? 'System Instructions' : item.title;
  identity.append(node('h4', 'item-title', `${title}${item.isError ? ' · Needs Attention' : ''}`));
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString());
  time.dateTime = item.at; time.title = date(item.at);
  heading.append(identity, time);
  if (prominent || batch) article.append(heading, renderRecordBody(item));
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
  if (item.relatedItemId) related(body, item.relatedItemId, 'Jump to Call');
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
    const numberBadge = node('span', 'agent-number', agent ? agentNumber(agent) : '↳');
    numberBadge.id = `${group.id}-number`;
    identity.append(numberBadge);
    const name = node('div', 'group-name');
    const agentHeading = node('h3', 'agent-name', agent ? `${agent.name}${group.resumed ? ' · Resumed' : ''}` : 'Workflow checkpoint');
    agentHeading.id = `${group.id}-agent`;
    name.append(agentHeading);
    if (agent) target.setAttribute('aria-labelledby', `${numberBadge.id} ${agentHeading.id}`);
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
    indexTools(data);
    for (const group of data.groups) appendGroup(group);
    updateActivityNavigation([...groups.values()]);
    const count = timeline.querySelectorAll('.timeline-item').length;
    document.querySelector('#item-count').textContent = `${count} saved records / annotations · Complete snapshot`;
    technicalToggle.hidden = count === 0;
    orderSelect.disabled = count === 0;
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
