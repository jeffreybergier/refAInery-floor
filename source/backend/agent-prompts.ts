// Only an active root finishing a turn without a status gets this notice.
export const goalContinuation = `Continue the active goal. Use get_goal if you need the objective. Check current evidence against the full request, not a smaller substitute. If work remains, make concrete progress. If the same blocker persists across three goal turns and no safe action remains, mark it blocked. When verified, call update_goal with status complete. Then give your final answer.`;

/** Replace only template markers, never markers inside the inserted path. */
export function resolveWorkingDirectoryInstructions(text: string, cwd: string): string {
  return text.split("{{ CURRENT WORKING DIRECTORY }}").join(cwd);
}
