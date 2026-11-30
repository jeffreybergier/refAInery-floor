import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { writeGuidance } from './guidance.mjs';

/** Explicit YAML catalog fixtures, never implicit runtime defaults. */
export async function writeCatalog(root) {
  await mkdir(join(root, 'agents'), { recursive: true });
  await writeGuidance(root);
  await writeFile(join(root, 'agents.json'), JSON.stringify({
    schemaVersion: 3, rootAgent: 'orchestrator', agents: ['orchestrator', 'worker'],
  }));
  await writeFile(join(root, 'agents', 'orchestrator.yaml'), stringify({
    schemaVersion: 3, id: 'orchestrator', name: 'Orchestrator', extends: 'builtin:agent',
    instructions: 'Offline orchestrator fixture.',
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'agent_type_list',
      'read', 'write', 'edit', 'bash', 'skill_list', 'skill_read'],
    allowedAgents: ['worker'], allowedSkills: [],
  }));
  await writeFile(join(root, 'agents', 'worker.yaml'), stringify({
    schemaVersion: 3, id: 'worker', name: 'Worker', extends: 'builtin:agent',
    instructions: 'Offline worker fixture.',
    availableTools: ['get_goal', 'update_goal', 'read', 'write', 'edit', 'bash', 'skill_list', 'skill_read'],
    allowedAgents: [], allowedSkills: [],
  }));
}
