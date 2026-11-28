# Supervised Pi workflow

> Historical commands and environment layout below are retired. Use the
> [current README](../README.md) and [shared layout](shared-layout.md).
> There is no interactive `test run` or `test reset` action now.

Historical milestone design. Tool protocol v11 removes `update_plan`, plan
bookkeeping and plan prompt markers from both execution paths. The descriptions
of plans below document older runs only. See `docs/agent-trees.md` for current
catalog execution. Tool protocol v14 now changes `update_goal` to scoped
`{status, report}` submission and uses native compaction; the older completion
and rollover descriptions below apply only to historical/legacy execution.

The same backend runs in both Docker environments. It executes **one request with
zero or more sequential workers**, then stops; this is not an unattended queue
scheduler or recovery engine.
See the root README for the launcher and setup.

```sh
python3 refinery.py test run --scenario happy-path
python3 refinery.py test serve
# Paid execution, explicitly requested:
python3 refinery.py prod run --prompt-file examples/milestone/request.md
python3 refinery.py prod serve
```

There are no operator-selected storage roots. Compose mounts the entire config
repository read-only at `/config-repo`, storage read/write at `/storage-repo`,
the app checkout read-only at `/app`, and only SDK archives read-only at
`/sdk-archives`. Environment data uses the respective `test` or `prod` subdirectory.
The server always reads saved workflow records; no backend-enable flag is needed.
All Node/npm/browser execution occurs in the app container. `run` starts that
service if needed and uses Compose `exec` in the same container. The host launcher
only constructs Docker commands and obtains production credentials when running.

## Configuration and providers

`model.json` supplies model/provider selection and registry source. Test uses
Pi 1.4.0's built-in faux provider and local `catalog.json`. Scenario JSON supplies
assistant text and tool calls. Production uses OpenRouter and reads
`OPENROUTER_API_KEY` and `GITHUB_TOKEN` from the existing 1Password item. Neither test action nor
production viewing needs 1Password. Model selection and registry URL no longer
come from secret fields.

Pi sessions, extension registration, tool dispatch, journal writes, native session
publication and UI projection are real in both environments. The scripted provider does not
exercise OpenRouter HTTP parsing or model reasoning. Faux usage is recorded as
`faux-estimate`; provider-reported identity/cost remain unknown when absent.

Personalities are loaded from the selected config directory. Executable
extensions now live in `source/extensions/`, not in separate test/prod config.
Their reviewed contents, hashes, SDK version and tool catalog version are frozen
before each execution. `subagents.json` selects exactly `implementer` and `tester`
in both environments. The tool schema and backend enforce these choices; dispatch
uses the selected personality's prompts and tools. Task/attempt records retain
that selection. Both roles default to search and fetch, but the faux transport
omits provider-native web capabilities; offline scripts only call local/workflow tools. Old configurations without a selection manifest
retain the legacy worker. See `schemas/config/v1/README.md` for the full contract.

`runtime.json` configures `maxInferenceCalls` across all sessions in a run.
The default is `0` (unlimited); positive integers cap model calls, including tool
continuations and reminders. The same file configures `promptTimeoutMs`, the
per-prompted-phase deadline including tool continuations and reminders: `0`
(or omission) disables it; `180000` restores the former three-minute timeout.
Both settings are frozen per run. Agent requests carry no application output-token
cap, including no inherited SDK token-budget fields. There is no application
context estimator or hard-coded context cutoff. `model.json` optionally supplies
`contextWindow` and `compactionReserveTokens`, frozen per run; omission uses the
provider catalog capacity and Pi's reserve. Pi's threshold detection is enabled,
but every compaction is cancelled. Its threshold hook steers a worker with the
`contextHandback` application instruction and disables all tools, including
provider-native web capabilities, once per session. The worker returns a final
handover; the harness records `context-limit`, without a model-supplied enum.
This uses Pi's persisted system-role steering (system/developer on the wire),
not user-role custom text. An already finished nonempty response needs no handoff.
Actual compaction, manual compaction, and overflow-recovery omission/replay are
not used. An orchestrator threshold also requests a tool-free final handover.
Its session, handover and checkpoint are published before a fresh conversation
starts in the same run. The replacement receives a paired get_goal exchange and
current workflow snapshot; the old handover is untrusted context, not authority.
Goal, tasks, plan history, decisions, receipts, workspace and configuration remain
unchanged. Inference budgets and the planning phase's deadline do not reset.
Pending actions run normally rather than being replayed; rotation never supplies
a customer summary or goal decision. All session histories remain inspectable.
Empty handovers or failures interrupt rather than trigger uncertain recovery.
Model/provider defaults and capacities, transport/tool timeouts, cancellation and
fatal-error stops still apply. The former 90-second provider-timeout override is
removed; no provider/agent retries or automatic replay are enabled.

