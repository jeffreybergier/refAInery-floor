import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { writeGuidance } from './guidance.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { stringify } from 'yaml';
import { RequestDispatcher } from '../../source/backend/web-dispatch.ts';

export const deferred = () => {
  let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
export async function until(check, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error('Timed out waiting for offline workshop'); await delay(5); }
}
export const tool = (name, args) => ({ name, args });
export const complete = report => tool('update_goal', { status: 'complete', report });
export const hasCall = (body, name) => body.messages.some(m => m.role === 'assistant' && m.tool_calls?.some(t => t.function?.name === name));

/** Real Pi, real native tools, fake HTTP inference. Every network request stays
 * on a loopback fixture. No SDK monkeypatches or production credentials needed.
 */
export async function workshop(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'refainery-scheduled-'));
  const config = join(root, 'config'), storage = join(root, 'storage'), workspace = join(root, 'workspace');
  await mkdir(join(config, 'agents'), { recursive: true });
  const calls = []; let active = 0, peak = 0, serial = 0;
  // An assertion local to this offline fixture, not a production network policy.
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== '127.0.0.1') throw new Error('Offline inference fixture attempted non-loopback fetch');
    return nativeFetch(input, init);
  });
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const call = { body, path: req.url, headers: req.headers, number: ++serial, text: JSON.stringify(body.messages ?? body.input ?? body.contents) };
    calls.push(call); active++; peak = Math.max(peak, active);
    let counted = true;
    res.once('close', () => { if (counted) { counted = false; active--; } });
    try {
      const result = await (options.respond?.(call) ?? complete('Offline verification complete.'));
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const id = `chatcmpl-${call.number}`;
      const adapter = providerConfig.providers.find(p => req.url.startsWith(`/${p.id}/`))?.adapter;
      if (adapter === 'anthropic-messages') {
        const frame = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
        frame({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model,
          content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
        frame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tool-${call.number}`, name: result.name, input: {} } });
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(result.args) } });
        frame({ type: 'content_block_stop', index: 0 });
        frame({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
        frame({ type: 'message_stop' }); res.end(); return;
      }
      if (adapter === 'google-generative-ai') {
        res.end(`data: ${JSON.stringify({ candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model',
          parts: [{ functionCall: { name: result.name, args: result.args } }] } }],
          responseId: id, modelVersion: 'model', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } })}\n\n`);
        return;
      }
      if (adapter === 'openai-responses') {
        let sequence = 0;
        const frame = data => res.write(`event: ${data.type}\ndata: ${JSON.stringify({ sequence_number: ++sequence, ...data })}\n\n`);
        const response = { id, object: 'response', model: body.model, status: 'in_progress', output: [] };
        const item = { id: `fc-${call.number}`, call_id: `call-${call.number}`, type: 'function_call', name: result.name, arguments: '' };
        frame({ type: 'response.created', response });
        frame({ type: 'response.output_item.added', output_index: 0, item });
        frame({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: JSON.stringify(result.args) });
        frame({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: JSON.stringify(result.args) });
        const finished = { ...item, arguments: JSON.stringify(result.args), status: 'completed' };
        frame({ type: 'response.output_item.done', output_index: 0, item: finished });
        frame({ type: 'response.completed', response: { ...response, status: 'completed', output: [finished],
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
        res.end(); return;
      }
      const delta = result.text !== undefined ? { role: 'assistant', content: result.text } : {
        role: 'assistant', tool_calls: (Array.isArray(result) ? result : [result]).map((part, index) => ({
          index, id: `tool-${call.number}-${index}`, type: 'function', function: { name: part.name, arguments: JSON.stringify(part.args) },
        })),
      };
      const frame = data => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, ...data })}\n\n`);
      frame({ choices: [{ index: 0, delta, finish_reason: null }] });
      call.streaming = true;
      if (result.finish) await result.finish;
      frame({ choices: [{ index: 0, delta: {}, finish_reason: result.text !== undefined ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      res.end('data: [DONE]\n\n');
    } catch { if (!res.destroyed) { res.writeHead(500); res.end('Offline fixture failure'); } }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const provider = (id, allowedSimultaneousSessions = 1) => ({ id, name: id, adapter: 'openai-completions',
    baseUrl: `${baseUrl}/${id}/v1`, allowedSimultaneousSessions, auth: { type: 'none' },
    models: [{ id: 'model', contextWindow: 131072, maxOutputTokens: 4096, tools: true, pricing: null }] });
  const providers = options.providers?.(provider) ?? [provider('p', options.capacity ?? 1)];
  const providerConfig = { schemaVersion: 1, defaultModel: { provider: providers[0].id, model: 'model' },
    compactionReserveTokens: 1024, scheduler: { toolWaitYieldMs: 10, userInteractiveAllowsYielding: true, ...options.scheduler }, providers };
  await writeFile(join(config, 'providers.json'), JSON.stringify(providerConfig));
  const definitions = options.agents ?? [{ id: 'orchestrator', allowedAgents: [] }];
  await writeGuidance(config);
  await writeFile(join(config, 'agents.json'), JSON.stringify({ schemaVersion: 3, rootAgent: 'orchestrator', agents: definitions.map(a => a.id) }));
  for (const definition of definitions) {
    await writeFile(join(config, 'agents', `${definition.id}.yaml`), stringify({ schemaVersion: 3,
      id: definition.id, name: definition.id, extends: 'builtin:agent', instructions: `You are ${definition.id}.`,
      availableTools: ['get_goal', 'update_goal', 'read', 'write', 'bash', ...(definition.allowedAgents?.length ? ['spawn_agent'] : [])],
      prompts: { firstPrompt: { text: 'Complete the assigned goal.', tools: ['get_goal'] } }, ...definition }));
  }
  const errors = [];
  const dispatcherOptions = { config, storage, workspace, git: false, configureTools: false,
    onError: error => errors.push(error), ...options.dispatcher };
  if (dispatcherOptions.git) {
    await mkdir(storage, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: storage });
    execFileSync('git', ['-c', 'user.name=Strappy', '-c', 'user.email=strappy@jeffburg.com',
      'commit', '--allow-empty', '-qm', 'test: initialize offline storage'], { cwd: storage });
  }
  const dispatcher = new RequestDispatcher('prod', dispatcherOptions);
  t.after(async () => {
    await dispatcher.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  if (options.authorize !== false) await dispatcher.enable({ GITHUB_TOKEN: 'offline-github', ...options.credentials });
  return { root, config, storage, workspace, providerConfig, dispatcherOptions, dispatcher, calls, errors,
    get peak() { return peak; }, get active() { return active; },
    async settle() {
      await until(() => !dispatcher.busy(), 20000);
      if (dispatcher.snapshot().halted) throw new AggregateError(errors, 'Offline coordinator halted');
      return dispatcher.snapshot();
    } };
}
