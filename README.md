# refAInery

A personal AI workshop with a dark Bootstrap control room and a Pi-backed,
supervised workflow: one request, sequential workers, optional plan revisions,
handover, review, checkpoint Git history, native Pi JSONL and a live session viewer.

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
| 1Password | Not used | API key for an explicit run only |
| Application, tools and checks | Docker | Docker |

Both environments use **the same runner, schemas, workflow tools, persistence,
Pi sessions, workflow journal and dashboard reader**. Only model responses and catalog sourcing
differ. Test runs execute actual tools, not fabricated tool results.

The host needs Python 3 and Docker Compose. Production execution additionally
needs the 1Password CLI and both model and GitHub credentials. No host Node, npm, Playwright or Apple SDK installation
is needed. Image building downloads dependencies; subsequent runs use the image.
Source is mounted for development, but `node_modules` stays inside the image.
Rebuild after changing dependency manifests or the Dockerfile.

## Start here

From `refAInery/`:

```sh
python3 refinery.py test build
python3 refinery.py test run
python3 refinery.py test serve
```

Open `http://127.0.0.1:8080`. Run and serve are separate actions: starting the
viewer never dispatches a request. Run another command in a second terminal and
watch saved progress refresh automatically every two seconds (or click **Refresh saved workflow**). Use `--port 8090` with
`serve` to view test and production simultaneously. Ctrl-C stops the foreground
container.

The default scenario is `happy-path`. It scripts the orchestrator's plan and
assignment, then exercises the worker's `write`, `read`, `edit` and `bash` tools,
handover, final review and completion. Pi owns the native conversation files;
refAInery renders them directly, including while a run is in progress. Model responses are scripted; this is not a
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
      "arguments": {"markdown": "# Plan\nDescribe the assignment."}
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

## Agent roles and personalities

The harness owns the fundamental orchestrator and subagent contracts. Review
instructions and prompts in the marked top sections of `source/agents/shared.ts`
(`instructions` and `workflowMessages`),
`orchestrator.ts`, and `subagent.ts`; workflow descriptions have an equivalent
section in `source/extensions/workflow.ts`. Workflow state and persistence logic
live in `source/backend/workflow.ts`.

Each role has editable `instructions`, `firstPrompt`, `firstReply`, and
`finalAnswer` slots; the orchestrator also has `subagentReview`. `firstReply`
seeds assistant-role history once. A nonblank `finalAnswer` enables one bounded
reminder for a text-only stop without a terminal workflow action. Marker-only
slots are authoring placeholders; request/assignment/handover data is still supplied.

The orchestrator's `instructions` supports `{{ AVAILABLE_SUBAGENTS }}`, expanded
at configuration loading to the exact IDs in the frozen subagent allowlist. This
makes valid `spawn_subagent` personality values explicit in its system prompt;
the tool schema and backend still enforce the same choices.

The orchestrator's `firstPrompt` supports `{{ REQUEST }}` for the literal request
and `{{ PLAN_TEMPLATE }}` for the editable `planTemplate` constant at the top of
`source/agents/orchestrator.ts`. Expansion is single-pass: markers inside inserted
request/template text stay literal. If `{{ REQUEST }}` is omitted, request JSON is
still appended so blank or older templates cannot lose the task. The plan template
is retained in each run's agent-text snapshot.

