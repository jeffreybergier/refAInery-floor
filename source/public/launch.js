const form = document.querySelector('#request-form');
const prompt = document.querySelector('#request');
const rootAgent = document.querySelector('#root-agent');
const priority = document.querySelector('#priority');
const status = document.querySelector('#submit-status');
const submit = document.querySelector('#submit-request');
const list = document.querySelector('#request-list');
const historyStatus = document.querySelector('#history-status');
const storageKey = 'refainery.pendingSubmission';
let pending = false, enabled = false, retry;
try { retry = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'); } catch { retry = null; }
const labels = {
  queued: 'Queued', starting: 'Starting', running: 'Running', completed: 'Completed', failed: 'Failed',
  blocked: 'Needs user assistance', paused: 'Paused', interrupted: 'Interrupted', cancelled: 'Cancelled',
  'not-started': 'Not Started',
};
function element(tag, className, text) {
  const node = document.createElement(tag); node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function date(value) { return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); }
function showStatus(message) { status.textContent = message; status.hidden = false; }
function storeRetry(value) {
  retry = value;
  try { if (value) sessionStorage.setItem(storageKey, JSON.stringify(value)); else sessionStorage.removeItem(storageKey); } catch { /* Retry identity still survives within this page. */ }
}
function renderRequest(request) {
  const active = ['queued', 'starting', 'running'].includes(request.status);
  const kind = request.incomplete ? 'attention' : request.archived ? 'archived'
    : active ? 'running' : request.status === 'completed' ? 'completed' : 'attention';
  const card = element('article', `request-card request-${kind}`);
  const header = element('div', 'request-card-header');
  const title = element('h2', 'request-title');
  const heading = request.prompt.trim().split('\n')[0];
  if (request.runId) {
    const link = element('a', 'request-job-link', heading);
    link.href = `/jobs/${encodeURIComponent(request.runId)}`; title.append(link);
  } else title.textContent = heading;
  header.append(title, element('span', `request-badge badge-${kind}`,
    request.incomplete ? 'Needs Recovery' : request.archived ? 'Archived' : labels[request.status] ?? request.status));
  card.append(header);
  card.append(element('p', 'request-meta', `Received ${date(request.receivedAt)} · ${request.endedAt ? 'Ended' : 'Saved'} ${date(request.endedAt ?? request.savedAt)}`));
  card.append(element('p', 'request-meta', [request.priority?.replaceAll('-', ' '), request.source,
    request.scheduling?.agentId ?? request.rootAgent, request.provider, request.model,
    request.phase?.replaceAll('-', ' '), request.scheduling?.reserved ? 'Capacity reserved' :
      request.scheduling?.phase === 'waiting-for-tool' && !request.scheduling.slotHeld ? 'Yielded' : null].filter(Boolean).join(' · ')));
  if (request.summary) card.append(element('p', 'request-summary', request.summary));
  if (enabled && active) {
    const cancel = element('button', 'btn btn-sm btn-outline-secondary', 'Cancel request');
    cancel.type = 'button';
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      try {
        const response = await fetch(`/api/requests/${encodeURIComponent(request.id)}/cancel`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: '{}',
        });
        if (!response.ok) throw new Error();
        cancel.textContent = 'Cancellation recorded; reload for details';
      } catch { cancel.textContent = 'Could not confirm cancellation; reload to inspect'; }
    });
    card.append(cancel);
  }
  list.append(card);
}
// One snapshot per page load. No hidden polling or automatic execution.
async function loadRequests() {
  let data;
  try {
    const response = await fetch('/api/requests');
    const snapshot = await response.json();
    if (!response.ok) throw new Error(snapshot.error);
    data = snapshot; enabled = Boolean(data.enabled);
    document.querySelector('#history-count').textContent = `${data.requests.length} total · Shared history`;
    document.querySelector('#history-note').textContent = `Snapshot ${date(data.asOf)}. Reload this page for updates; no live refresh.`;
    for (const request of data.requests) renderRequest(request);
    historyStatus.textContent = data.requests.length ? '' : 'No goals yet. Accepted goals appear here after reloading.';
    historyStatus.hidden = data.requests.length > 0;
    const providers = document.querySelector('#provider-list');
    for (const provider of data.providers ?? []) {
      providers.append(element('p', 'mb-1', `${provider.provider}: ${provider.occupiedSlots} / ${provider.allowedSimultaneousSessions || 'unlimited'} slots · ${provider.modelCalls} model calls · ${provider.waiting} waiting · ${provider.reservedSlots} reserved`));
    }
    document.querySelector('#provider-capacity').hidden = !(data.providers?.length);
  } catch (error) {
    data = undefined; enabled = false;
    historyStatus.textContent = error.message || 'Could not load saved requests. Reload to try again.';
    showStatus('Submission is unavailable until saved requests can be loaded.');
  }
  try {
    const response = await fetch('/api/agents'); const catalog = await response.json();
    if (!response.ok) throw new Error(catalog.error);
    if (!catalog.agents?.length || !catalog.agents.some(a => a.id === catalog.rootAgent)) throw new Error('No valid root agent is available.');
    rootAgent.replaceChildren(...catalog.agents.map(agent => {
      const option = element('option', '', `${agent.name} (${agent.id})`); option.value = agent.id; return option;
    }));
    rootAgent.value = catalog.agents.some(a => a.id === retry?.rootAgent) ? retry.rootAgent : catalog.rootAgent;
    if (typeof retry?.prompt === 'string') prompt.value = retry.prompt;
    if (['user-interactive', 'user-initiated', 'background'].includes(retry?.priority)) priority.value = retry.priority;
    rootAgent.disabled = priority.disabled = submit.disabled = !enabled;
  } catch (error) {
    enabled = false; rootAgent.replaceChildren(element('option', '', 'Agents unavailable'));
    showStatus(error.message || 'Agent configuration is unavailable. Reload to try again.'); return;
  }
  if (!data) return;
  if (data.halted) showStatus('Scheduling halted after a storage failure. Inspect saved records before restarting.');
  else if (data.networkReadOnly) showStatus('Network access is view-only. Submit or cancel from the refAInery computer.');
  else if (!data.enabled) showStatus('Viewing only. Select Writer in Quickshell or authorize execution from the local CLI.');
  else if (retry) showStatus('An earlier submission was not confirmed. Submit unchanged to retry safely with the same request ID.');
  else showStatus('Goals are queued by priority. Authorized execution may incur charges and modify shared storage and workspaces.');
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending || !enabled) return;
  if (!prompt.value.trim()) { prompt.setCustomValidity('Enter a goal.'); prompt.reportValidity(); return; }
  if (!rootAgent.value || !form.reportValidity()) return;
  const body = { prompt: prompt.value, rootAgent: rootAgent.value, priority: priority.value };
  const unchanged = retry && ['prompt', 'rootAgent', 'priority'].every(key => retry[key] === body[key]);
  try {
    // getRandomValues is also available on plain HTTP network addresses.
    body.sourceRequestId = unchanged ? retry.sourceRequestId :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    showStatus('Could not create a request ID. Your goal was not sent.'); return;
  }
  storeRetry(body);
  pending = true; rootAgent.disabled = priority.disabled = submit.disabled = true; prompt.readOnly = true;
  submit.textContent = 'Queuing…'; showStatus('Saving your goal to the durable queue…');
  try {
    const response = await fetch('/api/requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) { showStatus(data.error || 'Submission was not confirmed. Retry unchanged to reuse its identity.'); return; }
    storeRetry(null); prompt.value = '';
    showStatus(`Accepted ${data.requestId} into the queue. You can submit another goal. Reload to update the history snapshot.`);
  } catch { showStatus('Could not confirm submission. Retry unchanged to reuse the same request ID; it will not create duplicate work.'); }
  finally {
    pending = false; rootAgent.disabled = priority.disabled = submit.disabled = !enabled;
    prompt.readOnly = false; submit.textContent = retry ? 'Retry Submission' : 'Submit Goal';
  }
});
prompt.addEventListener('input', () => prompt.setCustomValidity(''));
void loadRequests();
