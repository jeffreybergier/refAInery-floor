import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveWorkingDirectoryInstructions } from '../source/backend/agent-prompts.ts';

test('working directory placeholder replacement is literal, repeatable and single-pass', () => {
  const marker = '{{ CURRENT WORKING DIRECTORY }}';
  const cwd = `/developer/$&-${marker}`;
  assert.equal(resolveWorkingDirectoryInstructions(`${marker}\n${marker}`, cwd), `${cwd}\n${cwd}`);
  assert.equal(resolveWorkingDirectoryInstructions('No marker', cwd), 'No marker');
});
