// Deterministic tests for the standalone session page's browser scripts.
// The public scripts are classic (non-module) globals, so each test loads them
// into a vm context with a minimal DOM stub and exercises the real helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = name => readFileSync(new URL(`../source/public/${name}`, import.meta.url), 'utf8');

function makeNode(tag) {
  const node = {
    tagName: tag,
    children: [],
    parent: null,
    dataset: {},
    attributes: {},
    listeners: {},
    style: { setProperty() {} },
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    title: '',
    setAttribute(name, value) { this.attributes[name] = String(value); },
    append(...nodes) {
      for (let child of nodes) {
        if (typeof child !== 'object') child = { textContent: String(child), children: [], parent: null };
        child.parent = this; this.children.push(child);
      }
    },
    appendChild(child) { this.append(child); return child; },
    insertBefore(child, before) {
      const index = before ? this.children.indexOf(before) : -1;
      this.children.splice(index < 0 ? this.children.length : index, 0, child);
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(item => item !== this);
      this.parent = null;
    },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    contains(candidate) {
      return this.children.includes(candidate) || this.children.some(child => child.contains?.(candidate));
    },
    addEventListener(name, handler) { (this.listeners[name] ??= []).push(handler); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    showModal() { this.modalOpen = true; },
    close() { this.modalOpen = false; },
    reportValidity() { return true; },
    setCustomValidity(message) { this.customValidity = message; },
    get firstElementChild() { return this.children[0] ?? null; },
  };
  return node;
}

function makeContext({ fetchImpl } = {}) {
  const nodesById = new Map();
  const document = {
    hidden: false,
    activeElement: null,
    getElementById(id) {
      if (!nodesById.has(id)) nodesById.set(id, makeNode(`#${id}`));
      return nodesById.get(id);
    },
    createElement: makeNode,
    createTextNode: text => ({ textContent: String(text), children: [], parent: null }),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const location = {
    hash: '',
    replaced: [],
    replace(url) { this.replaced.push(url); },
  };
  class StubEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  const window = {
    listeners: {},
    addEventListener(name, handler) { (this.listeners[name] ??= []).push(handler); },
    dispatchEvent() {},
  };
  class StubEventSource {
    constructor(url) { this.url = url; this.closed = false; }
    addEventListener() {}
    close() { this.closed = true; }
  }
  const sessionStore = new Map();
  class StubOption { constructor(text, value) { this.textContent = String(text); this.value = value; } }
  const sandbox = {
    document, location, window,
    Event: StubEvent, CustomEvent: StubEvent, EventSource: StubEventSource,
    Option: StubOption,
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: key => sessionStore.get(key) ?? null, setItem: (key, value) => sessionStore.set(key, String(value)), removeItem: key => sessionStore.delete(key) },
    crypto: { getRandomValues: array => array.map((_, index) => index + 1) },
    setInterval: () => 0, clearInterval: () => {},
    fetch: fetchImpl ?? (async () => ({ ok: true, json: async () => ({ sessions: [] }) })),
    console,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source('session-ui.js'), context, { filename: 'session-ui.js' });
  return { context, sandbox, nodesById, document, location };
}

// The public scripts share their top-level const/let bindings lexically, so run
// them as one script and publish the bindings the tests need.
const loadListPage = async options => {
  const harness = makeContext(options);
  const page = [source('session-list.js'), source('sessions.js')].join('\n') + `
;globalThis.__page = {
  sessionURL, sessionKeyPattern, redirectLegacySession, filterSessionUnits,
  applySnapshot, applySessions, updateSessionList, reload, items,
  get sessions() { return sessions; },
  get liveVersion() { return liveVersion; },
  bump() { liveVersion += 1; },
};`;
  vm.runInContext(page, harness.context, { filename: 'sessions-page.js' });
  harness.page = harness.context.__page;
  // Let the deferred startup reload() settle before asserting.
  await new Promise(resolve => setTimeout(resolve, 0));
  return harness;
};

// The home page loads submit-goal.js after the list scripts share their globals;
// load it as its own script and let the deferred startup work settle.
const loadGoalPage = async fetchImpl => {
  const harness = await loadListPage({ fetchImpl });
  vm.runInContext(source('submit-goal.js'), harness.context, { filename: 'submit-goal.js' });
  for (let round = 0; round < 5; round++) await new Promise(resolve => setTimeout(resolve, 0));
  return harness;
};

const flush = async () => { for (let round = 0; round < 5; round++) await new Promise(resolve => setTimeout(resolve, 0)); };
const walk = node => [node, ...node.children.flatMap(walk)];
const goalRowText = list => list.children.map(row => walk(row).map(node => node.textContent).join(' | ')).join(' ;; ');
const plain = value => JSON.parse(JSON.stringify(value));
const session = (key, extra = {}) => ({
  key, title: key, cwd: '/tmp/work', modified: 1000, unread: false,
  promptPreview: 'prompt preview', answerPreview: 'answer preview', ...extra,
});

// @relation(RF-SWT-FLOOR-135, scope=range_start, role=Test)
test('legacy fragments redirect only through the shared detail path for valid session keys', async () => {
  const { page, location } = await loadListPage();
  const key = 'a'.repeat(64);
  assert.equal(location.replaced.length, 0, 'the empty fragment must not redirect at startup');

  location.hash = `#${key}`;
  assert.equal(page.redirectLegacySession(), true);
  assert.deepEqual(location.replaced, [`/sessions/${key}`]);
  assert.equal(location.replaced.at(-1), page.sessionURL(key), 'the redirect must use the shared detail-path builder');

  for (const bad of ['#not-a-key', `#${'A'.repeat(64)}`, `#${'b'.repeat(63)}`, `#${'c'.repeat(65)}`, '#']) {
    location.hash = bad;
    assert.equal(page.redirectLegacySession(), false, bad);
  }
  assert.equal(location.replaced.length, 1, 'invalid fragments must never redirect');
});
// @relation(RF-SWT-FLOOR-135, scope=range_end)

// @relation(RF-SWT-FLOOR-136, scope=range_start, role=Test)
test('the browser JSON read forwards the signal, parses success, and reports failures', async () => {
  let seen;
  const respond = (init) => { seen = init; return { ok: true, json: async () => ({ sessions: ['a'] }) }; };
  const { context } = makeContext({ fetchImpl: (url, init) => respond(init) });
  const signal = new AbortController().signal;
  assert.deepEqual(plain(await context.read('/api/pi-sessions', signal)), { sessions: ['a'] });
  assert.equal(seen.signal, signal, 'the caller cancellation signal must reach fetch');

  const failing = message => makeContext({
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({ error: message }) }),
  });
  const custom = (await failing('Coordinator state is unavailable.')).context;
  await assert.rejects(custom.read('/api/pi-sessions'), /Coordinator state is unavailable\./);
  const empty = (await failing(undefined)).context;
  await assert.rejects(empty.read('/api/pi-sessions'), /Pi sessions are unavailable\.$/);
});
// @relation(RF-SWT-FLOOR-136, scope=range_end)

