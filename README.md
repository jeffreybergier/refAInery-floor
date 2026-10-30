# refAInery

A personal AI workshop with a minimal dark Bootstrap request page and a Pi-backed,
supervised workflow: one request, sequential workers, optional plan revisions,
handover, review, checkpoint Git history and native Pi JSONL.
Web submission is an unwired UI placeholder; execution remains through the CLI.

## Two environments, all execution in Docker

Keep the three repositories beside each other:

```text
Vibing/
  refAInery/                 # application, extensions, Docker setup and tests
  refAInery-config/
    test/                   # personalities, model.json, catalog and scenarios
    prod/                   # personalities and model.json
  refAInery-storage/
    test/                   # generated scripted runs and legacy UI fixtures
    prod/                   # real run records
```

| | Test | Production |
| --- | --- | --- |
| Config | `refAInery-config/test/` | `refAInery-config/prod/` |
| Storage | `refAInery-storage/test/` | `refAInery-storage/prod/` |
| Pi model provider | Built-in faux provider, scripted responses | OpenRouter |
| Model registry | Local `catalog.json` | Configured OpenRouter catalog |
| 1Password | Not used | Model/GitHub credentials for an explicit run only |
| Application, tools and checks | Docker | Docker |

Both environments use **the same runner, schemas, workflow tools, persistence,
Pi sessions, workflow journal and saved-record API**. Only model responses and catalog sourcing
differ. Test runs execute actual tools, not fabricated tool results.

The host needs Python 3 and Docker Compose. Production execution additionally
needs the 1Password CLI and both model and GitHub credentials. No host Node, npm, Playwright or Apple SDK installation
is needed. Image building downloads dependencies; subsequent runs use the image.
The entire source checkout is mounted read-only. A separate Docker-managed
`node_modules` volume is populated from the image, masking host dependencies;
no host npm install is needed or used. Rebuild after changing dependency manifests
or the Dockerfile; the launcher renews this volume when recreating the service.

### One development container, not nested worker sandboxes

Each environment has one Compose app service containing the server, controller,
Pi sessions, and Altivec toolchain. Agents use Pi's **built-in read/write/edit/bash
tools directly**. Docker is the host boundary; there are no per-assignment
containers, tool execution adapters, or Docker socket mounts. This is a trusted
personal workshop, not isolation between agents and the controller. See
[AGENTS.md](AGENTS.md) for the explicit architecture policy.

| Host directory | Container path | Access |
| --- | --- | --- |
| `refAInery/` | `/app` | Read-only |
| `refAInery-config/` | `/config-repo` | Read-only |
| `refAInery-storage/` | `/storage-repo` | Read/write |
| `~/.altivec/altivec-sdk` | `/sdk-archives` | Read-only |

The SDK-only mount falls back to the existing `~/.altivec/.altivec-sdk` directory
if the preferred directory is absent. The directory must exist; startup does not
create it or mount its parent. `ALTIVEC_SDK_ARCHIVE_DIR=/sdk-archives` lets
`altivec-sdk` find those archives. SDK extraction is explicit and writes inside
the container, not into the read-only archives. Extracted SDKs and other container
changes survive assignments/runs but must be recreated after container replacement.
Your home directory, SSH files, and host Docker socket are not mounted.

The container has normal outbound networking and a writable filesystem. There
are no application-imposed CPU/RAM/process/tmp limits or custom shell deadlines.
Pi handles tool timeout requests, cancellation, streaming, output truncation/spill
files, and image reads. Agents can modify **all writable storage**, including run
records and Git history; local checkpoints are not an independent backup. Read-only
mounts do not prevent disclosure of readable data over the network.

## Start here

From `refAInery/`:

```sh
python3 refinery.py test build
python3 refinery.py test run
python3 refinery.py test serve
```

Open `http://127.0.0.1:8080`. `run` starts the app service if needed, then executes
Pi inside that same container using Compose `exec`; it leaves the web service running.
`serve` attaches to the app service and never dispatches a request. The web page
is a minimal UI placeholder, not a progress viewer. Run commands in another
terminal. To open both environments, use `--port 8090` for all
commands in one environment (`serve`, `run`, `check`, etc.). Ctrl-C stops the
shared service and its running work. `python3 refinery.py test stop` removes the
service and disposable dependency volume; it does not delete host storage.
When upgrading from the old launcher, stop its one-off `serve` container first
so it releases the viewer port; the new launcher uses a persistent Compose service.

