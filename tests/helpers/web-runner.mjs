// Real offline runner in a disposable store; never uses production config.
import { join } from 'node:path';
import { runOnce } from '../../source/backend/runner.ts';
import { loadScenario } from '../../source/backend/scenario.ts';
import { modelConfiguration } from '../../source/environment.ts';

const storage = process.env.REFAINERY_WEB_TEST_STORAGE;
if (!storage || process.env.REFAINERY_MODE !== 'test') throw new Error('Disposable test storage required');
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
let prompt = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) prompt += chunk;
try {
  const config = '/config-repo/test';
  const model = await modelConfiguration(config);
  const scenario = await loadScenario(config, 'happy-path');
  await runOnce({ storage, config, prompt, scenario,
    selectedModel: model.model, registryURL: join(config, model.registry), apiKey: '',
    contextWindow: model.contextWindow, compactionReserveTokens: model.compactionReserveTokens,
    signal: controller.signal,
    onAccepted: record => process.send({ type: 'accepted', ...record }),
  });
} catch { process.exitCode = 1; }
finally { if (process.connected) process.disconnect(); }