// @relation(RF-SWT-FLOOR-137, scope=range_start, role=Test)
test('recorded activity times render locally with an ISO attribute and stay absent otherwise', async () => {
  const { context } = makeContext();
  const instant = '2024-03-04T05:06:07.000Z';
  const text = new Date(instant).toLocaleString();
  assert.equal(context.displayDate(instant), text);

  const valid = context.modifiedTime(instant);
  assert.equal(valid.textContent, text);
  assert.equal(valid.dateTime, new Date(instant).toISOString());
  assert.equal(valid.tagName, 'time');

  for (const missing of [undefined, null, 'not-a-date', '']) {
    const time = context.modifiedTime(missing);
    assert.equal(time.textContent, '', String(missing));
    assert.equal(time.dateTime, undefined, String(missing));
  }
});
// @relation(RF-SWT-FLOOR-137, scope=range_end)

// @relation(RF-SWT-FLOOR-138, scope=range_start, role=Test)
test('generated browser text is assigned through textContent, never parsed as markup', async () => {
  const { context } = makeContext();
  const payload = '<img src=x onerror="steal()"> & <b>bold</b>';
  const node = context.element('div', payload, 'session-preview');
  assert.equal(node.textContent, payload);
  assert.equal(node.className, 'session-preview');
  assert.equal('innerHTML' in node, false, 'the helper must not expose or set markup sinks');
  assert.equal('outerHTML' in node, false);
  const quiet = context.element('div', null, 'badge');
  assert.equal(quiet.textContent, '');
});
// @relation(RF-SWT-FLOOR-138, scope=range_end)

