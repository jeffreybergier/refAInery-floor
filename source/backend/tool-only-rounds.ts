import type { PiMessage } from "../extensions/pi-api.ts";

// @relation(RF-SW-FLOOR-051, scope=range_start, role=Implementation)
export const toolOnlyRoundInterval = 20;

/** Per-agent-instance streak, independent of projected/compacted history. Only
 * completed model turns are observed, never tool results or summary calls.
 * This is a prompt interval, not an execution or inference budget.
 */
export class ToolOnlyRounds {
  private rounds = 0;
  get due() { return this.rounds >= toolOnlyRoundInterval; }

  observe(message: PiMessage) {
    if (message.provider === "refainery") return;
    if (message.content.some(block => block.type === "text" && block.text?.trim())) {
      this.rounds = 0;
      return;
    }
    // Failed/truncated attempts are not completed tool rounds. Leave existing
    // recovery/error handling alone; a loop check must not create a retry.
    if (["error", "aborted", "length"].includes(message.stopReason ?? "")) return;
    if (message.content.some(block => block.type === "toolCall")) {
      this.rounds = Math.min(this.rounds + 1, toolOnlyRoundInterval);
    }
  }

  prompted() { this.rounds = 0; }
}
// @relation(RF-SW-FLOOR-051, scope=range_end)