The default scenario is `happy-path`. It scripts the orchestrator's plan and
assignment, then exercises the worker's `write`, `read`, `edit` and `bash` tools,
handover, final review and completion. Pi owns the native conversation files;
the saved-record API still exposes published session prefixes. Model responses are scripted; this is not a
model-quality test or a simulation of OpenRouter's wire protocol.

```sh
python3 refinery.py test run --scenario happy-path
python3 refinery.py test run --scenario provider-error
python3 refinery.py test reset
```

`reset` explicitly removes generated test requests, runs, workspaces, registry data and writer
lock. Stop test work before resetting. It retains checked-in fixtures and never
operates on production. Nothing is reset at startup.

### Script your own responses

Add `test/scenarios/<name>.json` in the config repository, then pass its name:

```json
{
  "prompt": "A request for the scripted workflow",
  "responses": [
    {
      "agent": "orchestrator",
      "text": "I will save a plan.",
      "tool": "update_plan",
      "arguments": {"plan": [{"step": "Implement and verify the goal", "status": "pending"}]}
    }
  ]
}
```

Responses are consumed in global execution order: orchestrator, worker, then
orchestrator review. A response can contain text, a tool call, or an `error`
string. Tool arguments use the actual registered Pi schemas. Terminal workflow
tools remain separate calls. See `happy-path.json` for a complete script: the
short example above intentionally exhausts before completing a run.

`--prompt-file request.md` can override the scenario's prompt, but does not make
the scripted provider understand or dynamically solve that request.

## Configuration-owned skills

Each environment may contain a flat `skills/` directory with one `.md` file per
skill. Use YAML frontmatter with nonblank `name` and `description` strings, then
Markdown instructions. In each selected personality's `agents/<id>.json`, set
`"allowedSkills": ["review.md"]`; omission or `[]` grants no skills. This works
for both orchestrator and subagent personalities.

The harness automatically provides `skill_list({})` (allowed filename, title
from `name`, and description) and `skill_read({"filename":"review.md"})` (the
complete original file including frontmatter). Neither requires `read`, `bash`,
or worker filesystem access. Pi's native skills remain disabled. Full contents
and allowlists are frozen into each run's configuration; tool calls use that
snapshot, not the live config checkout.

Both roles are instructed to call `skill_list` before planning or executing work,
then use `skill_read` for relevant skills with exact returned filenames, not
names inferred from subagent personalities. An empty list means continue without
skills. Invalid reads direct the agent to `skill_list`; an empty allowlist is
reported explicitly. Discovery is prompt guidance, not a mandatory runtime gate.
New runs use these names instead of `list_skills`/`read_skill`; update any custom
explicit tool lists or scripted scenarios. Historical run snapshots are unchanged.

Boot and run preflight reject malformed skills, missing allowed files, unknown
or role-forbidden tools, and missing required workflow tools. See the config
repository's README for the file format and examples.

## Goals and agent tools

Intake creates an immutable objective from the user's original prompt. New runs
use goal protocol `refainery-tools-v7`; no model-facing `create_goal` is needed.

| Role | Default tools |
| --- | --- |
| Orchestrator | `get_goal`, `update_goal`, `update_plan`, `spawn_agent`, `read`, `skill_list`, `skill_read`, `web_search`, `web_fetch` |
| Implementer / tester | `get_goal`, `read`, `write`, `edit`, `bash`, `skill_list`, `skill_read`, `web_search`, `web_fetch` |

Before its first inference, the orchestrator receives a harness-seeded assistant
`get_goal({})` call and its matching real goal-store result. Both persist in native
Pi JSONL. The exchange is labeled `refainery` / `seeded-get-goal`, with zero model
usage and a `refainery-seeded-get-goal` provenance entry. It is not an inference
call or a fake provider response. Later review rounds do not repeat the seed;
`get_goal` remains available to read current state. Workers receive the original
goal in their assignment context and may also call `get_goal`.

