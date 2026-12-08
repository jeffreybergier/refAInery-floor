import { access, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

/**
 * Decide how the cross-repo integration tests should treat a missing sibling
 * checkout, and say so loudly.
 *
 * Two very different situations used to collapse into one silent skip, which
 * made a run that dropped every integration test look green:
 *
 *   - `sibling` is absent entirely. That is a genuine standalone checkout of
 *     this repository, so skipping those tests is correct. It is still worth
 *     saying out loud, because a "skipped 6" line is easy to read past.
 *
 *   - `sibling` exists but holds no `relative` file. That is an uninitialized
 *     submodule, which is the normal state of a fresh `git worktree`. Skipping
 *     there reports a passing run that never ran the tests, so it fails
 *     instead and names the fix.
 *
 * Returns false when the tests can run, or a skip reason when they legitimately
 * cannot. Throws when the checkout is present but unusable.
 */
export async function siblingGate(sibling, relative) {
  const name = basename(sibling);
  if (await access(join(sibling, relative)).then(() => true, () => false)) return false;

  if (await stat(sibling).then(() => true, () => false)) {
    throw new Error(
      `${name} is checked out but has no ${relative}; its submodule was not initialized.\n` +
      `Run scripts/bootstrap-worktree.sh in the umbrella checkout, or:\n` +
      `  git submodule update --init -- ${name}\n` +
      `Refusing to skip: these tests would silently disappear from the run.`);
  }

  process.emitWarning(
    `Skipping cross-repo tests: ${name} is not checked out beside this repository.\n` +
    `Expected for a standalone checkout; use the umbrella clone for full coverage.`);
  return `${name} is not checked out beside this repository`;
}