import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox } from '../source/backend/sandbox.ts';

test('only credential-enabled workers get GitHub auth and networking', async t => {
  const root = await mkdtemp(join(tmpdir(), 'refainery-credentials-'));
  const log = join(root, 'docker.jsonl');
  const original = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY };
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2), gh: process.env.GH_TOKEN,
  github: process.env.GITHUB_TOKEN, model: process.env.OPENROUTER_API_KEY
}) + '\\n');
console.log('fake-image-id');
`, { mode: 0o755 });
  process.env.PATH = `${root}:${original.PATH}`;
  process.env.GH_TOKEN = process.env.GITHUB_TOKEN = 'ambient-github-secret';
  process.env.OPENROUTER_API_KEY = 'ambient-model-secret';
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const offline = new Sandbox('offline', workspace, 'fake-image');
  const online = new Sandbox('online', workspace, 'fake-image', 'explicit-github-secret');
  assert.equal(offline.network, 'none');
  assert.equal(online.network, 'bridge');
  for (const sandbox of [offline, online]) {
    await sandbox.start();
    await sandbox.stop();
    // Fresh worker assignments must retain authentication without persisting it.
    await sandbox.start();
    await sandbox.stop();
  }
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  for (const call of calls) {
    assert.equal(call.model, undefined);
    assert.ok(!call.args.join(' ').includes('secret'));
    if (call.args[0] === 'run' && call.args.includes('online')) {
      assert.equal(call.gh, 'explicit-github-secret');
      assert.equal(call.github, 'explicit-github-secret');
      assert.equal(call.args[call.args.indexOf('--network') + 1], 'bridge');
      assert.ok(call.args.includes('GH_TOKEN'));
      assert.ok(call.args.includes('GITHUB_TOKEN'));
      assert.ok(call.args.includes('GIT_CONFIG_KEY_0=credential.https://github.com.helper'));
      assert.ok(call.args.includes('GIT_CONFIG_VALUE_0=!gh auth git-credential'));
    } else {
      assert.equal(call.gh, undefined);
      assert.equal(call.github, undefined);
      if (call.args[0] === 'run') {
        assert.equal(call.args[call.args.indexOf('--network') + 1], 'none');
        assert.ok(!call.args.includes('GH_TOKEN'));
      }
    }
  }
});
