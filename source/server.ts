import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadPreview, readPreviewTranscript } from "./preview.ts";
import { loadWorkflowPreview, readWorkflowDocument } from "./workflow-preview.ts";
import type { PreviewDirectories } from "./preview.ts";
import { Store } from "./backend/storage.ts";
import { loadProduction, loadRun } from "./backend/workflow.ts";
import { readSession } from "./backend/sessions.ts";
import { SCRIPT_FREE_DOCUMENT_POLICY } from "./backend/pi-export.ts";

// Explicit routes keep source, configuration, and credentials out of the web root.
const assets = new Map([
  ["/v1", ["./public/intake.html", "text/html; charset=utf-8"]],
  ["/v2", ["./public/index.html", "text/html; charset=utf-8"]],
  ["/assets/intake.js", ["./public/intake.js", "text/javascript; charset=utf-8"]],
  ["/assets/session.js", ["./public/session.js", "text/javascript; charset=utf-8"]],
  ["/assets/markdown.js", ["./public/markdown.js", "text/javascript; charset=utf-8"]],
  ["/assets/marked.min.js", ["../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/vendor/marked.min.js", "text/javascript; charset=utf-8"]],
  ["/assets/workflow.js", ["./public/workflow.js", "text/javascript; charset=utf-8"]],
  ["/assets/refainery.css", ["./public/refainery.css", "text/css; charset=utf-8"]],
  ["/assets/preview.js", ["./public/preview.js", "text/javascript; charset=utf-8"]],
  ["/assets/floor.js", ["./public/floor.js", "text/javascript; charset=utf-8"]],
  ["/assets/bootstrap.min.css", [
    "../node_modules/bootstrap/dist/css/bootstrap.min.css", "text/css; charset=utf-8",
  ]],
  ["/assets/bootstrap.bundle.min.js", [
    "../node_modules/bootstrap/dist/js/bootstrap.bundle.min.js", "text/javascript; charset=utf-8",
  ]],
]);

export function createAppServer(preview?: PreviewDirectories, production?: Store,
  environment: "test" | "prod" = "prod") {
  if (preview && production) throw new Error("Cannot mix preview and production");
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
    if (production && (pathname === "/v2" || pathname === "/v2/")) {
      response.writeHead(302, { Location: "/v1" }); response.end(); return;
    }
    if (["/", "/v1/", "/v2/"].includes(pathname)) {
      response.writeHead(302, { Location: pathname === "/v2/" ? "/v2" : "/v1" });
      response.end();
      return;
    }
    if (pathname === "/api/preview" || pathname === "/api/v1/preview") {
      try {
        const data = production ? { ...await loadProduction(production), mode: environment === "test" ? "test" : "production", recordSource: "saved", environment } :
          !preview ? { mode: "production" } :
          pathname === "/api/v1/preview" ? await loadWorkflowPreview() : await loadPreview(preview);
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : JSON.stringify(data));
      } catch {
        response.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : JSON.stringify({
          error: production ? "Production records unavailable or invalid. No rollback attempted." :
            "Test fixtures unavailable or invalid. Check the test JSON files.",
        }));
      }
      return;
    }
    const sessionPage = /^\/sessions\/(run-[a-zA-Z0-9-]+)\/([a-zA-Z0-9-]+)$/.exec(pathname);
    if (production && sessionPage) {
      try {
        const run = await loadRun(production, sessionPage[1]);
        if (!run.sessions.some(session => session.sessionId === sessionPage[2])) { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : await readFile(new URL("./public/session.html", import.meta.url)));
      } catch { response.writeHead(503); response.end(); }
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
    const transcript = /^\/preview\/transcripts\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,79})\.html$/.exec(pathname);
    const document = /^\/preview\/v1\/documents\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\/(?:plans|handovers|exports)\/[a-zA-Z0-9_-]+\.(?:md|html))$/.exec(pathname);
    if (preview && (transcript || document)) {
      // Generated HTML is untrusted. Isolate its origin and prohibit all scripts,
      // forms, external resources, frames, and popups, even in future Pi exports.
      response.setHeader("Content-Security-Policy",
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; " +
        "base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
      try {
        const record = document ? await readWorkflowDocument(document[1]) : null;
        const content = document ? record?.content : await readPreviewTranscript(preview, transcript![1]);
        if (content != null && (document || content.length > 0)) {
          response.writeHead(200, { "Content-Type": record?.kind === "markdown" ? "text/plain; charset=utf-8" : "text/html; charset=utf-8" });
          response.end(request.method === "HEAD" ? undefined : content);
        } else {
          response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          response.end(request.method === "HEAD" ? undefined : "Transcript not found\n");
        }
      } catch {
        response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        response.end(request.method === "HEAD" ? undefined : "Test transcript unavailable\n");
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
