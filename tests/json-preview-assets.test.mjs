import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createAppServer } from '../source/server.ts';

test('preview assets use strict local styles/scripts; retired editor assets are unavailable', async t => {
  const server = createAppServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const asset of ['json-preview.js', 'job.css']) {
    const response = await fetch(`${origin}/assets/${asset}`);
    assert.equal(response.status, 200);
    const policy = response.headers.get('content-security-policy');
    assert.match(policy, /script-src 'self';/);
    assert.match(policy, /style-src 'self';/);
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|sha256|https:/);
    await response.arrayBuffer();
  }
  for (const asset of ['highlight-core.js', 'highlight-json.js', 'jsoneditor.js', 'jsoneditor-dark.css', 'jsoneditor.js.map']) {
    assert.equal((await fetch(`${origin}/assets/${asset}`)).status, 404);
  }
});
