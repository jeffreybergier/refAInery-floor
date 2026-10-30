# refAInery — working specification

**Current implementation:** [config-defined agent trees](docs/agent-trees.md)
uses one agent runtime, request-selected roots, and sequential nested delegation.
The [README](README.md) and [storage v3 contract](schemas/storage/v3/README.md)
supersede the two-role workflow, old UI routes, and earlier storage assumptions
below. Existing run migration is not required.

**Historical specification updated:** 2026-10-25

This document covers the previews, agreed workflow, and first supervised Pi
milestone. `docs/supervised-milestone.md` specifies the implemented backend's
narrower operational limits, file layout, launch commands, and unverified coverage.
It is not a roadmap for a larger agent platform.

## 0. Current environment contract

All application, Pi, tool, automated-test and browser execution runs in Docker.
`refinery.py test|prod` is the host launcher, not a host Node implementation.
Each environment reads the corresponding `test/` or `prod/` directory in both
sibling repositories. There are no ordinary config/storage-root overrides or
backend-enable switches. Test uses real Pi with its faux provider, scripted
text/tool calls and a local catalog; no 1Password or OpenRouter calls. Production
uses OpenRouter; only explicit execution retrieves the API key from 1Password.
Model selection lives in the selected config directory's `model.json`.

Both environments use the same workflow/storage schemas and saved-record reader.
The dashboard's `/v2` route redirects to `/v1`. Historical UI fixtures described
below are retained only for regression checks; V1 fixtures moved into
`refAInery-storage/test/legacy/v1/`. Executable extensions and their tests moved
from configuration into the app's `source/extensions/` and `tests/`.

Use `python3 refinery.py test build`, `test run`, `test serve`, `test check`, and
`test reset`; use `prod run --prompt-file request.md` for paid execution and
`prod serve` for viewing. Generated check records are disposable and separate
from interactive test runs. Existing worker isolation and workflow limits remain;
no additional environment enforcement was introduced. Existing scratch artifacts
under `build/` are preserved, not another supported environment.

This section and README supersede the historical preview setup below.

## 1. Historical web previews (retained regression coverage)

refAInery is a Node.js/TypeScript application with a dark Bootstrap dashboard.
Its offline previews display fictional fixtures. The opt-in supervised backend
now executes a real request with sequential workers, persists the workflow, and feeds v1.
It does not yet automatically drain the queue or resume interrupted work.

`/` redirects to `/v1`. `/v1` presents the full agreed workflow below; `/v2`
preserves the original execution-oriented test dashboard. Both remain read-only.

### V1 workflow dashboard

V1 retains the shared wall-clock timeline, selection, keyboard navigation,
zoom/history controls, and fixed-height inspector. Its fictional work follows
one active run and one subagent at a time, with orchestrator planning/review
turns between assignments. Pending tasks are inspected without execution bars;
queued requests remain outside the execution timeline.

The page displays request intake, separate FIFO queue membership, run status and
phase, latest-checkpoint-derived metrics, attempt history and interruption/retry
reasons, separate execution/review outcomes, applied orchestrator decisions,
Markdown plans/handovers, session identities, export references, and frozen model
configuration. The outcome ring measures accepted/rejected attempt handovers,
not correctness or original-request completion. An accepted context-limit
handover is still partial progress. The orchestrator's shared export is linked
only after run end, never generated for individual turns.

The request fixtures now live in `refAInery-storage/test/legacy/v1/requests-v1.json`.
Separate `refAInery-storage/test/legacy/v1/workflow-v1.json` records model the agreed queue,
configuration, run, checkpoint, task, attempt, and review concepts. The exact
record shapes, observed execution/turn times, review times, checkpoint times,
display labels, and export-state encoding are **provisional fixture conventions**,
not finalized production schemas. Checkpoint-save times are never substituted
for execution times. Every illustrated snapshot is complete, but the fixture
shows selected milestones rather than an exhaustive production transition log.
See `refAInery-storage/test/legacy/v1/README.md` for the precise preview contract.

