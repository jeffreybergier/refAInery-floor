import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { mkdir, mkdtemp, appendFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpath } from "node:fs/promises";
import { after, before, test } from "node:test";
import { createAppServer } from "../source/server.ts";
import { header, jsonl, marker, message } from "./helpers/pi-sessions.mjs";

const server = createAppServer();
let origin;
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
  server.closeAllConnections();
}));

// @relation(RF-SYST-018, scope=line, role=Test)
test("the home page contains the Pi session list and goal intake", async () => {
  const response = await fetch(origin);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const page = await response.text();
  assert.match(page, /data-bs-theme="dark"/);
  assert.match(page, /brand-mark/);
  assert.match(page, /ref<span>AI<\/span>nery/);
  assert.match(page, /<label for="goal-prompt"/);
  assert.match(page, /id="open-goal"[^>]+>Submit Goal/);
  assert.match(page, /id="open-config"[^>]+>.*Settings/);
  assert.match(page, /id="config-dialog"/);
  assert.match(page, /id="sessions"/);
  assert.doesNotMatch(page, /id="session-entries"|id="request-list"|href="\/goals"|href="\/jobs\//);
  assert.match(page, /Skip to Content/);
  assert.doesNotMatch(page, /(?:src|href)="https?:\/\//);
  for (const [, asset] of page.matchAll(/(?:src|href)="(\/assets\/[^"#]+)"/g)) {
    assert.equal((await fetch(`${origin}${asset}`)).status, 200, asset);
  }
});

// @relation(RF-SYST-018, scope=line, role=Test)
test("serves a standalone detail page for session keys", async () => {
  const url = `${origin}/sessions/${"a".repeat(64)}`;
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const page = await response.text();
  assert.match(page, /id="session-entries"/);
  assert.match(page, /href="\/">← All sessions/);
  assert.doesNotMatch(page, /id="sessions"|id="open-goal"/);
  const head = await fetch(url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(`${origin}/sessions/not-a-key`)).status, 404);
});

test("serves the session browser assets with correct types", async () => {
  for (const [path, type, content] of [
    ["bootstrap.min.css", /text\/css/, /Bootstrap/],
    ["refainery.css", /text\/css/, /--furnace/],
    ["sessions.js", /text\/javascript/, /api\/pi-sessions/],
    ["session-detail.js", /text\/javascript/, /api\/pi-sessions/],
    ["session-ui.js", /text\/javascript/, /sessionURL/],
    ["submit-goal.js", /text\/javascript/, /api\/requests/],
  ]) {
    const response = await fetch(`${origin}/assets/${path}?v=1`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), type);
    assert.match(await response.text(), content);
  }
});

// @relation(RF-SWT-FLOOR-064, RF-SYST-018, scope=line, role=Test)
test("retired dashboards, assets, fixtures and reference are not web routes", async () => {
  for (const path of ['/goals', '/jobs/run-fixture', '/sessions', '/assets/launch.js', '/assets/job.js', '/assets/job.css',
    '/assets/json-preview.js', '/v1', '/v1/', '/v2', '/v2/',
    '/assets/intake.js', '/assets/preview.js', '/assets/floor.js',
    '/assets/workflow.js', '/assets/session.js', '/assets/markdown.js',
    '/assets/marked.min.js', '/assets/bootstrap.bundle.min.js',
    '/sessions/run-example/session-example',
    '/preview/transcripts/weather-plan.html',
    '/preview/v1/documents/run-search/plans/search.md',
    '/docs/reference/dashboard-v1.html']) {
    assert.equal((await fetch(origin + path, { redirect: 'manual' })).status, 404, path);
  }
});

// @relation(RF-SWT-FLOOR-064, RF-SYST-018, scope=line, role=Test)
test("HEAD returns asset metadata without a response body", async () => {
  const response = await fetch(origin, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.ok(Number(response.headers.get("content-length")) > 0);
  assert.equal(await response.text(), "");
});

// @relation(RF-SWT-FLOOR-064, RF-SYST-018, scope=line, role=Test)
test("unknown paths and traversal cannot expose application files", async () => {
  for (const path of ["/missing", "/source/server.ts", "/package.json",
    "/.env", "/storage", "/config", "/assets/../../package.json",
    "/assets/%2e%2e/%2e%2e/package.json", "/%", "//example.com/"]) {
    // Raw HTTP preserves traversal paths rather than normalizing them first.
    const status = await new Promise((resolve, reject) => {
      const req = request(origin, { path }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 404, path);
  }
});

test("read receipts need a session index", async () => {
  const response = await fetch(`${origin}/api/pi-sessions/read`, { method: "POST" });
  assert.equal(response.status, 503);
});

// @relation(RF-SWT-FLOOR-064, RF-SYST-018, scope=line, role=Test)
test("unsupported methods are rejected", async () => {
  const response = await fetch(origin, { method: "POST", body: "hello" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
});

test("security headers restrict the page to local resources", async () => {
  const response = await fetch(origin);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
});

// @relation(RF-SWT-FLOOR-150, scope=range_start, role=Test)
test("every response carries the anti-sniffing and no-referrer defaults before any route answers", async () => {
  const labeled = async (response, route) => {
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer", route);
  };
  // Success, assets, HEAD metadata, route misses and method rejections all carry the defaults.
  await labeled(await fetch(origin), "GET /");
  await labeled(await fetch(origin + "/assets/session-ui.js"), "GET asset");
  await labeled(await fetch(origin + "/assets/session-ui.js", { method: "HEAD" }), "HEAD asset");
  await labeled(await fetch(origin + "/no-such-page"), "GET unknown path");
  await labeled(await fetch(origin, { method: "POST", body: "hello" }), "POST home page");
  // Rejections produced after routing keep the same defaults.
  const submission = await fetch(origin + "/api/requests", { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Refainery-Request": "submit" }, body: '{"prompt":"x"}' });
  assert.equal(submission.status, 503, "a factory without a dispatch refuses submissions");
  await labeled(submission, "POST submission without dispatch");
  const foreign = await fetch(origin + "/api/requests", { method: "POST",
    headers: { Origin: "http://evil.example", "Content-Type": "application/json", "X-Refainery-Request": "submit" }, body: '{"prompt":"x"}' });
  assert.equal(foreign.status, 403);
  await labeled(foreign, "POST foreign origin");
});
// @relation(RF-SWT-FLOOR-150, scope=range_end)

// ---------------------------------------------------------------------------
// Routes whose data comes from the native session index, the live viewer and
// the settings view. Fixtures are real Pi session files in a temporary root.
// ---------------------------------------------------------------------------
async function sessionViewer(t, dispatch) {
  const root = await mkdtemp(join(tmpdir(), "refainery-server-"));
  const sessions = join(root, "sessions"), project = join(sessions, "--fixture-project--");
  await mkdir(project, { recursive: true });
  const ordinary = join(project, "ordinary.jsonl"), managed = join(project, "managed.jsonl");
  await writeFile(ordinary, jsonl(header("ordinary"), message("user", "ask", null, "Ordinary question"),
    message("assistant", "answer", "ask", "Ordinary answer")));
  await writeFile(managed, jsonl(header("managed"), marker, message("user", "ask", null, "Managed goal")));
  const paths = { cache: join(root, "cache"), sessions, state: join(root, "state") };
  const server = createAppServer(dispatch, undefined, paths.cache, paths.sessions, paths.state);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeLive();
    await new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  });
  const real = await realpath(sessions);
  const key = name => createHash("sha256").update(join(real, `--fixture-project--/${name}.jsonl`)).digest("hex");
  return { origin, ordinary: key("ordinary"), managed: key("managed"), ...paths };
}

/** One reader per event-stream response; frames arrive in order. */
function eventStream(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    cancel: () => reader.cancel(),
    async next() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const match = /^event: (.+)\ndata: (.+)$/.exec(frame);
          if (match) return { event: match[1], data: JSON.parse(match[2]) };
        } else {
          const { value, done } = await reader.read();
          assert.ok(!done, "the stream ended before the expected event");
          buffer += value;
        }
      }
    },
  };
}

/** Raw request so a test can forge the Host header, which fetch refuses to set. */
function raw(origin, path, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request(origin, { path, method, headers }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body, headers: response.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

// @relation(RF-SWT-FLOOR-109, scope=line, role=Test)
test("session reads answer only validated keys, parameters and same-origin clients", async t => {
  const { origin, ordinary, managed } = await sessionViewer(t, {
    enabled: () => false, busy: () => false, followupPi: () => ({ executable: "/bin/true", env: {}, version: "x" }),
    requestStatus: () => undefined, activeRequests: () => [],
  });
  const api = await fetch(`${origin}/api/pi-sessions`);
  assert.equal(api.status, 200);
  assert.equal(api.headers.get("cross-origin-resource-policy"), "same-origin");
  const listed = (await api.json()).sessions;
  assert.deepEqual(listed.map(session => session.key).sort(), [ordinary, managed].sort());
  assert.equal(JSON.stringify(listed).includes('"revision"'), false, "the transcript revision stays server-side");
  assert.ok(listed.every(session => !("prompt" in session) && !("messages" in session)));
  assert.ok(listed.every(session => session.unread && session.readAt === null));

  const detail = await (await fetch(`${origin}/api/pi-sessions/${ordinary}`)).json();
  assert.equal(detail.summary.key, ordinary);
  assert.equal(detail.summary.unread, true);
  assert.equal(detail.job, null);
  assert.equal(detail.followup, "idle", "an ordinary session reports its follow-up state");
  assert.equal((await (await fetch(`${origin}/api/pi-sessions/${managed}`)).json()).followup, null,
    "a managed session is never resumed through the web composer");

  for (const query of ["?tier=9", "?order=sideways", "?errors=2", "?usage=x", "?offset=abc", "?tip=0",
    "?unknown=1", "?offset=0&offset=0", "?after=not-a-cursor", "?offset=0&after=0123456789abcdef"]) {
    const rejected = await fetch(`${origin}/api/pi-sessions/${ordinary}${query}`);
    assert.equal(rejected.status, 400, query);
    assert.match((await rejected.json()).error, /Invalid session page/, query);
  }
  assert.equal((await fetch(`${origin}/api/pi-sessions/${"b".repeat(64)}`)).status, 404);
  assert.equal((await fetch(`${origin}/api/pi-sessions/short`)).status, 404);

  const statistics = await fetch(`${origin}/api/pi-sessions/${ordinary}/statistics`);
  assert.equal(statistics.status, 200);
  const usage = await fetch(`${origin}/api/pi-sessions/${ordinary}/statistics/responses?offset=0`);
  assert.equal(usage.status, 200);
  for (const query of ["?x=1", "/responses?offset=1e3", "/responses?offset=-1", "/responses?offset=0&offset=1"]) {
    assert.equal((await fetch(`${origin}/api/pi-sessions/${ordinary}/statistics${query}`)).status, 400, query);
  }
  for (const query of ["?x=1", "?key=short", `?key=${ordinary}&extra=1`]) {
    assert.equal((await fetch(`${origin}/api/pi-sessions/events${query}`)).status, 400, query);
  }
});

// @relation(RF-SWT-FLOOR-064, scope=line, role=Test)
test("foreign hosts, origins and fetch sites cannot read the queue or session APIs", async t => {
  const item = { request: { id: "request-1", prompt: "private goal", rootAgent: "orchestrator" }, status: "queued" };
  const { origin, ordinary } = await sessionViewer(t, {
    enabled: () => true, busy: () => false, activeRequests: () => [item], requestStatus: () => item,
  });
  const read = async (path, headers) => raw(origin, path, headers);
  // A forged Host is not an accepted host even when every other header matches.
  const forged = await read("/api/requests", { Host: "evil.example" });
  assert.equal(forged.status, 404);
  assert.match(forged.body, /Not found/);
  assert.equal(JSON.parse(forged.body).goal, undefined, "the queue is never leaked to a foreign host");
  assert.equal((await read("/api/requests", { Origin: "http://evil.example" })).status, 404);
  assert.equal((await read("/api/requests", { "Sec-Fetch-Site": "cross-site" })).status, 404);
  assert.equal((await read("/api/requests/request-1", { "Sec-Fetch-Site": "cross-site" })).status, 404);
  assert.equal((await read("/api/pi-sessions", { "Sec-Fetch-Site": "cross-site" })).status, 404);
  assert.equal((await read(`/api/pi-sessions/${ordinary}`, { Origin: "http://evil.example" })).status, 404);
  assert.equal((await read("/api/pi-sessions/events", { "Sec-Fetch-Site": "cross-site" })).status, 404);
  assert.equal((await read("/api/status", { Host: "evil.example" })).status, 200);
  assert.equal((await read("/api/requests", { Host: "127.0.0.1" })).status, 200);
  assert.equal((await read("/api/requests", { "Sec-Fetch-Site": "same-origin" })).status, 200);
  assert.equal((await read("/api/requests", { "Sec-Fetch-Site": "none" })).status, 200);
  // Pages keep rendering, and only the API carries the isolation header.
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cross-origin-resource-policy"), null);
});

// @relation(RF-SWT-FLOOR-107, scope=line, role=Test)
test("the event stream answers a bodiless HEAD, a snapshot baseline and scoped updates", async t => {
  const prompt = `request-live ${"y".repeat(300)}`;   // longer than the 180-character list title
  const row = (id, status) => ({ request: { id, prompt: id === "request-live" ? prompt : `${id} goal`,
    rootAgent: "orchestrator" }, status, runId: null, cancelRequested: false });
  const queue = [row("request-live", "queued")];
  let notify;
  const { origin } = await sessionViewer(t, {
    enabled: () => true, busy: () => queue.length > 0,
    activeRequests: () => queue, requestStatus: id => queue.find(item => item.request.id === id),
    onQueueChange: listener => { notify = listener; return () => { notify = undefined; }; },
  });
  const head = await fetch(`${origin}/api/pi-sessions/events`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.match(head.headers.get("content-type"), /^text\/event-stream/);
  assert.equal(await head.text(), "");

  const list = eventStream(await fetch(`${origin}/api/pi-sessions/events`));
  t.after(() => list.cancel());
  const projection = { id: "request-live", title: prompt.slice(0, 180), rootAgent: "orchestrator",
    status: "queued", runId: null, cancelRequested: false };
  const snapshot = await list.next();
  assert.equal(snapshot.event, "snapshot");
  assert.deepEqual(snapshot.data.requests, [projection]);
  assert.equal(snapshot.data.sessions.length, 2);

  // A committed queue change reaches the list viewer through the subscription.
  queue.push(row("request-later", "starting"));
  notify();
  const update = await list.next();
  assert.equal(update.event, "queue");
  assert.deepEqual(update.data.map(item => item.id), ["request-live", "request-later"]);

  // A detail stream reports only the availability of its own session.
  const detail = eventStream(await fetch(`${origin}/api/pi-sessions/events?key=${"c".repeat(64)}`));
  t.after(() => detail.cancel());
  assert.deepEqual(await detail.next(), { event: "session", data: { available: false } });
});

// @relation(RF-SWT-FLOOR-036, scope=line, role=Test)
test("marking one session or all sessions read persists receipts and refreshes the viewers", async t => {
  const { origin, ordinary, managed, state, sessions } = await sessionViewer(t);
  const marked = await fetch(`${origin}/api/pi-sessions/${ordinary}/read`, { method: "POST" });
  assert.equal(marked.status, 200);
  assert.match(JSON.stringify(await marked.json()), /"marked":1,"readAt":\d+/);
  const listed = (await (await fetch(origin + "/api/pi-sessions")).json()).sessions;
  assert.deepEqual(listed.find(session => session.key === ordinary).unread, false);
  assert.equal(listed.find(session => session.key === managed).unread, true);

  // Bulk marking covers every listed session, and the receipt survives a reopen.
  assert.deepEqual(await (await fetch(`${origin}/api/pi-sessions/read`, { method: "POST" })).json(), { marked: 2 });
  assert.ok((await (await fetch(origin + "/api/pi-sessions")).json()).sessions.every(session => !session.unread));
  const { SessionReadState } = await import("../source/backend/session-read-state.ts");
  const reopened = new SessionReadState({ directory: state });
  assert.deepEqual([...(await reopened.all()).keys()].sort(), [ordinary, managed].sort());
  await reopened.close();

  for (const headers of [{ Host: "evil.example" }, { Origin: "http://evil.example" },
    { "Sec-Fetch-Site": "cross-site" }]) {
    assert.equal((await raw(origin, "/api/pi-sessions/read", headers, "POST")).status, 403,
      JSON.stringify(headers));
  }
  assert.equal((await fetch(`${origin}/api/pi-sessions/${"d".repeat(64)}/read`, { method: "POST" })).status, 404);
  // A later saved revision makes the session unread again without another mark.
  await appendFile(join(sessions, "--fixture-project--", "ordinary.jsonl"),
    jsonl(message("assistant", "later", null, "Later answer")));
  assert.equal((await (await fetch(origin + "/api/pi-sessions")).json()).sessions
    .find(session => session.key === ordinary).unread, true);
});
