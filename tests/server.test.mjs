import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { createAppServer } from "../source/server.ts";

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

// @relation(RF-SWT-FLOOR-064, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-064, scope=line, role=Test)
test("HEAD returns asset metadata without a response body", async () => {
  const response = await fetch(origin, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.ok(Number(response.headers.get("content-length")) > 0);
  assert.equal(await response.text(), "");
});

// @relation(RF-SWT-FLOOR-064, scope=line, role=Test)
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

// @relation(RF-SWT-FLOOR-064, scope=line, role=Test)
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
