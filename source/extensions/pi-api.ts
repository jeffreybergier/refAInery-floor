import type { Static, TSchema } from "typebox";

// The narrow extension surface refAInery uses inside the installed Pi CLI.
interface Tool<T extends TSchema> {
  name: string; label: string; description: string; parameters: T; executionMode?: "sequential";
  execute(callId: string, args: Static<T>, signal?: AbortSignal): Promise<{
    content: { type: "text"; text: string }[]; details?: unknown; terminate?: boolean; isError?: boolean;
  }>;
}
export interface ToolRegistry { registerTool<T extends TSchema>(tool: Tool<T>): void }

/** Read-only resource metadata as Pi reports it. Absolute paths stay inside the extension process. */
export interface ResourceSource {
  path: string; source: string; scope: string; origin: string; baseDir?: string;
}
export interface ToolReport {
  name: string; description: string; parameters: unknown;
  promptGuidelines?: string[]; exposure?: string; sourceInfo: ResourceSource;
}
export interface CommandReport {
  name: string; description?: string; source: string; sourceInfo: ResourceSource;
}

interface Block { type: string; text?: string; name?: string }
export interface PiMessage { role: string; content: Block[]; provider?: string; stopReason?: string }
/** A persisted session-tree entry as reported by getBranch(). Plain custom
 * entries carry their payload in data and never participate in model context. */
export interface BranchEntry { type: string; message?: PiMessage; customType?: string; data?: unknown }
interface Context {
  signal?: AbortSignal;
  abort(): void;
  sessionManager: { getSessionId(): string; getBranch(): BranchEntry[] };
}
interface Events {
  session_start: unknown; before_agent_start: unknown; before_provider_request: unknown;
  context: { messages: PiMessage[] };
  tool_call: { toolName: string; input: Record<string, unknown> };
  session_before_compact: unknown; cache_warming_decision: unknown;
  turn_end: { message: PiMessage; messageEntryId: string;
    toolResults: { toolName: string; details?: unknown; isError?: boolean }[] };
}
export interface PiExtension extends ToolRegistry {
  appendEntry(customType: string, data?: unknown): void;
  getActiveTools(): string[];
  getAllTools(): ToolReport[];
  getCommands(): CommandReport[];
  setActiveTools(tools: string[]): void;
  on<K extends keyof Events>(name: K, hook: (event: Events[K], context: Context) => unknown): void;
  sendMessage(message: { customType: string; content: string; display: boolean; details?: unknown }, options: { deliverAs: "steer" }): void;
}
