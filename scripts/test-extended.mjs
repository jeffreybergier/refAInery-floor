// CI-runnable entry for the checks that need external runtimes: the host Pi
// integration tests and the Chromium browser session tests. Each suite runs
// only when its runtime is available and is skipped with a clear message
// otherwise; any executed failure exits nonzero.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const run = (script, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--test', script], {
    cwd: root, stdio: 'inherit', env: { ...process.env, ...env },
  });
  child.on('error', reject);
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${script} exited with code ${code}`)));
});

const findExecutable = (...candidates) => candidates.find(candidate => candidate && existsSync(candidate));

const chromiumFromCache = () => {
  const base = join(homedir(), '.cache', 'ms-playwright');
  if (!existsSync(base)) return undefined;
  try {
    for (const entry of readdirSync(base).sort().reverse()) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(base, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch { /* An unreadable cache simply has no browser. */ }
  return undefined;
};

const which = name => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, name);
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
};

const suites = [
  {
    name: 'tests/host-pi.mjs',
    ready: () => process.env.REFAINERY_TEST_PI_BIN
      ?? findExecutable(join(homedir(), '.pi', 'agent', 'bin', 'pi'), which('pi')),
    env: () => ({}),
    needs: 'a host Pi binary (set REFAINERY_TEST_PI_BIN or install pi)',
  },
  {
    name: 'tests/browser-sessions.mjs',
    ready: () => process.env.REFAINERY_TEST_CHROMIUM
      ?? findExecutable(which('chromium'), which('chromium-browser'), which('google-chrome'), chromiumFromCache()),
    env: chromium => ({ REFAINERY_TEST_CHROMIUM: chromium }),
    needs: 'Chromium (set REFAINERY_TEST_CHROMIUM or install chromium)',
  },
];

let failed = false;
for (const suite of suites) {
  const target = suite.ready();
  if (!target) {
    console.log(`SKIP ${suite.name}: ${suite.needs} was not found.`);
    continue;
  }
  console.log(`RUN ${suite.name} using ${target}`);
  try {
    await run(suite.name, suite.env(target));
    console.log(`PASS ${suite.name}`);
  } catch (error) {
    failed = true;
    console.error(`FAIL ${suite.name}: ${error.message}`);
  }
}
if (failed) process.exitCode = 1;