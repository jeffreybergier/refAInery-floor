import { currentJsonlFixture } from './current-run.mjs';

/** Current saved-run fixture: one root agent conversation, no live tools. */
export async function jsonlFixture(root, content = 'Fixture request') {
  const { store, flow, manager, session, userId, publish } = await currentJsonlFixture(root, content);
  return { store, flow, manager, session, userId, publish };
}
export function assistant(content, stopReason = 'stop') {
  return { role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    api: 'faux', provider: 'faux', model: 'fixture', stopReason, timestamp: Date.now(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
