import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const fixtureGuidance = JSON.parse(readFileSync(new URL('../fixtures/config/guidance.json', import.meta.url)));
export const writeGuidance = (root, guidance = fixtureGuidance) =>
  writeFile(join(root, 'guidance.json'), JSON.stringify(guidance));
