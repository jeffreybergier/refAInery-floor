import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { configRoot, cacheRoot, piSessionsRoot } from '../environment.ts';
import { loadOpenRouterProxies, OpenRouterPricing } from './openrouter-baseline.ts';
import { selectableRootCatalog } from './agent-config.ts';
import { activeStatus } from './coordinator-state.ts';
import { PiCatalogCache, readPiCatalog } from './pi-catalog.ts';
import { listProfileSkills } from './pi-skills.ts';
import { PiSessionError, PiSessionIndex, type SessionSummary } from './pi-session-index.ts';
import { sessionDetailQuery, sessionDetailResponse } from './session-detail-query.ts';
import { SessionFollowups } from './session-followup.ts';
import { maintainHistory } from './history-retention.ts';
import type { SessionRead } from './session-read-state.ts';
import type { terminalResponseStop } from './session-transcript.ts';
import { requireText } from './storage.ts';
import { acceptManagedReply } from './managed-reply.ts';
import type { RequestDispatcher } from './web-dispatch.ts';
import { managedRunViews, type ManagedRunView } from './session-rollup.ts';

// @relation(RF-SW-FLOOR-103, scope=range_start, role=Implementation)
export type GoalContext = { status: string; cancelRequested: boolean; error: string | null; rootAgent: string;
  priority: unknown; receivedAt: string; updatedAt: string };

/** Goal-card context drawn from the request record of a managed session's run. */
export const goalContext = (item?: { status: string; cancelRequested: boolean; error: string | null;
  request: { rootAgent: string; priority: unknown; receivedAt: string }; updatedAt: string }): GoalContext | undefined =>
  item && { status: item.status, cancelRequested: item.cancelRequested, error: item.error,
    rootAgent: item.request.rootAgent, priority: item.request.priority,
    receivedAt: item.request.receivedAt, updatedAt: item.updatedAt };

function view({ revision, ...session }: SessionSummary, receipt?: SessionRead, run?: ManagedRunView, job?: GoalContext) {
  return { ...session,
    managed: session.managed && { ...session.managed, ...run },
    readAt: receipt?.readAt ?? null, unread: receipt?.revision !== revision,
    // Goal-card context from the request record: state, origin agent, priority and timing.
    ...(job && { job })};
}
// @relation(RF-SW-FLOOR-103, scope=range_end)

// @relation(RF-SW-NOC-028, scope=range_start, role=Implementation)
function terminalOutcome(stop: ReturnType<typeof terminalResponseStop>, status?: string, reason?: string | null,
    followup?: ReturnType<SessionFollowups['status']> | null) {
  const notice = (title: string, detail?: string | null) => ({ title,
    ...(detail?.trim() && { reason: detail.trim().slice(0, 512) }) });
  if (status === 'cancelled') return { title: 'Session cancelled', status };
  if (status === 'failed' || status === 'interrupted' || status === 'timed_out') {
    const title = status === 'failed' ? 'Session failed' : status === 'interrupted' ? 'Session interrupted' : 'Session timed out';
    return { ...notice(title, stop?.detail || reason || stop?.title), status };
  }
  // A live or successfully settled agent can have a failed attempt on disk.
  // Without a coordinator outcome (e.g. unmanaged or a pinned older branch),
  // only describe the saved response stop, not a failure of the entire run.
  if (status || followup === 'running') return;
  if (stop) return notice(stop.title, stop.detail);
  if (followup === 'failed') return notice('Follow-up failed');
}
// @relation(RF-SW-NOC-028, scope=range_end)

// @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-106, scope=range_start, role=Implementation)
const keyPattern = /^[a-f0-9]{64}$/;
const invalid = () => new PiSessionError(400, 'Invalid session operation.');
const unavailable = () => new PiSessionError(503, 'Pi sessions are unavailable.');
// @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-106, scope=range_end)

