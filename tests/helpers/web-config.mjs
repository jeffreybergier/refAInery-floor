import { mkdir, writeFile } from 'node:fs/promises';
import { writeGuidance } from './guidance.mjs';
import { join } from 'node:path';
import { stringify } from 'yaml';

// Explicit permissions keep UI fixtures independent of changing built-in defaults.
export async function webConfig(root) {
  await mkdir(join(root, 'agents'), { recursive: true });
  const definitions = [
    ['orchestrator', 'Orchestrator', ['get_goal', 'update_goal']],
    ['alternate', '<script>Alternate</script>', ['get_goal', 'update_goal']],
    ['reader', 'Reader', ['get_goal']],
    ['finisher', 'Finisher', ['update_goal']],
  ];
  await writeGuidance(root);
  await writeFile(join(root, 'agents.json'), JSON.stringify({ schemaVersion: 3,
    rootAgent: 'orchestrator', agents: definitions.map(([id]) => id) }));
  for (const [id, name, availableTools] of definitions) {
    await writeFile(join(root, `agents/${id}.yaml`), stringify({
      schemaVersion: 3, id, name, extends: 'builtin:worker', availableTools,
      // An injected getter does not grant model-callable get_goal access.
      prompts: { firstReply: { tools: ['get_goal'] } },
    }));
  }
}
