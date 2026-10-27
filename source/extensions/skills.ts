import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType } from "@earendil-works/pi-ai";

export interface Skill {
  filename: string;
  title: string;
  description: string;
  content: string;
}

/** Bind a personality's allowlist to a private copy of the frozen run skills.
 * Neither tool accesses the filesystem or delegates to another agent tool.
 */
export function createSkillsExtension(
  Type: typeof SchemaType, skills: readonly Skill[], allowedSkills: readonly string[],
): (pi: ExtensionAPI) => void {
  const allowed = new Map(allowedSkills.map(filename => {
    const skill = skills.find(skill => skill.filename === filename);
    if (!skill) throw new Error(`Missing allowed skill: ${filename}`);
    return [filename, { ...skill }] as const;
  }));
  return pi => {
    pi.registerTool({
      name: "list_skills", label: "list_skills",
      description: "List the filename, title, and description of skills allowed for this personality. Use read_skill to load a skill's instructions.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute() {
        const entries = [...allowed.values()].map(({ filename, title, description }) => ({ filename, title, description }));
        return { content: [{ type: "text", text: JSON.stringify(entries) }], details: entries };
      },
    });
    pi.registerTool({
      name: "read_skill", label: "read_skill",
      description: "Read an allowed skill by its exact filename from list_skills. Returns the whole Markdown file, including frontmatter.",
      parameters: Type.Object({ filename: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
      async execute(_callId, { filename }) {
        const skill = allowed.get(filename);
        if (!skill) throw new Error(`Skill not allowed: ${filename}`);
        return { content: [{ type: "text", text: skill.content }], details: { filename } };
      },
    });
  };
}

export default function disabled(_pi: ExtensionAPI): void {}
