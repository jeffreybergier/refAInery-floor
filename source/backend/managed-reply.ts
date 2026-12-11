import type { PiSessionIndex } from './pi-session-index.ts';
import { requireText } from './storage.ts';
import { SubmissionError, type WebDispatch } from './web-dispatch.ts';

export async function acceptManagedReply(dispatch: WebDispatch, index: PiSessionIndex, key: string, body: unknown) {
  const invalid = () => new SubmissionError(400, 'A managed reply requires an operation identifier and message.');
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 2) throw invalid();
  const { operationId, message } = body as { operationId?: unknown; message?: unknown };
  if (typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(operationId)) throw invalid();
  let text: string;
  try { text = requireText(message); } catch { throw invalid(); }
  if (!dispatch.replyCommand) throw new SubmissionError(503, 'Managed replies are unavailable.');
  return dispatch.replayReply?.(key, operationId, text) ??
    dispatch.replyCommand(key, operationId, text, await index.managedReplyTarget(key));
}
