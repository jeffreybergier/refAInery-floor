import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { Store, requireText } from "./backend/storage.ts";
import { loadProduction, loadRun, UnsupportedRunError } from "./backend/workflow.ts";
import { readSession } from "./backend/sessions.ts";
import { SCRIPT_FREE_DOCUMENT_POLICY } from "./backend/pi-export.ts";
import { SubmissionError, type WebDispatch } from "./backend/web-dispatch.ts";
import { loadTimeline, timelinePage } from "./backend/timeline.ts";
import { loadAgentConfiguration, selectableRootCatalog } from "./backend/agent-config.ts";
import { configRoot } from "./environment.ts";
import { TimelineReader } from "./backend/timeline-reader.ts";
import { parseTimelineQuery, TimelineQueryError } from "./backend/timeline-index.ts";
import { AssetResponses, sendBytes } from "./assets.ts";
import { readQueue } from "./backend/request-queue.ts";
import { priorities, type Priority } from "./backend/scheduler.ts";

// Explicit routes keep source, configuration, and credentials out of the web root.
const assets = new Map([
  ["/", ["./public/index.html", "text/html; charset=utf-8"]],
  ["/assets/launch.js", ["./public/launch.js", "text/javascript; charset=utf-8"]],
  ["/assets/job.js", ["./public/job.js", "text/javascript; charset=utf-8"]],
  ["/assets/json-preview.js", ["./public/json-preview.js", "text/javascript; charset=utf-8"]],
  ["/assets/job.css", ["./public/job.css", "text/css; charset=utf-8"]],
  ["/assets/refainery.css", ["./public/refainery.css", "text/css; charset=utf-8"]],
  ["/assets/bootstrap.min.css", [
    "../node_modules/bootstrap/dist/css/bootstrap.min.css", "text/css; charset=utf-8",
  ]],
]);

async function rootAgentCatalog(root: string) {
  return selectableRootCatalog(await loadAgentConfiguration(root));
}

