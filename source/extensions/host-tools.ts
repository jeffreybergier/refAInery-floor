import { createConnection } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Type as SchemaType } from "typebox";

export interface HostTool { description: string }
interface ToolResult { exitCode: number; stdout: string; stderr: string; truncated: boolean }

async function invoke(socketPath: string, tool: string, args: string[], signal?: AbortSignal): Promise<ToolResult> {
  signal?.throwIfAborted();
  const request = JSON.stringify({ tool, args }) + "\n";
  if (Buffer.byteLength(request) > 128 * 1024) throw new Error("Host tool request is too large");
  return new Promise((resolve, reject) => {
    const client = createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const abort = () => { reject(signal?.reason); client.destroy(); };
    signal?.addEventListener("abort", abort, { once: true });
    client.setTimeout(130_000, () => { reject(new Error("Host tool bridge timed out")); client.destroy(); });
    client.once("close", () => signal?.removeEventListener("abort", abort));
    client.once("connect", () => client.write(request));
    client.on("error", () => reject(new Error("Host tool bridge unavailable")));
    client.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        reject(new Error("Host tool response is too large")); client.destroy(); return;
      }
      chunks.push(chunk);
    });
    client.once("end", () => {
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof result?.error === "string") { reject(new Error(result.error)); return; }
        if (!Number.isInteger(result?.exitCode) || typeof result.stdout !== "string" ||
            typeof result.stderr !== "string" || typeof result.truncated !== "boolean") throw new Error();
        resolve(result);
      } catch { reject(new Error("Invalid response from host tool bridge")); }
    });
  });
}

export function createHostToolsExtension(
  Type: typeof SchemaType, tools: Readonly<Record<string, HostTool>>, availableTools: readonly string[],
  socketPath?: string,
): (pi: ExtensionAPI) => void {
  return pi => {
    for (const [name, tool] of Object.entries(tools)) {
      if (!availableTools.includes(name)) continue;
      pi.registerTool({
        name, label: name, description: tool.description,
        parameters: Type.Object({ args: Type.Array(Type.String()) }, { additionalProperties: false }),
        async execute(_id, { args }, signal) {
          if (!socketPath) throw new Error("Host tool bridge unavailable in this run");
          const details = await invoke(socketPath, name, args, signal);
          return { content: [{ type: "text", text: JSON.stringify(details) }], details };
        },
      });
    }
  };
}
