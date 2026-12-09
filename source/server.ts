// @relation(RF-SW-FLOOR-143, RF-SW-FLOOR-144, scope=range_start, role=Implementation)
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIPv4 } from "node:net";
import { hostname } from "node:os";
import { requireText } from "./backend/storage.ts";
import { SubmissionError, type WebDispatch } from "./backend/web-dispatch.ts";
import type { QueueItem } from "./backend/coordinator-state.ts";
import { loadAgentConfiguration, selectableRootCatalog } from "./backend/agent-config.ts";
import { listProfileSkills } from "./backend/pi-skills.ts";
import { PiCatalogCache, readPiCatalog } from "./backend/pi-catalog.ts";
import type { OpenRouterPricing } from "./backend/openrouter-baseline.ts";
import { configRoot } from "./environment.ts";
import { AssetResponses, sendBytes } from "./assets.ts";
import { priorities, type Priority } from "./backend/scheduler.ts";
// @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
import { timeBounds, type TimeBound } from "./backend/time-bound.ts";
// @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
import { isThinkingOverrideMap } from "./backend/models.ts";
import { cursorPattern, PiSessionError, PiSessionIndex, type SessionSummary } from "./backend/pi-session-index.ts";
import { SessionLive } from "./backend/session-live.ts";
import { SessionReadState, type SessionRead } from "./backend/session-read-state.ts";
import { SessionFollowups } from "./backend/session-followup.ts";
import { managedRunViews, rollupRevision, workflowTree, type ManagedRunView, type ManagedTranscript } from "./backend/session-rollup.ts";
import { goalContext } from "./backend/noc-sessions.ts";
// @relation(RF-SW-FLOOR-143, RF-SW-FLOOR-144, scope=range_end)

// @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
const assets = new Map([
  ["/", ["./public/sessions.html", "text/html; charset=utf-8"]],
  ["/assets/submit-goal.js", ["./public/submit-goal.js", "text/javascript; charset=utf-8"]],
  ["/assets/config-view.js", ["./public/config-view.js", "text/javascript; charset=utf-8"]],
  ["/assets/session-ui.js", ["./public/session-ui.js", "text/javascript; charset=utf-8"]],
  ["/assets/session-list.js", ["./public/session-list.js", "text/javascript; charset=utf-8"]],
  ["/assets/sessions.js", ["./public/sessions.js", "text/javascript; charset=utf-8"]],
  ["/assets/session-detail.js", ["./public/session-detail.js", "text/javascript; charset=utf-8"]],
  ["/assets/sessions.css", ["./public/sessions.css", "text/css; charset=utf-8"]],
  ["/assets/session-detail.css", ["./public/session-detail.css", "text/css; charset=utf-8"]],
  ["/assets/refainery.css", ["./public/refainery.css", "text/css; charset=utf-8"]],
  ["/assets/bootstrap.min.css", ["../node_modules/bootstrap/dist/css/bootstrap.min.css", "text/css; charset=utf-8"]],
]);
// @relation(RF-SW-FLOOR-079, scope=range_end)

// @relation(RF-SW-FLOOR-026, RF-SW-FLOOR-143, scope=range_start, role=Implementation)
/** The transcript revision stays server-side; readers only get the derived state. */
type SessionView = Omit<SessionSummary, "revision"> & { readAt: number | null; unread: boolean };
type RunSessionView = Omit<SessionView, "managed"> &
  { managed: (NonNullable<SessionView["managed"]> & Partial<ManagedRunView>) | null };
// @relation(RF-SW-FLOOR-026, RF-SW-FLOOR-143, scope=range_end)

// @relation(RF-SW-FLOOR-026, scope=range_start, role=Implementation)
function withReadState({ revision, ...session }: SessionSummary, receipt?: SessionRead) {
  return { ...session, readAt: receipt?.readAt ?? null,
    unread: receipt === undefined || receipt.revision !== revision } satisfies SessionView;
}

// @relation(RF-SW-FLOOR-026, scope=range_end)
// @relation(RF-SW-FLOOR-085, scope=range_start, role=Implementation)
/** Adds run grouping hints (parent row key, root flag) to a managed list view. */
function withRunView(view: SessionView, run?: ManagedRunView): RunSessionView {
  return view.managed && run ? { ...view, managed: { ...view.managed, ...run } }
    : { ...view, managed: view.managed ?? null };
}

