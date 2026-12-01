// Loaded only by the crash-boundary host test, never by the service itself.
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { RequestDispatcher } from '../../source/backend/web-dispatch.ts';

const { REFAINERY_TEST_DATABASE: database, REFAINERY_TEST_ABORT_RECORD: record } = process.env;
if (!database || !record) throw new Error('Cancellation observation requires isolated fixture paths');

const cancel = RequestDispatcher.prototype.cancel;
RequestDispatcher.prototype.cancel = async function (requestId) {
  const abort = AbortController.prototype.abort;
  try {
    AbortController.prototype.abort = function () {
      // Observe the committed row on a separate connection at the first abort
      // initiated by cancel(), before delivering that signal to the worker.
      const reader = new DatabaseSync(database, { readOnly: true });
      try {
        const row = reader.prepare('SELECT status, cancel_requested FROM requests WHERE id = ?').get(requestId);
        writeFileSync(record, JSON.stringify({ requestId, ...row }), { flag: 'wx' });
      } finally { reader.close(); }
      process.kill(process.pid, 'SIGKILL');
    };
    return await cancel.call(this, requestId);
  } finally {
    AbortController.prototype.abort = abort;
  }
};
