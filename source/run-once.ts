import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { controlRequest } from "./backend/web-dispatch.ts";
import { environment } from "./environment.ts";
import { priorities } from "./backend/scheduler.ts";

// The CLI is an intake client of the same coordinator, never another runner.
// Authorization, if requested by the host launcher, precedes this invocation.
try {
  const { values } = parseArgs({ options: {
    "prompt-file": { type: "string" }, "prompt-stdin": { type: "boolean" },
    "root-agent": { type: "string" }, "priority": { type: "string", default: "user-initiated" },
    "request-key": { type: "string" },
  } });
  if (environment() !== "prod") throw new Error("Test mode is viewer-only; use disposable checks for offline execution");
  if (!priorities.includes(values.priority as typeof priorities[number])) throw new Error("Invalid priority");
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
  const reply = await controlRequest({ type: "submit", prompt, rootAgent: values["root-agent"],
    priority: values.priority, sourceRequestId });
  if (reply.startsWith("rejected")) {
    const reason = reply.slice("rejected".length).replace(/^:\s*/, "");
    throw new Error(`Submission rejected${reason ? `: ${reason}` : ""}. Verify authorization/configuration or retry with the same key after inspecting storage.`);
  }
  let accepted;
  try { accepted = JSON.parse(reply); } catch { /* Lost acknowledgment is not success. */ }
  if (!accepted || !/^request-[A-Za-z0-9-]+$/.test(accepted.requestId ?? "") ||
      !(accepted.runId === null || /^run-[A-Za-z0-9-]+$/.test(accepted.runId ?? ""))) {
    throw new Error("Could not confirm durable acceptance. Retry explicitly with the same intake key.");
  }
  console.log(JSON.stringify(accepted));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Submission failed");
  process.exitCode = 1;
}
