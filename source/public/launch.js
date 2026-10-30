const form = document.querySelector('#request-form');
const prompt = document.querySelector('#request');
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
  'not-started': 'Not started',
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
  const title = element('h2', 'request-title', request.prompt.trim().split('\n')[0]);
  const badge = element('span', `request-badge badge-${kind}`,
    request.incomplete ? 'Needs recovery' : request.archived ? 'Archived' : labels[request.status] ?? request.status);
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
  const details = element('details', 'request-details');
  details.append(element('summary', '', 'Request details'));
  details.append(element('p', 'request-full-text', request.prompt));
  if (request.summary) {
    details.append(element('h3', 'h6', 'Result summary'));
    details.append(element('p', 'request-full-text', request.summary));
  }
  details.append(element('p', 'request-id', request.id));
  if (request.runId) details.append(element('p', 'request-id', request.runId));
  if (request.archived) details.append(element('p', 'request-meta', `Saved outcome: ${labels[request.status] ?? request.status}`));
  if (request.status === 'running') details.append(element('p', 'request-meta',
    'Running at the last saved checkpoint. This snapshot does not confirm the worker is still alive.'));
  card.append(details);
  list.append(card);
}
// One read per page load. No timers, polling, event streams or automatic reload.
async function loadRequests() {
  try {
    const response = await fetch('/api/requests');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    enabled = data.enabled && !data.busy;
    submit.disabled = !enabled;
    document.querySelector('#history-count').textContent = `${data.requests.length} total · ${data.environment === 'prod' ? 'Production' : 'Test'}`;
    document.querySelector('#history-note').textContent = `Snapshot ${date(data.asOf)}. Reload this page for updates; no live refresh.`;
    for (const request of data.requests) renderRequest(request);
    historyStatus.textContent = data.requests.length ? '' : 'No requests yet. Your first request will appear here after you submit and reload.';
    historyStatus.hidden = data.requests.length > 0;
    if (!data.enabled) showStatus('Viewing only. Start production with serve --enable-submit to authorize execution.');
    else if (data.busy) showStatus('A request is already starting or running. Reload to see saved progress before submitting another.');
    else if (data.environment === 'prod') showStatus('Production requests use paid model calls and can modify the storage workspace.');
  } catch (error) {
    historyStatus.textContent = error.message || 'Could not load saved requests. Reload to try again.';
    showStatus('Submission is unavailable until saved requests can be loaded.');
  }
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (pending || submitted || !enabled) return;
  if (!prompt.value.trim()) {
    prompt.setCustomValidity('Enter a request.');
    prompt.reportValidity();
    return;
  }
  pending = true;
  submit.disabled = true;
  prompt.readOnly = true;
  submit.textContent = 'Starting…';
  showStatus('Checking the saved workflow and starting your request…');
  try {
    const response = await fetch('/api/requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' },
      body: JSON.stringify({ prompt: prompt.value }),
    });
    const data = await response.json();
    if (!response.ok) {
      showStatus(data.error || 'The request could not start. Reload to inspect saved records.');
      // Intake may have written records before failing. Require a fresh snapshot
      // rather than accidentally resubmitting an uncertain request.
      submitted = true;
      return;
    }
    submitted = true;
    showStatus(`Started ${data.requestId}. Reload this page to see its saved progress. The list below remains the snapshot you loaded.`);
  } catch {
    submitted = true;
    showStatus('Could not confirm submission. It may have started. Reload to inspect saved requests before trying again.');
  } finally {
    pending = false;
    submit.textContent = submitted ? 'Reload to submit again' : 'Submit';
    submit.disabled = submitted || !enabled;
    prompt.readOnly = false;
  }
});
prompt.addEventListener('input', () => prompt.setCustomValidity(''));
void loadRequests();
