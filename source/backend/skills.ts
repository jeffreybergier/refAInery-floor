import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseAgentYAML } from "./agent-yaml.ts";
import { safeRead } from "./storage.ts";
import type { Skill } from "../extensions/skills.ts";

/** Load once with configuration; tools use only this run's saved contents. */
export async function loadSkills(root: string): Promise<Skill[]> {
  const directory = join(root, "skills");
  let stat;
  try { stat = await lstat(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (!stat.isDirectory()) throw new Error("Skills must be a directory, not a symlink");
  const skills: Skill[] = [];
  for (const filename of (await readdir(directory)).sort()) {
    if (!filename.endsWith(".md")) continue;
    if (filename.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(filename) ||
        !(await lstat(join(directory, filename))).isFile()) {
      throw new Error(`Invalid skill file: ${filename}`);
    }
    const content = await safeRead(root, `skills/${filename}`);
    try {
      const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
      if (!match) throw new Error("Missing frontmatter");
      const frontmatter = parseAgentYAML(match[1], filename) as Record<string, unknown>;
      if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter) ||
          Object.keys(frontmatter).some(key => !["name", "description"].includes(key)) ||
          typeof frontmatter.name !== "string" || !frontmatter.name.trim() ||
          typeof frontmatter.description !== "string" || !frontmatter.description.trim()) {
        throw new Error("Frontmatter requires nonblank name and description strings only");
      }
      skills.push({ filename, title: frontmatter.name, description: frontmatter.description, content });
    } catch (error) {
      throw new Error(`Invalid skill ${filename}: ${error instanceof Error ? error.message : "Invalid frontmatter"}`);
    }
  }
  return skills;
}