The latest validated snapshot drives each run; repeated attempts in earlier
snapshots are not double-counted. The inspector exposes earlier snapshots.
Run-relative sample Markdown, HTML, and labeled session placeholders live under
`refAInery-storage/test/legacy/v1/workflow-v1/`; none are real Pi files or exports. Referenced
Markdown/HTML can be served in test mode; sessions are not served. HTML remains
script-free and sandboxed; Markdown is rendered as text.

Only genuinely undefined data remains unavailable: token history/usage, live
activity/heartbeat, factory stop/idle control, general output-artifact inventory,
and tool policy. Configured context capacity is not measured usage.

`/api/v1/preview` validates bundled requests, all workflow snapshots, frozen
configuration, sequential execution, handback/review boundaries, FIFO linkage,
and referenced files at refresh and test startup. Invalid data or missing files
clear stale displays; there is no rollback to an earlier checkpoint. This is
fixture validation, not production persistence, orchestration, or recovery.
Production mode loads neither set of fixtures.

### Preserved v2 dashboard

The v2 dashboard has three sections:

- **Factory Operations:** simulated factory state, execution/queue counts,
  subagent outcomes, and input/output token history.
- **Factory Floor:** a shared wall-clock timeline with lanes per run, execution
  bars, zoom/history navigation, and a fixed-height selection inspector.
  Orchestrators and subagents are labeled separately. Unstarted tasks appear in
  the inspector, not as past executions. Selection and navigation survive valid
  fixture refreshes.
- **Factory Specification:** agent definitions from the configuration fixtures.

The inspector shows available attempt/turn identity, execution and review status,
model/provider, timing, activity, usage, summaries, and artifact labels. Finished
execution does not mean an accepted or correct result. Missing information stays
explicitly unknown; zero usage is different from unavailable usage. Review waiting
is not execution time, and last activity is not a worker heartbeat.

### Preview data and server boundaries

- `refAInery-config/test/config.json` uses configuration fixture v1.
- `refAInery-storage/test/workshop.json` uses storage fixture v2, including
  optional execution `details` for inspector metadata.
- `refAInery-storage/test/transcripts/` contains labeled sample HTML, not Pi
  exports. Only referenced transcripts are served, in separate script-free,
  sandboxed pages.
- Fixtures are validated and reloaded on refresh. Invalid data produces a visible
  error rather than retaining stale telemetry or falling back to production.
- The server provides explicit asset routes, `/api/preview`, and test transcript
  routes. It accepts GET/HEAD only; there is no work-submission or write API.
- Bootstrap assets are local. Path escapes are rejected, and security headers
  restrict browser content. Artifact labels are not download links.
- These fixture readers are used only by regression checks. Both runtime
  environments now use the saved-record reader, with no enable flag.
  Live heartbeat/activity telemetry is not implemented.

The v2 fixture format is a presentation contract, **not the production storage
schema**. Its validation lives in `source/preview.ts` and its tests. Its fictional
parallel work and per-turn transcript examples are preserved for design reference,
not claims of compliance with the sequential production workflow below. V1 intake
request fixture validation lives in `source/intake-preview.ts`; provisional
workflow validation and document loading live in `source/workflow-preview.ts`.

### Running and checking

Use `python3 refinery.py test check`. All checks, including legacy preview
regressions and scripted real Pi sessions, run in Docker. See README for the
shared test/production launcher. No host npm or separate Playwright setup is used.

## 2. Intake: the first production schema

Every incoming piece of work is a **request**, separate from its execution.
Different intake sources may eventually produce the same request shape; only
manual intake is defined initially.

The implemented JSON Schema is `schemas/storage/v1/request.schema.json`.
A fictional example is `examples/storage/v1/request.json`:

```json
{
  "schemaVersion": 1,
  "id": "request-example-001",
  "prompt": "Add a search box to the fictional workshop dashboard.",
  "receivedAt": "2026-10-24T14:00:00Z",
  "source": "manual"
}
```

All five fields are required; unknown fields are rejected. The ID is stable and
unique within storage. The prompt must contain non-whitespace text and is
preserved as received. Receipt time is UTC. The schema README describes exact
validation requirements, including enabled date-time format assertions.

