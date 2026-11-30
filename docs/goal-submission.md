# Submitting goals

Open **Submit Goal** above the Pi session list, enter a goal, and choose a root
agent and priority. The service saves the exact text, root, priority and source
key to SQLite before acknowledging intake. While providers are busy, queued
work appears in **Active Goals**, not in the Pi session list. Use **Cancel**
there for queued or running work. A session appears only once Pi persists it.

`GET /api/agents` returns eligible `{id, name}` entries and a default `rootAgent`.
Eligible roots are selected by the catalog, have `get_goal` and `update_goal`,
and can delegate only to valid children. Intake rechecks eligibility. Loading
the catalog or viewing a Pi session does not prompt a model.

`POST /api/requests` accepts a `prompt`, optional `rootAgent`, `priority`, and
`sourceRequestId`. Mutations require a matching Host/Origin and the submission
header. Retrying with the same source key and input returns the accepted
request rather than queuing another one. `GET /api/requests` lists active goals;
`GET /api/requests/<id>` reads a known request's status. `POST /api/requests/<id>/cancel`
records cancellation before aborting execution. Interrupted work is not replayed.

The local CLI has the same durable intake semantics; see the [README](../README.md).
Offline coverage is in `tests/web-requests.test.mjs`, `tests/host-pi.mjs` and
`tests/browser-sessions.mjs`.
