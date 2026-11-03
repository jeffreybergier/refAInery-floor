const form = document.querySelector('#request-form');
const prompt = document.querySelector('#request');
const rootAgent = document.querySelector('#root-agent');
const status = document.querySelector('#submit-status');
const submit = document.querySelector('#submit-request');
const list = document.querySelector('#request-list');
const historyStatus = document.querySelector('#history-status');
let pending = false;
let submitted = false;
let enabled = false;
const labels = {
  running: 'Running', completed: 'Completed', failed: 'Failed',
  blocked: 'Blocked', paused: 'Paused', interrupted: 'Interrupted',
  'not-started': 'Not Started',
};
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function date(value) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
function showStatus(message) {
  status.textContent = message;
  status.hidden = false;
}
function renderRequest(request) {
  const kind = request.incomplete ? 'attention' : request.archived ? 'archived'
    : request.status === 'running' ? 'running'
    : request.status === 'completed' ? 'completed' : 'attention';
  const card = element('article', `request-card request-${kind}`);
  const header = element('div', 'request-card-header');
  const title = element('h2', 'request-title');
  const heading = request.prompt.trim().split('\n')[0];
  if (request.runId) {
    const link = element('a', 'request-job-link', heading);
    link.href = `/jobs/${encodeURIComponent(request.runId)}`;
    title.append(link);
  } else title.textContent = heading;
  const badge = element('span', `request-badge badge-${kind}`,
    request.incomplete ? 'Needs Recovery' : request.archived ? 'Archived' : labels[request.status] ?? request.status);
  header.append(title, badge);
  card.append(header);
  const metadata = element('p', 'request-meta');
  metadata.textContent = `Received ${date(request.receivedAt)} · ${request.endedAt ? 'Ended' : 'Saved'} ${date(request.endedAt ?? request.savedAt)}`;
  card.append(metadata);
  if (request.rootAgent || request.model || request.phase) {
    card.append(element('p', 'request-meta', [request.rootAgent, request.model,
      request.phase?.replaceAll('-', ' ')].filter(Boolean).join(' · ')));
  }
  if (request.summary) card.append(element('p', 'request-summary', request.summary));
  list.append(card);
}
// One read per page load. No timers, polling, event streams or automatic reload.
async function loadRequests() {
  let data;
  try {
    const response = await fetch('/api/requests');
    const snapshot = await response.json();
    if (!response.ok) throw new Error(snapshot.error);
    data = snapshot;
    // History remains readable even if the current catalog cannot be loaded.
    document.querySelector('#history-count').textContent = `${data.requests.length} total · Shared history`;
    document.querySelector('#history-note').textContent = `Snapshot ${date(data.asOf)}. Reload this page for updates; no live refresh.`;
    for (const request of data.requests) renderRequest(request);
    historyStatus.textContent = data.requests.length ? '' : 'No goals yet. Your first goal will appear here after you submit and reload.';
    historyStatus.hidden = data.requests.length > 0;
  } catch (error) {
    data = undefined;
    historyStatus.textContent = error.message || 'Could not load saved requests. Reload to try again.';
    showStatus('Submission is unavailable until saved requests can be loaded.');
  }
  // A history failure must not leave a healthy catalog stuck on "Loading".
  try {
    const catalogResponse = await fetch('/api/agents');
    const catalog = await catalogResponse.json();
    if (!catalogResponse.ok) throw new Error(catalog.error);
    if (!catalog.agents?.length || !catalog.agents.some(agent => agent.id === catalog.rootAgent)) {
      throw new Error('No valid root agent is available.');
    }
    rootAgent.replaceChildren(...catalog.agents.map(agent => {
      const option = element('option', '', `${agent.name} (${agent.id})`);
      option.value = agent.id;
      return option;
    }));
    rootAgent.value = catalog.rootAgent;
    enabled = Boolean(data?.enabled && !data.busy);
    rootAgent.disabled = !enabled;
    submit.disabled = !enabled;
  } catch (error) {
    rootAgent.replaceChildren(element('option', '', 'Agents unavailable'));
    showStatus(error.message || 'Agent configuration is unavailable. Reload to try again.');
    return;
  }
  if (!data) return;
  if (!data.enabled) showStatus('Viewing only. Start with prod serve --enable-submit to authorize live execution.');
  else if (data.busy) showStatus('A goal is already starting or running. Reload to see saved progress before submitting another.');
  else if (data.environment === 'prod') showStatus('Live goals use paid model calls and can modify shared storage and workspaces.');
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending || submitted || !enabled) return;
  if (!prompt.value.trim()) {
    prompt.setCustomValidity('Enter a goal.');
    prompt.reportValidity();
    return;
  }
  if (!rootAgent.value || !form.reportValidity()) return;
  pending = true;
  rootAgent.disabled = true;
  submit.disabled = true;
  prompt.readOnly = true;
  submit.textContent = 'Starting…';
  showStatus('Checking the saved workflow and starting your goal…');
  try {
    const response = await fetch('/api/requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' },
      body: JSON.stringify({ prompt: prompt.value, rootAgent: rootAgent.value }),
    });
    const data = await response.json();
    if (!response.ok) {
      showStatus(data.error || 'The goal could not start. Reload to inspect saved records.');
      // Intake may have written records before failing. Require a fresh snapshot
      // rather than accidentally resubmitting an uncertain request.
      submitted = true;
      return;
    }
    submitted = true;
    showStatus(`Started ${data.requestId}. Reload this page to see its saved progress. The list below remains the snapshot you loaded.`);
  } catch {
    submitted = true;
    showStatus('Could not confirm submission. It may have started. Reload to inspect saved goals before trying again.');
  } finally {
    pending = false;
    submit.textContent = submitted ? 'Reload to Submit Again' : 'Submit Goal';
    submit.disabled = submitted || !enabled;
    prompt.readOnly = false;
  }
});
prompt.addEventListener('input', () => prompt.setCustomValidity(''));
void loadRequests();
