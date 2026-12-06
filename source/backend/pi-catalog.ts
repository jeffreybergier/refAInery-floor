// @relation(RF-SW-FLOOR-114, RF-SW-FLOOR-115, scope=range_start, role=Implementation)
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PiRpc } from "./pi-rpc.ts";
import { listenForWorker } from "./pi-worker-protocol.ts";
import { hostResourceFlags, type HostPi } from "./host-models.ts";
import { workflowToolNames } from "../extensions/workflow.ts";
import type { ToolDescriptions } from "./agent-guidance.ts";
// @relation(RF-SW-FLOOR-114, RF-SW-FLOOR-115, scope=range_end)

// @relation(RF-SW-FLOOR-115, scope=range_start, role=Implementation)
const probeExtension = fileURLToPath(new URL("../extensions/pi-catalog-probe.ts", import.meta.url));
const probeTimeout = 30_000;
// @relation(RF-SW-FLOOR-115, scope=range_end)

// @relation(RF-SW-FLOOR-114, scope=range_start, role=Implementation)
const limits = { entries: 128, name: 64, label: 32, text: 4096, guideline: 512, guidelines: 8, schema: 12_000 };
const skillName = /^[\w][\w.-]{0,63}$/;

export interface ToolCatalogEntry {
  name: string; description: string; parameters: unknown; guidelines: string[];
  source: string; scope: string; origin: string; workflow: boolean;
}
export interface SkillCatalogEntry {
  name: string; description: string; invocation: string; source: string; scope: string; origin: string;
}
export interface PiCatalog {
  piVersion: string; probedAt: number; tools: ToolCatalogEntry[]; skills: SkillCatalogEntry[];
}
// @relation(RF-SW-FLOOR-114, scope=range_end)
// @relation(RF-SW-FLOOR-115, scope=line, role=Implementation)
export interface ProbeRequest { allowedAgents: string[]; descriptions: Partial<ToolDescriptions> }

// @relation(RF-SW-FLOOR-114, scope=range_start, role=Implementation)
const collapse = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
/** Labels only: Pi resource paths and base directories never leave the probe process. */
const label = (value: unknown) => collapse(value, limits.label).toLowerCase().replace(/[^a-z0-9._-]/g, "") || "unknown";
const schemaOf = (value: unknown) => {
  if (value === null || typeof value !== "object") return null;
  let json: string;
  try { json = JSON.stringify(value); } catch { return null; }
  return json.length > limits.schema ? null : value;
};