Workers return ordinary final responses as handovers: there is no `finish_task`.
The harness records `final-response` or `context-limit`, publishes the session,
and returns control for review. Stopping is not independent verification.
The orchestrator updates the goal with `update_goal({"status":"complete"})`,
`blocked`, or `paused`, then provides a final customer-facing summary. There is
no `finish_request`. An active goal continues after text-only stops; existing
runtime limits and cancellation still apply. Completion checking is prompt
instructions, not a separate audit subsystem or an enforced test gate.

`blocked` and `paused` stop execution without success and block fresh intake until
explicit recovery or archiving. Pausing only at the user's request is an agent
instruction, not a natural-language authorization checker. No resume/answer API
is introduced. Provider errors, cancellation, missing summaries and persistence
failures remain interruptions, not goal completion.

`update_plan` accepts `{plan: [{step, status}], explanation?}` with step statuses
`pending`, `in_progress`, and `completed`; at most one may be `in_progress`.
Revisions are rendered as immutable Markdown journal documents. `spawn_agent`
keeps refAInery's personality/model/title/assignment/rationale arguments and
sequential handover behavior; it is not the full Codex multi-agent API.
Provider-native web capabilities are enabled for production, omitted for the
offline faux transport, and disabled while generating final handovers/summaries.

Historical runs retain their old tools, outcomes and snapshots without migration.
Request IDs and workspace paths are unchanged. See [workflow details](docs/supervised-milestone.md).

## Agent roles and personalities

The harness owns the fundamental orchestrator and subagent contracts. Review
instructions and prompts in the marked top sections of `source/agents/shared.ts`
(`instructions` and `workflowMessages`),
`orchestrator.ts`, and `subagent.ts`; workflow descriptions have an equivalent
section in `source/extensions/workflow.ts`. Workflow state and persistence logic
live in `source/backend/workflow.ts`.

Each role has editable `instructions`, `firstPrompt`, `firstReply`, and
`finalAnswer` slots; the orchestrator also has `subagentReview`. `firstReply`
seeds optional assistant-role text once, before the mandatory orchestrator goal
exchange. A nonblank orchestrator `finalAnswer` continues an active goal after a
clean text-only stop. For workers it supplies one reminder only for an empty
final response. Neither path retries provider failures.

The orchestrator's `instructions` supports `{{ AVAILABLE_SUBAGENTS }}`, expanded
at configuration loading to the exact IDs in the frozen subagent allowlist. This
makes valid `spawn_agent` personality values explicit in its system prompt;
the tool schema and backend still enforce the same choices.

The orchestrator's `firstPrompt` supports `{{ GOAL }}` for the literal objective
and `{{ PLAN_TEMPLATE }}` for editable structured-plan guidance. The default
prompt relies on the seeded goal result rather than repeating the objective.
Even a blank prompt retains that exchange. Expansion is single-pass; inserted
text stays literal. `{{ REQUEST }}` remains a compatibility alias for custom
templates. The plan guidance is retained in each run's agent-text snapshot.

The subagent's `firstPrompt` supports `{{ ASSIGNMENT }}` (the orchestrator's
delegated task), `{{ GOAL }}` (the original objective; `{{ REQUEST }}` is an alias), `{{ PLAN }}` (the
saved plan at dispatch), and `{{ HANDOVER_TEMPLATE }}` (the snapshotted
`subagentText.handover` format). These also expand in one pass. Without an
assignment marker, assignment JSON is appended as a fallback. These data markers
are supported in `firstPrompt`. Additionally, `{{ HANDOVER_TEMPLATE }}` works in
subagent `instructions`: it places the format inline without appending a duplicate.
If that marker is absent, the format is appended to the system instructions as
before. Inserted template content remains literal.

Config files `agents/orchestrator.json` and `agents/<id>.json` are personality
overlays, not replacements for those contracts. Both environment configurations
select exactly two subagent personalities in `subagents.json`:

```json
{"schemaVersion": 1, "allowed": ["implementer", "tester"]}
```

`agents/implementer.json` describes implementation work; `agents/tester.json`
describes independent verification. Both retain the harness `subagent` role.
The orchestrator's tool schema and backend enforce this frozen allowlist;
unlisted files cannot add choices. Listed files must exist and match their IDs
and role. Each selected personality has its own resolved prompts and tools.
Selection is persisted on tasks and attempts. This does not require either type
to be used or impose a mandatory test gate; tester instructions are not read-only
sandbox enforcement.

