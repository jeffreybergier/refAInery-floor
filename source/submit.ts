import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { controlRequest } from "./backend/web-dispatch.ts";
import { priorities } from "./backend/scheduler.ts";
// @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
import { timeBounds, type TimeBound } from "./backend/time-bound.ts";
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
import { isThinkingOverrideMap } from "./backend/models.ts";

// The CLI is an intake client of the same coordinator, never another runner.
try {
  const { values } = parseArgs({ options: {
    "prompt-file": { type: "string" }, "prompt-stdin": { type: "boolean" },
    "root-agent": { type: "string" }, "priority": { type: "string", default: "user-initiated" },
    "request-key": { type: "string" }, "time-bound": { type: "string" },
    "thinking-levels": { type: "string" },
  } });
  if (!priorities.includes(values.priority as typeof priorities[number])) throw new Error("Invalid priority");
  // @relation(RF-SW-FLOOR-183, scope=range_start, role=Implementation)
  // Per-kind overrides as kind=level pairs: --thinking-levels programmer=xhigh,worker=high
  let thinkingLevels: Record<string, string> | undefined;
  if (values["thinking-levels"]) {
    thinkingLevels = Object.fromEntries(values["thinking-levels"].split(",")
      .filter(pair => pair.trim()).map(pair => {
        const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})=([a-z]+)$/.exec(pair.trim());
        if (!match) throw new Error("Invalid --thinking-levels. Use kind=level pairs, like programmer=xhigh,worker=high.");
        return [match[1], match[2]];
      }));
    if (!isThinkingOverrideMap(thinkingLevels)) {
      throw new Error("Invalid --thinking-levels. Choose off, minimal, low, medium, high, xhigh, or max.");
    }
  }
  // @relation(RF-SW-FLOOR-183, scope=range_end)
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  const timeBound = values["time-bound"] as TimeBound | undefined;
  if (timeBound !== undefined && !timeBounds.includes(timeBound)) {
    throw new Error("Invalid --time-bound. Choose 2h, 4h, 8h, or unbound (the default when omitted).");
  }
  if (values["prompt-file"] && values["prompt-stdin"]) throw new Error("Choose one prompt source");
  let prompt = values["prompt-file"] ? await readFile(values["prompt-file"], "utf8") : undefined;
  if (values["prompt-stdin"]) {
    process.stdin.setEncoding("utf8"); prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
  }
  if (!prompt) throw new Error("A request needs --prompt-file or --prompt-stdin");
  const sourceRequestId = values["request-key"] ?? randomUUID();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(sourceRequestId)) throw new Error("Invalid non-secret intake key");
  // This non-secret key makes a lost acknowledgment safe to retry explicitly.
  console.log(`refAInery intake key: ${sourceRequestId}`);
  // @relation(RF-SW-FLOOR-003, scope=range_start, role=Implementation)
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  const reply = await controlRequest({ type: "submit", prompt, rootAgent: values["root-agent"],
    priority: values.priority, sourceRequestId, ...(timeBound === undefined ? {} : { timeBound }),
    // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
    ...(thinkingLevels === undefined ? {} : { thinkingLevels }) });
  if (reply.startsWith("rejected")) {
    const reason = reply.slice("rejected".length).replace(/^:\s*/, "");
    throw new Error(`Submission rejected${reason ? `: ${reason}` : ""}. Check the coordinator status or retry unchanged with the same key.`);
  }
  let accepted;
  try { accepted = JSON.parse(reply); } catch { /* Lost acknowledgment is not success. */ }
  if (!accepted || !/^request-[A-Za-z0-9-]+$/.test(accepted.requestId ?? "") ||
      !(accepted.runId === null || /^run-[A-Za-z0-9-]+$/.test(accepted.runId ?? ""))) {
    throw new Error("Could not confirm durable acceptance. Retry explicitly with the same intake key.");
  }
  console.log(JSON.stringify(accepted));
  // @relation(RF-SW-FLOOR-003, scope=range_end)
} catch (error) {
  console.error(error instanceof Error ? error.message : "Submission failed");
  process.exitCode = 1;
}
