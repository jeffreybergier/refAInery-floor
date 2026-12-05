/** Replace only template markers, never markers inside the inserted path. */
export function resolveWorkingDirectoryInstructions(text: string, cwd: string): string {
  return text.split("{{ CURRENT WORKING DIRECTORY }}").join(cwd);
}
