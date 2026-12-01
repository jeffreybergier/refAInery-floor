import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createAppServer } from '../source/server.ts';

// @relation(RF-SWT-FLOOR-015, RF-SYST-005, scope=line, role=Test)
test('HTML pins local assets by content hash; only matching versions get immutable caching', async t => {
  const server = createAppServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = await fetch(origin + '/api/status');
  assert.equal(api.status, 200);
  assert.equal(api.headers.get('cache-control'), 'no-store');
  await api.json();
  const paths = new Set();
  for (const route of ['/', `/sessions/${'a'.repeat(64)}`]) {
    const response = await fetch(origin + route);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const html = await response.text();
    const pageAssets = [...html.matchAll(/(?:href|src)="(\/assets\/[^"?]+)([^"\s]*)"/g)];
    assert.ok(pageAssets.length > 0);
    for (const [ , path, version] of pageAssets) {
      assert.match(version, /^\?v=[a-f0-9]{64}$/, `${route}: ${path}`);
      paths.add(path + version);
    }
  }
  for (const path of paths) {
    const asset = await fetch(origin + path, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(asset.headers.get('content-encoding'), 'gzip');
    assert.equal(asset.headers.get('vary'), 'Accept-Encoding');
    const etag = asset.headers.get('etag');
    assert.equal(etag, `W/"${new URL(origin + path).searchParams.get('v')}"`);
    const bytes = Buffer.from(await asset.arrayBuffer());
    assert(bytes.length > 0);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), new URL(origin + path).searchParams.get('v'));
    const unchanged = await fetch(origin + path, { headers: { 'If-None-Match': etag } });
    assert.equal(unchanged.status, 304); assert.equal(await unchanged.text(), '');
    const head = await fetch(origin + path, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    assert.equal(head.status, 200); assert.equal(head.headers.get('content-encoding'), 'br');
    assert(Number(head.headers.get('content-length')) > 0); assert.equal(await head.text(), '');
  }
  for (const suffix of ['', '?v=wrong']) {
    const asset = await fetch(origin + '/assets/sessions.js' + suffix, { headers: { 'Accept-Encoding': 'gzip;q=0, br;q=0' } });
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
    assert.equal(asset.headers.get('content-encoding'), null);
  }
});
