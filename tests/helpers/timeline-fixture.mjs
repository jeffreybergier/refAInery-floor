import { mkdir } from 'node:fs/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Store, identity } from '../../source/backend/storage.ts';
import { AgentWorkflow } from '../../source/backend/agent-workflow.ts';
import { enqueue, loadRun } from '../../source/backend/workflow.ts';
import { captureSession } from '../../source/backend/sessions.ts';
import { assistant } from './jsonl.mjs';

export const showcasePrompt = 'Structured JSON Showcase — Synthetic Offline Data\nSimple read-only inline HTML tables, ordered message blocks, separate results, bounded previews and complete JSON payloads. No model calls or production data were used.';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const message = (role, content, extra = {}) => ({ role, content, timestamp: Date.now(), ...extra });
const config = () => ({ schemaVersion: 2, id: identity('config'), rootAgent: 'orchestrator',
  agents: ['orchestrator', 'implementer', 'tester', 'specialist'].map(id => ({
    schemaVersion: 2, id, name: id[0].toUpperCase() + id.slice(1),
    instructions: `Synthetic ${id} instructions. Do not execute tools or contact services; this is a saved UI fixture.`,
    availableTools: ['get_goal', 'update_goal', 'spawn_agent', 'read', 'write', 'edit', 'bash'],
    allowedAgents: ['orchestrator', 'implementer', 'tester', 'specialist'], allowedSkills: [],
    prompts: { firstPrompt: '', firstReply: '', finalAnswer: '', childReview: '' },
  })), skills: [], extensions: [], runtime: { schemaVersion: 1, maxInferenceCalls: 0, promptTimeoutMs: 0 },
  sdkVersion: '1.4.0', toolCatalogVersion: 'refainery-tools-v11',
  models: [{ id: 'default', provider: 'faux', modelId: 'offline-ui-fixture', contextWindow: 250000 }] });

/** Writes real validated workflow journals and native Pi JSONL, not API mocks.
 * Deliberately synthetic: compaction/developer-role/extension examples exercise
 * the reader; they do not claim the normal refAInery runner emits those events.
 */