// @relation(RF-SWT-FLOOR-139, scope=range_start, role=Test)
test('the session-kind badge labels managed and ordinary sessions distinctly', async () => {
  const { context } = makeContext();
  const managed = context.sessionBadge(true);
  const ordinary = context.sessionBadge(false);
  assert.equal(managed.textContent, 'Managed');
  assert.equal(ordinary.textContent, 'Pi');
  assert.match(managed.className, /session-kind/);
  assert.match(managed.className, /session-kind-managed/);
  assert.doesNotMatch(ordinary.className, /session-kind-managed/);
  assert.match(ordinary.className, /session-kind/);

  const css = source('sessions.css');
  assert.match(css, /\.session-kind \{[^}]*background:[^}]*\}/, 'the base badge kind needs styling');
  assert.match(css, /\.session-kind-managed \{[^}]*background:[^}]*\}/, 'managed sessions need separate styling');
  const base = /\.session-kind \{([^}]*)\}/.exec(css)[1];
  const variant = /\.session-kind-managed \{([^}]*)\}/.exec(css)[1];
  assert.notEqual(base, variant, 'the managed styling must differ from the base kind');
});
// @relation(RF-SWT-FLOOR-139, scope=range_end)

// @relation(RF-SWT-FLOOR-140, scope=range_start, role=Test)
test('list snapshots and updates reconcile by key, newest first, ignoring stale refreshes', async () => {
  const deferreds = [];
  const { page } = await loadListPage({
    fetchImpl: () => new Promise(resolve => deferreds.push(resolve)),
  });
  await new Promise(resolve => setTimeout(resolve, 0)); // flush the startup refresh

  const first = session('k1', { modified: 300 });
  const second = session('k2', { modified: 300 });
  const newest = session('k0', { modified: 900 });
  page.applySnapshot([first, second]);
  assert.deepEqual(Array.from(page.sessions, item => item.key), ['k1', 'k2'],
    'equal modified times must tie-break by session key');

  page.applySnapshot([second, newest]);
  assert.deepEqual(Array.from(page.sessions, item => item.key), ['k0', 'k2'],
    'a snapshot is the complete set: k1 was not listed and must be gone');
  assert.deepEqual(Array.from(page.items.keys()).sort(), ['k0', 'k2']);

  const renamed = { ...second, title: 'Renamed' };
  page.applySessions([renamed], ['k0']);
  assert.deepEqual(Array.from(page.sessions, item => item.key), ['k2'], 'removals apply by key');
  assert.equal(page.items.get('k2').title, 'Renamed', 'upserts replace the stored row by key');

  // A refresh whose request started before a newer snapshot must not win.
  const stale = session('stale', { modified: 5000 });
  const pending = page.updateSessionList();
  page.applySnapshot([session('fresh', { modified: 200 })]);
  page.bump(); // what a stream snapshot event does before applying
  deferreds.at(-1)({ ok: true, json: async () => ({ sessions: [stale] }) });
  await pending;
  assert.deepEqual(Array.from(page.items.keys()), ['fresh'], 'the stale HTTP list must be ignored');

  // With no newer stream traffic the same response is applied as the complete set.
  const applied = page.updateSessionList();
  deferreds.at(-1)({ ok: true, json: async () => ({ sessions: [session('fresh', { modified: 200 }), stale] }) });
  await applied;
  assert.deepEqual(Array.from(page.items.keys()).sort(), ['fresh', 'stale']);
});
// @relation(RF-SWT-FLOOR-140, scope=range_end)

// @relation(RF-SWT-FLOOR-141, scope=range_start, role=Test)
test('a failed session-list refresh reports the error, clears the loaded marker, and allows retry', async () => {
  let mode = 'fail';
  const { page, nodesById } = await loadListPage({
    fetchImpl: async () => {
      if (mode === 'fail') throw new Error('list endpoint exploded');
      return { ok: true, json: async () => ({ sessions: [session('recovered')] }) };
    },
  });
  const status = nodesById.get('list-status');
  const refresh = nodesById.get('session-refresh');
  page.applySnapshot([session('before')]);
  assert.equal(status.dataset.loaded, 'true');

  await page.reload();
  assert.equal(status.textContent, 'list endpoint exploded');
  assert.equal('loaded' in status.dataset, false, 'the loaded marker must be cleared on failure');
  assert.equal(refresh.disabled, false, 'refresh must be re-enabled after the failure');

  mode = 'ok';
  await page.reload();
  assert.equal(status.dataset.loaded, 'true');
  assert.deepEqual(Array.from(page.items.keys()), ['recovered'], 'a successful retry replaces the failed snapshot');
  assert.equal(refresh.disabled, false);
});
// @relation(RF-SWT-FLOOR-141, scope=range_end)