## Ownership and sequencing

Intake creates a goal with the exact original objective and status `active`.
The objective cannot be rewritten by agents. The application binds role/session
identity to these tools:

- Orchestrator: `get_goal`, `update_goal`, `update_plan`, `spawn_agent`, `read`,
  `skill_list`, `skill_read`, `web_search`, `web_fetch`.
- Workers: `get_goal`, `read`, `write`, `edit`, `bash`, `skill_list`, `skill_read`,
  `web_search`, `web_fetch`.

The orchestrator's first inference sees a seeded assistant `get_goal({})` call
and matching real result. Optional `firstReply` text precedes the pair. Native
history identifies the seed with provider `refainery`, model `seeded-get-goal`,
zero usage and a provenance custom entry; it is not a model call. The seed occurs
once per new orchestrator session, never at worker-review boundaries. Both roles
may subsequently read the goal; workers cannot change it or delegate further.

Workers return nonempty final responses as handovers. The harness records
`final-response` or `context-limit`, not model-claimed success/failure. Handover
headings are guidance, not a gate. Errors, cancellation and truncation do not
become handovers. An empty response gets one reminder before interruption.

The orchestrator uses `update_goal` with `complete`, `blocked`, or `paused`, then
returns a final customer-facing summary. The tool disables further tools but
allows Pi's follow-up response. Only after the summary and session are durable
can the run finalize. A status update alone is not successful completion.
An active goal continues after clean text-only stops using the `finalAnswer`
prompt within existing inference/timeout limits. Completion checking compares
requirements and evidence through prompt guidance; there is no audit tool or
mandatory evidence document. Pausing only at an explicit user request is also
prompt guidance, not a semantic authorization validator.

`complete` becomes a `completed` run. `blocked` and `paused` retain those run
statuses, use phase `waiting-for-user`, and have no end timestamp. They stop
execution without success and block new intake until explicit recovery or
archive. Answer ingestion and resume are not implemented. Historical
`finish_task`/`finish_request` records remain readable without reinterpretation.

The application owns dispatch and persistence. Plans are optional; neither
assignment nor finalization requires a plan or a revision in the current turn.
Actions reference the latest plan when present, otherwise `null`. A worker's
`{{ PLAN }}` placeholder receives an empty string when there is no plan.
`update_plan` takes `{plan: [{step, status}], explanation?}` and renders each
revision as Markdown. Steps use `pending`, `in_progress`, or `completed`; only
one may be in progress. Plan completion is not goal completion.
`spawn_agent` and `update_goal` must each be the only call in their assistant
message. Only delegation terminates Pi's follow-up; goal updates need a final
summary. Mutation receipts make repeat call IDs idempotent; changed arguments
with an existing ID remain an error. `get_goal` is a read, not a checkpoint.

After a worker handover, the application publishes its synced native Pi session,
disposes that session, and saves the review checkpoint. Production also commits
each control checkpoint locally in Git. Only then does the orchestrator resume.
It may assign another worker without updating the plan. Each worker has its own
session and accepted journal handover, but shares the container and workspace.
Temporary files and background services are not erased at assignment boundaries.
The goal status decision precedes the final customer response, orchestrator
session publication, and terminal/waiting checkpoint.

