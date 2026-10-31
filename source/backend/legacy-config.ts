import type { loadSkills } from "./skills.ts";

/** Frozen two-role records only. No loader or executable agent defaults. */
export interface LegacyConfiguration {
  runtime: { schemaVersion: 1; maxInferenceCalls: number; promptTimeoutMs: number };
  personalities: {
    schemaVersion: 1; id: string; name: string; role: "orchestrator" | "subagent";
    instructions: string; availableTools: string[]; allowedSkills?: string[];
    personalityPrompts?: Partial<Record<string, string>>;
    resolvedPrompts?: Record<string, string>;
  }[];
  subagentIds: string[];
  agentTemplates: Record<string, Record<string, string>>;
  agentText: Record<string, Record<string, string>>;
  extensions: { name: string; code: string; sha256: string }[];
  skills: Awaited<ReturnType<typeof loadSkills>>;
  sdkVersion: string; toolCatalogVersion: string;
}