// @relation(RF-SWT-FLOOR-142, scope=range_start, role=Test)
test('session filtering is a case-insensitive substring intersected with view and unread filters', async () => {
  const { page } = await loadListPage();
  const items = [
    session('s1', { title: 'Deploy Notes' }),
    session('s2', { title: 'Quiet Hour', cwd: '/srv/release', answerPreview: 'mentions RELEASE day' }),
    session('s3', { title: 'Unrelated', promptPreview: 'nothing here', unread: true }),
    session('s4', { title: 'Managed thing', managed: { isRoot: true, agentId: 'agent-001', status: 'running', runId: 'r1' }, unread: true }),
  ];
  const keys = units => Array.from(units, unit => unit.item.key).sort();

  const all = units => page.filterSessionUnits(items, 'all', units, false);
  assert.deepEqual(keys(all('')), ['s1', 's2', 's3', 's4']);
  assert.deepEqual(keys(all('deploy')), ['s1'], 'title match is case-insensitive');
  assert.deepEqual(keys(all('release')), ['s2'], 'the answer preview is searched case-insensitively');
  assert.deepEqual(keys(all('/srv')), ['s2'], 'the directory is searchable');
  assert.deepEqual(keys(all('nothing')), ['s3'], 'the prompt preview is searchable');
  assert.deepEqual(keys(all('managed')), ['s4'], 'the managed objective title is searchable');

  // The search intersects the unread filter and the session view.
  // The page lowercases the query before searching, so the helper matches lowercase.
  assert.deepEqual(keys(page.filterSessionUnits(items, 'all', 'managed', true)), ['s4']);
  assert.deepEqual(keys(page.filterSessionUnits(items, 'managed', 'e', false)), ['s4'],
    'the managed view keeps only managed units');
  assert.deepEqual(keys(page.filterSessionUnits(items, 'pi', '', true)), ['s3'],
    'the Pi view with unread-only keeps only unmanaged unread rows');
});
// @relation(RF-SWT-FLOOR-142, scope=range_end)

// @relation(RF-SWT-FLOOR-148, scope=range_start, role=Test)
test('active goals render from queue state alone and a stale HTTP refresh never replaces a newer queue event', async () => {
  const goal = (id, extra = {}) => ({ id, title: `Goal ${id}`, status: 'queued', rootAgent: 'orchestrator',
    priority: 'background', cancelRequested: false, ...extra });
  let listed = [goal('request-a')];
  let hold = false, release;
  const { page, nodesById, sandbox } = await loadGoalPage(async url => {
    if (url === '/api/requests') {
      if (hold) return new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => ({ requests: listed }) };
    }
    if (url.startsWith('/api/pi-sessions')) return { ok: true, json: async () => ({ sessions: [] }) };
    throw new Error(`unexpected GET ${url}`);
  });
  const list = nodesById.get('active-goals-list');
  const emit = (name, detail) => { for (const handler of sandbox.window.listeners[name] ?? []) handler({ detail }); };

  assert.equal(list.children.length, 1, 'the active goal renders without any session row');
  assert.match(goalRowText(list), /Goal request-a \| queued · orchestrator · background/);
  assert.equal(walk(list).some(node => node.tagName === 'a'), false, 'no session link exists while the root session is absent');

  page.applySnapshot([session('k1', { managed: { requestId: 'request-a', agentId: 'agent-001' } })]);
  emit('refainery-sessions');
  await flush();
  const link = walk(list).find(node => node.tagName === 'a');
  assert.ok(link, 'the managed root session must link its goal row');
  assert.equal(link.textContent, 'Open session');
  assert.equal(link.href, page.sessionURL('k1'));
  assert.equal(link.dataset.requestId, 'request-a');

  // A queue event is newer than any in-flight HTTP refresh: the late response is dropped.
  emit('refainery-queue', [goal('request-c')]);
  assert.match(goalRowText(list), /Goal request-c/);
  hold = true;
  for (const handler of nodesById.get('session-refresh').listeners.click ?? []) handler({});
  emit('refainery-queue', [goal('request-d')]);
  release({ ok: true, json: async () => ({ requests: [goal('request-c')] }) });
  await flush();
  assert.match(goalRowText(list), /Goal request-d/, 'the newer queue event must survive the stale refresh');
  assert.doesNotMatch(goalRowText(list), /Goal request-c/);
});
// @relation(RF-SWT-FLOOR-148, scope=range_end)