## Docker workspace

One app container per environment runs the server, controller, Pi, and Altivec.
Pi builds its native read/write/edit/bash tools for the request's actual cwd:
`/storage-repo/<environment>/workspaces/<request-id>`. There are no tool execution
adapters, separate worker containers, path translation, or Docker socket mounts.
The container has network access, a writable root filesystem, and no application
resource caps. Pi owns tool deadlines, cancellation, streaming and output handling.
No host Node/npm installation is used. Image dependencies mask host node_modules
through a separate Docker-managed volume.

Only explicit production execs receive credentials. Native Git/gh tools inherit
GitHub authentication through the process environment; the model key is removed
from the environment after loading. Test runs have no credentials, but share the
same execution model. Read-only mounts prevent ordinary host writes, not data
exfiltration. Agents can modify all writable storage, including run records/Git.
This accepted trust model is documented in the root AGENTS.md. Browser-content
sandboxing and HTTP route protections remain separate and unchanged.

## Storage layout (identical in test and prod)

```text
requests/<request-id>.json
registry/snapshots/<fetch-time>-<snapshot-id>.json
registry/status.json
runs/<run-id>/
  config/frozen.json
  config/extensions/{workflow,web-search,skills}.ts
  workflow.jsonl
  sessions/orchestrator.jsonl
  sessions/task-001-attempt-001.jsonl ...
  pi-private/...
workspaces/<request-id>/...
```

Event/commit-marker framing, session-prefix checksums, state deltas, virtual
Markdown documents and Git policy now live in the storage v3 state schema and
`source/backend/journal.ts`.
There is no migration from numbered checkpoint storage. Configuration is frozen
once; inference accounting and execution provenance live in the journal.
Historical sandbox provenance remains readable without changing old runs.

Writer locks, state validation, explicit interruption and no automatic recovery
remain in force. Interrupted runs require operator inspection. A stopped run
with intact records can be explicitly archived using `prod archive --run-id ...`
(or `test archive`). Its `metadata.isArchived` flag permits fresh intake without
rewriting its interrupted outcome or replaying work. Archive preserves existing
locks and refuses incomplete/corrupt history. For disposable test runs, stop
test work and use `test reset`; that
command removes generated records but retains checked-in fixtures. It is not a
production recovery command.

Production registry snapshots refresh at startup and hourly while a runner or
viewer is active, retaining prior observations and explicit failures. Test loads
its local catalog without network calls or hourly refresh. Inference intent is
saved before dispatch, and results before tools execute. Unknown identities and
costs remain unknown; registry observations do not rewrite historical prices.

Pi owns full native conversation JSONL. Completed messages/turns and workflow
boundaries publish synced prefixes; the dashboard and native viewer poll shared
saved records every two seconds. This is not per-token streaming or a heartbeat.
Referenced session APIs support bounded pages and revision-pinned JSONL downloads.
Markdown uses an explicit safe DOM allowlist; embedded HTML is never executed.
An optional static HTML download is generated from the displayed view and is not
stored in the run. Private files and workspaces remain outside web routes.

## Validation

`python3 refinery.py test check` runs typechecking, unit tests, schema/launcher
checks, scripted end-to-end runs and Chromium checks in Docker. Disposable check
storage is separate from interactive runs. It covers real Pi text and tool-call
streaming, file operations, lifecycle/export boundaries, workflow reads in both
environments, direct completion without workers or plans, repeated assignments
with absent or unchanged plans, container/workspace continuity across sessions, and
scripted provider/tool failures (including failure in a later worker).

Live model quality, OpenRouter transport, paid web tools, crash recovery,
long-context limits and access to actual project checkouts are not established
by scripted tests. No live calls are part of normal checks.
