# Supervised Pi workflow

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
that selection. Test personalities omit native web capabilities; their scripts
only call local/workflow tools. Old configurations without a selection manifest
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
unchanged `contextHandback` application instruction and enables only `finish_task`
with `stopReason: "context-limit"`, once per session. This uses Pi's persisted
system-role steering (system/developer on the wire), not user-role custom text.
Actual compaction, manual compaction, and overflow-recovery omission/replay are
not used. The orchestrator's threshold is an explicit interruption because it
has no worker finish tool.
Model/provider defaults and capacities, transport/tool timeouts, cancellation and
fatal-error stops still apply. The former 90-second provider-timeout override is
removed; no provider/agent retries or automatic replay are enabled.

## Ownership and sequencing

The application binds caller role/session identity to these tools:

- Orchestrator: `update_plan`, `spawn_subagent`, `finish_request`.
- Worker: `finish_task`, plus its configured file/shell/web capabilities.

Worker stop reasons are `success`, `failure`, and `context-limit`. These report
why the attempt stopped, not independent verification of the request. Request
outcomes are `success`, `failure`, and `question`; the first two produce
`completed` and `failed` run statuses. Any outcome may be reported before worker
dispatch; success does not require a worker handover. A nonempty Markdown handover
is required by `finish_task`, but its headings are not enforced by the backend.

A question retains any saved plan, the question (`resultSummary`), and orchestrator
session publication, then saves status/phase `waiting-for-user` without an end
timestamp. It stops execution and blocks new dispatch just like other unfinished
runs. It is not completion or an interruption. Answer ingestion and resuming a
paused run are not implemented yet; operator intervention is required. No
process or inference remains running while waiting.

The application owns dispatch and persistence. Plans are optional; neither
assignment nor finalization requires a plan or a revision in the current turn.
Actions reference the latest plan when present, otherwise `null`. A worker's
`{{ PLAN }}` placeholder receives an empty string when there is no plan. A yielding
workflow tool must be the only tool call in its
assistant message. The tool termination result stops Pi's automatic follow-up.
Receipts make repeat call IDs idempotent; changed arguments with an existing ID
remain an error.

After a worker handover, the application publishes its synced native Pi session,
disposes that session, and saves the review checkpoint. Production also commits
each control checkpoint locally in Git. Only then does the orchestrator resume.
It may assign another worker without updating the plan. Each worker has its own
session and accepted journal handover, but shares the container and workspace.
Temporary files and background services are not erased at assignment boundaries.
The final decision precedes the orchestrator's final session publication and
terminal checkpoint.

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

See [storage v2](../schemas/storage/v2/README.md) for event/commit-marker framing,
session-prefix checksums, state deltas, virtual Markdown documents and Git policy.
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