// Preserve the saved-record API and existing caller argument positions.
// Historical design-fixture serving has been retired.
export function createAppServer(_preview?: undefined, production?: Store,
  environment: "test" | "prod" = "prod", dispatch?: WebDispatch,
  configurationRoot = configRoot, cacheDirectory?: string, nativeHost = true) {
  const network = process.env.REFAINERY_BIND === "0.0.0.0";
  const hostnames = new Set((process.env.REFAINERY_NETWORK_HOSTNAMES ?? "")
    .toLowerCase().split(",").filter(Boolean));
  const viewer = production ? new TimelineReader(production, cacheDirectory) : undefined;
  const assetResponses = new AssetResponses(assets);
  const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; style-src 'self'; script-src 'self'; " +
      "img-src 'self' data:; connect-src 'self'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'self'");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cache-Control", "no-store");

    const pathname = (request.url ?? "/").split("?")[0];
    const sendJSON = (status: number, data: unknown) => {
      void sendBytes(request, response, status, Buffer.from(JSON.stringify(data)), "application/json; charset=utf-8");
    };
    const host = request.headers.host ?? "";
    const name = /^([\w.-]+)(?::\d+)?$/.exec(host)?.[1].toLowerCase() ?? "";
    const localName = name === "127.0.0.1" || name === "localhost";
    // Even with an opt-in network listener, a native writer is loopback only.
    // Host/Origin alone are spoofable; never use forwarded client headers here.
    const localWriter = localName && ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(request.socket.remoteAddress ?? "");
    const networkReadOnly = nativeHost && !localWriter;
    const cancellation = /^\/api\/requests\/(request-[A-Za-z0-9-]+)\/cancel$/.exec(pathname);
    if ((pathname === "/api/requests" || cancellation) && request.method === "POST") {
      if (networkReadOnly) { sendJSON(403, { error: "Native submissions and cancellations require a local connection." }); return; }
      // Keep cross-site requests and arbitrary DNS Host headers out.
      const validHost = localName || (network && (isIPv4(name) || hostnames.has(name)));
      if (!validHost ||
          request.headers.origin !== `http://${host}` ||
          request.headers["x-refainery-request"] !== "submit" ||
          (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin")) {
        sendJSON(403, { error: "Same-origin submission required." }); return;
      }
      if (request.headers["content-type"] !== "application/json") {
        sendJSON(415, { error: "JSON required." }); return;
      }
      // @relation(RF-SW-FLOOR-001, scope=range_start, role=Implementation)
      if (!dispatch?.enabled()) {
        sendJSON(503, { error: "Submission is disabled. Authorize execution from the local CLI." }); return;
      }
      // @relation(RF-SW-FLOOR-001, scope=range_end)
      try {
        if (cancellation) {
          if (!dispatch.cancel) throw new SubmissionError(503, "Cancellation is unavailable.");
          await dispatch.cancel(cancellation[1]); sendJSON(200, { cancelled: true }); return;
        }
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
        let rootAgent: string | undefined;
        let priority: Priority = "user-initiated";
        let sourceRequestId: string | undefined;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!body || Array.isArray(body) ||
              Object.keys(body).some(key => !["prompt", "rootAgent", "priority", "sourceRequestId"].includes(key))) throw new Error("Invalid body");
          prompt = requireText(body.prompt);
          if (body.rootAgent !== undefined && (typeof body.rootAgent !== "string" ||
              !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(body.rootAgent))) throw new Error("Invalid agent");
          rootAgent = body.rootAgent;
          if (body.priority !== undefined && !priorities.includes(body.priority)) throw new Error("Invalid priority");
          priority = body.priority ?? "user-initiated";
          if (body.sourceRequestId !== undefined && (typeof body.sourceRequestId !== "string" ||
              !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.sourceRequestId))) throw new Error("Invalid source request ID");
          sourceRequestId = body.sourceRequestId;
        } catch { sendJSON(400, { error: "Enter a goal of 1–65,536 characters and a valid root agent." }); return; }
        const catalog = dispatch?.catalog?.() ?? await rootAgentCatalog(configurationRoot);
        rootAgent ??= catalog.rootAgent ?? undefined;
        if (!rootAgent || !catalog.agents.some(agent => agent.id === rootAgent)) {
          sendJSON(400, { error: "Choose a selectable root agent from the current catalog." }); return;
        }
        sendJSON(202, await dispatch.submit(prompt, rootAgent, { priority, sourceRequestId }));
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

    if (pathname === "/api/status") {
      sendJSON(200, { environment, access: network ? "network" : "local", enabled: !networkReadOnly && !!dispatch?.enabled(),
        busy: dispatch?.busy() ?? false, halted: dispatch?.snapshot?.().halted ?? false });
      return;
    }
    // Expose only chooser metadata, not instructions, skills or configuration sources.
    if (pathname === "/api/agents") {
      try {
        sendJSON(200, dispatch?.catalog?.() ?? await rootAgentCatalog(configurationRoot));
      } catch {
        sendJSON(503, { error: "Agent configuration is unavailable or invalid. Submission is unavailable." });
      }
      return;
    }
    // No user-supplied path is ever passed to the filesystem.
    if (pathname === "/api/requests") {
      try {
        const data = production ? await loadProduction(production) : { requests: [], runs: [], asOf: new Date().toISOString() };
        const runtime = dispatch?.snapshot?.();
        const queued = runtime && (runtime.requests.length || dispatch?.enabled()) ? runtime.requests : production ? await readQueue(production) : [];
        const queueById = new Map(queued.map(item => [item.request.id, item]));
        const activity = new Map(runtime?.activity.map(item => [item.requestId, item]) ?? []);
        const requests = data.requests.map(request => {
          const queuedItem = queueById.get(request.id);
          const scheduled = activity.get(request.id);
          const run = data.runs.find(run => run.requestId === request.id);
          const state = run?.checkpoints.at(-1);
          const binding = state?.configuration.agents.find(agent => agent.id === request.rootAgent)?.model;
          return { id: request.id, prompt: request.prompt, receivedAt: request.receivedAt,
            runId: run?.id ?? queuedItem?.runId ?? null, status: queuedItem?.status ?? state?.status ?? "not-started",
            priority: request.priority ?? "user-initiated", source: request.source,
            scheduling: scheduled ?? null,
            archived: run?.metadata.isArchived ?? false,
            incomplete: run?.journal.incomplete ?? false,
            phase: scheduled?.phase ?? (queuedItem?.status === "queued" ? "waiting-for-capacity" : state?.phase ?? queuedItem?.status ?? null),
            savedAt: queuedItem?.updatedAt ?? state?.savedAt ?? request.receivedAt,
            endedAt: state?.endedAt ?? null, rootAgent: request.rootAgent ?? null,
            model: scheduled?.model ?? (typeof binding === "string" ? binding : binding?.model) ?? state?.configuration.models[0]?.modelId ?? null,
            provider: scheduled?.provider ?? (typeof binding === "object" ? binding.provider : undefined) ?? state?.configuration.models[0]?.provider ?? null,
            summary: state?.resultSummary ?? queuedItem?.error ?? null };
        }).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id));
        sendJSON(200, { environment, asOf: data.asOf, enabled: !networkReadOnly && !!dispatch?.enabled(), networkReadOnly,
          busy: dispatch?.busy() ?? false, providers: runtime?.providers ?? [], halted: runtime?.halted ?? false, requests });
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
    const indexedAPI = /^\/api\/jobs\/(run-[a-zA-Z0-9-]+)\/(timeline|revision|records\/([a-zA-Z0-9_-]+))$/.exec(pathname);
    if (indexedAPI && viewer) {
      const [, runId, action, recordId] = indexedAPI;
      const params = new URL(request.url!, "http://localhost").searchParams;
      try {
        if (action === "timeline") {
          sendJSON(200, { ...await viewer.page(runId, parseTimelineQuery(params)), environment });
        } else {
          const allowed = recordId ? ["revision", "download"] : ["revision"];
          if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length !== 1) ||
              !/^[a-f0-9]{64}$/.test(params.get("revision") ?? "") ||
              (params.has("download") && (params.get("download") !== "1" || !/^item-[1-9]\d*$/.test(recordId)))) {
            throw new TimelineQueryError(400, "A valid revision and known parameters are required.");
          }
          const revision = params.get("revision")!;
          if (!recordId) sendJSON(200, await viewer.probe(runId, revision));
          else {
            const data = await viewer.detail(runId, recordId, revision, params.has("download"));
            if (params.has("download")) {
              response.setHeader("Content-Disposition", `attachment; filename="${runId}-${recordId}.jsonl"`);
              await sendBytes(request, response, 200, Buffer.from(data.raw), "application/x-ndjson; charset=utf-8");
            } else sendJSON(200, data);
          }
        }
      } catch (error) {
        sendJSON(error instanceof TimelineQueryError ? error.status : 503,
          { error: error instanceof TimelineQueryError ? error.message : "Job records are unavailable or invalid. Nothing was resumed or repaired." });
      }
      return;
    }
    const jobAPI = /^\/api\/jobs\/(run-[a-zA-Z0-9-]+)(\/snapshot)?$/.exec(pathname);
    if (jobAPI && production) {
      const query = new URL(request.url!, "http://localhost").searchParams;
      const fullSnapshot = jobAPI[2] === "/snapshot";
      const offset = Number(query.get("offset") ?? 0), limit = Number(query.get("limit") ?? 100);
      if (fullSnapshot && [...query.keys()].some(key => key !== "revision")) {
        sendJSON(400, { error: "A full snapshot does not accept paging parameters." }); return;
      }
      if (!fullSnapshot && (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
          (offset > 0 && !query.has("revision")))) {
        sendJSON(400, { error: "Invalid page. Continuation pages require a snapshot revision." }); return;
      }
      try {
        const timeline = await loadTimeline(production, jobAPI[1]);
        if (query.has("revision") && query.get("revision") !== timeline.revision) {
          sendJSON(409, { error: "Saved progress changed. Reload the page to read a new snapshot." }); return;
        }
        if (offset > timeline.totalItems) { sendJSON(400, { error: "Invalid offset." }); return; }
        // The viewer reads one complete validated snapshot. Keep the existing
        // bounded, revision-pinned page API for other saved-record consumers.
        sendJSON(200, { ...(fullSnapshot ? timeline : timelinePage(timeline, offset, limit)), environment });
      } catch (error) {
        sendJSON(error instanceof UnsupportedRunError ? error.status : 503,
          { error: error instanceof UnsupportedRunError ? error.message : "Job records are unavailable or invalid. Nothing was resumed or repaired." });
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
      if (pathname.startsWith("/assets/")) await assetResponses.send(pathname, request, response);
      else {
        const content = await assetResponses.html(await readFile(new URL(asset[0], import.meta.url)));
        await sendBytes(request, response, 200, content, asset[1]);
      }
    } catch {
      // Do not expose local paths or exception contents to the browser.
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "Page unavailable\n");
    }
  });
  server.on("close", () => { void viewer?.close().catch(() => {}); });
  return server;
}
