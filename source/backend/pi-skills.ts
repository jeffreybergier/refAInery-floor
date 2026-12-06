// @relation(RF-SW-FLOOR-116, scope=range_start, role=Implementation)
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

export interface ProfileSkill { name: string; description: string; directory: string }

const maxSkills = 128;
const maxDepth = 4;

/** The skill directories native Pi discovers for every host agent it starts. */
export function profileSkillDirectories(): string[] {
  if (process.env.REFAINERY_PI_SKILLS_DIR) return [process.env.REFAINERY_PI_SKILLS_DIR];
  const agentRoot = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return [join(agentRoot, "skills"), join(homedir(), ".agents", "skills")];
}

async function discover(directory: string, found: ProfileSkill[], depth: number) {
  if (found.length >= maxSkills || depth < 0) return;
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
  if (entries.some(entry => entry.isFile() && entry.name === "SKILL.md")) {
    // A malformed or unreadable skill stays out of the listing; Pi logs its own warnings.
    try {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(await readFile(join(directory, "SKILL.md"), "utf8"));
      const value: any = front ? parse(front[1]) : undefined;
      if (typeof value?.name === "string" && typeof value?.description === "string") {
        found.push({ name: value.name.trim().slice(0, 128),
          description: value.description.replace(/\s+/g, " ").trim().slice(0, 500), directory });
      }
    } catch { /* Keep discovering the rest of the profile. */ }
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) await discover(join(directory, entry.name), found, depth - 1);
  }
}

/** Listing of the profile skills refAInery's Pi subprocesses discover. Pi stays the loader and source of truth. */
export async function listProfileSkills(): Promise<ProfileSkill[]> {
  const found: ProfileSkill[] = [];
  for (const directory of profileSkillDirectories()) await discover(directory, found, maxDepth);
  const seen = new Set<string>();
  return found.filter(skill => !seen.has(skill.name) && seen.add(skill.name));
}
// @relation(RF-SW-FLOOR-116, scope=range_end)

// @relation(RF-SW-FLOOR-117, scope=range_start, role=Implementation)
/**
 * Spawn arguments closing an agent's skill set to its granted names.
 * Undefined grants keep the Pi profile default; an empty list loads nothing.
 */
export function skillFlags(granted: string[] | undefined, available: ProfileSkill[]): string[] {
  if (granted === undefined) return [];
  const byName = new Map(available.map(skill => [skill.name, skill]));
  const flags = ["--no-skills"];
  for (const name of granted) {
    const skill = byName.get(name);
    if (!skill) throw new Error(`Unknown skill ${JSON.stringify(name)} is not available in the Pi profile`);
    flags.push("--skill", skill.directory);
  }
  return flags;
}
// @relation(RF-SW-FLOOR-117, scope=range_end)
