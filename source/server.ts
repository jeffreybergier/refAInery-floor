import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Store, requireText } from "./backend/storage.ts";
import { loadProduction, loadRun } from "./backend/workflow.ts";
import { readSession } from "./backend/sessions.ts";
import { SCRIPT_FREE_DOCUMENT_POLICY } from "./backend/pi-export.ts";
import { SubmissionError, type WebDispatch } from "./backend/web-dispatch.ts";
import { loadTimeline, timelinePage } from "./backend/timeline.ts";

// Generated from the pinned vendor bundle when building the image. Only its
// exact static styles are allowed; arbitrary inline styles/scripts stay blocked.
const editorStyleHashes: string[] = JSON.parse(readFileSync(
  new URL("../node_modules/.refainery-ui/jsoneditor-style-hashes.json", import.meta.url), "utf8"));
if (!editorStyleHashes.length || editorStyleHashes.some(hash => !/^'sha256-[A-Za-z0-9+/]{43}='$/.test(hash))) {
  throw new Error("Invalid JSON editor stylesheet manifest; rebuild the image");
}

// Explicit routes keep source, configuration, and credentials out of the web root.
const assets = new Map([
  ["/", ["./public/index.html", "text/html; charset=utf-8"]],
  ["/assets/launch.js", ["./public/launch.js", "text/javascript; charset=utf-8"]],
  ["/assets/job.js", ["./public/job.js", "text/javascript; charset=utf-8"]],
  ["/assets/json-preview.js", ["./public/json-preview.js", "text/javascript; charset=utf-8"]],
  ["/assets/jsoneditor.js", ["../node_modules/vanilla-jsoneditor/standalone.js", "text/javascript; charset=utf-8"]],
  ["/assets/jsoneditor-dark.css", ["../node_modules/vanilla-jsoneditor/themes/jse-theme-dark.css", "text/css; charset=utf-8"]],
  ["/assets/job.css", ["./public/job.css", "text/css; charset=utf-8"]],
  ["/assets/refainery.css", ["./public/refainery.css", "text/css; charset=utf-8"]],
  ["/assets/bootstrap.min.css", [
    "../node_modules/bootstrap/dist/css/bootstrap.min.css", "text/css; charset=utf-8",
  ]],
]);

// Preserve the saved-record API and existing caller argument positions.
// Historical design-fixture serving has been retired.
export function createAppServer(_preview?: undefined, production?: Store,
  environment: "test" | "prod" = "prod", dispatch?: WebDispatch) {
  return createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy",
      `default-src 'none'; style-src 'self' ${editorStyleHashes.join(" ")}; script-src 'self'; ` +
      "img-src 'self' data:; connect-src 'self'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'none'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");

    const pathname = (request.url ?? "/").split("?")[0];
    const sendJSON = (status: number, data: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : JSON.stringify(data));
    };
    if (pathname === "/api/requests" && request.method === "POST") {
      // Exact same-origin JSON + custom header prevents cross-site form/fetch
      // dispatch. Validate Host too: localhost binding alone does not stop DNS rebinding.
      const host = request.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
          request.headers.origin !== `http://${host}` ||
          request.headers["x-refainery-request"] !== "submit" ||
          (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
        sendJSON(403, { error: "Same-origin submission required." }); return;
      }
      if (request.headers["content-type"] !== "application/json") {
        sendJSON(415, { error: "JSON required." }); return;
      }
      if (!dispatch?.enabled()) {
        sendJSON(503, { error: "Submission is disabled. Start with serve --enable-submit." }); return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 512 * 1024) {
            sendJSON(413, { error: "Request is too large (maximum 65,536 characters)." }); return;
          }
          chunks.push(Buffer.from(chunk));
        }
        let prompt: string;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!body || Object.keys(body).length !== 1) throw new Error("Invalid body");
          prompt = requireText(body.prompt);
        } catch { sendJSON(400, { error: "Enter a request of 1–65,536 characters." }); return; }
        sendJSON(202, await dispatch.submit(prompt));
      } catch (error) {
        sendJSON(error instanceof SubmissionError ? error.status : 503,
          { error: error instanceof SubmissionError ? error.message : "Submission failed. Reload to inspect saved records before retrying." });
      }
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method not allowed\n");
      return;
    }

    // No user-supplied path is ever passed to the filesystem.
    if (pathname === "/api/requests") {
      try {
        const data = production ? await loadProduction(production) : { requests: [], runs: [], asOf: new Date().toISOString() };
        const requests = data.requests.map(request => {
          const run = data.runs.find(run => run.requestId === request.id);
          const state = run?.checkpoints.at(-1);
          return { id: request.id, prompt: request.prompt, receivedAt: request.receivedAt,
            runId: run?.id ?? null, status: state?.status ?? "not-started",
            archived: run?.metadata.isArchived ?? false,
            incomplete: run?.journal.incomplete ?? false,
            phase: state?.phase ?? null, savedAt: state?.savedAt ?? request.receivedAt,
            endedAt: state?.endedAt ?? null, rootAgent: request.rootAgent ?? null,
            model: state?.configuration.models[0]?.modelId ?? null,
            summary: state?.resultSummary ?? null };
        }).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
        sendJSON(200, { environment, asOf: data.asOf, enabled: dispatch?.enabled() ?? false,
          busy: dispatch?.busy() ?? false, requests });
      } catch { sendJSON(503, { error: "Saved requests are unavailable or invalid. No work was resumed. Inspect storage before submitting." }); }
      return;
    }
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
    const jobAPI = /^\/api\/jobs\/(run-[a-zA-Z0-9-]+)$/.exec(pathname);
    if (jobAPI && production) {
      const query = new URL(request.url!, "http://localhost").searchParams;
      const offset = Number(query.get("offset") ?? 0), limit = Number(query.get("limit") ?? 100);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
          (offset > 0 && !query.has("revision"))) {
        sendJSON(400, { error: "Invalid page. Continuation pages require a snapshot revision." }); return;
      }
      try {
        const timeline = await loadTimeline(production, jobAPI[1]);
        if (query.has("revision") && query.get("revision") !== timeline.revision) {
          sendJSON(409, { error: "Saved progress changed. Reload the page to read a new snapshot." }); return;
        }
        if (offset > timeline.totalItems) { sendJSON(400, { error: "Invalid offset." }); return; }
        sendJSON(200, { ...timelinePage(timeline, offset, limit), environment });
      } catch {
        sendJSON(503, { error: "Job records are unavailable or invalid. Nothing was resumed or repaired." });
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
    const asset = /^\/jobs\/run-[a-zA-Z0-9-]+$/.test(pathname)
      ? ["./public/job.html", "text/html; charset=utf-8"] : assets.get(pathname);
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
