// @relation(RF-SW-FLOOR-118, scope=range_start, role=Implementation)
import { readFile } from "node:fs/promises";
import { Type } from "typebox";
import { workerRequest } from "../backend/pi-worker-protocol.ts";
import { createWorkflowExtension, workflowToolNames } from "./workflow.ts";
import type { PiExtension } from "./pi-api.ts";
import type { ToolDescriptions } from "../backend/agent-guidance.ts";

export interface CatalogProbeOptions {
  socket: string;
  /** Agent identifiers used only to widen the reported spawn_agent schema. */
  allowedAgents: string[];
  descriptions: Partial<ToolDescriptions>;
}

/** Read-only catalog probe: it reports what the installed Pi loads and never prompts a model.
 * The workflow tools it registers answer no host, so calling one is a hard error by design.
 */
export default async function catalogProbe(pi: PiExtension) {
  const path = process.env.REFAINERY_PROBE_FILE;
  if (!path) return; // A normal interactive Pi run never loads the probe report path.
  const options: CatalogProbeOptions = JSON.parse(await readFile(path, "utf8"));
  createWorkflowExtension(Type, workflowToolNames, async () => {
    throw new Error("The refAInery catalog probe executes no workflow tool");
  }, options.allowedAgents, options.descriptions)(pi);
  pi.on("session_start", async () => {
    await workerRequest(options.socket, {
      type: "catalog",
      tools: pi.getAllTools().map(({ name, description, parameters, promptGuidelines, sourceInfo }) =>
        ({ name, description, parameters, promptGuidelines, sourceInfo })),
      commands: pi.getCommands().filter(command => command.source === "skill")
        .map(({ name, description, source, sourceInfo }) => ({ name, description, source, sourceInfo })),
    });
  });
}
// @relation(RF-SW-FLOOR-118, scope=range_end)