// @relation(RF-SW-FLOOR-103, scope=range_start, role=Implementation)
/** All access to native session files, the index, Pi, and durable read state stays in FLOOR. */
export async function openNocSessions(dispatch: RequestDispatcher, invalidate: () => void) {
  const proxies = await loadOpenRouterProxies(configRoot);
  const index = new PiSessionIndex(piSessionsRoot, cacheRoot, dispatch.workflow.bind(dispatch),
    process.env.PI_OFFLINE === '1' ? undefined : new OpenRouterPricing(undefined, undefined, proxies));
  const receiptsStore = dispatch.sessionReads();
  if (!receiptsStore) throw unavailable();
  const reads = receiptsStore;
  const followups = new SessionFollowups(invalidate);
  const history = dispatch.history?.();
  const stopHistory = history && maintainHistory(dispatch,index,followups,invalidate);
// @relation(RF-SW-FLOOR-103, scope=range_end)
  // @relation(RF-SW-FLOOR-105, scope=range_start, role=Implementation)
  const catalogs = new PiCatalogCache(async () => {
    const pi = dispatch.pi(), configuration = dispatch.agents();
    if (!pi || !configuration) throw unavailable();
    return readPiCatalog(pi, configRoot, {
      allowedAgents: [...new Set(configuration.agents.flatMap(agent => agent.allowedAgents))],
      descriptions: configuration.guidance?.toolDescriptions ?? {},
    });
  });
  // @relation(RF-SW-FLOOR-105, scope=range_end)

  // @relation(RF-SW-FLOOR-107, scope=range_start, role=Implementation)
  let watcher: FSWatcher | undefined, changed: NodeJS.Timeout | undefined, monitoring = false, closed = false;
  function watchSessions() {
    if (watcher || closed || !monitoring) return;
    try {
      const active = watcher = watch(piSessionsRoot, { recursive: true, persistent: false }, (event, path) => {
        if (event === 'rename' || !path || path.endsWith('.jsonl')) {
          changed ??= setTimeout(() => { changed = undefined; if (!closed) invalidate(); }, 100).unref();
        }
      });
      active.on('error', () => active.close());
      active.on('close', () => { if (watcher === active) watcher = undefined; });
    } catch { /* Pi may create the session directory later; the next snapshot retries. */ }
  }
  // @relation(RF-SW-FLOOR-107, scope=range_end)

  // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-106, scope=range_start, role=Implementation)
  async function snapshot() {
    if (!dispatch.enabled()) throw unavailable();
    watchSessions();
    const sessions = await index.list();
    const receipts = await reads.all();
    const keys = new Set(sessions.map(session => session.key));
    if ([...receipts.keys()].some(key => !keys.has(key))) await reads.prune(keys);
  // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-106, scope=range_end)
    // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-104, scope=range_start, role=Implementation)
    // Child changes also invalidate the parent's workflow rollup. The internal
    // index revision itself is not exposed to clients.
    const runs = new Map<string, string[][]>();
    const requestIds = new Set<string>();
    for (const { managed, key, revision } of sessions) if (managed) {
      if (managed.requestId) requestIds.add(managed.requestId);
      if (!runs.has(managed.runId)) runs.set(managed.runId, []);
      runs.get(managed.runId)!.push([key, revision]);
    }
    const source = dispatch.sessionContext(requestIds, new Set(runs.keys()));
    if (!source) throw unavailable();
    const { requests, workflows } = source;
    const goals = new Map(requests.map(row => [row.request.id, goalContext(row)]));
    const runRevisions = new Map([...runs].map(([id, rows]) => [id, createHash('sha256')
      .update(JSON.stringify([rows, workflows.get(id)])).digest('hex')]));
    const runViews = managedRunViews(sessions, id => workflows.get(id));
    // @relation(RF-SW-FLOOR-203, scope=range_start, role=Implementation)
    // Observe all members before publishing any member of a managed goal.
    if (history) for (const s of sessions) history.observe(s,s.managed?.requestId ? goals.get(s.managed.requestId)?.updatedAt : undefined);
    return { rows: sessions.map(session => {
      const receipt = receipts.get(session.key), managed = session.managed;
      const context = managed?.requestId ? goals.get(managed.requestId) : undefined;
      const retention = history?.view(session);
      return { session: { ...view(session, receipt, runViews.get(session.key), context), ...retention }, revision: createHash('sha256').update(JSON.stringify([
        session.revision, receipt, followups.revision(session.key), managed && runRevisions.get(managed.runId), context, retention,
      ])).digest('hex') };
      // @relation(RF-SW-FLOOR-203, scope=range_end)
    }), requests: requests.filter(item => activeStatus(item.status)).map(item => {
      const { id, prompt, rootAgent, priority } = item.request;
      const { status, runId, cancelRequested } = item;
      return { id, title: prompt.trim().replace(/\s+/g, ' ').slice(0, 180), rootAgent, priority, status, runId, cancelRequested };
    }) };
  }
    // @relation(RF-SW-FLOOR-103, RF-SW-FLOOR-104, scope=range_end)

  // @relation(RF-SW-FLOOR-106, scope=range_start, role=Implementation)
  async function operate(params: unknown) {
    if (!dispatch.enabled()) throw unavailable();
    const { op, key, query, prompt } = (params ?? {}) as { op?: string; key?: string; query?: string; prompt?: unknown };
    if (key !== undefined && (typeof key !== 'string' || !keyPattern.test(key))) throw invalid();
    if (query !== undefined && (typeof query !== 'string' || query.length > 4096)) throw invalid();
    const p = new URLSearchParams(query);
    if ([...p.keys()].some(name => p.getAll(name).length !== 1)) throw invalid();
  // @relation(RF-SW-FLOOR-106, scope=range_end)
    // @relation(RF-SW-FLOOR-105, scope=range_start, role=Implementation)
    if (op === 'config' && !key && !p.size) {
      const configuration = dispatch.agents(), host = dispatch.pi();
      if (!configuration || !host) throw unavailable();
      const roots = new Set(selectableRootCatalog(configuration).agents.map(agent => agent.id));
      const catalog = await catalogs.read();
      const skills = catalog?.skills.length ? catalog.skills : (await listProfileSkills().catch(() => []))
        .map(skill => ({ name: skill.name, description: skill.description, invocation: `/skill:${skill.name}`,
          source: 'profile', scope: 'unknown', origin: 'unknown' }));
      return {
        rootAgent: configuration.rootAgent, toolCatalogVersion: configuration.toolCatalogVersion,
        pi: { version: host.version, catalog: catalog ? { probedAt: catalog.probedAt, piVersion: catalog.piVersion } : null },
        agents: configuration.agents.map(({ id, name, model, availableTools, allowedAgents, skills: granted }) => ({
          id, name, root: roots.has(id), model: typeof model === 'string' ? model : model?.model ? `${model.provider}/${model.model}` : model?.provider ?? null,
          availableTools, allowedAgents, skills: granted ?? null,
        })),
        tools: catalog ? catalog.tools.map(tool => ({ ...tool,
          grantedBy: configuration.agents.filter(agent => agent.availableTools.includes(tool.name)).map(agent => agent.id) })) : null,
        skills: skills.map(skill => ({ ...skill,
          grantedBy: configuration.agents.filter(agent => agent.skills?.includes(skill.name)).map(agent => agent.id) })),
      };
    }
    // @relation(RF-SW-FLOOR-105, scope=range_end)
    // @relation(RF-SW-FLOOR-106, scope=range_start, role=Implementation)
    if (op === 'read' && !p.size) {
      if (!key) {
        const sessions = await index.list();
        for (const session of sessions) await reads.record(session.key, session.revision);
        invalidate();
        return { marked: sessions.length };
      }
      const revision = await index.revision(key);
      if (revision === null) throw new PiSessionError(404, 'Session not found.');
      const { readAt } = await reads.record(key, revision);
      invalidate();
      return { marked: 1, readAt };
    }
    if (!key) throw invalid();
    if (op === 'retention' && !p.size) {
      const { keepForever } = params as { keepForever?: unknown };
      if (typeof keepForever !== 'boolean' || Object.keys(params as object).some(name => !['op','key','keepForever'].includes(name))) throw invalid();
      const row = (await index.list()).find(s => s.key === key);
      if (!row) throw new PiSessionError(404, 'Session not found.');
      if (await index.revision(key) !== row.revision) throw new PiSessionError(409, 'Session changed.');
      const result = history?.protect(row,keepForever);
      if (!result) throw new PiSessionError(409, 'Retention unavailable.');
      invalidate();
      return result;
    }
    if (op === 'reply' && !p.size) {
      const { operationId, message } = params as { operationId?: unknown; message?: unknown };
      if (Object.keys(params as object).some(name => !['op', 'key', 'query', 'operationId', 'message'].includes(name))) throw invalid();
      return acceptManagedReply(dispatch, index, key, { operationId, message });
    }
    if (op === 'prompt' && !p.size) {
      const pi = dispatch.followupPi();
      if (!pi) throw unavailable();
      let text: string;
      try { text = requireText(prompt); } catch { throw invalid(); }
      await followups.send(key, text, pi, () => index.followupTarget(key));
      return { accepted: true };
    }
    if (op === 'statistics' && !p.size) return index.statistics(key);
    if (op === 'responses' && (!p.size || (p.size === 1 && /^\d{1,9}$/.test(p.get('offset') ?? '')))) {
      return index.responseUsage(key, Number(p.get('offset')));
    }
    if (op !== 'detail') throw invalid();
    const { tip, offset, filters, after, locator } = sessionDetailQuery(p);
    // @relation(RF-SW-FLOOR-DOC-003, scope=line, role=Implementation)
    if (locator) return index.document(key, tip, filters, locator);
    const { responseStop, ...detail } = await index.detail(key, tip, offset, filters, after, { includeResponseStop: true });
    const id = detail.summary.managed?.requestId;
    const item = id ? dispatch.requestStatus(id) : undefined;
    // Detail summaries stay byte-identical to their list rows, including run grouping hints.
    const runView = index.runView(detail.summary);
    const followup = !detail.summary.managed && dispatch.followupPi() ? followups.status(key) : null;
    // The request outcome belongs to the root, not to its subagents or to a
    // historical branch. Use the child checkpoint for a child's own outcome.
    const currentBranch = tip === null || (detail.tip !== null && detail.tip === detail.latest);
    const status = runView?.isRoot ? item?.status ?? runView.status : runView?.status;
    const reason = (runView?.isRoot ? item?.error : undefined) || runView?.report;
    const outcome = currentBranch ? terminalOutcome(responseStop, status, reason, followup) : terminalOutcome(responseStop);
    history?.observe(detail.summary,item?.updatedAt);
    return sessionDetailResponse({ ...detail, summary: { ...view(detail.summary, await reads.get(key), runView, goalContext(item)), ...history?.view(detail.summary) },
      job: item ? { status: item.status, cancelRequested: item.cancelRequested } : null,
      followup: tip === null ? followup : null,
      ...(detail.summary.managed && { canReply: tip === null && !!dispatch.canReply?.(detail.summary.managed) }),
      ...(outcome && { outcome }) }, filters);
  }
    // @relation(RF-SW-FLOOR-106, scope=range_end)
  // @relation(RF-SW-FLOOR-107, scope=range_start, role=Implementation)
  function monitor(active: boolean) {
    monitoring = active;
    if (active) watchSessions();
    else {
      clearTimeout(changed);
      changed = undefined;
      watcher?.close();
      watcher = undefined;
    }
  }
  return { snapshot, operate, monitor, async close() {
    closed = true;
    monitor(false);
    await stopHistory?.();
    await Promise.all([followups.close(), index.close()]);
  } };
}
  // @relation(RF-SW-FLOOR-107, scope=range_end)
