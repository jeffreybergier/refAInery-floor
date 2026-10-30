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

test("launch page contains the branded form and saved request history", async () => {
  const response = await fetch(origin);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const page = await response.text();
  assert.match(page, /data-bs-theme="dark"/);
  assert.match(page, /brand-mark/);
  assert.match(page, /ref<span>AI<\/span>nery/);
  assert.match(page, /<label for="request"/);
  assert.equal([...page.matchAll(/<textarea\b/g)].length, 1);
  assert.equal([...page.matchAll(/<button\b/g)].length, 1);
  assert.match(page, /type="submit" disabled>Submit/);
  assert.doesNotMatch(page, /Factory Operations|Factory Floor|Specification|<footer|\/v[12]/);
  assert.match(page, /id="request-list"/);
  assert.match(page, /no live view|not a live view/);
  assert.match(page, /Skip to Content/);
  assert.doesNotMatch(page, /(?:src|href)="https?:\/\//);
  for (const [, asset] of page.matchAll(/(?:src|href)="(\/assets\/[^"#]+)"/g)) {
    assert.equal((await fetch(`${origin}${asset}`)).status, 200, asset);
  }
});

test("serves only the launch assets with correct types", async () => {
  for (const [path, type, content] of [
    ["bootstrap.min.css", /text\/css/, /Bootstrap/],
    ["refainery.css", /text\/css/, /--furnace/],
    ["launch.js", /text\/javascript/, /preventDefault/],
  ]) {
    const response = await fetch(`${origin}/assets/${path}?v=1`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), type);
    assert.match(await response.text(), content);
  }
});

test("retired dashboards, assets, fixtures and reference are not web routes", async () => {
  for (const path of ['/v1', '/v1/', '/v2', '/v2/',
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

test("HEAD returns asset metadata without a response body", async () => {
  const response = await fetch(origin, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.ok(Number(response.headers.get("content-length")) > 0);
  assert.equal(await response.text(), "");
});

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
