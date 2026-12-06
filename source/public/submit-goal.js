// @relation(RF-SW-FLOOR-066,RF-SW-FLOOR-067, scope=range_start, role=Implementation)
{
  const form = byId('goal-form'), dialog = byId('goal-dialog'), prompt = byId('goal-prompt');
  const agent = byId('root-agent'), priority = byId('goal-priority'), send = byId('send-goal'), close = byId('close-goal');
  const feedback = byId('goal-status'), notice = byId('goal-notice');
  // @relation(RF-SW-FLOOR-066,RF-SW-FLOOR-067, scope=range_end)
  // @relation(RF-SW-FLOOR-066, scope=range_start, role=Implementation)
  const storageKey = 'refainery.pendingSubmission';
  let pending = false, ready = false, retry, watching;
  try { retry = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'); } catch { /* Storage may be unavailable. */ }
  if (typeof retry?.prompt === 'string') prompt.value = retry.prompt;
  if (['user-interactive', 'user-initiated', 'background'].includes(retry?.priority)) priority.value = retry.priority;

  function storeRetry(value) {
    retry = value;
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Keep the identity in memory for this page. */ }
  }

  function controls() {
    agent.disabled = priority.disabled = send.disabled = pending || !ready;
    close.disabled = prompt.readOnly = pending;
    send.textContent = pending ? 'Queuing…' : retry ? 'Retry Submission' : 'Submit Goal';
  }

  // @relation(RF-SW-FLOOR-066, scope=range_end)

  // @relation(RF-SW-FLOOR-066, scope=range_start, role=Implementation)
  byId('open-goal').addEventListener('click', async () => {
    dialog.showModal();
    ready = false;
    controls();
    feedback.textContent = 'Loading agents…';
    // @relation(RF-SW-FLOOR-066, scope=range_end)
    // @relation(RF-SW-FLOOR-066, scope=line, role=Implementation)
    try {
      // @relation(RF-SW-FLOOR-005,RF-SW-FLOOR-064,RF-SW-FLOOR-066, scope=range_start, role=Implementation)
      const [catalog, service] = await Promise.all([read('/api/agents'), read('/api/status')]);
      const previous = [agent.value, retry?.rootAgent, catalog.rootAgent].find(id => catalog.agents.some(item => item.id === id));
      // @relation(RF-SW-FLOOR-005,RF-SW-FLOOR-064,RF-SW-FLOOR-066, scope=range_end)
      // @relation(RF-SW-FLOOR-005, scope=line, role=Implementation)
      agent.replaceChildren(...catalog.agents.map(({ id, name }) => new Option(`${name} (${id})`, id)));
      // @relation(RF-SW-FLOOR-005, scope=line, role=Implementation)
      agent.value = previous ?? '';
      // @relation(RF-SW-FLOOR-005, scope=range_start, role=Implementation)
      ready = Boolean(agent.value && service.enabled);
      feedback.textContent = !ready ? 'Submission is unavailable. Check the coordinator and agent configuration.' :
        retry ? 'An earlier submission was not confirmed. Retry unchanged to avoid duplicating the goal.' :
          'Goals are queued by priority. Pi sessions appear when work starts.';
    } catch (error) { feedback.textContent = error.message; }
    // @relation(RF-SW-FLOOR-005, scope=range_end)
    // @relation(RF-SW-FLOOR-066, scope=range_start, role=Implementation)
    controls();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  prompt.addEventListener('input', () => prompt.setCustomValidity(''));
  // @relation(RF-SW-FLOOR-066, scope=range_end)

  // @relation(RF-SW-FLOOR-064,RF-SW-FLOOR-065, scope=range_start, role=Implementation)
  const queue = byId('active-goals'), queueList = byId('active-goals-list'), queueStatus = byId('active-goals-status');
  const cancelPending = new Set();
  let refreshing = false, requests = [], queueVersion = 0, rendered;
  const queueUnavailable = 'Active goals are unavailable. Retrying…';
  // @relation(RF-SW-FLOOR-064,RF-SW-FLOOR-065, scope=range_end)
  // @relation(RF-SW-FLOOR-064, scope=line, role=Implementation)
  const rootSession = id => sessions.find(session => session.managed?.requestId === id && session.managed.agentId === 'agent-001');
  // @relation(RF-SW-FLOOR-065, scope=range_start, role=Implementation)
  async function cancelGoal(id, button) {
    button.disabled = true;
    cancelPending.add(id);
    queueStatus.textContent = '';
    try {
      const response = await fetch(`/api/requests/${id}/cancel`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: '{}',
      });
      if (!response.ok) throw new Error((await response.json()).error || 'Cancellation was not confirmed.');
      queueStatus.textContent = 'Cancellation accepted.';
    } catch (error) { queueStatus.textContent = error.message; }
    finally { cancelPending.delete(id); void refreshGoals(); }
  }

  // @relation(RF-SW-FLOOR-065, scope=range_end)

  // @relation(RF-SW-FLOOR-064, scope=range_start, role=Implementation)
  function renderGoals() {
    if (queueStatus.textContent === queueUnavailable) queueStatus.textContent = '';
    queue.hidden = !requests.length && !queueStatus.textContent;
    const linked = requests.map(item => [item, rootSession(item.id)?.key]);
    const signature = JSON.stringify([linked, [...cancelPending]]);
    if (signature === rendered) return;
    rendered = signature;
    const active = document.activeElement;
    const focused = queueList.contains(active) ? active.dataset.requestId : undefined;
    queueList.replaceChildren(...linked.map(([item, key]) => {
      const row = element('li', null, 'list-group-item d-flex justify-content-between align-items-center gap-3');
      const text = element('div', null, 'text-break');
      text.append(element('strong', item.title), element('small',
        `${item.cancelRequested || cancelPending.has(item.id) ? 'Cancelling' : item.status} · ${item.rootAgent} · ${item.priority}`,
        'd-block text-body-secondary text-capitalize'));
      if (key) {
        const link = element('a', 'Open session');
        link.href = sessionURL(key);
        link.dataset.requestId = item.id;
        text.append(link);
      }
      // @relation(RF-SW-FLOOR-065, scope=range_start, role=Implementation)
      const cancel = element('button', 'Cancel', 'btn btn-sm btn-outline-danger');
      cancel.dataset.requestId = item.id;
      cancel.disabled = item.cancelRequested || cancelPending.has(item.id);
      cancel.addEventListener('click', () => void cancelGoal(item.id, cancel));
      // @relation(RF-SW-FLOOR-065, scope=range_end)
      row.append(text, cancel);
      return row;
    }));
    if (focused) [...queueList.querySelectorAll(`${active.tagName === 'A' ? 'a' : 'button'}[data-request-id]`)]
      .find(control => control.dataset.requestId === focused)?.focus({ preventScroll: true });
  }

  async function refreshGoals() {
    if (refreshing) return;
    refreshing = true;
    const version = queueVersion;
    try {
      const data = await read('/api/requests');
      if (version === queueVersion) {
        requests = data.requests;
        renderGoals();
        void checkSubmission();
      }
    } catch {
      if (version === queueVersion) { queue.hidden = false; queueStatus.textContent = queueUnavailable; }
    } finally { refreshing = false; renderCancelState(); }
  }

  // @relation(RF-SW-FLOOR-064, scope=range_end)

  // @relation(RF-SW-FLOOR-065, scope=range_start, role=Implementation)
  function renderCancelState() {
    for (const button of queueList.querySelectorAll('button[data-request-id]')) {
      const id = button.dataset.requestId;
      button.disabled = cancelPending.has(id) || !!requests.find(item => item.id === id)?.cancelRequested;
    }
  }

  // @relation(RF-SW-FLOOR-065, scope=range_end)

  // @relation(RF-SW-FLOOR-067, scope=range_start, role=Implementation)
  async function checkSubmission() {
    const watch = watching;
    if (!watch) return;
    const session = rootSession(watch.id);
    if (session) {
      const link = element('a', 'Open session');
      link.href = sessionURL(session.key);
      notice.replaceChildren('Goal accepted. ', link);
      watching = null;
    } else if (!watch.checking && !watch.terminal && !requests.some(item => item.id === watch.id)) {
      watch.checking = true;
      try {
        const { status } = await read(`/api/requests/${watch.id}`);
        if (watching === watch && !['queued', 'starting', 'running'].includes(status)) {
          watch.terminal = true;
          notice.textContent = `Goal ${status}. No Pi session is indexed yet.`;
        }
      } catch { /* Submission was acknowledged; keep watching for its session. */ }
      finally { watch.checking = false; }
    }
  }

  // @relation(RF-SW-FLOOR-067, scope=range_end)

  // @relation(RF-SW-FLOOR-064, scope=range_start, role=Implementation)
  refresh.addEventListener('click', refreshGoals);
  window.addEventListener('refainery-queue-fallback', refreshGoals);
  window.addEventListener('refainery-sessions', () => { renderGoals(); void checkSubmission(); });
  window.addEventListener('refainery-queue', event => {
    queueVersion++;
    requests = event.detail;
    renderGoals();
    void checkSubmission();
  });
  void refreshGoals();

  // @relation(RF-SW-FLOOR-064, scope=range_end)

  // @relation(RF-SW-FLOOR-066, scope=range_start, role=Implementation)
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (pending || !ready) return;
    if (!prompt.value.trim()) { prompt.setCustomValidity('Enter a goal.'); prompt.reportValidity(); return; }
    const body = { prompt: prompt.value, rootAgent: agent.value, priority: priority.value };
    const unchanged = retry && Object.keys(body).every(key => retry[key] === body[key]);
    try {
      body.sourceRequestId = unchanged ? retry.sourceRequestId :
        Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    } catch { feedback.textContent = 'Could not create a request ID. Your goal was not sent.'; return; }
    storeRetry(body);
    pending = true;
    controls();
    feedback.textContent = 'Saving your goal to the durable queue…';
    try {
      const response = await fetch('/api/requests', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) { feedback.textContent = data.error || 'Submission was not confirmed.'; return; }
      storeRetry(null);
      // @relation(RF-SW-FLOOR-067, scope=range_start, role=Implementation)
      prompt.value = '';
      dialog.close();
      watching = { id: data.requestId };
      notice.hidden = false;
      notice.textContent = 'Goal accepted. The session will appear once Pi starts and saves it.';
      void checkSubmission();
      if (!connected) void refreshGoals();
      // @relation(RF-SW-FLOOR-067, scope=range_end)
    } catch { feedback.textContent = 'Could not confirm submission. Retry unchanged to avoid duplicating the goal.'; }
    finally { pending = false; controls(); }
  });
  // @relation(RF-SW-FLOOR-066, scope=range_end)
// @relation(RF-SW-FLOOR-066, scope=line, role=Implementation)
}