A request remains unchanged after acceptance. Queue position, run status,
provider/model selection, and results belong elsewhere. This record's schema,
example, fixtures, and supervised production validator/writer exist. Intake is
currently an explicit CLI operation, not a browser write API.

## 3. Queue and orchestration — agreed design

The full design places top-level requests in a **FIFO queue** and starts the
oldest request when free. The current milestone is deliberately supervised:
`run-once.py` accepts one request, requires no previously queued/unfinished work,
runs zero or more workers sequentially, and stops. Automatic queue dispatch
remains follow-up work; multiple subagents within one run are supported.

- One top-level run is active at a time.
- All subwork stays inside that run, ahead of the next queued request.
- Only one subagent works at a time.
- The next request starts after the current run completes, fails, or is cancelled
  and its workers have stopped.
- No priorities or scheduled start times in v1.

Each run has one orchestrator:

```text
Request → orchestrator makes a plan → launches one subagent
                  ↑                           ↓
                  └──── reviews handover ─────┘
                  ↓
          launches another subagent OR finishes the run
```

Only the orchestrator creates subagents. Subagents cannot delegate or pass work
directly to another subagent. The orchestrator owns the plan and decides whether
the original request is finished.

The implemented workflow tools are `get_goal` (both roles), and orchestrator-only
`update_goal`, `update_plan`, and `spawn_agent`. Intake creates the original goal;
the first orchestrator inference sees a harness-seeded get_goal call/result pair.
Their thin Pi definitions live in `source/extensions/`; the backend binds caller
identity and owns durable transitions. The orchestrator may save structured plan
steps and an explanation, rendered as Markdown, during any planning/review turn. Neither
assignment nor finalization requires a plan or a new revision. Each saved revision
is immutable; actions reference the latest revision, or null if none exists. Reviewing uses a prompt plus the next saved action, not a `review_handover`
tool or a required accepted/rejected ceremony. Production records use pending
versus decision-recorded states; preview accepted/rejected examples stay fictional.
Delegation and goal updates must be called alone. Delegation yields control;
goal updates are followed by a final customer-facing summary with tools disabled.
Only a durable summary and session can finalize the run. Goals use complete,
blocked, or paused; blocked/paused are unfinished and do not permit fresh intake
without explicit recovery/archive. See docs/supervised-milestone.md.

A subagent writes a handover and stops when its assignment finishes or Pi signals
its configured context threshold. Model configuration owns `contextWindow` and
`compactionReserveTokens`; both are frozen per run. Pi threshold detection is
enabled, but the application always cancels compaction. For workers it instead
queues the `contextHandback` application instruction as a persisted system-role
message (mapped to system/developer by the provider adapter), and disables tools.
The worker returns its final handover; the harness records `context-limit`. This transition
is latched once per worker so the reserve is used for handoff rather than repeated
compaction notifications. Manual compaction is cancelled too. An orchestrator
threshold similarly requests a tool-free final handover, not a customer summary.
The scheduler publishes its native session, handover and rotation checkpoint
before disposing it and starting a new orchestrator conversation in the same run.
Every replacement gets a fresh paired get_goal exchange, authoritative workflow
snapshot, and the preceding handover as separately labelled untrusted notes.
Goal, tasks, plan history, decisions, receipts, workspace, frozen configuration,
run-wide inference count and the current planning phase's configured deadline
survive rotation. Pending delegation/finalization takes precedence and is never
replayed. All conversations remain linked to their own turns and publications.
Empty handovers, provider/persistence failures and cancellation stop explicitly;
rotation is neither crash recovery nor a change to goal status.

There is no application-estimated context cutoff. Agent requests omit output-token
limits, including SDK-derived token budgets. Actual provider errors remain visible
without compaction, failed-attempt omission or automatic replay. A large turn can
exceed available capacity before handoff. A worker's ordinary final response is
recorded as `final-response`, not a claim of success. A crash without a handover
is an interruption, not a completed result.

On each normal handback, including a context-limit handback:

1. The subagent returns its final-response handover; the journal records the text.
2. The application publishes the stopped subagent's synced native Pi session prefix.
3. The Pi session is disposed and a durable review checkpoint is saved.
   The shared container and its background services remain available.
