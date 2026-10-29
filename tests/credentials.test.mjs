import test from 'node:test';
import assert from 'node:assert/strict';
import { configureGitHubEnvironment } from '../source/backend/credentials.ts';

test('native tools inherit explicit production GitHub credentials and HTTPS helper', () => {
  const env = { GITHUB_TOKEN: 'fake-token', GH_TOKEN: 'stale-token' };
  configureGitHubEnvironment('prod', env);
  assert.equal(env.GH_TOKEN, 'fake-token');
  assert.equal(env.GITHUB_TOKEN, 'fake-token');
  assert.equal(env.GIT_CONFIG_COUNT, '1');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.https://github.com.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '!gh auth git-credential');
  assert.throws(() => configureGitHubEnvironment('prod', {}), /require GITHUB_TOKEN/);
});

test('scripted CLI runs discard inherited GitHub credentials', () => {
  const env = { GITHUB_TOKEN: 'ambient-token', GH_TOKEN: 'ambient-token' };
  configureGitHubEnvironment('test', env);
  assert.deepEqual(env, {});
});
