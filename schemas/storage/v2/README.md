# Storage v2: native sessions and a workflow journal

Legacy-personality runs use this format; catalog runs use storage v3. There is
no v1 runtime reader or migration. Tool protocol v11 omits `plan`, `plans`,
decision `plan`, and attempt `planRevision` fields and creates no plan documents.
Plan-related descriptions below apply only to historical records, which remain
readable. `update_goal` and durable finalization remain unchanged.
`../v1/request.schema.json` still defines immutable intake. The historical v1
checkpoint schema and design fixtures are not runtime storage.

```text
<test|prod>/
  requests/<request-id>.json
  registry/{snapshots/,status.json}
  runs/<run-id>/
    config/frozen.json
    config/extensions/{workflow,web-search,skills}.ts
    workflow.jsonl
    metadata.json                       # Optional immutable archive marker
    sessions/orchestrator.jsonl
    sessions/orchestrator-002.jsonl       # Optional context-limit successor
    sessions/task-001-attempt-001.jsonl
    pi-private/                         # Runtime scratch, not published to Git
  workspaces/<request-id>/              # Worker scratch, not published to Git
```

The frozen configuration is written once before the first checkpoint. Its model
records include resolved `contextWindow` and `compactionReserveTokens` for new
runs; historical records may omit the reserve. The window is model/provider
configuration, not a hard-coded capacity or output-token budget. Pi's threshold
notification requests a worker or orchestrator handoff while actual compaction is cancelled.
The native session preserves a `refainery-context-handback` custom audit entry
and the exact system-role handoff instruction; it contains no compaction summary. There are
no numbered checkpoint files, per-inference directories, required HTML exports,
physical plan/handover files, or separate sandbox JSON files. A plan/handover's
`plans/000001.md` / `handovers/<attempt-id>.md` identifier is a **virtual document
key**, not a filesystem path. Its accepted text is in the workflow journal.

## Ownership

Pi 1.4.0 owns native v3 session JSONL, including the full `id`/`parentId` tree.
refAInery never replaces it with `exportToJsonl()` (an active-branch export), nor
with the compacted model context. Session headers, opaque provider fields,
custom entries, compaction records, and abandoned branches are preserved.

The workflow journal owns control state: request/task/attempt linkage, dispatch
intent, exact observed execution boundaries, accepted plans/handovers, review
state, receipts, final outcomes, interruption, and supplemental inference
accounting. A model's proposed tool call is not proof of an applied action.

`state.schema.json` validates the **materialized state**, not a physical file.
The API's `checkpoints` array contains only the current projection; `history`
contains small checkpoint summaries. The reader rebuilds both from the journal.
This compatibility of presentation shapes is not storage migration.

## Goal protocol compatibility

New runs freeze `toolCatalogVersion: refainery-tools-v7` and require a `goal`
object in control state: `{objective, status}`. Intake copies the original
request prompt exactly; validation forbids changing the objective or reverting
a terminal goal status. Status begins `active` and may become `complete`,
`blocked`, or `paused`. Request records, IDs, and workspace paths are unchanged.

`update_goal` persists the status decision before the final customer response.
The run is not completed until that summary and native session are durable.
A later provider/publication error can therefore leave a decided goal inside an
interrupted run; the run boundary is authoritative for successful finalization.
Blocked/paused runs use their explicit status with phase `waiting-for-user` and
no end timestamp; they remain unfinished and block intake until recovery/archive.

Workers hand back clean nonempty final responses, not completion tool calls.
Their stop reason is harness-owned `final-response` or `context-limit`, while
review state remains independent. Plans use structured tool arguments rendered
as Markdown revisions. Handover/summary capture adds no 64-KiB output ceiling.

The initial orchestrator goal call/result pair is persisted native history with
provider `refainery`, model `seeded-get-goal`, zero usage, and a provenance custom
entry. It reads actual goal state without producing an inference or mutation
receipt. Original history remains intact and the seed is not repeated on review.

Earlier v2 catalog versions can omit `goal` and retain their original tool names,
stop reasons, request outcomes and snapshots. The reader does not execute those
old extensions or rewrite them into the new protocol. New execution rejects old
tool names; no migration or automatic replay is introduced.

## Orchestrator conversation history

New execution stores ordered `orchestrator.sessions` records with native identity,
path, transcript publication state, start/end times, stop reason and optional
handover document key. Every turn carries its `sessionId`. The root
`orchestrator.sessionId`, `sessionPath` and `transcript` project the latest
conversation for existing consumers. Old single-session runs omit `sessions`
and turn linkage; readers use their original root identity without migration.

