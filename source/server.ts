import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Store } from "./backend/storage.ts";
import { loadProduction, loadRun } from "./backend/workflow.ts";
import { readSession } from "./backend/sessions.ts";
import { SCRIPT_FREE_DOCUMENT_POLICY } from "./backend/pi-export.ts";

// Explicit routes keep source, configuration, and credentials out of the web root.
const assets = new Map([
  ["/", ["./public/index.html", "text/html; charset=utf-8"]],
  ["/assets/launch.js", ["./public/launch.js", "text/javascript; charset=utf-8"]],
  ["/assets/refainery.css", ["./public/refainery.css", "text/css; charset=utf-8"]],
  ["/assets/bootstrap.min.css", [
    "../node_modules/bootstrap/dist/css/bootstrap.min.css", "text/css; charset=utf-8",
  ]],
]);

// Preserve the saved-record API and existing caller argument positions.
// Historical design-fixture serving has been retired.
export function createAppServer(_preview?: undefined, production?: Store,
  environment: "test" | "prod" = "prod") {
  return createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; style-src 'self'; script-src 'self'; " +
      "img-src 'self' data:; connect-src 'self'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");

    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method not allowed\n");
      return;
    }

    // No user-supplied path is ever passed to the filesystem.
    const pathname = (request.url ?? "/").split("?")[0];
    if (pathname === "/api/preview" || pathname === "/api/v1/preview") {
      try {
        const data = production ? { ...await loadProduction(production), mode: environment === "test" ? "test" : "production", recordSource: "saved", environment } :
          { mode: "production" };
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : JSON.stringify(data));
      } catch {
        response.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : JSON.stringify({
          error: "Production records unavailable or invalid. No rollback attempted.",
        }));
      }
      return;
    }
    const sessionAPI = /^\/api\/v2\/sessions\/(run-[a-zA-Z0-9-]+)\/([a-zA-Z0-9-]+)(\/download)?$/.exec(pathname);
    if (production && sessionAPI) {
      try {
        const run = await loadRun(production, sessionAPI[1]);
        const publication = run.sessions.find(session => session.sessionId === sessionAPI[2]);
        if (!publication) { response.writeHead(404); response.end(); return; }
        const query = new URL(request.url!, "http://localhost").searchParams;
        const offset = Number(query.get("offset") ?? 0), limit = Number(query.get("limit") ?? 100);
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 || offset > publication.entries) {
          response.writeHead(400); response.end(); return;
        }
        const revision = query.get("revision");
        if (revision && revision !== publication.sha256) { response.writeHead(409); response.end(); return; }
        const session = await readSession(production, `runs/${sessionAPI[1]}`, publication);
        if (sessionAPI[3]) {
          response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Content-Disposition": `attachment; filename="${publication.sessionId}.jsonl"` });
          response.end(request.method === "HEAD" ? undefined : session.content);
        } else {
          const end = Math.min(offset + limit, publication.entries);
          response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          response.end(request.method === "HEAD" ? undefined : JSON.stringify({ schemaVersion: 2,
            runId: run.state.runId, status: run.state.status, phase: run.state.phase,
            savedAt: run.history.at(-1)!.savedAt, journal: run.journal, publication,
            header: session.header, entries: session.entries.slice(offset, end),
            offset, nextOffset: end < publication.entries ? end : null }));
        }
      } catch { response.writeHead(503); response.end(request.method === "HEAD" ? undefined : "Session unavailable or invalid"); }
      return;
    }
    const productionDocument = /^\/production\/v1\/documents\/(run-[a-zA-Z0-9-]+)\/((?:plans|handovers)\/[a-zA-Z0-9_-]+\.md)$/.exec(pathname);
    if (production && productionDocument) {
      try {
        const [, runId, path] = productionDocument;
        const data = await loadRun(production, runId);
        const document = data.documents.find(doc => doc.path === path);
        if (!document) {
          response.writeHead(404); response.end(); return;
        }
        response.setHeader("Content-Security-Policy", SCRIPT_FREE_DOCUMENT_POLICY);
        response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : document.text);
      } catch {
        response.writeHead(503); response.end(request.method === "HEAD" ? undefined : "Production document unavailable\n");
      }
      return;
    }
    const asset = assets.get(pathname);
    if (!asset) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "Not found\n");
      return;
    }

    try {
      const content = await readFile(new URL(asset[0], import.meta.url));
      response.writeHead(200, {
        "Content-Type": asset[1],
        "Content-Length": content.length,
      });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch {
      // Do not expose local paths or exception contents to the browser.
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "Page unavailable\n");
    }
  });
}
