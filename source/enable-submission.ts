import { connect } from "node:net";
import { setTimeout } from "node:timers/promises";
import { activationSocket } from "./backend/web-dispatch.ts";
import { hostExecution } from "./environment.ts";

// The host needs no credential hand-off. The legacy launcher uses stdin.
let input = hostExecution ? JSON.stringify({ type: "enable" }) : "";
if (!hostExecution) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
}
async function activate() {
  return new Promise<void>((resolve, reject) => {
    const socket = connect(activationSocket);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(input + "\n"));
    let response = "";
    socket.on("data", chunk => { response += chunk; });
    socket.on("end", () => response === "enabled\n" ? resolve()
      : reject(new Error(response.trim() || "The server closed the control channel without a decision")));
    socket.on("error", reject);
  });
}
for (let attempt = 0; ; attempt++) {
  try {
    await activate();
    console.log("Production intake and scheduling authorized. Queued work may now execute; interrupted work is not replayed.");
    break;
  } catch (error) {
    if (attempt < 59 && ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      await setTimeout(1000); continue;
    }
    console.error(`Could not enable web submission: ${(error as Error).message || "no reason reported by the server"}`);
    process.exitCode = 1;
    break;
  }
}
input = "";
