{
  const form = byId('goal-form'), dialog = byId('goal-dialog'), prompt = byId('goal-prompt');
  const agent = byId('root-agent'), priority = byId('goal-priority'), send = byId('send-goal'), close = byId('close-goal');
  const feedback = byId('goal-status'), notice = byId('goal-notice');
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

  byId('open-goal').addEventListener('click', async () => {
    dialog.showModal();
    ready = false;
    controls();
    feedback.textContent = 'Loading agents…';
    try {
      const [catalog, service] = await Promise.all([read('/api/agents'), read('/api/status')]);
      const previous = [agent.value, retry?.rootAgent, catalog.rootAgent].find(id => catalog.agents.some(item => item.id === id));
      agent.replaceChildren(...catalog.agents.map(({ id, name }) => new Option(`${name} (${id})`, id)));
      agent.value = previous ?? '';
      ready = Boolean(agent.value && service.enabled);
      feedback.textContent = !ready ? 'Submission is unavailable. Check the coordinator and agent configuration.' :
        retry ? 'An earlier submission was not confirmed. Retry unchanged to avoid duplicating the goal.' :
          'Goals are queued by priority. Pi sessions appear when work starts.';
    } catch (error) { feedback.textContent = error.message; }
    controls();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
  prompt.addEventListener('input', () => prompt.setCustomValidity(''));

  const queue = byId('active-goals'), queueList = byId('active-goals-list'), queueStatus = byId('active-goals-status');
  const cancelPending = new Set();
  let refreshing = false, hadStarted = false;
  const queueUnavailable = 'Active goals are unavailable. Retrying…';
  async function refreshGoals() {
    if (refreshing) return;
    refreshing = true;
    try {
      const { requests } = await read('/api/requests');
      const started = requests.some(item => item.status !== 'queued');
      if (started || hadStarted) {
        try { await updateSessionList(); } catch { /* Goal controls do not depend on the session index. */ }
      }
      hadStarted = started;
      if (queueStatus.textContent === queueUnavailable) queueStatus.textContent = '';
      queue.hidden = !requests.length && !queueStatus.textContent;
      const focused = document.activeElement?.dataset?.requestId;
      queueList.replaceChildren(...requests.map(item => {
        const row = element('li', null, 'list-group-item d-flex justify-content-between align-items-center gap-3');
        const text = element('div', null, 'text-break');
        text.append(element('strong', item.title), element('small',
          `${item.cancelRequested || cancelPending.has(item.id) ? 'Cancelling' : item.status} · ${item.rootAgent} · ${item.priority}`,
          'd-block text-body-secondary text-capitalize'));
        const session = sessions.find(session => session.managed?.requestId === item.id && session.managed.agentId === 'agent-001');
        if (session) {
          const link = element('a', 'Open session');
          link.href = sessionURL(session.key);
          text.append(link);
        }
        const cancel = element('button', 'Cancel', 'btn btn-sm btn-outline-danger');
        cancel.dataset.requestId = item.id;
        cancel.disabled = item.cancelRequested || cancelPending.has(item.id);
        cancel.addEventListener('click', async () => {
          cancel.disabled = true;
          cancelPending.add(item.id);
          queueStatus.textContent = '';
          try {
            const response = await fetch(`/api/requests/${item.id}/cancel`, {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Refainery-Request': 'submit' }, body: '{}',
            });
            if (!response.ok) throw new Error((await response.json()).error || 'Cancellation was not confirmed.');
            queueStatus.textContent = 'Cancellation accepted.';
          } catch (error) { queueStatus.textContent = error.message; }
          finally { cancelPending.delete(item.id); void refreshGoals(); }
        });
        row.append(text, cancel);
        return row;
      }));
      if (focused) [...queueList.querySelectorAll('button')].find(button => button.dataset.requestId === focused)?.focus();
    } catch { queue.hidden = false; queueStatus.textContent = queueUnavailable; }
    finally { refreshing = false; }
  }
  refresh.addEventListener('click', refreshGoals);
  void refreshGoals();
  setInterval(() => { if (!document.hidden) void refreshGoals(); }, 2000);

  async function waitForSession(requestId) {
    const watch = watching = Symbol();
    notice.hidden = false;
    notice.textContent = 'Goal accepted. The session will appear once Pi starts and saves it.';
    for (let attempt = 0; attempt < 16 && watching === watch; attempt++) {
      try {
        const [list, goal] = await Promise.all([updateSessionList(), read(`/api/requests/${requestId}`)]);
        if (watching !== watch) return;
        const session = list.find(item => item.managed?.requestId === requestId && item.managed.agentId === 'agent-001');
        if (session) {
          const link = element('a', 'Open session');
          link.href = sessionURL(session.key);
          notice.replaceChildren(`Goal ${goal.status}. `, link);
          return;
        }
        if (!['queued', 'starting', 'running'].includes(goal.status)) {
          notice.textContent = `Goal ${goal.status}. No Pi session was saved.`;
          return;
        }
      } catch { /* Submission was acknowledged; listing may recover on refresh. */ }
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (watching === watch) notice.textContent = 'Goal accepted. Refresh the list to check for its Pi session.';
  }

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
      prompt.value = '';
      dialog.close();
      void refreshGoals();
      void waitForSession(data.requestId);
    } catch { feedback.textContent = 'Could not confirm submission. Retry unchanged to avoid duplicating the goal.'; }
    finally { pending = false; controls(); }
  });
}