The orchestrator overlay remains optional. For legacy configurations only,
omitting `subagents.json` retains the built-in `worker` and optional
`agents/worker.json` overlay. An invalid manifest never falls back to that mode. Their optional
`prompts` object uses the same slot names. Each addition is inserted at
`{{ OPTIONAL_PERSONALITY_ADDITION }}` in its harness template; omitted additions
remove the marker, and supplied additions without an insertion point fail
validation. Move old top-level `instructions` into `prompts.instructions`.
With no manifest or personality files, the built-in roles are used. New run
snapshots retain the allowed IDs, per-personality resolved prompts, original
additions, tools, and original harness templates.
See [the personality contract](schemas/config/v1/README.md) for examples and
legacy tool-allowlist compatibility. The runner remains one orchestrator with
sequential subagent assignments, not concurrent execution.

## Production

Review `refAInery-config/prod/model.json` and `prod/agents/*.json`. The model file
contains the selection previously recorded by the verified milestone; it is
ordinary configuration, not a secret. `MODEL_SELECTED` and `MODEL_REGISTRY` in
1Password are no longer read. Keep both required credentials in the existing
**Dev Key - refAInery** item: `OPENROUTER_API_KEY` and `GITHUB_TOKEN`.
The launcher reads them only for `prod run` and fails if either is absent.
Secrets are passed only to the explicit production `exec` process, not to the
persistent app service configuration. The model key is consumed into the Pi
runtime and removed from its environment. Native tool processes inherit the
GitHub token as `GH_TOKEN` and `GITHUB_TOKEN`, with a GitHub HTTPS credential
helper using `gh auth git-credential`. The harness does not put tokens in command
arguments, remote URLs, snapshots, or workspace credential files. This is not
secret isolation from agents sharing the container; agents must not print secrets. GitHub authentication does not provide Actions
repository secrets or override the token's repository permissions.

```sh
python3 refinery.py prod serve
python3 refinery.py prod run --prompt-file examples/milestone/request.md
```

**Production run makes paid model calls.** Only that action invokes 1Password.
The server can refresh the public catalog without credentials. There is no interactive
GitHub login, storage clone, SDK installation, or arbitrary config/storage-root
option in normal startup. Environment data lives under `/config-repo/prod` and
`/storage-repo/prod`; both complete repositories are mounted. Prompt files are
sent over stdin rather than added as host mounts.

Production makes automatic **local checkpoint commits** in the storage repository.
An initialized repository with an attached branch is required; unrelated staged
and unstaged work is preserved. The publisher never pushes. Interactive test runs
remain uncommitted; checks exercise Git publication in disposable repositories.
The server and agents share access to this writable storage; it is not protected
from an agent's shell commands. Test execution receives no model/GitHub credentials,
but has the same native tools and networking as production. Normal checks use
scripted model responses and do not contact paid/live services.

The workflow is still supervised and single-request, with no automatic queue
draining or replay. Multiple worker assignments run sequentially. Each gets a
fresh Pi conversation, not a fresh container: files and background services can
remain between assignments. No automatic process isolation is claimed.

### Model context capacity and Pi-triggered handoff

Configure the selected model in `refAInery-config/prod/model.json` (or
`test/model.json`), for example:

```json
{
  "provider": "openrouter",
  "model": "qwen/qwen3.8-27b",
  "registry": "https://openrouter.ai/api/v1/models",
  "contextWindow": 262144,
  "compactionReserveTokens": 16384
}
```

`contextWindow` is the maximum context capacity supplied to Pi for this model
and provider, not an output-token cap. It must not exceed the provider catalog's
advertised capacity. Omission uses that catalog capacity. The optional
`compactionReserveTokens` defaults to Pi's own reserve (currently 16,384); both
values must be positive safe integers, with reserve smaller than the window.
There is no hard-coded 250,000-token model requirement. Both resolved values are
frozen in the run's model snapshot, so edits apply to new runs only.

Pi detects when its context accounting exceeds `contextWindow - reserve`:
with the production settings above, **above 245,760 tokens**. Detection is
intentionally enabled, but refAInery **always cancels actual compaction**. For a
worker, the threshold hook records one notification, disables its tools
(including provider-native web capabilities), and queues `contextHandback` as an
application instruction. Pi stores it as a system-role message; its provider
adapter maps instructions to the supported system/developer wire role, not a
user message. The worker returns a final-response handover; the harness records
`context-limit` itself. Normal persistence and orchestrator review then proceed.
An already finished nonempty worker handover does not trigger another handoff.