// @relation(RF-SW-FLOOR-085, scope=range_end)
// @relation(RF-SW-FLOOR-007, scope=range_start, role=Implementation)
function requestSummary(item: QueueItem) {
  const { id, prompt, rootAgent, priority, timeBound } = item.request;
  // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
  return { id, title: prompt.trim().replace(/\s+/g, " ").slice(0, 180), rootAgent, priority, timeBound,
    status: item.status, runId: item.runId, cancelRequested: item.cancelRequested, error: item.error };
}

// @relation(RF-SW-FLOOR-007, scope=range_end)

// @relation(RF-SW-FLOOR-038, RF-SW-FLOOR-134, RF-SW-FLOOR-143, scope=range_start, role=Implementation)
export function createAppServer(dispatch?: WebDispatch, configurationRoot = configRoot,
  cacheDirectory?: string, piSessionsDirectory?: string, readStateDirectory?: string, pricing?: OpenRouterPricing) {
  // @relation(RF-SW-FLOOR-038, RF-SW-FLOOR-134, RF-SW-FLOOR-143, scope=range_end)
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  const network = process.env.REFAINERY_BIND === "0.0.0.0";
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  const workflow = dispatch?.workflow?.bind(dispatch);
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  const piSessions = piSessionsDirectory ? new PiSessionIndex(piSessionsDirectory, cacheDirectory, workflow, pricing) : undefined;
  // @relation(RF-SW-FLOOR-027, RF-SW-FLOOR-080, RF-SW-FLOOR-036, scope=range_start, role=Implementation)
  // Read receipts are user data: they live in the coordinator database, never in the
  // disposable session index cache. Without a coordinator or a state directory the
  // viewer still works, only forgetting unread state when the process stops.
  const reads = piSessions ? (dispatch?.sessionReads?.() ?? new SessionReadState(readStateDirectory ? { directory: readStateDirectory } : {})) : undefined;
  // @relation(RF-SW-FLOOR-027, RF-SW-FLOOR-080, RF-SW-FLOOR-036, scope=range_end)
  // @relation(RF-SW-FLOOR-007, RF-SW-FLOOR-143, scope=line, role=Implementation)
  const job = (id?: string) => id ? dispatch?.requestStatus?.(id) : undefined;
  // @relation(RF-SW-FLOOR-085, scope=line, role=Implementation)
  const goal = (requestId?: string) => goalContext(job(requestId));
  // @relation(RF-SW-FLOOR-020, RF-SW-FLOOR-143, scope=line, role=Implementation)
  const followups = new SessionFollowups(() => live?.invalidate());
  // @relation(RF-SW-FLOOR-143, scope=range_start, role=Implementation)
  const live: SessionLive | undefined = piSessions && reads && piSessionsDirectory ? new SessionLive({
    directory: piSessionsDirectory,
    async load() {
      const sessions = await piSessions.list();
      const receipts = await reads.all();
      const runViews = managedRunViews(sessions, workflow);
      return sessions.map(session => {
        const view = { ...withRunView(withReadState(session, receipts.get(session.key)), runViews.get(session.key)),
          ...(session.managed && { job: goal(session.managed.requestId) }) };
        return { key: session.key, view, revision: JSON.stringify([session.revision, view.readAt, view.unread,
          view.managed, view.job]),
          requestId: session.managed?.requestId, transcript: session.managed ? session : undefined };
      });
    },
    // @relation(RF-SW-FLOOR-143, scope=range_end)
    // @relation(RF-SW-FLOOR-007, RF-SW-FLOOR-028, scope=range_start, role=Implementation)
    loadQueue: () => (dispatch?.activeRequests?.() ?? []).map(requestSummary),
    followupRevision: key => followups.revision(key),
    rollupRevisions(keys, rows) {
      const revisions = new Map<string, string>();
      const trees = new Map<string, ReturnType<typeof workflowTree> | undefined>();
      const transcripts = function* (runId: string): Iterable<ManagedTranscript> {
        for (const { transcript } of rows.values()) if (transcript?.managed?.runId === runId) yield transcript;
      };
      for (const key of keys) {
        const managed = rows.get(key)?.transcript?.managed;
        if (!managed) continue;
        if (!trees.has(managed.runId)) {
          const run = workflow?.(managed.runId);
          trees.set(managed.runId, run && workflowTree(run, transcripts(run.runId)));
        }
        const tree = trees.get(managed.runId)?.(managed);
        if (tree) revisions.set(key, rollupRevision(tree.delegations, tree.rootStatus));
      }
      return revisions;
    },
    requestRevision(id) {
      const item = job(id);
      return item && JSON.stringify([item.status, item.cancelRequested]);
    },
  }) : undefined;
  // @relation(RF-SW-FLOOR-007, RF-SW-FLOOR-028, scope=range_end)
  // @relation(RF-SW-FLOOR-143, scope=range_start, role=Implementation)
  // The settings view shows what the installed Pi really loads, so it asks Pi once a minute.
  const catalogs = new PiCatalogCache(async () => {
    const pi = dispatch?.pi?.();
    if (!pi) throw new Error("Host Pi is unavailable.");
    const configuration = dispatch?.agents?.() ?? await loadAgentConfiguration(configurationRoot);
    return readPiCatalog(pi, configurationRoot, {
      allowedAgents: [...new Set(configuration.agents.flatMap(agent => agent.allowedAgents))],
      descriptions: configuration.guidance?.toolDescriptions ?? {},
    });
  });
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  const machine = hostname().toLowerCase();
  // @relation(RF-SW-FLOOR-143, scope=range_end)
  // @relation(RF-SW-FLOOR-143, RF-SW-FLOOR-029, scope=range_start, role=Implementation)
  const hostnames = new Set(["localhost", machine, `${machine.split(".")[0]}.local`,
    ...(process.env.REFAINERY_NETWORK_HOSTNAMES ?? "").toLowerCase().split(",").map(name => name.trim()).filter(Boolean)]);
  const assetResponses = new AssetResponses(assets);
  // @relation(RF-SW-FLOOR-143, RF-SW-FLOOR-029, scope=range_end)
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  const server = createServer(async (request, response) => {
    // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
    response.setHeader("X-Content-Type-Options", "nosniff");
    // @relation(RF-SW-FLOOR-044, scope=range_start, role=Implementation)
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'self'");
    // @relation(RF-SW-FLOOR-044, scope=range_end)
    // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
    response.setHeader("Referrer-Policy", "no-referrer");
    // @relation(RF-SW-FLOOR-077, scope=line, role=Implementation)
    response.setHeader("Cache-Control", "no-store");
    // @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
    const pathname = (request.url ?? "/").split("?")[0];
    const sendJSON = (status: number, data: unknown) => {
      void sendBytes(request, response, status, Buffer.from(JSON.stringify(data)), "application/json; charset=utf-8");
    };
    const host = request.headers.host ?? "";
    const name = /^([\w.-]+)(?::\d+)?$/.exec(host)?.[1].toLowerCase() ?? "";
    const acceptedHost = isIPv4(name) || hostnames.has(name);
    const fetchSite = request.headers["sec-fetch-site"], origin = request.headers.origin;
    const piSessionAPI = pathname === "/api/pi-sessions" || pathname.startsWith("/api/pi-sessions/");
    const detail = /^\/api\/requests\/(request-[A-Za-z0-9-]+)$/.exec(pathname);
    // @relation(RF-SW-FLOOR-079, scope=range_end)
    // @relation(RF-SW-FLOOR-039, RF-SW-FLOOR-029, RF-SW-FLOOR-079, scope=line, role=Implementation)
    const cancellation = /^\/api\/requests\/(request-[A-Za-z0-9-]+)\/cancel$/.exec(pathname);
    // @relation(RF-SW-FLOOR-197, scope=line, role=Implementation)
    const resume = /^\/api\/requests\/(request-[A-Za-z0-9-]+)\/resume$/.exec(pathname);
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    const requestAPI = pathname === "/api/requests" || detail;
    // @relation(RF-SW-FLOOR-039, RF-SW-FLOOR-029, RF-SW-FLOOR-079, scope=line, role=Implementation)
    const promptRoute = /^\/api\/pi-sessions\/([a-f0-9]{64})\/prompt$/.exec(pathname);
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    if ((pathname === "/api/requests" || cancellation || resume || promptRoute) && request.method === "POST") {
      // @relation(RF-SW-FLOOR-039, scope=range_start, role=Implementation)
      if (!(network ? acceptedHost : name === "127.0.0.1" || name === "localhost") || origin !== `http://${host}` || request.headers["x-refainery-request"] !== "submit" ||
          (fetchSite && fetchSite !== "same-origin")) {
        sendJSON(403, { error: "Same-origin submission required." }); return;
      }
      if (request.headers["content-type"] !== "application/json") { sendJSON(415, { error: "JSON required." }); return; }
      // @relation(RF-SW-FLOOR-039, scope=range_end)
      // @relation(RF-SW-FLOOR-001, RF-SW-FLOOR-036, scope=range_start, role=Implementation)
      if (!dispatch?.enabled()) { sendJSON(503, { error: "Submission is unavailable. Check the server status." }); return; }
      // @relation(RF-SW-FLOOR-001, RF-SW-FLOOR-036, scope=range_end)
      // @relation(RF-SW-FLOOR-143, scope=range_start, role=Implementation)
      try {
        if (cancellation) {
          if (!dispatch.cancel) throw new SubmissionError(503, "Cancellation is unavailable.");
          // @relation(RF-SW-FLOOR-143, scope=range_end)
          // @relation(RF-SW-FLOOR-031, scope=line, role=Implementation)
          await dispatch.cancel(cancellation[1]); sendJSON(200, { cancelled: true }); return;
        // @relation(RF-SW-FLOOR-144, scope=range_start, role=Implementation)
        }
        // @relation(RF-SW-FLOOR-197, scope=range_start, role=Implementation)
        if (resume) {
          if (!dispatch.resumeCommand) throw new SubmissionError(503, "Resume is unavailable.");
          const chunks: Buffer[] = [];
          for await (const chunk of request.iterator({ destroyOnReturn: false })) chunks.push(Buffer.from(chunk));
          let operationId: string;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!body || Object.keys(body).length !== 1 ||
                typeof body.operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.operationId)) {
              throw new Error("Invalid body");
            }
            operationId = body.operationId;
          } catch { sendJSON(400, { error: "A resume requires an operation identifier." }); return; }
          sendJSON(202, await dispatch.resumeCommand(resume[1], operationId));
          return;
        }
        // @relation(RF-SW-FLOOR-197, scope=range_end)
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 512 * 1024) { request.resume(); sendJSON(413, { error: "Request is too large (maximum 65,536 characters)." }); return; }
          chunks.push(Buffer.from(chunk));
        }
        if (promptRoute) {
          const pi = dispatch.followupPi?.();
          if (!piSessions || !pi) throw new SubmissionError(503, "Follow-ups are unavailable.");
          let prompt: string;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            // @relation(RF-SW-FLOOR-019, scope=line, role=Implementation)
            if (!body || Object.keys(body).length !== 1) throw new Error("Invalid body");
            prompt = requireText(body.prompt);
          } catch { throw new SubmissionError(400, "Enter a follow-up of 1–65,536 characters."); }
          // @relation(RF-SW-FLOOR-144, scope=range_end)
          // @relation(RF-SW-FLOOR-019, RF-SW-FLOOR-020, scope=range_start, role=Implementation)
          const key = promptRoute[1];
          await followups.send(key, prompt, pi, () => piSessions.followupTarget(key));
          sendJSON(202, { accepted: true });
          return;
        }
        // @relation(RF-SW-FLOOR-019, RF-SW-FLOOR-020, scope=range_end)
        // @relation(RF-SW-FLOOR-144, scope=range_start, role=Implementation)
        let prompt: string;
        let rootAgent: string | undefined;
        let priority: Priority = "user-initiated";
        let sourceRequestId: string | undefined;
        // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
        let timeBound: TimeBound | undefined;
        // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
        let thinkingLevels: Record<string, string> | undefined;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!body || Array.isArray(body) || Object.keys(body).some(key => !["prompt", "rootAgent", "priority", "sourceRequestId", "timeBound", "thinkingLevels"].includes(key))) {
            throw new Error("Invalid body");
          }
          // @relation(RF-SW-FLOOR-050, scope=line, role=Implementation)
          prompt = requireText(body.prompt);
          if (body.rootAgent !== undefined && (typeof body.rootAgent !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(body.rootAgent))) throw new Error("Invalid agent");
          rootAgent = body.rootAgent;
          if (body.priority !== undefined && !priorities.includes(body.priority)) throw new Error("Invalid priority");
          priority = body.priority ?? "user-initiated";
          if (body.sourceRequestId !== undefined && (typeof body.sourceRequestId !== "string" ||
              !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.sourceRequestId))) throw new Error("Invalid source request ID");
          sourceRequestId = body.sourceRequestId;
          // @relation(RF-SW-FLOOR-177, scope=line, role=Implementation)
          if (body.timeBound !== undefined && !timeBounds.includes(body.timeBound)) throw new Error("Invalid time bound");
          timeBound = body.timeBound as TimeBound | undefined;
          // @relation(RF-SW-FLOOR-183, scope=line, role=Implementation)
          if (body.thinkingLevels !== undefined && !isThinkingOverrideMap(body.thinkingLevels)) throw new Error("Invalid thinking levels");
          thinkingLevels = body.thinkingLevels;
        } catch { sendJSON(400, { error: "Enter a goal of 1–65,536 characters and a valid root agent." }); return; }
        // @relation(RF-SW-FLOOR-144, scope=range_end)
        // @relation(RF-SW-FLOOR-005, scope=range_start, role=Implementation)
        const catalog = dispatch.catalog?.() ?? selectableRootCatalog(await loadAgentConfiguration(configurationRoot));
        rootAgent ??= catalog.rootAgent ?? undefined;
        if (!rootAgent || !catalog.agents.some(agent => agent.id === rootAgent)) {
          sendJSON(400, { error: "Choose a selectable root agent from the current catalog." }); return;
        }
        // @relation(RF-SW-FLOOR-005, scope=range_end)
        // @relation(RF-SW-FLOOR-002, RF-SW-FLOOR-177, RF-SW-FLOOR-183, scope=line, role=Implementation)
        sendJSON(202, await dispatch.submit(prompt, rootAgent, { priority, sourceRequestId, timeBound,
          ...(thinkingLevels === undefined ? {} : { thinkingLevels }) }));
      // @relation(RF-SW-FLOOR-141, scope=range_start, role=Implementation)
      } catch (error) {
        // @relation(RF-SW-FLOOR-006, RF-SW-FLOOR-031, RF-SW-FLOOR-036, scope=line, role=Implementation)
        if (error instanceof SubmissionError || error instanceof PiSessionError) sendJSON(error.status, { error: error.message });
        else sendJSON(503, { error: promptRoute ? "The follow-up could not be confirmed. Check the transcript before retrying."
          : "Submission could not be confirmed. Retry unchanged to avoid duplication." });
      }
      // @relation(RF-SW-FLOOR-141, scope=range_end)
      // @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
      return;
    }
    // @relation(RF-SW-FLOOR-079, scope=range_end)
    // @relation(RF-SW-FLOOR-027, RF-SW-FLOOR-029, scope=range_start, role=Implementation)
    const readReceipt = /^\/api\/pi-sessions\/(?:([a-f0-9]{64})\/read|read)$/.exec(pathname);
    if (readReceipt && request.method === "POST") {
      if (!piSessions || !reads) { sendJSON(503, { error: "Pi sessions are unavailable." }); return; }
      if (!(network ? acceptedHost : name === "127.0.0.1" || name === "localhost") ||
          (fetchSite && fetchSite !== "same-origin") || (origin && origin !== `http://${host}`)) {
        sendJSON(403, { error: "Same-origin request required." }); return;
      }
      // @relation(RF-SW-FLOOR-027, RF-SW-FLOOR-029, scope=range_end)
      // @relation(RF-SW-FLOOR-144, scope=line, role=Implementation)
      try {
        // @relation(RF-SW-FLOOR-027, scope=range_start, role=Implementation)
        if (readReceipt[1]) {
          const revision = await piSessions.revision(readReceipt[1]);
          if (revision === null) { sendJSON(404, { error: "Session not found." }); return; }
          sendJSON(200, { marked: 1, ...(await reads.record(readReceipt[1], revision)) });
        } else {
          const sessions = await piSessions.list();
          for (const session of sessions) await reads.record(session.key, session.revision);
          sendJSON(200, { marked: sessions.length });
        }
        // @relation(RF-SW-FLOOR-027, scope=range_end)
        // @relation(RF-SW-FLOOR-027, scope=line, role=Implementation)
        live?.invalidate();
      // @relation(RF-SW-FLOOR-027, RF-SW-FLOOR-141, scope=line, role=Implementation)
      } catch { sendJSON(503, { error: "Read state could not be saved." }); }
      // @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
      return;
    }
    // @relation(RF-SW-FLOOR-079, scope=range_end)
    // @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" });
      response.end("Method not allowed\n"); return;
    }
    // @relation(RF-SW-FLOOR-079, scope=range_end)
    // @relation(RF-SW-FLOOR-079, RF-SW-FLOOR-029, scope=range_start, role=Implementation)
    if (piSessionAPI || requestAPI) {
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      if (!acceptedHost || (fetchSite && fetchSite !== "none" && fetchSite !== "same-origin") || (origin && origin !== `http://${host}`)) {
        sendJSON(404, { error: "Not found." }); return;
      }
    }
    // @relation(RF-SW-FLOOR-079, RF-SW-FLOOR-029, scope=range_end)
    // @relation(RF-SW-FLOOR-144, scope=range_start, role=Implementation)
    if (piSessionAPI && piSessions && reads) {
      try {
        const params = new URL(request.url!, "http://localhost").searchParams;
        // @relation(RF-SW-FLOOR-144, scope=range_end)
        // @relation(RF-SW-FLOOR-046, RF-SW-FLOOR-028, scope=range_start, role=Implementation)
        if (pathname === "/api/pi-sessions/events" && live) {
          const key = params.get("key");
          if (params.size && (params.size !== 1 || !key || !/^[a-f0-9]{64}$/.test(key))) {
            throw new PiSessionError(400, "Invalid session stream.");
          }
          if (request.method === "HEAD") { response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" }).end(); return; }
          live.connect(response, key ?? undefined);
        // @relation(RF-SW-FLOOR-046, RF-SW-FLOOR-028, scope=range_end)
        // @relation(RF-SW-FLOOR-021, scope=range_start, role=Implementation)
        } else if (pathname === "/api/pi-sessions" && !params.size) {
          const sessions = await piSessions.list();
          const receipts = await reads.all();
          // @relation(RF-SW-FLOOR-080, scope=line, role=Implementation)
          await reads.prune(new Set(sessions.map(session => session.key)));
          const runViews = managedRunViews(sessions, workflow);
          // @relation(RF-SW-FLOOR-085, scope=line, role=Implementation)
          sendJSON(200, { sessions: sessions.map(session => ({
            ...withRunView(withReadState(session, receipts.get(session.key)), runViews.get(session.key)),
            ...(session.managed && { job: goal(session.managed.requestId) }) })) });
        // @relation(RF-SW-FLOOR-021, scope=range_end)
        // @relation(RF-SW-FLOOR-144, scope=range_start, role=Implementation)
        } else {
          const statistics = /^\/api\/pi-sessions\/([a-f0-9]{64})\/statistics(\/responses)?$/.exec(pathname);
          if (statistics) {
            const [, key, responses] = statistics;
            const offset = params.get("offset");
            if (params.size && (!responses || params.size !== 1 || offset === null || !/^\d{1,9}$/.test(offset))) {
              throw new PiSessionError(400, "Invalid statistics page.");
            }
            sendJSON(200, responses ? await piSessions.responseUsage(key, Number(offset)) : await piSessions.statistics(key));
            return;
          }
          // @relation(RF-SW-FLOOR-144, scope=range_end)
          // @relation(RF-SW-FLOOR-144, scope=range_start, role=Implementation)
          const key = /^\/api\/pi-sessions\/([a-f0-9]{64})$/.exec(pathname)?.[1];
          if (!key) throw new PiSessionError(404, "Session not found.");
          const offset = params.get("offset") ?? "0", tip = params.get("tip");
          const tier = params.get("tier") ?? "2", order = params.get("order") ?? "asc";
          const errors = params.get("errors") ?? "1", usage = params.get("usage") ?? "0", after = params.get("after");
          if ([...params.keys()].some(p => !["offset", "tip", "tier", "order", "errors", "usage", "after"].includes(p) || params.getAll(p).length !== 1) ||
              !/^\d{1,9}$/.test(offset) || (after !== null && (params.has("offset") || !cursorPattern.test(after))) ||
              (tip !== null && !/^[1-9]\d{0,8}$/.test(tip)) ||
              !/^[1-4]$/.test(tier) || (order !== "asc" && order !== "desc") || !/^[01]$/.test(errors) || !/^[01]$/.test(usage)) {
            throw new PiSessionError(400, "Invalid session page.");
          }
          // @relation(RF-SW-FLOOR-144, scope=range_end)
          // @relation(RF-SW-FLOOR-021, RF-SW-FLOOR-042, RF-SW-FLOOR-026, scope=range_start, role=Implementation)
          const detail = await piSessions.detail(key, tip === null ? null : Number(tip), Number(offset),
            { tier: Number(tier) as 1 | 2 | 3 | 4, order, errors: errors === "1", usage: usage === "1" }, after ?? undefined);
          const item = job(detail.summary.managed?.requestId);
          // @relation(RF-SW-FLOOR-021, RF-SW-FLOOR-042, RF-SW-FLOOR-026, scope=range_end)
          // @relation(RF-SW-FLOOR-007, RF-SW-FLOOR-085, scope=line, role=Implementation)
          const runViews = managedRunViews(await piSessions.list(), workflow);
          // @relation(RF-SW-FLOOR-026, RF-SW-FLOOR-042, RF-SW-FLOOR-020, RF-SW-FLOOR-085, scope=range_start, role=Implementation)
          sendJSON(200, { ...detail, summary: {
            ...withRunView(withReadState(detail.summary, await reads.get(key)), runViews.get(key)),
            ...(detail.summary.managed && { job: goal(detail.summary.managed.requestId) }) },
            job: item ? { status: item.status, cancelRequested: item.cancelRequested } : null,
            followup: tip === null && !detail.summary.managed && dispatch?.followupPi?.() ? followups.status(key) : null });
        }
      // @relation(RF-SW-FLOOR-026, RF-SW-FLOOR-042, RF-SW-FLOOR-020, RF-SW-FLOOR-085, scope=range_end)
      // @relation(RF-SW-FLOOR-141, scope=range_start, role=Implementation)
      } catch (error) {
        sendJSON(error instanceof PiSessionError ? error.status : 503,
          { error: error instanceof PiSessionError ? error.message : "Pi sessions are unavailable." });
      }
      return;
    // @relation(RF-SW-FLOOR-141, scope=range_end)
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    }
    // @relation(RF-SW-FLOOR-007, scope=range_start, role=Implementation)
    if (requestAPI) {
      try {
        if (detail) {
          const item = dispatch?.requestStatus?.(detail[1]);
          if (item) sendJSON(200, requestSummary(item));
          else sendJSON(404, { error: "Request not found." });
        } else sendJSON(200, { requests: (dispatch?.activeRequests?.() ?? []).map(requestSummary) });
      } catch { sendJSON(503, { error: "Coordinator state is unavailable." }); }
      return;
    }
    // @relation(RF-SW-FLOOR-007, scope=range_end)
    // @relation(RF-SW-FLOOR-079, RF-SW-FLOOR-036, scope=line, role=Implementation)
    if (pathname === "/api/status") {
      // @relation(RF-SW-FLOOR-036, scope=range_start, role=Implementation)
      sendJSON(200, { access: network ? "network" : "local", enabled: !!dispatch?.enabled(),
        busy: dispatch?.busy() ?? false, halted: dispatch?.halted?.() ?? false }); return;
      // @relation(RF-SW-FLOOR-036, scope=range_end)
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    }
    // @relation(RF-SW-FLOOR-005, RF-SW-FLOOR-138, scope=range_start, role=Implementation)
    if (pathname === "/api/agents") {
      // @relation(RF-SW-FLOOR-005, scope=line, role=Implementation)
      try { sendJSON(200, dispatch?.catalog?.() ?? selectableRootCatalog(await loadAgentConfiguration(configurationRoot))); }
      // @relation(RF-SW-FLOOR-005, RF-SW-FLOOR-138, scope=range_end)
      // @relation(RF-SW-FLOOR-005, RF-SW-FLOOR-138, scope=line, role=Implementation)
      catch { sendJSON(503, { error: "Agent configuration is unavailable or invalid. Submission is unavailable." }); }
      // @relation(RF-SW-FLOOR-005, RF-SW-FLOOR-138, scope=line, role=Implementation)
      return;
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    }
    // @relation(RF-SW-FLOOR-145, scope=range_start, role=Implementation)
    if (pathname === "/api/config") {
      // Read-only settings view: resolved agents and profile skills, never instructions, prompts or credentials.
      try {
        const configuration = dispatch?.agents?.() ?? await loadAgentConfiguration(configurationRoot);
        const roots = new Set(selectableRootCatalog(configuration).agents.map(agent => agent.id));
        // A HEAD probe answers headers only, so it never costs a Pi process.
        const host = request.method === "HEAD" ? undefined : dispatch?.pi?.();
        const catalog = host ? await catalogs.read(new URL(request.url ?? "/", "http://localhost").searchParams.has("refresh")) : undefined;
        // Without a live catalog, the profile skill scan is the only source of truth left.
        const skills = catalog?.skills.length ? catalog.skills : (await listProfileSkills().catch(() => []))
          .map(skill => ({ name: skill.name, description: skill.description, invocation: `/skill:${skill.name}`,
            source: "profile", scope: "unknown", origin: "unknown" }));
        sendJSON(200, {
          rootAgent: configuration.rootAgent, toolCatalogVersion: configuration.toolCatalogVersion,
          pi: { version: host?.version ?? null,
            catalog: catalog ? { probedAt: catalog.probedAt, piVersion: catalog.piVersion } : null },
          agents: configuration.agents.map(({ id, name, model, availableTools, allowedAgents, skills: granted }) => ({
            id, name, root: roots.has(id),
            model: typeof model === "string" ? model : model ? `${model.provider}/${model.model}` : null,
            availableTools, allowedAgents, skills: granted ?? null,
          })),
          tools: catalog ? catalog.tools.map(tool => ({ ...tool,
            grantedBy: configuration.agents.filter(agent => agent.availableTools.includes(tool.name)).map(agent => agent.id) })) : null,
          skills: skills.map(skill => ({ ...skill,
            grantedBy: configuration.agents.filter(agent => agent.skills?.includes(skill.name)).map(agent => agent.id) })),
        });
      } catch { sendJSON(503, { error: "Agent configuration is unavailable or invalid." }); }
      return;
    // @relation(RF-SW-FLOOR-145, scope=range_end)
    // @relation(RF-SW-FLOOR-079, scope=line, role=Implementation)
    }
    // @relation(RF-SW-FLOOR-079, scope=range_start, role=Implementation)
    const asset = /^\/sessions\/[a-f0-9]{64}$/.test(pathname)
      ? ["./public/session-detail.html", "text/html; charset=utf-8"] : assets.get(pathname);
    if (!asset) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "Not found\n"); return;
    }
    try {
      if (pathname.startsWith("/assets/")) await assetResponses.send(pathname, request, response);
      else await sendBytes(request, response, 200, await assetResponses.html(await readFile(new URL(asset[0], import.meta.url))), asset[1]);
    } catch {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : "Page unavailable\n");
    }
    // @relation(RF-SW-FLOOR-079, scope=range_end)
  // @relation(RF-SW-FLOOR-143, scope=line, role=Implementation)
  });
  // @relation(RF-SW-FLOOR-019, RF-SW-FLOOR-028, RF-SW-FLOOR-045, RF-SW-FLOOR-143, scope=range_start, role=Implementation)
  let unsubscribe: (() => void) | undefined;
  server.on("listening", () => { if (live) unsubscribe = dispatch?.onQueueChange?.(() => live.queueChanged()); });
  server.on("close", () => {
    unsubscribe?.();
    live?.close();
    void followups.close();
    void piSessions?.close().catch(() => {});
    void reads?.close().catch(() => {});
  });
  return Object.assign(server, { closeLive: () => live?.close(), closeFollowups: () => followups.close() });
}
// @relation(RF-SW-FLOOR-019, RF-SW-FLOOR-028, RF-SW-FLOOR-045, RF-SW-FLOOR-143, scope=range_end)
