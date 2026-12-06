const byId = id => document.getElementById(id);
// @relation(RF-SW-FLOOR-168, scope=line, role=Implementation)
const sessionKeyPattern = /^[a-f0-9]{64}$/;
// @relation(RF-SW-FLOOR-061,RF-SW-FLOOR-168, scope=line, role=Implementation)
const sessionURL = key => `/sessions/${key}`;

// @relation(RF-SW-FLOOR-173, scope=range_start, role=Implementation)
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
// @relation(RF-SW-FLOOR-173, scope=range_end)

// @relation(RF-SW-FLOOR-170, scope=range_start, role=Implementation)
function displayDate(value) {
  const date = new Date(value);
  return value != null && Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
}
// @relation(RF-SW-FLOOR-170, scope=range_end)

// @relation(RF-SW-FLOOR-174, scope=range_start, role=Implementation)
function sessionBadge(managed) {
  return element('span', managed ? 'Managed' : 'Pi', `badge session-kind${managed ? ' session-kind-managed' : ''}`);
}
// @relation(RF-SW-FLOOR-174, scope=range_end)

// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
const rootAgentId = 'agent-001';
const statusLabels = { staged: 'Staged', ready: 'Queued', queued: 'Queued', starting: 'Starting', running: 'Running',
  waiting: 'Waiting on subagents', complete: 'Completed', completed: 'Completed', failed: 'Failed', blocked: 'Blocked',
  cancelled: 'Cancelled', interrupted: 'Interrupted' };
const statusLabel = status => statusLabels[status] ?? String(status).replace(/[-_]/g, ' ');
const isDoneStatus = status => status === 'complete' || status === 'completed';
const isActiveStatus = status => status === 'running' || status === 'starting' || status === 'waiting';
const isBadStatus = status => ['failed', 'blocked', 'cancelled', 'interrupted'].includes(status);
const terminalStatus = status => isDoneStatus(status) || isBadStatus(status);

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 1000) return '';
  let rest = Math.floor(ms);
  const parts = [];
  for (const [size, name] of [[864e5, 'd'], [36e5, 'h'], [6e4, 'm'], [1e3, 's']]) {
    const n = Math.floor(rest / size);
    if (n) { parts.push(`${n}${name}`); rest -= n * size; }
    if (parts.length === 2) break;
  }
  return parts.join(' ');
}

const jobDuration = job => job && terminalStatus(job.status)
  ? formatDuration(Date.parse(job.updatedAt) - Date.parse(job.receivedAt)) : '';
const sessionSearchable = (item, query) => [item.title, item.cwd, item.promptPreview, item.answerPreview,
  item.managed?.run?.objective, item.managed?.title, item.managed?.report].join(' ').toLowerCase().includes(query);
const runStatus = item => item.job?.status ?? item.managed?.status;
const isRootSession = item => !!item.managed && (item.managed.isRoot ?? item.managed.agentId === rootAgentId);
const isChildSession = item => !!item.managed && !isRootSession(item);
const agentLabel = item => item.managed.agentId === rootAgentId ? 'Orchestrator' : item.managed.agentId;

// Managed sessions sharing a run form one unit: the orchestrator card owns the spawned
// transcripts as visual children. Children whose orchestrator row is absent stay flat.
const expandedRuns = new Set();

function runUnits(items) {
  const flat = item => ({ id: `session:${item.key}`, item, children: [], modified: item.modified });
  const groupID = item => `run:${item.managed.runId}:${item.managed.requestId ?? ''}`;
  const units = [], orphans = [], roots = new Map();
  for (const item of items) {
    if (item.managed && isRootSession(item)) {
      const id = groupID(item);
      // Duplicate roots within one run are anomalies; the first keeps the card, extras stay flat.
      if (roots.has(id)) { units.push(flat(item)); continue; }
      const unit = { id, item, children: [], modified: item.modified };
      roots.set(id, unit);
      units.push(unit);
    } else if (isChildSession(item)) orphans.push(item);
    else units.push(flat(item));
  }
  for (const item of orphans) {
    const unit = roots.get(groupID(item));
    if (unit) unit.children.push(item);
    else units.push(flat(item));
  }
  for (const unit of units) {
    if (!unit.children.length) continue;
    unit.children.sort((a, b) => (a.managed.depth ?? 1) - (b.managed.depth ?? 1) ||
      a.managed.agentId.localeCompare(b.managed.agentId) || b.modified - a.modified);
    unit.modified = unit.children.reduce((latest, child) => Math.max(latest, child.modified), unit.modified);
  }
  return units.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
}
// @relation(RF-SW-FLOOR-085, scope=range_end)

// @relation(RF-SW-FLOOR-170, scope=range_start, role=Implementation)
function modifiedTime(value) {
  const time = element('time', displayDate(value), 'text-body-secondary small');
  if (time.textContent) time.dateTime = new Date(value).toISOString();
  return time;
}
// @relation(RF-SW-FLOOR-170, scope=range_end)

// @relation(RF-SW-FLOOR-169, scope=range_start, role=Implementation)
async function read(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Pi sessions are unavailable.');
  return data;
}
// @relation(RF-SW-FLOOR-169, scope=range_end)

// @relation(RF-SW-FLOOR-027, scope=range_start, role=Implementation)
async function markRead(url) {
  const response = await fetch(url, { method: 'POST' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Read state could not be saved.');
  return data;
}

const markSessionRead = key => markRead(`/api/pi-sessions/${key}/read`);
const markAllSessionsRead = () => markRead('/api/pi-sessions/read');
// @relation(RF-SW-FLOOR-027, scope=range_end)

// @relation(RF-SW-FLOOR-060, scope=line, role=Implementation)
// A fresh stream sends a baseline, so there is no need to buffer events while hidden.
// @relation(RF-SW-FLOOR-060, scope=range_start, role=Implementation)
function visibleSessionStream(url, baseline, handlers, fallback) {
  let stream, timer, ready = false, away = false, frozen = false;
  const visible = () => !document.hidden && !away && !frozen;
  function sync() {
    if (!visible()) {
      stream?.close();
      stream = undefined;
      ready = false;
      clearInterval(timer);
      return;
    }
    if (stream) return;
    const current = stream = new EventSource(url);
    for (const [name, handler] of Object.entries(handlers)) current.addEventListener(name, event => {
      if (stream !== current || !visible()) return;
      if (name === baseline) ready = true;
      handler(JSON.parse(event.data));
    });
    current.onerror = () => { if (stream === current) ready = false; };
    timer = setInterval(() => { if (!ready && visible()) fallback(); }, 5000);
  }
  document.addEventListener('visibilitychange', sync);
  document.addEventListener('freeze', () => { frozen = true; sync(); });
  document.addEventListener('resume', () => { frozen = false; sync(); });
  window.addEventListener('pagehide', () => { away = true; sync(); });
  window.addEventListener('pageshow', () => { away = false; sync(); });
  sync();
  return () => ready;
}

// @relation(RF-SW-FLOOR-060, scope=range_end)

// @relation(RF-SW-FLOOR-055, scope=range_start, role=Implementation)
function unreadBadge() {
  return element('span', 'Unread', 'badge session-unread');
}
// @relation(RF-SW-FLOOR-055, scope=range_end)