Orchestrators use the same reserved headroom for a tool-free final handover.
After publishing the old native session, handover and checkpoint, the harness
creates a fresh orchestrator conversation **within the same run**. Each new
conversation starts with the paired `get_goal` exchange, then receives the
current workflow snapshot and the previous handover as separately labelled,
untrusted notes. The original goal, workspace, plan revisions, tasks, decisions,
receipts, frozen configuration and run-wide inference count are preserved.
The configured prompt deadline also spans replacements within that planning
phase. Rotation neither updates goal status nor creates a customer summary.
All conversations and their handovers remain in saved records and the read APIs.
Pending delegation/finalization is consumed normally, never replayed by rotation.

The notification is latched for that session, preventing repeated compaction
attempts while it uses the reserve to finish. No history is summarized, omitted,
or replaced. Manual compaction is also cancelled. Actual provider errors are
preserved without overflow-compaction/replay. A large turn can still exhaust
provider capacity before handoff; the reserve is headroom, not a guarantee.
An empty/failed orchestrator handover, failed publication, or failed replacement
creation interrupts explicitly; the harness does not guess at recovery or start
another conversation before the preceding handoff is durable. This is live
session rotation, not crash recovery or resuming a blocked/paused run.

### Archive a stopped run

An unfinished run blocks new intake, even when you reuse the same prompt file.
After stopping and inspecting a run, explicitly archive it to allow a fresh run:

```sh
python3 refinery.py prod archive --run-id run-<existing-id>
python3 refinery.py prod run --prompt-file /path/to/request.md
```

Archiving writes immutable `runs/<run-id>/metadata.json` with `isArchived: true`,
an archive timestamp, and the inspected journal hash. Missing metadata means
`isArchived: false`, including historical runs. The original outcome, journal,
sessions, request and workspace remain unchanged and available in saved records,
labelled **archived**. This does not resume, replay, delete or declare success.
A fresh run uses new identifiers and the current configuration.

Archive requires the environment writer lock and refuses active runs, incomplete
or corrupt records, and existing recovery locks. It never clears locks or repairs
history. Production archives create a scoped local storage Git commit without
1Password or model calls; a publication failure retains the writer lock.
Use `test archive --run-id ...` for the same action without Git publication.

### Inference call limit and prompt timeout

Edit `refAInery-config/prod/runtime.json` (or `test/runtime.json`):

```json
{"schemaVersion": 1, "maxInferenceCalls": 0, "promptTimeoutMs": 0}
```

