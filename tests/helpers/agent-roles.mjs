import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';

export async function writeAgentRoleFixtures(root) {
  await copyFile(new URL('../fixtures/config/agents/worker.yaml', import.meta.url), join(root, 'agents/worker.yaml'));
  await writeFile(join(root, 'agents/orchestrator.yaml'), stringify({
    schemaVersion: 3, id: 'orchestrator', extends: 'builtin:agent',
    instructions: 'Coordinate the offline fixture.',
    prompts: {
      firstPrompt: { text: 'Start the assigned goal.' },
      firstReply: { text: 'I will read my goal.', tools: ['get_goal', 'agent_type_list'] },
      finalAnswer: { text: 'Continue working or submit the goal outcome.' },
      spawnFinished: { text: 'Review the child result.' },
    },
  }));
}
