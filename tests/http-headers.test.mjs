import assert from "node:assert/strict";
import { once } from "node:events";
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

const pages = ["/", `/sessions/${"a".repeat(64)}`];

const directives = header => {
  const policy = new Map();
  for (const part of header.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    policy.set(name.toLowerCase(), sources);
  }
  return policy;
};

// @relation(RF-SWT-FLOOR-045, scope=line, role=Test)
test("content security policy denies unlisted sources on both browser pages", async () => {
  for (const path of pages) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    const header = response.headers.get("content-security-policy");
    assert.ok(header, `${path}: a page must be served with a content security policy`);
    const policy = directives(header);

    // Unlisted resources are denied by default.
    assert.deepEqual(policy.get("default-src"), ["'none'"], `${path}: default-src must deny everything`);

    // Scripts: only same-origin. No inline source expressions, no unsafe
    // evaluation, and no remote (scheme, wildcard or host) or data/blob URLs.
    const scriptSrc = policy.get("script-src");
    assert.ok(scriptSrc, `${path}: script-src must be explicit`);
    assert.ok(scriptSrc.includes("'self'"), `${path}: same-origin scripts must stay allowed`);
    assert.deepEqual(scriptSrc, ["'self'"], `${path}: scripts must be restricted to the same origin`);
    for (const source of scriptSrc) {
      assert.doesNotMatch(source, /unsafe-(?:inline|eval)/, `${path}: ${source} permits inline or evaluated script`);
      assert.doesNotMatch(source, /^(\*|https?:|http:|ws?:|wss?:|data:|blob:|filesystem:)/, `${path}: ${source} is a remote or inline-capable scheme`);
    }

    // Images: only the same origin or data URLs, and nothing else.
    assert.deepEqual(policy.get("img-src"), ["'self'", "data:"], `${path}: images must come only from the same origin or data URLs`);

    // No wildcard source anywhere in the policy.
    assert.doesNotMatch(header, /\*/, `${path}: policy contains a wildcard source`);
  }
});