`0` means no inference call limit and is also the default when the file is
absent. A positive integer caps total model calls across the orchestrator and
all workers in one run, including tool continuations and final-answer reminders;
it does not count assignments or completed workflow rounds. Invalid files fail
preflight rather than silently disabling the limit. The resolved setting is
frozen into new run configurations; edits do not affect an in-progress run.
`promptTimeoutMs` sets the deadline in milliseconds for each prompted phase
(orchestrator or worker), including its tool continuations, final-answer reminders,
and context handoff. `0` disables this timer; omission also defaults to `0`.
For the previous three-minute deadline, set `180000`. Positive values must be
integers no greater than `2147483647` (the timer's supported range).
Both limits are frozen per run. Unlimited execution can incur unbounded model
costs. Cancellation, provider/network/tool timeouts and fatal-error stops still
apply; this setting controls only the phase deadline.

refAInery does not send an output-token cap (`max_tokens`,
`max_completion_tokens`, or `max_output_tokens`) with agent requests. SDK defaults
are removed at the final request-payload boundary, rather than replaced with a
larger arbitrary limit. Model/provider defaults and actual capacity still apply.
There is no application-estimated context cutoff. Pi's own threshold detection
requests worker handoff as described above; actual compaction is always cancelled.
The former 90-second provider-timeout override is also removed; transport-level
defaults still apply. Provider errors remain visible rather than being hidden by
compaction or automatic replay.

New request IDs use the first two UUID sections, e.g. `request-550e8400-e29b`.
Their shared working directory is `workspaces/<request-id>` under storage,
at `/storage-repo/<environment>/workspaces/<request-id>`. Pi and its native tools
use that exact cwd, without path translation. The agent instructions name it
by resolving `{{ CURRENT WORKING DIRECTORY }}` in the shared `instructions`
text before agent sessions are created. Workspace allocation fails if the directory
already exists; there is no
collision search or retry. Tasks are numbered within the run (`task-001`), and
attempts within each task (`attempt-001`). Stored attempt references include the
task prefix (`task-001-attempt-001`) to keep handovers, exports and review
references unambiguous. Run/session IDs remain unchanged, and historical records
are not renamed or moved.

Plans are
optional, may be reused across turns, and are not prerequisites for assignment or
completion. Success does not require a worker assignment. Handover templates are
prompt guidance, not a required heading checklist enforced by the backend.
See [workflow details](docs/supervised-milestone.md).

## Checks

```sh
python3 refinery.py test check
```

This runs inside Docker:

- TypeScript checking, including the application-owned Pi extensions.
- Node unit/contract tests and Python launcher/schema tests.
- End-to-end Pi sessions with native tools, image reads, outside-workspace access,
  large-output spill files, same-container networking, native JSONL and journals.
- Live mount checks: read-only code/config/SDKs, writable storage, image-installed
  dependencies, and no host home or Docker socket mounts.
- Scripted inference/tool failures, publication barriers, torn writes and corruption.
- Scoped Git checkpoint commits, unrelated-index preservation, and independent
  reconstruction of every committed checkpoint from a real scripted run.
- Chromium checks of the minimal launch page, standalone V1 HTML reference,
  and retained Pi export sandbox protections.

Checks use disposable storage under `refAInery-storage/test/.checks/`; they do
not reset or modify the interactive environment's runs. Playwright and its
matching Chromium are installed in the image. No separately installed browser
or host npm commands are needed. Tests do not invoke 1Password or OpenRouter.

## UI and saved records

`/` serves only the branded header, request textbox and Submit button. Submit
reports that web submission is not connected; it does not send, save or execute
the request. Execution remains through the existing CLI. There is no dashboard
polling or dependency on the config/storage data model in this page.

The V1 and V2 dashboards, session UI, presentation adapters and their UI-specific
tests have been removed. Their old page/asset routes return 404. The existing
saved-record, session-pagination/download and accepted-document APIs remain;
this UI change does not alter harness execution, persistence or guidance.

Open `docs/reference/dashboard-v1.html` directly from disk for a static V1 design
reference. It embeds the old styles and rendered fictional data in one file,
with no scripts, external assets or working controls. It is not served by the app.

New runs store one `workflow.jsonl`, one frozen configuration, and one native Pi
JSONL per session. The journal holds control deltas, accepted Markdown and
supplemental accounting; it publishes checksummed, synced session prefixes.
There are no per-checkpoint/per-inference JSON files or required HTML exports.
See [storage v2](schemas/storage/v2/README.md) for the layout, durable publication
protocol, Git policy, API and recovery boundaries.

Only referenced durable session prefixes and accepted documents are served by
the read APIs; arbitrary files, private copies and workspaces are never web
routes. Review transcripts for sensitive prompts/file contents before sharing.

V1 fictional source records remain untouched in
`refAInery-storage/test/legacy/v1/`, alongside all real config/storage data.
V2-only design data (`test/workshop.json`, `test/transcripts/` and config
`test/config.json`) has been deleted. Neither environment reads design fixtures.

## Storage reset and historical notes

Storage v2 intentionally has **no migration or runtime fallback** from numbered
checkpoint storage. Existing generated test/production records were discarded
with operator approval. Retained V1 design fixtures are historical references,
not another live-storage mode.

- `serve.py [--test]` and `run-once.py [--test]` are small compatibility aliases
  to the same Docker launcher. Prefer the explicit `refinery.py` commands.
- `REFAINERY_BACKEND`, custom storage/config paths and host npm recipes are retired.
- Executable workflow/web extensions and their tests moved from the config repo
  into `source/extensions/` and `tests/`. Both environments use the same code;
  every run still freezes its extension source and hashes.
- Existing milestone artifacts under `build/` have been left untouched. They are
  historical scratch runs, not a third environment. They were not imported into
  the new runtime storage.