/** Only the shaped, bounded subset of Pi's report is ever handed to a browser. */
export function shapePiCatalog(raw: { tools?: unknown; commands?: unknown }, piVersion: string): PiCatalog {
  const tools: ToolCatalogEntry[] = [];
  const seenTools = new Set<string>();
  for (const item of Array.isArray(raw.tools) ? raw.tools : []) {
    const name = collapse(item?.name, limits.name);
    if (!name || seenTools.has(name) || tools.length >= limits.entries) continue;
    seenTools.add(name);
    const source = item?.sourceInfo ?? {};
    tools.push({
      name, description: collapse(item?.description, limits.text), parameters: schemaOf(item?.parameters),
      guidelines: Array.isArray(item?.promptGuidelines)
        ? item.promptGuidelines.map((text: unknown) => collapse(text, limits.guideline)).filter(Boolean).slice(0, limits.guidelines)
        : [], source: label(source.source), scope: label(source.scope), origin: label(source.origin),
      workflow: (workflowToolNames as readonly string[]).includes(name),
    });
  }
  tools.sort((a, b) => Number(b.workflow) - Number(a.workflow) || a.name.localeCompare(b.name));

  const skills: SkillCatalogEntry[] = [];
  const seenSkills = new Set<string>();
  for (const item of Array.isArray(raw.commands) ? raw.commands : []) {
    if (collapse(item?.source, limits.label).toLowerCase() !== "skill") continue;
    const name = collapse(item?.name, limits.name + 6).replace(/^skill:/, "");
    if (!skillName.test(name) || seenSkills.has(name) || skills.length >= limits.entries) continue;
    seenSkills.add(name);
    const source = item?.sourceInfo ?? {};
    skills.push({ name, description: collapse(item?.description, limits.text), invocation: `/skill:${name}`,
      source: label(source.source), scope: label(source.scope), origin: label(source.origin) });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return { piVersion, probedAt: Date.now(), tools, skills };
}
// @relation(RF-SW-FLOOR-114, scope=range_end)

// @relation(RF-SW-FLOOR-115, scope=range_start, role=Implementation)
/** Ask the installed Pi, without a prompt or inference, which tools and skills it loads.
 * The probe loads the same profile resources a host job does, minus MCP and workspace trust.
 */
export async function readPiCatalog(pi: Pick<HostPi, "executable" | "env" | "version">, cwd: string,
  request: ProbeRequest): Promise<PiCatalog> {
  const tmp = await mkdtemp(join(tmpdir(), "refainery-probe-"));
  let rpc: PiRpc | undefined, server: Awaited<ReturnType<typeof listenForWorker>> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const socket = join(tmp, "probe.sock"), file = join(tmp, "probe.json");
    await writeFile(file, JSON.stringify({ socket, allowedAgents: request.allowedAgents,
      descriptions: request.descriptions }), { mode: 0o600 });
    let reported!: (raw: { tools?: unknown; commands?: unknown }) => void;
    let failed!: (error: Error) => void;
    const frame = new Promise<{ tools?: unknown; commands?: unknown }>((resolve, reject) => {
      reported = resolve; failed = reject;
    });
    // A probe answers once; anything else is a protocol violation, never a catalog.
    server = await listenForWorker(socket, async report => {
      if (report.type !== "catalog") throw new Error("Unknown catalog probe request");
      reported({ tools: report.tools, commands: report.commands });
      return null;
    });
    timer = setTimeout(() => failed(new Error("Host Pi catalog probe timed out")), probeTimeout);
    rpc = new PiRpc(pi.executable, [...hostResourceFlags, "--offline", "--no-session", "--no-context-files",
      "-e", probeExtension], cwd, { ...pi.env, REFAINERY_PROBE_FILE: file });
    // get_state proves the child started; if it dies, this fails long before the timeout.
    const [raw] = await Promise.all([frame, rpc.command("get_state")]);
    const catalog = shapePiCatalog(raw, pi.version);
    if (!catalog.tools.length) throw new Error("Host Pi reported no tools to the catalog probe");
    return catalog;
  } finally {
    clearTimeout(timer);
    await rpc?.close(true);
    await server?.close();
    await rm(tmp, { recursive: true, force: true });
  }
}
// @relation(RF-SW-FLOOR-115, scope=range_end)

// @relation(RF-SW-FLOOR-119, scope=range_start, role=Implementation)
/** One bounded, shared probe result for the settings view, serving the last good catalog on failure. */
export class PiCatalogCache {
  private current?: PiCatalog;
  private pending?: Promise<PiCatalog>;
  private open: () => Promise<PiCatalog>;
  private ttl: number;

  constructor(open: () => Promise<PiCatalog>, ttl = 60_000) { this.open = open; this.ttl = ttl; }

  get value() { return this.current; }

  async read(refresh = false): Promise<PiCatalog | undefined> {
    if (this.current && !refresh && Date.now() - this.current.probedAt < this.ttl) return this.current;
    // One probe at a time, shared by every settings request.
    this.pending ??= (async () => {
      try { return this.current = await this.open(); }
      finally { this.pending = undefined; }
    })();
    try { return await this.pending; }
    catch { return this.current; } // Pi may be busy or absent; the view still shows the agents.
  }
}
// @relation(RF-SW-FLOOR-119, scope=range_end)