A context-limit response is recorded in `handovers/orchestrator-001.md` (a virtual
journal document), with session/turn stop reason `context-limit` and phase
`rotating-orchestrator`. This checkpoint must publish before the successor is
created. Retired records are immutable; subsequent checkpoints may only append a
new conversation after a saved context-limit predecessor. Publications and
inference identity checks include every conversation, not only the current root.
The current conversation ends as `final-response` on durable goal finalization or
`interrupted` on failure; a failure after a durable handoff leaves that closed
predecessor unchanged. Goal status and customer summary never come from rotation.

Replacement sessions use numbered native paths and get their own seeded get_goal
exchange before first inference, but ordinary worker-review turns do not reseed.
The authoritative continuation snapshot includes the current goal/plan, tasks,
decisions, pending action and latest worker handover. Prior orchestrator notes
are a separate JSON field, not control state. Run-wide inference accounting and
the logical planning phase's optional deadline do not reset. The viewer binds
turn links and handovers to their actual conversation and lists all conversations.

## Archive metadata

The optional `runs/<run-id>/metadata.json` is operator-owned metadata, separate
from execution history. It has exactly `schemaVersion: 1`, `isArchived: true`,
`archivedAt` (timestamp), and `journalHash` (the inspected final event hash).
Absence projects as `{schemaVersion: 1, isArchived: false}`. Malformed metadata
or a non-regular metadata file fails closed. Readers expose this as each run's
`metadata`; archived runs remain visible with their original outcome.

`archive --run-id ...` acquires the environment writer lock, validates the full
run and published sessions, refuses running executions/incomplete journals,
and publishes this immutable marker. It never changes workflow/session bytes.
Archived runs no longer block intake, but changed journals or corruption still
do. The marker is bound to the journal hash; there is no unarchive/replay path.
Production archives publish only the marker in a scoped local Git commit.
Publication failure preserves the writer lock. Existing locks are never cleared.

## Journal protocol

Each event has these exact fields:

```text
schemaVersion: 2
sequence: positive integer, consecutive within this run
at: UTC ISO timestamp
type: checkpoint | document | inference | session | execution | sandbox
data: event-specific object
previous: preceding event hash, or null for the first event
hash: SHA-256 of JSON.stringify(all preceding fields in the order above)
```

An event is followed by a separate LF-terminated commit marker:

```json
{"type":"commit","sequence":1,"hash":"<matching event SHA-256>"}
```

The writer appends the event, **fsyncs it**, then appends its marker and fsyncs
again before returning. A reader seeing the marker therefore knows the event
body was already synced, even if it caught the marker's final sync in flight.
The first event+marker is published atomically after syncing the new file.
Directory entries are synced too. Hashes detect accidental corruption and
reordering; they are not signatures or protection against an authorized writer.

The reader splits on LF only, not Unicode line/paragraph separators. It ignores
an incomplete or unmarked tail **but reports it explicitly** and blocks new
dispatch. Complete malformed records, bad markers, sequence gaps, mismatched
hashes, changed configuration, and missing/corrupt published session data fail
closed. It never silently selects an older healthy checkpoint. Recovery remains
an explicit operator procedure; no repair, truncation, stale-lock deletion, or
automatic action replay is implemented.

Event data:

- `checkpoint`: `{configurationHash, changes}`. The configuration hash binds the
  independently frozen JSON value. Changes are `{path: string[], value}` sets
  against the preceding projection excluding `configuration`. New array items
  are appended by index; unchanged history/configuration is not recopied. The
  first checkpoint sets the complete initial state. Each projected checkpoint
  passes schema and semantic validation before publication and during reads.
- `document`: `{path, text}`. An immutable accepted Markdown document. Only keys
  referenced by the projected state are exposed to the UI.
- `inference`: The existing typed accounting record: revision 1 records intent
  before dispatch; revision 2 records the outcome before tools execute. IDs,
  session identity, requested model and registry provenance cannot change.
  Provider-reported identity/cost, registry prices, and Pi-normalized usage stay
  distinct. Missing provider observations stay unknown. Seeded assistant replies
  are not inference calls. No raw credential-bearing provider payload is saved.
- `session`: `{path, sessionId, bytes, sha256, leafId, entries}` publishes a synced
  native-file prefix and active leaf. A later publication must preserve all
  previously published bytes. `entries` excludes the Pi header. This metadata
  does not alter the native file or fabricate an active-leaf entry in downloads.
