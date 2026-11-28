/** Replace only template markers, never markers inside the inserted path. */
export function resolveWorkspaceInstructions(text: string, workspace: string): string {
  return text.split("{{ CURRENT WORKING DIRECTORY }}").join(workspace);
}
