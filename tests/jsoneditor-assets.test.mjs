import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { styleHashes } from '../scripts/jsoneditor-csp.mjs';
import { createAppServer } from '../source/server.ts';

const hash = css => `'sha256-${createHash('sha256').update(css).digest('base64')}'`;
test('image CSP manifest matches the pinned editor styles without allowing arbitrary inline CSS', async () => {
  const source = await readFile(new URL('../node_modules/vanilla-jsoneditor/standalone.js', import.meta.url), 'utf8');
  const manifest = JSON.parse(await readFile(new URL('../node_modules/.refainery-ui/jsoneditor-style-hashes.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest, styleHashes(source));
  assert(manifest.includes(hash('')), 'upstream initially appends empty styles');
  assert(!manifest.includes(hash('body { display: none }')));
  assert(manifest.every(value => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(value)));
  assert.throws(() => styleHashes('function changedBundle() {}'), /Review upstream/);
  assert.throws(() => styleHashes('function inject(css){document.createElement("style");const type="text/css";} inject(variable);'), /nonliteral CSS/);
});
test('only explicit local editor assets are served, with a strict script policy', async t => {
  const server = createAppServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const asset of ['json-preview.js', 'jsoneditor.js', 'jsoneditor-dark.css']) {
    const response = await fetch(`${origin}/assets/${asset}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), asset.endsWith('.css') ? /text\/css/ : /javascript/);
    const policy = response.headers.get('content-security-policy');
    assert.match(policy, /script-src 'self';/);
    assert.match(policy, /style-src 'self' 'sha256-/);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|https:/);
    await response.arrayBuffer();
  }
  for (const asset of ['highlight-core.js', 'highlight-json.js', 'jsoneditor.js.map', '../node_modules/vanilla-jsoneditor/index.js']) {
    assert.equal((await fetch(`${origin}/assets/${asset}`)).status, 404);
  }
});