- `execution`: `{mode: "shared-container", tools: "pi-built-in", workspace}`
  records the native-tools execution model and actual cwd once for new runs.
- `sandbox`: Historical separate-worker image/workspace provenance. Old records
  remain readable; new runs do not emit this event. A run cannot contain both.

One writer owns a run. Journal writes are serialized and a write failure poisons
subsequent writes. Workflow publication failures prohibit later actions, even if
some of the failed boundary's bytes reached disk. A poisoned workflow retains
its environment writer lock after teardown, including when a final-looking
checkpoint reached disk but Git publication failed. This blocks the next process
until an operator reconciles that uncertain boundary. Never infer worker liveness
or permission to dispatch from the last saved phase alone.

## Persistence boundaries

Pi's public `session.subscribe(message_end)` callback runs before its session
manager appends the message, and does not await listener promises. Persistence
uses the lower-level **awaited** agent subscription, registered after Pi's own
handler, and explicit awaited runner boundaries instead.

Before model dispatch, refAInery publishes the native prompt prefix and inference
intent. Before tools run, it publishes the completed assistant message and
inference outcome. After each Pi turn it publishes all tool results. It also
flushes sessions at control checkpoints and on normal/error prompt teardown.
Native files can contain additional unpublished bytes; the UI never serves them.
A worker's final transcript must be published and its Pi session disposed before
review resumes. The shared container is not stopped at an assignment boundary. HTML generation is not a workflow success condition.

## Git publication

The shared app container mounts the entire storage repository read/write at
`/storage-repo`. Server, controller, and native agent tools can all access it.
Storage and Git history are not isolated from agents; this is an explicit trusted
workshop tradeoff. The production runner checks for an initialized repository
with an attached branch before accepting intake.

Each control checkpoint commits an explicit allowlist: that run's journal,
frozen configuration/extensions, published native sessions, original request,
and immutable registry snapshots referenced by its inference records. Mutable
registry status, workspaces, private files, arbitrary untracked files, and other
runs are excluded. Pi turn/inference events update the viewer without forcing a
Git commit. Production commit failure stops dispatch and requires inspection.

Publication uses a private Git index and a repository-scoped publisher lock.
Unrelated staged and unstaged work is preserved; operator-staged managed paths
are rejected. Owned index paths are reconciled after a commit. Repository hooks
and commit signing are disabled for these automated commits, without changing
repository/global configuration. Author and committer are
`Strappy <strappy@jeffburg.com>`. Messages use `chore(storage): ...`.
There is **no push**, remote access, automatic Git initialization, or stale-lock
reclamation. The local fsync'd journal remains the dispatch safety boundary;
Git is checkpoint history, not an execution replay engine. Generated interactive
test records remain ignored; Git tests use disposable repositories.

## Viewer and API

`/sessions/<run-id>/<session-id>` is the native viewer. Referenced sessions use
`/api/v2/sessions/<run-id>/<session-id>` with `offset`, `limit` (1–200), and optional
`revision` (published prefix SHA-256). A changed revision returns 409 so a client
can discard a partial page batch. A referenced `/download` suffix returns the
exact published native JSONL as an attachment. Arbitrary paths, workspace files,
and private files are not routes. Downloads can contain sensitive conversation
and tool data; review before sharing.

The viewer loads bounded entry pages and polls incremental entries every two
seconds. The dashboard polls the same shared saved records, so runner and server
can remain separate processes. This is completed-message/turn progress, **not
per-token streaming or a heartbeat**. Raw-history rendering does not apply
context edits to old displayed messages. Active branch is the default; all
branches, system messages, and thinking content are explicit controls. Unknown
entry/content types remain inspectable rather than disappearing.

Markdown is lexed by the pinned Pi vendor parser and rendered through an explicit
DOM-node allowlist, never `innerHTML`. Raw HTML is text, unsafe links are inert,
Markdown images do not make network requests, and inline session images permit
only selected raster data formats. Tool content/details are escaped text. Static
HTML download is generated on demand from the visible safe DOM, without scripts;
it is a convenience view, not canonical storage or a byte-for-byte Pi export.

## Validation

Run `python3 refinery.py test check`. Coverage includes real Pi lifecycle ordering,
turn publication before overall completion, intent/result failure barriers,
concurrent journal appends, commit markers and torn tails, corruption, tree
preservation, bounded/revision-pinned reads, safe browser rendering, live polling,
Git staging isolation, native-tool workflows, and historical sandbox readability. Every Git checkpoint from a
scripted run is independently reconstructed and validated. No paid model calls
or native power-loss guarantees are established by these offline tests.
