import { stat, readFile } from 'node:fs/promises';
import { providerConfiguration, validateProviders } from '../source/backend/providers.ts';

// Schema/metadata validation only: no authorization, provider discovery or writes.
const paths = process.argv.slice(2);
if (!paths.length) throw new Error('Supply configuration directories or providers.json files');
for (const path of paths) {
  const config = (await stat(path)).isDirectory() ? await providerConfiguration(path)
    : validateProviders(JSON.parse(await readFile(path, 'utf8')));
  console.log(`Provider configuration valid: ${path} (${config.providers.length} providers; no discovery performed)`);
}