The subagent's `firstPrompt` supports `{{ ASSIGNMENT }}` (the orchestrator's
delegated task), `{{ REQUEST }}` (the original user request), `{{ PLAN }}` (the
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
The model key stays in the controller; the GitHub token is passed to production
workers as `GH_TOKEN` and `GITHUB_TOKEN`, with a GitHub HTTPS credential helper
using `gh auth git-credential`. No token is placed in command arguments, remote
URLs, run snapshots, or workspace credential files by the harness. Worker
processes and Docker administrators can access the worker environment; agents
must not print credentials. GitHub authentication does not provide Actions
repository secrets or override the token's repository permissions.

```sh
python3 refinery.py prod serve
python3 refinery.py prod run --prompt-file examples/milestone/request.md
```

**Production run makes paid model calls.** Only that action invokes 1Password.
The viewer can refresh the public catalog without credentials. There is no interactive
GitHub login, storage clone, SDK installation, or arbitrary config/storage-root
option in normal startup. Both directories are the sibling `prod/` directories.

Production runs also receive the storage repository in the trusted controller
for automatic **local checkpoint commits**. An initialized repository with an
attached branch is required; unrelated staged/unstaged work is preserved. No
commits are pushed. Interactive test runs remain uncommitted; checks exercise Git
publication in disposable repositories. The viewer does not get this Git mount.

The existing worker sandbox is retained: Pi and orchestration run in the app
container; file/shell tools execute in a separate Altivec worker with only its
scratch workspace. The trusted controller has Docker socket access to manage
workers. Credential-enabled production workers use Docker bridge networking
for GitHub access; this is outbound network access, not a GitHub-only egress
allowlist. Test workers remain offline (`--network none`) and receive no GitHub
or model credentials, including credentials inherited by the host launcher.
Workers retain the read-only root filesystem, unprivileged user, dropped Linux
capabilities, no-new-privileges setting, and workspace-only host mount. File tools
can access other container paths (including `/altivec` and `/tmp`), subject to
filesystem permissions. They do not gain access to unmounted host app checkouts.
There are no application-imposed CPU, memory, process-count, or `/tmp` size limits;
Docker/host defaults still apply, including the default tmpfs capacity for `/tmp`.
Shell commands have no default deadline; an explicit tool timeout is honored
without a 30-second cap. Docker management and file operations retain a separate
45-second timeout. Docker output capture has no byte ceiling; Pi's normal tool
result truncation still applies. Only workspace files persist across workers.

The workflow is still supervised and single-request, with no automatic queue
draining or replay. Multiple worker assignments are supported sequentially;
each gets a fresh sandbox using the same workspace and pinned image.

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
worker, the threshold hook records one notification, limits its tools to
`finish_task`, and queues the existing `contextHandback` text unchanged as an
application instruction. Pi stores it as a system-role message; its provider
adapter maps instructions to the supported system/developer wire role, not a
user message. The worker must submit its handover with `stopReason:
"context-limit"`; normal persistence and orchestrator review then proceed.

The notification is latched for that worker, preventing repeated compaction
attempts while it uses the reserve to finish. No history is summarized, omitted,
or replaced. Manual compaction is also cancelled. Actual provider errors are
preserved without overflow-compaction/replay. A large turn can still exhaust
provider capacity before handoff; the reserve is headroom, not a guarantee.
The orchestrator has no `finish_task`: its threshold is an explicit interruption,
not a fabricated worker handover. Its context exhaustion is recorded for review.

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
sessions, request and workspace remain unchanged and visible in the viewer,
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
passed to Pi as its controller-side cwd and mounted alone at
`/workspace/<request-id>` in the worker. The agent instructions name that worker
path by resolving `{{ CURRENT WORKING DIRECTORY }}` in the shared `instructions`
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
- End-to-end Pi sessions with real worker tools, native JSONL and workflow journals.
- Scripted inference/tool failures, publication barriers, torn writes and corruption.
- Scoped Git checkpoint commits, unrelated-index preservation, and independent
  reconstruction of every committed checkpoint from a real scripted run.
- Chromium checks of the live timeline/session viewer, safe Markdown, branch
  controls, JSONL/HTML downloads, and historical design fixtures.

Checks use disposable storage under `refAInery-storage/test/.checks/`; they do
not reset or modify the interactive environment's runs. Playwright and its
matching Chromium are installed in the image. No separately installed browser
or host npm commands are needed. Tests do not invoke 1Password or OpenRouter.

## UI and saved records

`/` opens `/v1`. `/v2` redirects to the shared workflow view in both environments.
The timeline/inspector shows saved executions, plans, handovers, checkpoint
history, model identities and native session links. Both timeline and session
viewer refresh saved progress every two seconds. This is completed-message/turn
progress, not token streaming or a heartbeat. Tool success and acceptance of a
result remain distinct.

New runs store one `workflow.jsonl`, one frozen configuration, and one native Pi
JSONL per session. The journal holds control deltas, accepted Markdown and
supplemental accounting; it publishes checksummed, synced session prefixes.
There are no per-checkpoint/per-inference JSON files or required HTML exports.
See [storage v2](schemas/storage/v2/README.md) for the layout, durable publication
protocol, Git policy, API and recovery boundaries.

Sessions open in a separate native viewer with active/all-branch controls,
optional system/thinking content, safe Markdown, expandable tools, and a JSONL
download. HTML is generated only on demand from the visible safe view. Only
referenced durable session prefixes and accepted documents are served; arbitrary
files, private copies and workspaces are never web routes. Review transcripts
for sensitive prompts/file contents before sharing.

Historical design fixtures are retained for regression checks, not another
runtime mode. V1 fixtures now live in `refAInery-storage/test/legacy/v1/`; the
older v2 fixtures remain `test/workshop.json`, `test/transcripts/` and config
`test/config.json`. Neither environment's normal dashboard reads these fixtures.

## Storage reset and historical notes

Storage v2 intentionally has **no migration or runtime fallback** from numbered
checkpoint storage. Existing generated test/production records were discarded
with operator approval. Historical design fixtures remain regression inputs,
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