// @relation(RF-SWT-FLOOR-149, scope=range_start, role=Test)
test('an accepted web goal is tracked to its root session or its settled status without claiming a transcript', async () => {
  let listed = [], requestStatus = 'queued';
  const posts = [];
  const { page, nodesById, sandbox } = await loadGoalPage(async (url, init) => {
    if (url === '/api/agents') return { ok: true, json: async () => ({ agents: [{ id: 'orchestrator', name: 'Orchestrator' }], rootAgent: 'orchestrator' }) };
    if (url === '/api/status') return { ok: true, json: async () => ({ enabled: true }) };
    if (url === '/api/requests' && init?.method === 'POST') {
      posts.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ requestId: 'request-n1', runId: 'run-n1', status: 'queued' }) };
    }
    if (url === '/api/requests') return { ok: true, json: async () => ({ requests: listed }) };
    if (url === '/api/requests/request-n1') return { ok: true, json: async () => ({ status: requestStatus }) };
    if (url.startsWith('/api/pi-sessions')) return { ok: true, json: async () => ({ sessions: [] }) };
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
  });
  const nodes = nodesById;
  const emit = (name, detail) => { for (const handler of sandbox.window.listeners[name] ?? []) handler({ detail }); };

  for (const handler of nodes.get('open-goal').listeners.click ?? []) await handler({});
  await flush();
  assert.equal(nodes.get('goal-dialog').modalOpen, true);
  assert.equal(nodes.get('send-goal').disabled, false, 'the discovered catalog and enabled coordinator ready the form');

  nodes.get('goal-prompt').value = 'Ship the fixture';
  nodes.get('root-agent').value = 'orchestrator';
  nodes.get('goal-priority').value = 'background';
  const event = { preventDefault() {} };
  for (const handler of nodes.get('goal-form').listeners.submit ?? []) await handler(event);
  await flush();

  // The stub crypto yields bytes 1..16, so the retry identity is fully deterministic.
  assert.deepEqual(posts, [{ prompt: 'Ship the fixture', rootAgent: 'orchestrator', priority: 'background',
    sourceRequestId: '0102030405060708090a0b0c0d0e0f10' }]);
  assert.equal(nodes.get('goal-dialog').modalOpen, false, 'a confirmed submission closes the dialog');
  assert.equal(nodes.get('goal-prompt').value, '');
  assert.equal(nodes.get('goal-notice').hidden, false);
  assert.equal(nodes.get('goal-notice').textContent, 'Goal accepted. The session will appear once Pi starts and saves it.',
    'acceptance must not claim a transcript exists');

  // The accepted goal links as soon as its managed root session is listed.
  page.applySnapshot([session('k9', { managed: { requestId: 'request-n1', agentId: 'agent-001' } })]);
  emit('refainery-sessions');
  await flush();
  const link = walk(nodes.get('goal-notice')).find(node => node.tagName === 'a');
  assert.ok(link, 'the tracked goal must offer its root session link');
  assert.equal(link.href, page.sessionURL('k9'));

  // A goal that settles without a saved root session reports its status instead.
  const other = await loadGoalPage2(requestStatus = 'complete');
  assert.match(other, /Goal complete\. No Pi session is indexed yet\./);

  async function loadGoalPage2(status) {
    requestStatus = status;
    const harness = await loadGoalPage(async (url, init) => {
      if (url === '/api/agents') return { ok: true, json: async () => ({ agents: [{ id: 'orchestrator', name: 'Orchestrator' }], rootAgent: 'orchestrator' }) };
      if (url === '/api/status') return { ok: true, json: async () => ({ enabled: true }) };
      if (url === '/api/requests' && init?.method === 'POST') return { ok: true, json: async () => ({ requestId: 'request-n1', status: 'queued' }) };
      if (url === '/api/requests') return { ok: true, json: async () => ({ requests: [] }) };
      if (url === '/api/requests/request-n1') return { ok: true, json: async () => ({ status }) };
      if (url.startsWith('/api/pi-sessions')) return { ok: true, json: async () => ({ sessions: [] }) };
      throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    });
    for (const handler of harness.nodesById.get('open-goal').listeners.click ?? []) await handler({});
    await flush();
    harness.nodesById.get('goal-prompt').value = 'Settle without a session';
    harness.nodesById.get('root-agent').value = 'orchestrator';
    harness.nodesById.get('goal-priority').value = 'background';
    for (const handler of harness.nodesById.get('goal-form').listeners.submit ?? []) await handler({ preventDefault() {} });
    await flush();
    return harness.nodesById.get('goal-notice').textContent;
  }
});
// @relation(RF-SWT-FLOOR-149, scope=range_end)