export async function timelineFixture(root, { interrupted = false, padding = 0 } = {}) {
  const store = new Store(root);
  const request = await enqueue(store, interrupted ? 'Timeline showcase — interrupted synthetic job' : showcasePrompt, 'orchestrator');
  const flow = new AgentWorkflow(store, request, config());
  const sessions = new Map();
  const workspace = store.path('workspaces', request.id);
  await mkdir(workspace, { recursive: true });
  await mkdir(store.path(flow.prefix, 'sessions'), { recursive: true });
  flow.flushSessions = async () => {
    for (const session of sessions.values()) {
      const publication = await captureSession(store, flow.prefix, session);
      if (publication) await flow.recordSession(publication);
    }
  };
  await flow.save();
  function current(id) { return sessions.get(flow.instance(id).sessions.at(-1).sessionId).sessionManager; }
  async function start(id) {
    const n = flow.instance(id).sessions.length + 1;
    const manager = SessionManager.create(workspace, store.path(flow.prefix, 'sessions'));
    const path = `sessions/${id}-${String(n).padStart(3, '0')}.jsonl`;
    manager.setSessionFile(store.path(flow.prefix, path));
    const session = { sessionManager: manager, sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
    sessions.set(session.sessionId, session);
    await flow.startSession(id, session.sessionId, path);
    manager.appendModelChange('faux', 'offline-ui-fixture');
    manager.appendThinkingLevelChange('medium');
    manager.appendMessage(message('system', '', { sections: { preamble: 'Synthetic saved system instructions.', tools: 'Read-only fixture tool declarations.' },
      toolsAdded: ['read', 'write', 'edit', 'bash', 'get_goal', 'spawn_agent'].map((name, index) => ({
        name, description: index === 1 ? '<img src="https://invalid.example/table" onerror="window.fixturePwned=true">'
          : index === 2 ? 'https://invalid.example/fixture' : `Synthetic ${name} tool`,
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        ...(index === 5 ? { availability: 'Synthetic optional column' } : {}),
      })) }));
    manager.appendMessage(message('user', `Controller-generated assignment for ${id}; not a second human request.`));
    manager.appendMessage(assistant(`Starting ${flow.instance(id).title}.`));
    manager.appendMessage(assistant([{ type: 'toolCall', id: 'session-local-call', name: 'read', arguments: { path: 'fixture.txt' } }], 'toolUse'));
    manager.appendMessage(message('toolResult', [{ type: 'text', text: `Session-scoped result for ${id}.` }],
      { toolName: 'read', toolCallId: 'session-local-call', isError: false }));
    await flow.flushSessions();
    return manager;
  }
  async function action(id, name, args) {
    const manager = current(id), callId = identity('call');
    manager.appendMessage(assistant([{ type: 'toolCall', id: callId, name, arguments: args }], 'toolUse'));
    await flow.flushSessions();
    const result = await flow.action(id, manager.getSessionId(), callId, name, args);
    manager.appendMessage(message('toolResult', [{ type: 'text', text: JSON.stringify(result) }],
      { toolName: name, toolCallId: callId, isError: false }));
    await flow.flushSessions();
    return result;
  }
  async function finish(id, body) {
    current(id).appendMessage(assistant(body)); await flow.flushSessions();
    await flow.settle(id, body, 'final-response');
  }
  const rootId = flow.state.rootAgentId;
  const manager = await start(rootId);
  if (interrupted) {
    manager.appendMessage(assistant([{ type: 'toolCall', id: 'unfinished-call', name: 'bash', arguments: { command: 'synthetic unfinished work' } }], 'toolUse'));
    manager.appendMessage({ ...assistant('Interrupted partial response.', 'aborted'), errorMessage: 'Synthetic cancellation; no work was executed.' });
    await flow.flushSessions();
    await flow.interrupt('Synthetic interrupted run for the attention-state UI.');
    const run = await loadRun(store, flow.state.runId);
    await store.save(`${flow.prefix}/metadata.json`, { schemaVersion: 1, isArchived: true,
      archivedAt: new Date().toISOString(), journalHash: run.journal.hash });
    return { store, flow, request };
  }
  const original = manager.appendMessage(message('user', 'Actual user-role text example: <script>window.fixturePwned = true</script>'));
  manager.appendMessage(message('developer', 'Synthetic extended developer-role record. Pi normally records system instructions instead.'));
  manager.appendMessage(assistant([
    { type: 'thinking', thinking: 'Synthetic visible reasoning: verify the shape before rendering it.', thinkingSignature: 'opaque-fixture-signature' },
    { type: 'text', text: 'Agent text remains in the order recorded, including interleaved reasoning and tool calls.' },
    { type: 'thinking', thinking: 'DO NOT DISPLAY REDACTED FIXTURE TEXT', redacted: true, thinkingSignature: 'encrypted-fixture-payload' },
    { type: 'toolCall', id: 'fixture-read', name: 'read', arguments: { path: 'example.txt' } },
    { type: 'text', text: 'This text is still in the same assistant record, between two tool calls.' },
    { type: 'toolCall', id: 'fixture-command', name: 'bash', arguments: { command: 'printf "second tool in one message"' } },
  ], 'toolUse'));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'Example file contents.\n<script>window.fixturePwned = true</script>' },
    { type: 'image', mimeType: 'image/png', data: png }], { toolName: 'read', toolCallId: 'fixture-read', isError: false,
    details: { description: 'Tool-specific structured data' }, usage: assistant('').usage,
    nestedCalls: { complete: true, calls: [{ id: 'nested-1', name: 'file_stat', arguments: { path: 'example.txt' }, status: 'ok', durationMs: 3 }] } }));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'second tool in one message' }],
    { toolName: 'bash', toolCallId: 'fixture-command', isError: false }));
  manager.appendMessage(assistant([
    { type: 'toolCall', id: 'batch-read', name: 'read', arguments: { path: 'batch.txt' } },
    { type: 'thinking', thinking: 'Reasoning between two calls stays in its recorded position.' },
    { type: 'toolCall', id: 'batch-bash', name: 'bash', arguments: { command: 'printf "batch result"' } },
  ], 'toolUse'));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'Batch file contents.' }],
    { toolName: 'read', toolCallId: 'batch-read', isError: false }));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'batch result\n\n' }],
    { toolName: 'bash', toolCallId: 'batch-bash', isError: false }));
  manager.appendMessage({ ...assistant([
    { type: 'thinking', thinking: 'Failure reasoning is retained for Details, not the error override.' },
    { type: 'toolCall', id: 'call-record-error', name: 'bash', arguments: { command: 'synthetic call record failure' } },
  ], 'error'),
    errorMessage: 'Synthetic failure after a recorded tool call; no result was saved.' });
  manager.appendMessage(assistant([{ type: 'toolCall', id: 'fixture-error', name: 'bash', arguments: { command: 'synthetic failure' } }], 'toolUse'));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'Synthetic error: file not found.' }], { toolName: 'bash', toolCallId: 'fixture-error', isError: true }));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'Historical result with no recorded matching call.' }], { toolName: 'unknown', toolCallId: 'orphan-result', isError: false }));
  manager.appendMessage(message('user', [
    { type: 'text', text: 'Inline raster attachment example.' }, { type: 'image', mimeType: 'image/png', data: png },
    { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIj48L3N2Zz4=' },
  ]));
  manager.appendMessage(message('bashExecution', undefined, { command: 'printf "offline shell example"', output: 'offline shell example\n',
    exitCode: 0, cancelled: false, truncated: true, fullOutputPath: '/not-web-served/output.txt', excludeFromContext: true }));
  manager.appendMessage(message('bashExecution', undefined, { command: 'synthetic cancelled shell', output: 'Partial output', exitCode: undefined, cancelled: true, truncated: false }));
  manager.appendCustomMessageEntry('fixture-visible', 'Visible extension message.', true, { origin: 'fixture' });
  manager.appendCustomMessageEntry('fixture-hidden', 'Retained context message hidden in the terminal.', false);
  manager.appendMessage(message('custom', 'Custom-role message.', { customType: 'fixture-role', display: true }));
  manager.appendCustomEntry('fixture-state', { progress: 3, html: '<img src="https://invalid.example/pixel" onerror="window.fixturePwned=true">' });
  manager.appendMessage(message('future-role', [{ type: 'future-content', payload: 'Unknown roles and blocks remain inspectable.' }]));
  manager.appendMessage({ ...assistant('Response length example.', 'length'), thinkingLevel: 'high', diagnostics: [{ type: 'fixture', message: 'Recorded diagnostic example' }] });
  manager.appendMessage({ ...assistant('', 'error'), errorMessage: 'Synthetic provider error.' });
  manager.appendMessage({ ...assistant('', 'deferred'), deferred: { provider: 'fixture', modelId: 'fixture', api: 'fixture', id: 'deferred-demo' } });
  manager.appendUsage('cache_warm', 'faux', 'offline-ui-fixture', assistant('').usage, 'Synthetic usage only; no billable calls.');
  manager.appendUsage('future-operation', 'faux', 'offline-ui-fixture', assistant('').usage);
  manager.appendLabelChange(original, 'Original input');
  manager.appendSessionInfo('Synthetic Pi event gallery');
  manager.appendContextEdit(original, { content: 'Replacement affects model context, not raw history.' });
  manager.appendContextEdit(original, null);
  manager.appendCompaction('Synthetic imported compaction record. Current agents use native compaction; this fixture also retains legacy rollover history.', original, 50000);
  manager.branchWithSummary(original, 'Alternative branch example; original events remain visible as off-branch history.');
  manager.appendMessage(message('system', '', { sections: { tools: null, guidance: 'A later prompt section patch.' }, toolsRemoved: [{ name: 'read' }] }));
  manager.appendMessage(assistant('Continuing on the active branch.'));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: 'A reused call ID must not link to an abandoned sibling branch.' }],
    { toolName: 'read', toolCallId: 'fixture-read', isError: false }));
  manager.appendMessage(message('user', 'Long controller prompt example. '.repeat(100)));
  manager.appendMessage(message('toolResult', [{ type: 'text', text: JSON.stringify({
    example: 'JSON preview fixture', text: '🧪'.repeat(1700), count: 42,
    enabled: true, missing: null, html: '<img src="https://invalid.example/json" onerror="window.fixturePwned=true">',
  }) }], { toolName: 'fixture-json', toolCallId: 'json-preview-result', isError: false }));
  manager.appendMessage(assistant('Long agent response example. '.repeat(100)));
  manager.appendMessage(assistant('Multiline preview example.\nSecond line.\nThird line.\nFourth line.\nFifth line.\nSixth line.\nSeventh line.'));
  manager.appendMessage(assistant('Exactly five lines.\nSecond.\nThird.\nFourth.\nFifth.'));
  manager.appendMessage(assistant('Whitespace padding preview.\n\n\n\n\n\n    '));
  manager.appendMessage(assistant('Responsive wrapping example. ' + 'This line wraps differently on a narrow screen. '.repeat(6)));
  for (let i = 0; i < padding; i++) manager.appendMessage(assistant(`Pagination item ${i + 1}.`));
  await flow.flushSessions();
  async function delegate(parentId, definition, depth) {
    const result = await action(parentId, 'spawn_agent', { agent: definition, title: `Depth ${depth} verification`,
      task: 'Synthetic nested delegation.' });
    await flow.dispatch();
    const id = result.agentID;
    const child = await start(id);
    child.appendMessage(assistant(`Depth ${depth}: same neutral palette, distinct instance label.`));
    await flow.flushSessions();
    if (depth < 5) await delegate(id, depth === 1 ? 'tester' : 'specialist', depth + 1);
    current(id).appendMessage(message('user', 'Controller review prompt after the child returned.'));
    if (depth === 1) {
      current(id).appendMessage(assistant('Synthetic context handover; continue this same agent.'));
      await flow.flushSessions();
      await flow.settle(id, 'Preserve the task and continue in conversation two.', 'context-limit');
      const continued = await start(id);
      continued.appendMessage(assistant('Same instance, new conversation after context rollover.'));
      await flow.flushSessions();
    }
    await finish(id, `Depth ${depth} verification complete.`);
  }
  await delegate(rootId, 'implementer', 1);
  current(rootId).appendMessage(message('user', 'Controller review: the implementation and nested checks returned.'));
  await flow.flushSessions();
  // A second invocation of an existing definition is a different instance.
  const sibling = await action(rootId, 'spawn_agent', { agent: 'tester', title: 'Independent final review',
    task: 'Verify the synthetic gallery.' });
  await flow.dispatch(); await start(sibling.agentID); await finish(sibling.agentID, 'Independent review passed.');
  await action(rootId, 'update_goal', { status: 'complete' });
  await finish(rootId, 'Synthetic gallery complete. No tools, model calls or live services were executed.');
  return { store, flow, request };
}
