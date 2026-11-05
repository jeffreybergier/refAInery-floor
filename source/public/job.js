import { structuredValue, structuredPreview } from './json-preview.js';

const timeline = document.querySelector('#timeline');
const loadStatus = document.querySelector('#load-status');
const runId = location.pathname.split('/').at(-1);
const api = `/api/jobs/${encodeURIComponent(runId)}`;
const agents = new Map(), disclosures = new Map(), detailsCache = new Map(), rosterLinks = new Map();
const lazyBodies = new WeakMap();
const form = document.querySelector('#timeline-filters');
// Applying filters leaves any source anchor behind; otherwise the anchor would
// force tier 4 again and silently override the chosen visibility settings.
form.action = location.pathname;
const toolErrors = document.querySelector('#always-tool-errors');
const updates = document.querySelector('#check-updates');
const updateStatus = document.querySelector('#updates-status');
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
let snapshot, readingGroups = [], readingAgent = null, readingFrame = 0;
let timer, pollBusy = false, pendingUpdate = false, leaving = false;
let lifecycle = new AbortController();

function node(tag, className = '', text) {
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function date(value) { return new Date(value).toLocaleString(); }
function label(value) { return value.charAt(0).toUpperCase() + value.slice(1); }
function agentLabel(agent) { return agent ? `${agent.name} #${String(agent.number).padStart(2, '0')}` : 'Workflow'; }
function code(value) { return node('pre', 'item-code', typeof value === 'string' ? value : JSON.stringify(value, null, 2)); }
function pageURL(changes = {}, target = '') {
  const url = new URL(location.pathname, location.origin);
  const values = snapshot?.query ?? { level: 2, q: '', order: 'asc', limit: 100, toolErrors: 1 };
  for (const [key, value] of Object.entries({ ...values, ...(updates.checked ? { updates: 1 } : {}), ...changes })) {
    if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  url.hash = target;
  return url.pathname + url.search + url.hash;
}
function targetURL(id) { return pageURL({ level: 4, q: '', cursor: null }, id); }
function refreshURL() { return pageURL({ cursor: null, ...(updates.checked ? { order: 'desc' } : {}) }); }
function linkTarget(id, text, className = 'related-item') {
  const link = node('a', className, text); link.href = targetURL(id); link.dataset.target = id; return link;
}
async function json(url) {
  const response = await fetch(url, { signal: lifecycle.signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Saved activity is unavailable.');
  return data;
}
function detail(id) {
  if (!detailsCache.has(id)) {
    const request = json(`${api}/records/${encodeURIComponent(id)}?revision=${snapshot.revision}`)
      .catch(error => { detailsCache.delete(id); throw error; });
    detailsCache.set(id, request);
  }
  return detailsCache.get(id);
}
/** One construction/request per disclosure. Failed loads retry only on an
 * explicit click; a revision conflict never silently mixes old and new data. */
function disclosure(title, build, className = '') {
  const element = node('details', className);
  element.append(typeof title === 'string' ? node('summary', '', title) : title);
  let built = false, pending;
  const ensure = () => {
    if (built) return Promise.resolve();
    if (pending) return pending;
    const status = node('p', 'detail-status', 'Loading details…'); status.setAttribute('role', 'status');
    element.append(status);
    pending = Promise.resolve().then(build).then(content => {
      status.remove(); element.append(content); built = true;
    }, error => {
      status.textContent = error.message + ' ';
      const retry = node('button', 'preview-toggle', 'Retry'); retry.type = 'button';
      retry.addEventListener('click', () => { status.remove(); void ensure(); });
      const refresh = node('a', 'related-item', 'Refresh activity'); refresh.href = refreshURL();
      status.append(retry, refresh);
    }).finally(() => { pending = undefined; scheduleReadingUpdate(); });
    return pending;
  };
  lazyBodies.set(element, ensure);
  element.addEventListener('toggle', () => { if (element.open) void ensure(); });
  return element;
}
async function openDisclosure(element) {
  if (!element) return;
  element.open = true;
  await lazyBodies.get(element)?.();
}
function statsView(stats) {
  const text = [];
  if (stats.round !== null) text.push(`Round ${stats.round}`);
  if (stats.provider) text.push(stats.provider);
  if (stats.model) text.push(stats.model);
  if (stats.durationMs !== null) text.push(`${(stats.durationMs / 1000).toFixed(2)}s · ${stats.timingSource === 'pi-elapsed' ? 'Pi elapsed' : 'harness elapsed'}`);
  for (const [key, name] of [['input', 'input'], ['output', 'output'], ['cacheRead', 'cache read'], ['cacheWrite', 'cache write']]) {
    if (stats.usage[key] !== undefined) text.push(`${stats.usage[key].toLocaleString()} ${name}`);
  }
  if (stats.usage.reasoning !== undefined) text.push(`${stats.usage.reasoning.toLocaleString()} reasoning (included in output)`);
  if (stats.cost) text.push(`${money.format(stats.cost.amount)} · ${stats.cost.source === 'frozen-pricing' ? 'estimated from frozen prices' : stats.cost.source}`);
  else text.push('Cost unknown');
  const result = node('p', 'response-stats', text.join(' · '));
  result.title = 'Saved response accounting, not an independently verified invoice. Tool execution time is separate.';
  return result;
}
function renderHeader(data) {
  const request = document.querySelector('#job-request');
  request.append(node('p', 'preview-text', data.request.prompt));
  // A short request can still wrap past five lines on a phone. Always provide
  // an expansion; only character-truncated requests need an additional read.
  request.append(disclosure('Full request', async () => code(data.request.truncated
    ? (await detail('request')).text : data.request.prompt)));
  const badge = document.querySelector('#job-status'); badge.hidden = false;
  badge.textContent = `${data.archived ? 'Archived · ' : ''}${label(data.status)}`;
  badge.classList.add(data.status === 'completed' ? 'badge-completed' : data.status === 'running' ? 'badge-running' : 'badge-attention');
  for (const [value, name] of [[data.agents.length, 'Agent instances'], [data.sessions.length, 'Conversations'],
    [data.totalItems, 'Saved records / annotations'], [data.accounting.calls, 'Recorded model calls']]) {
    const stat = node('div', 'job-stat'); stat.append(node('strong', '', String(value)), node('span', '', name));
    document.querySelector('#job-stats').append(stat);
  }
  document.querySelector('#accounting-note').textContent = data.accounting.calls
    ? `Provider-reported cost: ${data.accounting.costCoverage ? money.format(data.accounting.reportedCost) : 'not recorded'} · Cost coverage ${data.accounting.costCoverage}/${data.accounting.calls} calls. ${data.accounting.attributed} responses linked by provider ID. Estimates and nested-tool usage are not added to this total.`
    : 'No inference accounting was recorded for this historical or synthetic run.';
  document.querySelector('#job-meta').textContent = `${data.environment === 'prod' ? 'Production' : 'Test'} · ${data.runId} · Started ${date(data.startedAt)}${data.endedAt ? ` · Ended ${date(data.endedAt)}` : ''}`;
  document.querySelector('#snapshot-note').textContent = `Published ${date(data.publishedAt)}. Status is a saved checkpoint, not proof that a worker is alive. Details are pinned to this revision.`;
  const warnings = [];
  if (data.incomplete) warnings.push('The journal has an unpublished tail. Only committed events are shown; recovery may be required.');
  if (location.hash) warnings.push('Source links show all levels and clear search so the target can be inspected.');
  if (warnings.length) { const notice = document.querySelector('#job-warning'); notice.hidden = false; notice.textContent = warnings.join(' '); }
  for (const agent of data.agents) agents.set(agent.id, agent);
  const orderedAgents = data.query.order === 'desc' ? [...data.agents].reverse() : data.agents;
  const outline = data.query.order === 'desc' ? [...data.outline].reverse() : data.outline;
  for (const agent of orderedAgents) {
    const entry = node('li', 'roster-entry'); entry.dataset.agentId = agent.id;
    const group = outline.find(group => group.agentId === agent.id);
    const link = group ? linkTarget(group.id, undefined, 'roster-link') : node('a', 'roster-link');
    if (!group) link.setAttribute('aria-disabled', 'true');
    const identity = node('div', 'roster-identity');
    identity.append(node('span', 'agent-number', `#${String(agent.number).padStart(2, '0')}`), node('strong', '', agent.name));
    link.append(identity, node('span', 'roster-task', agent.title),
      node('span', 'roster-parent', agent.parentId ? `↳ From ${agentLabel(agents.get(agent.parentId))}` : 'Root agent'),
      node('span', 'roster-state', `${label(agent.status)} · ${agent.id}`),
      node('span', 'roster-availability', group ? 'Jump to activity ↗' : 'No published activity'));
    entry.append(link); document.querySelector('#agent-roster').append(entry); rosterLinks.set(agent.id, link);
    const directory = node('div', 'agent-directory-row');
    directory.append(node('p', 'agent-name', agentLabel(agent)), node('p', 'agent-path', agent.ancestry.join(' › ')),
      disclosure('Frozen Instructions', async () => code((await detail(agent.id)).text || 'No instructions recorded.')));
    document.querySelector('#agent-tree').append(directory);
  }
  document.querySelector('.agent-sidebar').hidden = false;
  document.querySelector('#agent-count').textContent = String(data.agents.length);
  for (const session of data.sessions) {
    const entry = node('li'), link = node('a', '', session.sessionId); link.href = session.url; entry.append(link);
    document.querySelector('#session-links').append(entry);
  }
  document.querySelector('#session-downloads').hidden = !data.sessions.length;
}
function heading(item, tag = 'div') {
  const row = node(tag, 'item-heading');
  const identity = node('div', 'item-identity');
  const title = item.kind === 'user' ? 'Harness Message' : item.kind === 'agent' && item.handoff
    ? `${{ assignment: 'Assigned work', context: 'Goal context requested', result: 'Outcome submitted · acceptance pending' }[item.handoff]} · Agent Message`
    : item.kind === 'agent' && item.prominent ? 'Agent Message' : item.title;
  identity.append(node('h4', 'item-title', title + (item.isError ? ' · Needs attention' : '')));
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString()); time.dateTime = item.at; time.title = date(item.at);
  row.append(identity, time); return row;
}
function toolHeading(item, block, tag = 'summary') {
  const direction = block ? 'call' : 'result';
  const row = node(tag, 'tool-row'); row.dataset.direction = direction;
  row.append(node('span', 'tool-direction', block ? '↗ Call' : '↙ Result'),
    node('h4', 'tool-name', (block?.title ?? item.title).replace(/^Tool (Call|Result) · /, '')),
    node('span', 'tool-teaser', block?.summary ?? item.summary ?? ''),
    node('span', 'tool-ref', block?.reference ?? item.reference ?? 'Unpaired'));
  const time = node('time', 'item-time', new Date(item.at).toLocaleTimeString()); time.dateTime = item.at; row.append(time);
  if (item.isError) row.append(node('span', 'tool-attention', 'Needs attention'));
  return row;
}
function renderItem(item) {
  const article = node('article', `timeline-item item-${item.kind} ${item.prominent ? 'message-card' : 'compact-record'}${item.isError ? ' item-error' : ''}${item.source.annotation ? ' workflow-annotation' : ''}`);
  article.id = item.id; article.dataset.kind = item.kind;
  if (item.handoff) { article.classList.add(`handoff-${item.handoff}`); article.dataset.handoff = item.handoff; }
  if (['user', 'system', 'developer'].includes(item.kind)) article.classList.add('harness-message');
  const call = item.singleCall === null ? null : item.blocks.find(block => block.index === item.singleCall);
  const tool = !item.prominent && (call || item.kind === 'tool-result');
  let summary;
  if (tool) { article.classList.add('tool-record'); summary = toolHeading(item, call); }
  else if (item.prominent || item.blocks.some(block => block.kind === 'tool-call')) {
    if (!item.prominent) article.classList.add('batch-record');
    article.append(heading(item));
    const overview = node('div', 'record-preview');
    for (const block of item.blocks) {
      const section = node('div', `summary-block block-${block.kind}`); section.dataset.contentIndex = String(block.contentIndex ?? '');
      if (block.kind === 'tool-call') {
        section.append(toolHeading(item, block, 'div'), linkTarget(`${item.id}-block-${block.index}`, 'Inspect Call'));
      } else if (block.kind === 'handoff') {
        section.append(node('h5', 'block-title', block.title));
        const secondary = block.field === 'result.originalRequest' || block.field?.startsWith('result.childResults[');
        if (!secondary) section.append(node('p', 'preview-text', block.text || block.summary));
        // Always offer full text: CSS can clamp a short multiline value even
        // when the server's character budget did not truncate it.
        section.append(disclosure(`Show full ${block.title.toLowerCase()}`, async () => {
          const full = await detail(item.id);
          const body = node('p', 'handoff-full-text');
          body.textContent = full.blocks[block.index].text;
          return body;
        }, 'handoff-disclosure'));
      } else {
        if (!['text', 'workflow'].includes(block.kind)) section.append(node('h5', 'block-title', block.title));
        section.append(node('p', 'preview-text', block.text || block.summary));
      }
      overview.append(section);
    }
    if (item.totalBlocks > item.blocks.length) overview.append(node('p', 'detail-hint', 'Additional blocks are available in the full record.'));
    article.append(overview);
    summary = node('summary', '', 'Full record and source');
  } else {
    summary = heading(item, 'summary'); summary.append(node('span', 'record-teaser', item.summary));
  }
  if (item.stats && !tool) article.append(statsView(item.stats));
  const details = disclosure(summary, async () => renderRecordBody(await detail(item.id)),
    `record-disclosure${tool ? ' tool-surface support-disclosure' : ''}`);
  disclosures.set(item.id, details); article.append(details);
  if (item.stats && tool) article.append(statsView(item.stats));
  if (item.sourceBytes > 128 * 1024) {
    const hint = node('p', 'detail-hint', `${Math.ceil(item.sourceBytes / 1024).toLocaleString()} KiB source record. `);
    const download = node('a', '', 'Download without rendering');
    download.href = `${api}/records/${item.id}?revision=${snapshot.revision}&download=1`;
    hint.append(download); article.append(hint);
  }
  return article;
}

// Only explicitly opened detail bodies need overflow observation. Initial list
// previews need no JSON parsing, text extraction, layout measurements or images.
const previewUpdates = new WeakMap();
const previewObserver = new ResizeObserver(entries => {
  for (const entry of entries) previewUpdates.get(entry.target)?.();
});
function preview(text, id, formatted, structured = false) {
  const value = structured ? structuredValue(text) : null;
  if (value) return structuredPreview(value, text, id);
  if (!formatted) text = text.trimEnd();
  const wrapper = node('div', 'block-preview');
  const clipped = Array.from(text.slice(0, 3200)).slice(0, 1600).join('');
  const content = node(formatted ? 'pre' : 'p', `preview-text${formatted ? ' preview-code' : ''}`, clipped || 'Empty text block.'); content.id = id;
  const toggle = node('button', 'preview-toggle', 'Show More'); toggle.type = 'button'; toggle.hidden = true;
  toggle.setAttribute('aria-controls', id); toggle.setAttribute('aria-expanded', 'false');
  let expanded = false;
  const update = () => { if (!expanded) toggle.hidden = clipped.length === text.length && content.scrollHeight <= content.clientHeight + 1; };
  toggle.addEventListener('click', () => {
    expanded = !expanded; content.textContent = (expanded ? text : clipped) || 'Empty text block.';
    content.classList.toggle('preview-expanded', expanded); toggle.textContent = expanded ? 'Show Less' : 'Show More';
    toggle.setAttribute('aria-expanded', String(expanded)); if (!expanded) requestAnimationFrame(update);
  });
  wrapper.append(content, toggle); previewUpdates.set(content, update); previewObserver.observe(content); return wrapper;
}
function renderBlock(block, item, index) {
  const section = node('li', `record-block block-${block.kind}`); section.id = `${item.id}-block-${index}`;
  section.dataset.kind = block.kind;
  if (block.contentIndex !== undefined) section.dataset.contentIndex = String(block.contentIndex);
  const body = () => {
    const result = node('div', 'block-body');
    result.append(preview(block.text, `${section.id}-preview`, (item.kind === 'tool-result' && block.field !== 'details.report' && block.kind !== 'handoff') || !['text', 'reasoning', 'notice', 'workflow', 'handoff'].includes(block.kind),
      block.field !== 'details.report' && !['reasoning', 'shell', 'notice', 'workflow', 'image', 'handoff'].includes(block.kind)));
    if (block.image) {
      const image = node('img', 'item-attachment'); image.alt = 'Saved Pi attachment'; image.loading = 'lazy';
      image.src = `data:${block.image.mimeType};base64,${block.image.data}`; result.append(image);
    }
    if (block.callId) result.append(node('p', 'block-call-id', `Call ${block.callId}`));
    if (block.relatedItemId) result.append(linkTarget(block.relatedItemId, 'Jump to Result'));
    else if (block.kind === 'tool-call') result.append(node('p', 'detail-hint', 'No matching result in this saved revision.'));
    return result;
  };
  if (['text', 'image', 'workflow', 'notice', 'handoff'].includes(block.kind)) {
    if (block.kind === 'handoff') section.append(node('h5', 'block-title', block.title));
    section.append(body());
  }
  else {
    const title = block.kind === 'tool-call' ? toolHeading(item, block) : node('summary', 'block-heading');
    if (block.kind !== 'tool-call') title.append(node('h5', 'block-title', block.title), node('span', 'block-location',
      block.contentIndex !== undefined ? `content[${block.contentIndex}]` : block.field ?? ''));
    section.append(disclosure(title, body, `support-disclosure${block.kind === 'tool-call' ? ' tool-surface' : ''}`));
  }
  return section;
}
function renderRecordBody(item) {
  const body = node('div', 'record-body');
  if (item.source.activeBranch === false) body.append(node('p', 'branch-note', 'Off the current Pi branch · preserved history'));
  const blocks = node('ol', 'record-blocks');
  for (const [index, block] of item.blocks.entries()) blocks.append(renderBlock(block, item, index));
  body.append(blocks);
  if (item.callId) body.append(node('p', 'block-call-id', `Call ${item.callId}`));
  if (item.relatedItemId) body.append(linkTarget(item.relatedItemId, 'Jump to Call'));
  else if (item.kind === 'tool-result') body.append(node('p', 'detail-hint', 'No matching call in this saved session branch.'));
  const footer = node('footer', 'record-footer');
  footer.append(node('p', 'record-description', item.source.annotation ? 'Workflow annotation · not a Pi message' : `${item.payload.type} record · original block order`));
  footer.append(disclosure('JSON Payload', () => {
    const content = document.createDocumentFragment();
    content.append(node('p', 'item-source', `${item.source.path}:${item.source.line} · Journal #${item.source.sequence}${item.source.entryId ? ` · Entry ${item.source.entryId}` : ''}`), code(item.payload));
    return content;
  }, 'json-payload'));
  const download = node('a', 'related-item', 'Download source record');
  download.href = `${api}/records/${item.id}?revision=${snapshot.revision}&download=1`; footer.append(download);
  body.append(footer); return body;
}
function renderGroup(group) {
  const agent = agents.get(group.agentId);
  const target = node('section', `activity-group ${group.ordinal % 2 ? 'group-b' : 'group-a'} depth-${Math.min(agent?.depth ?? 0, 4)}${agent ? '' : ' workflow-group'}`);
  target.id = group.id; target.dataset.agentId = group.agentId ?? '';
  if (agent) {
    const header = node('header', 'activity-group-header'), identity = node('div', 'group-identity');
    const number = node('span', 'agent-number', `#${String(agent.number).padStart(2, '0')}`);
    const name = node('h3', 'agent-name', agent.name + (group.resumed ? ' · Resumed' : '')); name.id = `${group.id}-agent`;
    target.setAttribute('aria-labelledby', name.id);
    const names = node('div', 'group-name');
    names.append(name, node('span', 'group-instance', `${agent.id} · ${agent.parentId ? `Delegated by ${agentLabel(agents.get(agent.parentId))}` : 'Root agent'}`));
    identity.append(number, names);
    if (group.sessionId) {
      const conversation = agent.sessions.findIndex(session => session.sessionId === group.sessionId) + 1;
      identity.append(node('span', 'group-session', `Conversation ${conversation}`));
    }
    header.append(identity, node('p', 'group-task', agent.title), node('p', 'agent-path', agent.ancestry.join(' › ')));
    target.append(header);
  }
  for (const item of group.items) target.append(renderItem(item));
  // Pair decoration is allowed only for adjacent original records, not records
  // made adjacent by filtering. Matching IDs are supplied by the index.
  for (let index = 1; index < group.items.length; index++) {
    const a = group.items[index - 1], b = group.items[index];
    const [call, result] = a.kind === 'tool-result' ? [b, a] : [a, b];
    if (call.singleCall !== null && result.kind === 'tool-result' &&
        Math.abs(Number(a.id.slice(5)) - Number(b.id.slice(5))) === 1 &&
        result.relatedItemId === `${call.id}-block-${call.singleCall}`) {
      target.querySelector(`#${a.id}`).classList.add('tool-pair-start');
      target.querySelector(`#${b.id}`).classList.add('tool-pair-end');
    }
  }
  return target;
}
function scheduleReadingUpdate() {
  if (readingFrame) return;
  readingFrame = requestAnimationFrame(() => {
    readingFrame = 0;
    const line = Math.min(160, innerHeight / 3); let low = 0, high = readingGroups.length;
    while (low < high) { const mid = (low + high) >>> 1; if (readingGroups[mid].getBoundingClientRect().top <= line) low = mid + 1; else high = mid; }
    const group = readingGroups[Math.max(0, low - 1)], rect = group?.getBoundingClientRect();
    const id = rect && rect.top < innerHeight && rect.bottom > line ? group.dataset.agentId || null : null;
    if (id === readingAgent) return;
    const previous = rosterLinks.get(readingAgent), current = rosterLinks.get(id);
    if (previous) { previous.removeAttribute('aria-current'); previous.querySelector('.roster-availability').textContent = 'Jump to activity ↗'; }
    if (current) { current.setAttribute('aria-current', 'location'); current.querySelector('.roster-availability').textContent = 'Reading this section'; }
    readingAgent = id;
  });
}
async function revealTarget(id) {
  if (!/^(?:group-[1-9]\d*|item-[1-9]\d*(?:-block-\d+)?)$/.test(id)) return;
  const record = /^item-\d+/.exec(id)?.[0];
  const local = document.getElementById(record ?? id);
  if (!local) { location.assign(targetURL(id)); return; }
  if (record) await openDisclosure(disclosures.get(record));
  const target = document.getElementById(id);
  if (!target) return;
  await openDisclosure(target.querySelector(':scope > .support-disclosure'));
  requestAnimationFrame(() => { target.scrollIntoView({ block: 'start' }); scheduleReadingUpdate(); });
}
document.addEventListener('click', event => {
  const link = event.target.closest('a[data-target]');
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const id = link.dataset.target, record = /^item-\d+/.exec(id)?.[0];
  if (!document.getElementById(record ?? id)) { location.assign(link.href); return; }
  history.pushState(null, '', location.pathname + location.search + `#${id}`);
  void revealTarget(id);
});
window.addEventListener('hashchange', () => { if (snapshot) void revealTarget(location.hash.slice(1)); });
window.addEventListener('scroll', scheduleReadingUpdate, { passive: true });
window.addEventListener('resize', scheduleReadingUpdate);

function updateNotice() {
  updateStatus.replaceChildren(node('span', '', 'New activity is available. '));
  const refresh = node('a', '', 'Show latest activity'); refresh.href = refreshURL(); updateStatus.append(refresh);
}
function schedulePoll() {
  clearTimeout(timer);
  if (leaving || document.hidden || !updates.checked || snapshot?.status !== 'running' || pendingUpdate) return;
  timer = setTimeout(checkForUpdates, 5000);
}
async function checkForUpdates() {
  if (pollBusy || document.hidden || leaving || !updates.checked) return;
  pollBusy = true;
  try {
    const result = await json(`${api}/revision?revision=${snapshot.revision}`);
    if (!updates.checked || document.hidden || leaving) return;
    if (result.changed) {
      pendingUpdate = true;
      const readingDetails = document.querySelector('.record-disclosure[open], #agent-directory[open]');
      const editing = form.contains(document.activeElement) && document.activeElement !== updates;
      if (!readingDetails && !editing && snapshot.query.order === 'desc' && !new URLSearchParams(location.search).has('cursor')) {
        location.assign(refreshURL());
      } else updateNotice();
    }
  } catch (error) {
    if (!leaving) { updates.checked = false; updateStatus.textContent = `Automatic refresh stopped: ${error.message}`; }
  } finally { pollBusy = false; schedulePoll(); }
}
toolErrors.addEventListener('change', () => {
  // Exactly one explicit value in the native GET form, including unchecked.
  form.elements.namedItem('toolErrors').value = toolErrors.checked ? '1' : '0';
  form.requestSubmit();
});
updates.addEventListener('change', () => {
  clearTimeout(timer);
  if (updates.checked) location.assign(pageURL({ order: 'desc', cursor: null, updates: 1 }));
  else {
    const url = new URL(location.href); url.searchParams.delete('updates'); history.replaceState(null, '', url);
    document.querySelector('#refresh-activity').href = refreshURL(); updateStatus.textContent = 'Manual refresh only.';
  }
});
document.addEventListener('visibilitychange', schedulePoll);
window.addEventListener('pagehide', () => { leaving = true; clearTimeout(timer); lifecycle.abort(); previewObserver.disconnect(); });
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  leaving = false; lifecycle = new AbortController();
  if (snapshot) restoreFilters();
  updates.checked = new URLSearchParams(location.search).get('updates') === '1';
  for (const content of document.querySelectorAll('.record-body .preview-text')) previewObserver.observe(content);
  scheduleReadingUpdate(); schedulePoll();
});

function restoreFilters() {
  for (const [key, value] of Object.entries(snapshot.query)) {
    const control = form.elements.namedItem(key);
    if (key === 'limit' && ![...control.options].some(option => option.value === String(value))) {
      control.append(new Option(String(value), String(value)));
    }
    control.value = value;
  }
  toolErrors.checked = snapshot.query.toolErrors === 1;
}
async function load() {
  const params = new URLSearchParams(location.search);
  updates.checked = params.get('updates') === '1';
  params.delete('updates');
  const target = location.hash.slice(1);
  if (/^(?:group-[1-9]\d*|item-[1-9]\d*(?:-block-\d+)?)$/.test(target)) {
    params.delete('cursor'); params.set('anchor', target); params.set('level', '4'); params.set('q', '');
  }
  document.querySelector('#clear-filters').href = location.pathname;
  try {
    snapshot = await json(`${api}/timeline?${params}`);
    if (snapshot.schemaVersion !== 3) throw new Error('Timeline format changed. Restart the server and refresh.');
    restoreFilters();
    document.querySelector('#filter-controls').disabled = false;
    updates.disabled = snapshot.status !== 'running';
    renderHeader(snapshot);
    const content = document.createDocumentFragment();
    for (const group of snapshot.groups) content.append(renderGroup(group));
    timeline.append(content); readingGroups = [...timeline.children];
    const count = snapshot.groups.reduce((count, group) => count + group.items.length, 0);
    document.querySelector('#item-count').textContent = `${count} shown · ${snapshot.matchingItems} matching / ${snapshot.totalItems} saved records`;
    document.querySelector('#timeline-order-note').textContent = snapshot.query.order === 'desc' ? 'Newest first.' : 'Oldest first.';
    document.querySelector('#refresh-activity').href = refreshURL();
    for (const nav of document.querySelectorAll('[data-pagination]')) {
      for (const [cursor, text] of [[snapshot.previousCursor, '← Previous page'], [snapshot.nextCursor, 'Next page →']]) {
        if (cursor) { const link = node('a', 'technical-toggle', text); link.href = pageURL({ cursor }); nav.append(link); }
      }
    }
    loadStatus.textContent = count ? '' : 'No saved records match these filters.'; loadStatus.hidden = count > 0;
    updateStatus.textContent = snapshot.status !== 'running' ? 'This run is stopped; automatic refresh is off.'
      : updates.checked ? 'Checking completed activity every 5 seconds. Hidden tabs pause; open details and older pages require an explicit refresh.' : 'Manual refresh only.';
    if (target) await revealTarget(target);
    scheduleReadingUpdate(); schedulePoll();
  } catch (error) {
    loadStatus.hidden = false; loadStatus.textContent = `${error.message} Refresh manually to try again. No automatic retry was attempted.`;
    updates.checked = false;
    document.querySelector('#refresh-activity').href = location.pathname;
  } finally { timeline.setAttribute('aria-busy', 'false'); }
}
void load();
