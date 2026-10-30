// Explicit opt-in only. Never invoked by server startup or normal checks.
import { environment, storageRoot } from '../source/environment.ts';
import { Store } from '../source/backend/storage.ts';
import { loadProduction } from '../source/backend/workflow.ts';
import { timelineFixture, showcasePrompt } from './helpers/timeline-fixture.mjs';

if (environment() !== 'test') throw new Error('Timeline demo data is test-only');
const store = new Store(storageRoot);
await store.acquire();
try {
  const existing = await loadProduction(store);
  for (const interrupted of [false, true]) {
    const prompt = interrupted ? 'Timeline showcase — interrupted synthetic job' : showcasePrompt;
    const request = existing.requests.find(request => request.prompt === prompt);
    const run = request && existing.runs.find(run => run.requestId === request.id);
    if (request && !run) throw new Error('An incomplete showcase exists; inspect it rather than replacing it');
    const runId = run?.id ?? (await timelineFixture(storageRoot, { interrupted })).flow.state.runId;
    console.log(`Synthetic ${interrupted ? 'interrupted' : 'complete'} job: /jobs/${runId}`);
  }
} finally { await store.release(); }
