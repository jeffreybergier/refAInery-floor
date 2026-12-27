import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Gufo's text backend, not the list of aliases and side services in /v1/models. */
export async function gufoProperties(home: string, env: NodeJS.ProcessEnv): Promise<{ model?: unknown; total_slots?: unknown }> {
  try {
    const dir = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
    const profile = JSON.parse(await readFile(join(dir, "models.json"), "utf8"));
    const { baseUrl, apiKey } = profile.providers.gufo;
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !/\/v1\/?$/.test(url.pathname)) throw new Error();
    url.pathname = url.pathname.replace(/\/v1\/?$/, "/props");
    // Match the installed Pi discovery extension. Never evaluate key commands or forward redirects.
    const key = apiKey === "$GUFO_API_KEY" ? env.GUFO_API_KEY :
      typeof apiKey === "string" && !/^[!$]/.test(apiKey) ? apiKey : undefined;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500),
      headers: key ? { Authorization: `Bearer ${key}` } : undefined });
    if (!response.ok) throw new Error();
    const { model, total_slots } = await response.json();
    return { model, total_slots };
  } catch {
    throw new Error("Cannot discover Gufo /props from the Pi profile");
  }
}