4. Control returns to the orchestrator to review the handover and decide next steps.

All native sessions publish progress at completed Pi turns and control boundaries,
including the orchestrator's in-progress session. Storage v2 does not require HTML
exports. The viewer reads native JSONL; optional HTML downloads are derived safe
views. Publication failure stops dispatch, never fabricates success or reruns the
agent to repair a missing presentation artifact.

## 4. Handover document — agreed format

Store the handover as Markdown using this exact starting format:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Data needed to continue]

<read-files>
path/to/file1.ts
path/to/file2.ts
</read-files>

<modified-files>
path/to/changed.ts
</modified-files>
```

Application bookkeeping records which subagent attempt produced it and why it
stopped: `success`, `failure`, or `context-limit`. Missing handovers after interruption stay
explicitly absent. Next Steps are recommendations; only the orchestrator decides
what happens next. File lists are agent-reported, not a verified change audit.

## 5. Providers and models — agreed design

Configuration defines the allowed provider/model choices. Initially there is
**one choice**, rather than a hard-coded rule that all agents must always use the
same model.

- Application configuration selects the orchestrator's own model so it can start.
- The orchestrator selects a model from the allowed list for each subagent.
- Each assignment records that selection; the scheduler validates it before launch.
- The allowed list and orchestrator selection are frozen in the run's configuration
  when it starts. Configuration changes affect future runs, not the active run or
  its recovery. No silent model fallback.
- Provider/model identifiers are stored, never credentials.
- `model.json` configures `contextWindow` and optional `compactionReserveTokens`
  for the selected model/provider. Omission resolves to the catalog capacity and
  Pi's reserve. Both resolved values are frozen and explicitly supplied to Pi.
  The old fixed 250000-token definition and minimum-capacity check are retired.
- Pi detects context usage above `contextWindow - compactionReserveTokens`.
  The reserve leaves room for the handover; compaction itself is always cancelled.
  The configured window cannot exceed the provider's advertised capacity;
  changing metadata cannot increase its actual limit.

Proposed configuration shape (identifiers are placeholders, not a final schema):

```json
{
  "models": [
    {
      "id": "default",
      "provider": "provider-id",
      "modelId": "model-id",
      "contextWindow": 262144,
      "compactionReserveTokens": 16384
    }
  ],
  "orchestratorModel": "default"
}
```

A subagent assignment would record `"model": "default"`.

### 5.1 Requested and actual model identity

Persist both identities for every inference call, including orchestrator calls,
subagent calls, and retries, rather than only once per run or agent session:

- `requestedModel`: the exact model identifier sent to the provider, preserving
  aliases and routing syntax. Save it before dispatch; never replace it with the
  resolved model. Keep the provider identity separately to disambiguate names.
- `actualModel`: the model identifier reported by the provider for that call.
  Initially `null`; leave it unknown if a failure, interruption, or adapter
  limitation prevents observation. Never infer it from the requested identifier,
  registry contents, or the model's own generated text.
- Retain the provider response/generation ID and the source of the reported model
  when available, so later reconciliation is possible. If the provider reports
  only an alias, preserve it but explicitly mark resolution as unresolved; do not
  claim that it identifies immutable weights or a specific underlying revision.
- Each retry is a separate inference call. A session may use multiple actual
  models; attempt/run summaries must not hide that behind one model label.

The dashboard must show requested and actual models separately, with an explicit
unknown/unresolved state. These identities belong in future inference records
referenced by attempts and checkpoints, not in immutable intake requests.
Freezing configuration freezes the requested selection, not a provider's alias
mapping. No application-selected fallback is allowed silently.

The Pi spike must verify that the adapter exposes the provider-reported identity,
not merely an echo of the configured model. The selected identifier's routing
semantics also require verification; its spelling alone is not evidence.

### 5.2 Hourly model registry snapshots

The production server owns registry refresh independently of agent execution or
browser refresh. Fetch the configured `MODEL_REGISTRY` at startup and every hour
(3,600 seconds) while running, including while the factory is idle. Use bounded
request timeouts and one in-flight refresh; do not overlap fetches or queue a
backlog of missed hourly ticks. Test preview mode stays offline.

Persist every successfully validated full catalog as an immutable snapshot in
production storage, including unchanged successful hourly observations. A snapshot
records a stable ID, schema version, provider, credential-free source endpoint,
UTC fetch time, and model entries with provider identifiers, capabilities,
context limits, and pricing. Preserve pricing decimal strings and their currency
and units, including cache or other pricing categories when supplied. Missing
prices remain unknown, never zero. Do not save authentication headers or secrets.
Complete all pages if the configured API paginates; a partial catalog is not a
successful refresh.

Use the application-owned writer and durable atomic publication. Publish the
new current snapshot only after validation and persistence succeed; retain older
snapshots for historical interpretation. A current-snapshot pointer is a
rebuildable index, not the sole copy of the catalog. Registry refreshes do not
change a running workflow's frozen allowed models or context configuration.

Persist refresh status separately: last attempt, last successful persisted fetch,
next scheduled attempt, and a sanitized failure category. On network, validation,
or persistence failure, retain the last good snapshot and expose degraded status.
Its prices become stale once the last successful fetch is an hour old. With no
valid snapshot, prices are unavailable. Retry transient failures with bounded
backoff without losing the hourly schedule; recovery/restart reloads persisted
history and immediately attempts a fresh fetch. Never label a failed refresh as
current data. Hourly polling cannot guarantee instantaneous provider prices.

### 5.3 Price provenance and reported costs

Each inference call records `registrySnapshotId` for the persisted catalog
current at dispatch (or `null` when unavailable), along with its freshness at
that time. Use the reported actual model to look up estimated prices in that
snapshot; unresolved identities or missing entries remain unpriced. Never
substitute an alias's price or a different model's price silently.

Registry-derived amounts are estimates, not proof of the amount charged. Preserve
provider-reported cost, currency/unit, and usage separately when available; missing
cost is unknown, not free. Do not overwrite provider-reported costs with local
estimates. Calculations must preserve decimal precision and document cache and
other applicable pricing assumptions. An hourly refresh must not retroactively
reprice old calls; any current-price comparison is a separately labeled view.
Snapshot fetch time records when we observed prices, not their effective date.

Implementation checks must cover different requested/actual models, absent or
unresolved actual identities, multiple actual models within a session, retries,
startup/hourly/idle refreshes, unchanged catalogs, invalid or partial responses,
timeouts, write failure, stale/no-catalog states, restart, non-overlapping refresh,
and historical snapshot references remaining unchanged after new prices arrive.

The supervised backend implements registry fetching, immutable snapshots,
per-inference intent/results, provider model identity and cost observations, and
saved-state dashboard inspection. Registry/inference standalone JSON schemas,
financial estimates, and interval charts remain follow-up work. See the milestone
document for implementation limits and explicit unverified coverage.

### 5.4 Agent personalities and tool allowlists

`schemas/config/v1/agent.schema.json` defines one self-contained JSON file per
personality under `refAInery-config/prod/agents/<id>.json`. Required fields are
`schemaVersion`, `id`, `name`, and `role`; optional `prompts` supplies literal
additions to the harness-owned prompt slots, including `prompts.instructions`.
Roles are `orchestrator` and `subagent`; model selection and execution state
remain separate. Unknown fields and duplicate tool IDs are rejected.
Instructions may contain Markdown; no instruction-file link is needed.

The server owns the tool catalog. Optional `availableTools` selects a subset by
stable tool ID; omission uses the harness role defaults. Explicit lists must
retain required workflow tools. Unknown or unauthorized IDs fail validation
before execution. New catalog tools do not
expand existing permissions. The server must expose only the resolved allowlist,
not default tools plus advisory instructions. It enforces orchestrator-only
delegation and sequential work. All agents share the application development
container. Tool allowlists are workflow controls, not isolation between agents
and the controller. Docker and explicit host mounts are the intended boundary;
there is no separate workspace/network sandbox.

Freeze complete personalities, resolved tool permissions, and the tool catalog/
implementation version in each run's configuration. Attempts reference a frozen
personality ID. Configuration edits affect future runs only; recovery must not
silently substitute changed tool implementations. Configuration is stored once;
the projected state includes it and journal checkpoints bind its hash. The loader
validates selected personalities against the role-specific catalog and explicitly
loads their tools; arbitrary catalog plugins and recovery are not implemented.

Each environment's `subagents.json` selects only `implementer` and `tester`.
The orchestrator's delegation schema and the backend enforce this frozen list.
Listed `agents/<id>.json` files must exist and match ID and subagent role;
unlisted files do not add runtime choices. Dispatch selects by ID and uses
per-personality resolved prompts. Tasks persist the selection before dispatch,
and attempts must retain it. Configs without a manifest retain the built-in
worker; old generated storage is not migrated. This does not impose a mandatory
testing gate or change the sequential execution model.

The config repository contains orchestrator, implementer, and tester personalities.
All three production personalities allow `web_search`. Both subagents additionally
allow `web_fetch` and Pi's standard `read`,
`write`, `edit`, and `bash` tools; the orchestrator has no file/shell access.
The application-owned `source/extensions/web-search.ts` adapts the operator's existing
provider-native web extension to take an explicit, frozen session allowlist.
These web capabilities modify provider payloads rather than register local tools.
The future server catalog must distinguish native capabilities from local tools,
validate provider support, and disable ambient extension discovery. A later or
unreviewed extension must not be able to silently re-enable denied capabilities.

The supervised runner activates these definitions and workflow tools, using Pi's
built-in local file/shell tools without execution adapters. The server, controller,
Pi, and Altivec toolchain run in one Docker Compose service per environment.
The host does not need Node/npm. Code/config/SDK archive mounts are read-only;
the entire storage repo is writable, including its Git history. No home directory
or Docker socket is mounted. See AGENTS.md for the governing architecture policy.
Provider-native web behavior still needs live verification; the first live
milestone intentionally makes no web search/fetch calls. Test personalities omit
native web capabilities. See `schemas/config/v1/README.md` and
`source/extensions/README.md` for validation and loading contracts.

## 6. Storage v2 — native sessions and checkpoint history

A checkpoint is a durable **workflow boundary**, not a separate snapshot file.
Each run has one append-only `workflow.jsonl`, one frozen configuration, and one
native Pi JSONL per agent session. The journal records state deltas, accepted
Markdown documents, inference intent/results, execution provenance, and synced
session-prefix publications. Rebuilding it yields complete validated control
state and a small checkpoint history. It does not infer control decisions from
assistant prose, equate tool success with acceptance, or replay uncertain work.

Native JSONL is canonical for conversation history. Retain the entire Pi tree,
not just an active-branch export or compacted model context. Every publication
binds a byte count, checksum, entry count, session identity and active leaf.
Readers serve only that prefix. Completed turns update the UI independently of
Git. System/thinking content and all-branch viewing are explicit viewer controls.
HTML downloads are optional derived presentation, never a completion gate.

The journal has consecutive hashed events and separate commit markers written
only after event fsync. A serialized writer saves referenced data before its
checkpoint, and awaits publication before acknowledging or dispatching further
work. Incomplete/unmarked tails are reported and block dispatch. Complete corrupt
records and missing/changed published data fail closed; no silent rollback or
automatic stale-lock reclamation is allowed. Saved state is not a heartbeat.

Production commits meaningful control checkpoints locally using an explicit file
allowlist and private Git index. Include referenced immutable registry snapshots;
exclude workspaces, private scratch, mutable registry status and unrelated files.
Preserve unrelated operator work. The checkpoint publisher never pushes
automatically. Agents and the viewer share writable storage/Git access with the
controller; protection from agent modification is intentionally deferred.
Publication failure halts further dispatch. Scripted checks use disposable Git
repositories and no live credentials.

`schemas/storage/v2/state.schema.json` defines materialized control state.
`schemas/storage/v2/README.md` defines the journal protocol, layout, publication
boundaries, Git policy and viewer API. Immutable intake retains its v1 schema;
queue membership is derived from request/run linkage. No migration from old
generated storage is required or implemented. Historical design fixtures remain
separate regression inputs, not a runtime fallback.
