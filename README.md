# refAInery

A personal AI workshop with config-defined agents, sequential nested delegation,
durable workflow checkpoints, and native Pi conversations. Submit requests from
the web form or CLI, and review saved request history below the form.

## One development container and shared data

The outer directory is an organizational folder, not another Git repository:

```text
Vibing/refAInery/
  config/            # Configuration Git repo: agents, skills, model, runtime
  storage/           # Storage Git repo: requests, runs, registry
  workspace/         # Per-request workspaces; may contain project Git repos
  refAInery/         # Application Git repo, Docker setup, tests, launcher
```

Run launcher commands from the inner `refAInery/` checkout. There are no active
`test/` or `prod/` data folders. Both modes read the same configuration and saved
history. Test mode is a credential-free viewer, not a separate synthetic dataset.

The server, controller, Pi sessions, Node/npm, browsers and Altivec toolchain run
in the same Compose app service. `run` uses Compose `exec`, not another container.
Both modes use the single `refainery` Compose project. Agents use Pi's built-in
`read`, `write`, `edit`, and `bash` directly; no tool proxy or nested sandbox is
involved. See [architecture policy](AGENTS.md).

The host needs Python 3 and Compose (Docker, or Podman if Docker is not installed). Production execution additionally
needs the 1Password CLI. Node/npm/Pi/browser dependencies are image-installed;
a Docker-managed dependency volume masks host `node_modules`. Rebuild the image
when dependencies change.

| Host directory | Container path | Access |
| --- | --- | --- |
| `refAInery/` | `/app` | Read-only |
| `../config/` | `/config-repo` | Read-only |
| `../storage/` | `/storage-repo` | Read/write |
| `../workspace/` | `/workspace` | Read/write |
| `~/.altivec/altivec-sdk` | `/sdk-archives` | Read-only |
| Docker `viewer-cache` volume | `/cache` | Rebuildable viewer index |

The SDK archive mount falls back to `~/.altivec/.altivec-sdk` if the preferred
directory is absent. It never mounts the enclosing home directory.

Every container boot runs `scripts/start-app.sh`: it validates **all three**
required archives in `/sdk-archives`, then runs `altivec-sdk install` before
starting the server. Missing, invalid, or corrupt archives and extraction errors
fail startup; no server, credential activation, or request execution follows.
Validation runs even when SDKs are already extracted. Agent-created copies in
home/project directories cannot substitute for the mounted archives.
The required filenames are `MacOSX10.5.sdk.tar.xz`, `MacOSX11.3.sdk.tar.xz`, and
`iPhoneOS8.4.sdk.tar.gz`. No SDKs are downloaded, baked into the image, or kept in
persistent SDK volumes. Extracted SDKs live only in the container's writable
layer; replacement discards them and the next boot installs them again.

The Python launcher waits for HTTP health after installation (up to ten minutes)
before attaching logs, fetching credentials, or running an exec action. On
startup failure it prints the service's recent logs and exits nonzero. These
requirements apply to test/viewer startup too; building the image needs no SDKs.
No Docker socket, SSH directory, privileged mode, or host browser tooling is used.
The UI binds to localhost by default. External prompt files arrive over stdin.

The writable container and storage are a **trusted-agent boundary**, not
isolation between agents and the controller. Agents with shell access can modify
storage, run records, and Git history. Read-only mounts do not prevent disclosure.
Normal outbound networking remains available. Files and background services can
survive assignments; fresh conversations do not imply fresh processes or storage.
Storage and workspaces survive container replacement. Checkpoints are not external backups.
The disposable SQLite viewer index lives outside storage in `/cache`; it is never
committed. Removing it (including via `test stop`) only causes a later rebuild.

## Start here

Start the model selected in `../config/model.json` from the Gufo Quickshell
launcher. It creates and joins the persistent
`refainery-container-network` bridge, which Compose joins directly.
For viewer-only startup without Gufo, create it with
`podman network create --ignore refainery-container-network`. Only attach trusted
containers to this bridge: peers can reach both applications' internal HTTP ports.

```sh
python3 refinery.py test build
python3 refinery.py test check
python3 refinery.py test serve
```

Open `http://127.0.0.1:8000`. `serve` attaches without dispatching anything;
`--detach` leaves it running in the background. Test mode cannot submit, execute,
or archive requests. It reads saved registry data without refreshing or writing
it. Live execution requires explicit authorization below. Use the same `--port`
and `--bind` for commands that use the running service. Ctrl-C stops the service and active work; `test stop` removes
the service and dependency volume, never saved data or workspaces.

Use `--bind 0.0.0.0` (Quickshell **Whole network**) to publish on all host IPv4
interfaces instead of **System only** (`127.0.0.1`). Use the machine's IPv4 address
or hostname at port 8000; the launcher also recognizes the local Tailscale DNS
name if available. Same-origin submission checks still apply. There is no client
authentication: after `--enable-submit`, anyone who can reach the port can submit
jobs. Use whole-network mode only on trusted networks. Switching the bind address
recreates the service, so let active jobs finish first.

Switching between test/prod recreates the same service and clears in-memory
credentials. Stop active work deliberately before switching; the launcher does
not resume interrupted requests. There is no shared-data `reset` or `seed-demo`
command. Automated checks use disposable fixtures, never shared run storage.

## One agent concept

The application has one generic agent runtime for catalog-based runs.
**Orchestrator, implementer, tester, researcher, etc. are config definitions—not
built-in runtime roles.** Each invocation creates a new agent instance; each
instance owns one assigned goal and continues in the same Pi session through
native automatic compaction.

The shared config repository supplies `agents.json`:

```json
{
  "schemaVersion": 3,
  "rootAgent": "orchestrator",
  "agents": ["orchestrator", "implementer", "tester"]
}
```

And one `agents/<id>.yaml` per listed definition:

```yaml
schemaVersion: 3
id: implementer
name: Implementer
extends: builtin:worker
availableTools:
  - "{{ SUPER }}"
  - get_goal
  - update_goal
  - spawn_agent
  - read
  - write
  - edit
  - bash
  - skill_list
  - skill_read
allowedAgents: [tester]
allowedSkills: []
```

Agent instructions and prompt text can use literal multiline YAML blocks (`|-`).
The reader accepts data-only YAML 1.2, rejects tags, anchors/aliases, merge keys,
duplicate keys, prototype-related keys and non-JSON values, then applies the
existing JSON Schemas. `agents.json`, model/runtime configuration, and frozen
run snapshots remain JSON. See [YAML authoring and migration](schemas/config/v3/README.md#yaml-authoring-and-migration).

There is no `role` field. Tool access, instructions, skills, and delegation choices
come from config. The application ships `config/agents/agent.yaml` (empty guidance),
`orchestrator.yaml`, and `worker.yaml`. Definitions inherit from `builtin:<id>` or
`config:<id>` using `extends`. Omitted fields inherit; strings and arrays replace,
including empty values. `{{ SUPER }}` inserts the resolved parent's value of the
same field: inline in instructions/prompt text, or as a standalone array element
for permissions and lifecycle tools. Permission overlaps deduplicate; repeated
injections execute repeatedly. Resolved definitions and source hashes are frozen per run.
See [inheritance and lifecycle messages](schemas/config/v3/README.md).

Each prompt is `{ "text": "...", "tools": ["get_goal"] }`. Current message names
are `firstPrompt`, `firstReply`, `finalAnswer`, and `spawnFinished`.
`contextLimit` and `contextResume` are retired. Configured tools execute with `{}`
independently of model permissions; boot/intake validate their actual schemas.
Paired calls and real results are saved as harness injections. The orchestrator
injects `get_goal` and `agent_type_list` at startup; the worker injects `get_goal`
and `skill_list`. The empty base seeds nothing. Overrides replace injections
unless they include `{{ SUPER }}`.

`get_goal` returns **the caller's assigned goal**, original user request,
completion destination, and a page of exact submitted direct-child results.
Optional `childOffset`/`childLimit` select a newest-first page (default 10, maximum
50). `agent_type_list` lists allowed agent IDs/names. `get_task` and `context_get`
are retired; ordinary assistant responses are not authoritative result records.

`spawnFinished` always includes a labeled child-result event containing identity,
objective, outcome and the exact submitted report—even when its configured text
and tools are empty. Configuration controls review guidance and optional tools,
not whether the parent receives its child's result.

`firstReply` runs once per session, not again after compaction or child return.
Both templates have a `finalAnswer` reminder requesting explicit submission.
Clearing it does not enable prose-only completion: a stop without submission
interrupts the unfinished run.

`spawn_agent` requires a nonempty `allowedAgents` list, and
only listed definitions can be spawned. Every spawn creates a new instance with
one immutable parent. Recursive definitions are permitted; there is no arbitrary
depth limit. Execution is still **sequential**, with a parent suspended while its
child (and any descendants) runs. All agents share the request workspace.

```text
orchestrator
└── implementer
    └── tester
```

The offline fixture enables this nested hierarchy. The shared operator catalog
currently lets the orchestrator spawn implementer or tester; neither delegates.
`spawn_agent` accepts only `agent`, `title` (1–128 characters), and `task`:

```json
{
  "agent": "tester",
  "title": "Verify the implementation",
  "task": "Run relevant tests and report evidence and remaining risks."
}
```

A live request resolves its root from `--root-agent`, then the catalog default.
Disposable offline tests may also specify a scenario's `rootAgent`. The resolved ID is saved on the immutable
request. Any catalog definition can start a request; tree position grants no tools:

```sh
python3 refinery.py prod run --prompt-file request.md --root-agent tester
```

`update_goal({status, report})` submits **only the caller's assigned goal**. The
required report is persisted exactly and successful submission ends the assignment
immediately; no later final answer or acknowledgment replaces it. A child returns
to its parent, including for blocked/paused outcomes. Only the root closes the
request. Status is `complete`, `blocked`, or `paused` (the last is intended only
at the user's explicit request). Reports are evidence, not proof of success.
The UI highlights submitted reports, and the same text reaches the parent.

There is no `update_task`, latest-response cache, `update_plan`, or separate plan
bookkeeping. These scoped-goal semantics are **tool protocol v14**, a breaking
change from v13's request-wide goal authority. The chat viewer accepts only v14
runs; pre-production history is not migrated.

Definitions, skill contents, runtime settings, model selection and extension
sources are frozen for each run. Invalid catalogs, missing references, invalid
tools and unavailable skills fail preflight. Tool lists govern workflow behavior;
they are not filesystem security boundaries.

See [agent configuration and execution](docs/agent-trees.md) for prompts,
lifecycle, persistence, failure handling, and compatibility details.

## Skills

Use a flat `skills/` directory containing Markdown files with YAML frontmatter:

```markdown
---
name: Careful review
description: Review changes for correctness and missing tests.
---
Check edge cases and report concrete findings.
```

Grant filenames in each agent's `allowedSkills`. Omission or `[]` grants no
skills. In v3, grant `skill_list` and `skill_read` explicitly in `availableTools`
when the model should call them; they do not require file/shell tools. Exact contents and allowlists are frozen in the run. Pi's native
skill discovery is disabled. Discovery before work is prompt guidance, not an
extra runtime gate.

## Production and credentials

Review `../config/model.json`, `../config/agents.json`, and its agent files
before running. Production execution makes **paid model calls**:

```sh
python3 refinery.py prod serve                  # Viewer only on a fresh server
python3 refinery.py prod serve --enable-submit  # Authorize web execution, boot idle
python3 refinery.py prod run --prompt-file examples/milestone/request.md
```

`prod run` and explicit `prod serve --enable-submit` read 1Password item
**Dev Key - refAInery**. `GITHUB_TOKEN` is still required. `OPENROUTER_API_KEY`
is required only when `../config/model.json` selects OpenRouter. To use Gufo,
select provider `gufo`, the model ID your Gufo launcher serves, and registry
`http://gufo-server:8080/v1/models`. Gufo needs no API key and does not provide
OpenRouter's built-in web search.
For web execution, the launcher sends secrets over Compose exec stdin to a
container-local Unix socket. The server holds them only in memory and passes
them to the runner child when Submit is clicked. No credentials are stored in
files, HTTP responses, arguments, or persistent service configuration. Restarting
the server clears authorization; attaching a viewer to an already-authorized
server does not revoke it. Stop/restart the service to return to viewer-only mode.
Booting or authorizing the server never creates or resumes requests. One submission
runs at a time, and waiting for the runner to report durable acceptance is bounded:
a child that wedges during preflight is cancelled at the deadline and the endpoint
recovers instead of staying busy until a restart. Inspect saved records before
retrying, because nothing is replayed automatically. Native tools intentionally inherit
GitHub credentials via `GH_TOKEN` and `GITHUB_TOKEN`. The harness does not print
tokens or put them in arguments, prompts, snapshots, or remote URLs. This is not
secret isolation from trusted agents sharing the container.

Production publishes scoped **local checkpoint commits** in the storage repo.
It requires an initialized repo with an attached branch, preserves unrelated
staged/unstaged work, and never pushes. Interactive test-mode runs are disabled;
Git tests use disposable repositories. No normal check invokes paid services.

Production registry refreshes also commit each catalog snapshot immediately,
including refreshes while no run is active. A snapshot becomes current only after
its scoped local commit succeeds. Consequently, `prod serve` requires a usable
storage Git repository even without execution credentials; `test serve` remains
read-only. Failed publication retains the snapshot for recovery and records an
explicit registry error, rather than silently accumulating more untracked files.
See [registry snapshot publication](docs/registry-snapshots.md).

### Unattended Gufo startup on refAInery

The `refainery-start@.service` systemd user unit on this host is an on-demand
launcher, separate from the interactive Quickshell button. Give a 1Password
service account read access to a dedicated `refAInery Automation` vault. Create
one item there named `refAInery GitHub` with a single `GITHUB_TOKEN` field. Use
an appropriately scoped GitHub token; do not copy the interactive item or its
OpenRouter key. This launcher only supports the Gufo provider.

On the host, use Bash to provision the service-account token without putting it
on the command line, in shell history, or in a plaintext file:

```bash
(
  umask 077
  mkdir -p "$HOME/.local/state/refainery"
  read -rsp '1Password service-account token: ' refainery_op_token || exit
  printf '\n'
  printf '%s' "$refainery_op_token" | systemd-creds encrypt --user \
    --name=op-service-account-token - "$HOME/.local/state/refainery/op-service-account-token.cred"
)
```

Start with `systemctl --user start refainery-start@127.0.0.1.service`. For
whole-network access, deliberately use `refainery-start@0.0.0.0.service` instead.
There is no web client login; anyone who can reach the whole-network port can
submit. The oneshot ends after enabling submissions, and the container stays up.
Use the usual `refinery.py prod stop` to stop it (not `systemctl stop`). Only the
host-side `op` process receives the 1Password token; the selected GitHub token
still goes to the app's existing production activation path.

## Runtime, context and interruptions

`model.json` selects the default model and optionally sets `contextWindow`
and `compactionReserveTokens`. An agent definition may set `model` to an explicit
model ID; omission inherits the default. `spawn_agent` cannot override models:
use `allowedAgents` to control which model-backed agents a caller can delegate to.
All configured models must support tools and are validated and frozen before
intake. A context override belongs to the selected model: it cannot exceed that
model's catalog capacity, and its reserve must be positive and smaller than the
context. Agent-pinned models are never overridden and never fail the run for it;
each uses its own catalog capacity and Pi's reserve. Without a context override,
every model uses its own catalog capacity.

Pi performs native automatic compaction in the **same session and instance**.
It retains recent context, summarizes older messages, and preserves original
session records. Goal state and submitted reports remain independently readable
through `get_goal`. Compaction is not submission or delegation.

Native one-attempt overflow/early-length compact-and-retry recovery is enabled;
failed attempts remain in raw history even when omitted from future model context.
General provider retries remain disabled. Compaction failure, cancellation and
failed publication interrupt explicitly. No interrupted request is automatically
replayed. Legacy config v2 execution retains its old rollover behavior.

Optional `runtime.json`:

```json
{"schemaVersion": 1, "maxInferenceCalls": 0, "promptTimeoutMs": 0}
```

Zero disables the respective limit. A positive inference budget covers the
entire tree, including native summary calls. A positive prompt deadline covers a
prompted phase and compaction; waiting for a child does not consume the parent's
next phase. There
are no new depth, process, output, CPU, memory, or shell caps. Pi's native tool
cancellation/timeouts and provider limits remain. Unlimited runs can incur
unbounded costs.

### Tool-only loop checks

Each agent instance counts consecutive completed model rounds with tool calls
and **no non-whitespace answer text**. One model response plus all its tool
results is one round, even if it calls multiple tools. Any ordinary model text
resets the count, including text alongside tools. Thinking, tool-result text,
and harness messages do not reset it. Empty/thinking-only replies without tools
and failed/truncated attempts do not advance it or create retries.

After 20 qualifying rounds, Pi receives a labeled harness steering prompt after
all tools finish and before the next model request. The counter then resets;
another 20 qualifying rounds can prompt again. This does not cancel execution,
start a new session, or add a hard round limit. Compaction and child delegation
preserve the per-instance count. A threshold reached on `spawn_agent` waits for
the parent's resumption; successful goal submission never triggers another turn.

Edit **`workflowText.toolOnlyLoopPrompt` in `source/extensions/workflow.ts`** to author the
message. Its initial value is exactly `"TODO:"`; it is intentionally not a useful
instruction until you replace it. Like other workflow extension source, the text
is frozen for each new run, so editing it does not change an existing run. The
injected prompt is retained as a native `refainery-tool-loop-check` custom message
and displayed as a **Tool-only Loop Check** card. It reaches the provider as
user-role context, not as model output or a replacement system prompt.

### Model-failure diagnostics

New inference results include content-free diagnostics: configured context and
reserve sizes, final serialized request bytes, message-role/tool/call/result
counts, explicit output limits (empty means omitted), and observed HTTP status
and recognized request IDs. Failed calls also save a **Model Failure Diagnostics**
card in the native session, visible even without a provider response ID. It is
supplemental metadata, not model context, and leaves the original Pi error intact.

Diagnostics classify known failure reasons (for example context limit, rate limit,
unsupported parameter, or unavailable provider), retain allowlisted error codes
and parameter names, and extract recognized numeric token-limit details. These
categories are inferred, not a verbatim provider explanation. Unknown failures
stay unknown; they are not treated as proof of overload. Arbitrary error prose,
raw provider bodies, prompt/tool content, schemas, URLs, and authorization headers
are **not copied into diagnostics**, because even error messages can echo secrets.
HTTP error-body inspection is limited to 32 KiB and 250 ms; unavailable/oversized
bodies are labeled. It does not consume or cancel the SDK's original response,
change request parameters, or add retries/network calls. Existing native Pi
records remain authoritative and are not rewritten by this supplemental feature.

Every goal update requires its report in the tool call, not a subsequent reply.
Root blocked/paused and interrupted runs block new intake until explicit recovery or
archiving. There is no automatic replay, queue draining, or resume API.

```sh
python3 refinery.py prod archive --run-id run-<existing-id>
```

Archiving a stopped, inspectable run writes metadata without deleting history,
resuming work, or declaring success. Active/corrupt records and existing recovery
locks are rejected. A failed publication retains the lock for operator review.

## Validation and saved records

```sh
python3 refinery.py test check
```

Docker checks include TypeScript, Node and Python contracts, native Pi tools,
nested delegation, scoped report submission, root selection, historical plan
readability, native compaction, legacy context rollover, cancellation, run-wide
budgets, persistence failures, frozen config, and independently
reconstructed Git checkpoints. Chromium checks cover submission, snapshot request history, error states,
keyboard/mobile behavior, bounded indexed timelines, explicit optional refresh,
source-integrity checks, a 6,000-response/3,000-tool-result performance fixture, and sandboxed Pi
exports. Manual views never poll. Checks use disposable storage under `/tmp`, with
scripted configuration in `tests/fixtures/config/`. See the
[scoped-goal validation record](docs/scoped-goals-validation.md) for tested
invariants and the remaining live-provider/model-quality checks.

`/` contains the branded request form and newest-first saved request history:
original prompt, status, timestamps, model/root agent, phase and result summary.
Running requests are highlighted in orange; completed requests use green, and
blocked/paused/failed requests use an attention state. Archived records remain
visible. Status describes the last saved checkpoint, not proof of a live worker.
Request titles open a separate job-detail page; the list has no inline details
expansion. Job pages use one rebuildable SQLite index for the storage layer,
with a worker thread in the same app service handling ingestion and queries.
The raw text remains authoritative. Warm list/detail reads still verify source
hashes, but do not reparse unchanged native history. Appends index only new native
lines, and historical publication hashes are checked in a forward pass.

The viewer initially fetches at most 100 compact records (configurable up to 200),
not the complete transcript or unopened payloads. Previous/Next links use pinned
keyset cursors. Native GET filters retain level, literal full-text substring
search, page size, chronological/reverse order and the tool-error override in the
URL. Levels are cumulative: Workflow, Conversation (default), Activity, and
Details. Conversation includes readable `spawn_agent` assignments, `get_goal`
context, `update_goal` attempts/acknowledgments, and child reports delivered to
parents. Assignment, Context, and Result cards preserve exact text with lazy
full-text disclosures; original requests and previous child reports can be
expanded separately. Submission attempts are explicitly acceptance-pending.
Accepted goal reports remain readable Workflow-level cards, rather than
collapsed tool JSON. Ordinary tool failures belong to Activity (3); handoff
failures remain Conversation-visible. **Always Show Tool Errors** is on
by default and also exposes them at lower levels; switching it off restores
strict tool tiers, without hiding non-tool failures. The toggle applies immediately
and still respects search. Mixed messages keep their source block indexes.
Search includes full readable
text even when a match is outside the preview, but excludes opaque signatures,
image data and redacted reasoning. Search never accepts SQL.

Numbered sticky sections preserve agent ownership, ancestry and parent resumption
in journal causal order. Native compaction stays in the same agent session.
The roster highlights the section being read, not worker liveness. Stable group/item links seek directly to the relevant
page without loading intervening history. Tool calls/results retain exact
session/branch-scoped links and stable T01/T02 references. Applying filters/order
navigates to a new page; it no longer reverses a full transcript in browser memory.

Full records, source payloads and frozen instructions are fetched only when opened
and reused on reopening. Structured JSON keeps safe, read-only nested table
previews; plain text retains bounded previews. Large records also offer direct
source downloads without browser rendering. Saved model responses show available
timing, tokens and labeled reported/estimated cost. Accounting comes from existing
Pi/inference records, not extra provider requests, and does not double-count the
same cost or reasoning tokens.

Static CSS/JS use versioned caching and Brotli/gzip; saved data remains `no-store`.
No frontend framework, browser SQLite engine or external assets are added.
See [saved job timelines](docs/job-timeline.md) for the API, integrity/performance
tradeoffs, coverage, provenance and safety.

Browser checks generate comprehensive synthetic timeline examples in disposable
storage, including nested execution and archived interruptions. They never seed
shared history or make model calls.

Manual refresh remains the default. An optional job-page checkbox checks for
completed activity every five seconds on running runs, pauses in hidden tabs,
and reloads the newest page on change. Open details, filter editing and older
pages instead receive a Show latest activity link. No token streaming or automatic
execution is involved. Revision conflicts explicitly request a refresh rather
than mixing snapshots. Full-snapshot and offset-page APIs remain available with
the same v14-only chat contract.
The request list still has no polling or automatic navigation after submission.
Submission returns success only after initial request/run checkpoints are durable.
Only one request runs at a time; the existing writer lock and recovery checks also
prevent concurrent CLI execution. Requests are not queued or retried automatically.
If a submission response is lost, reload and inspect records before trying again.
The local HTTP submission route requires same-origin JSON and a custom header.
Saved-record, accepted-document and native-session read/download APIs remain;
workspaces, activation credentials and arbitrary files are not web routes.

New catalog runs use [storage v3](schemas/storage/v3/README.md): one workflow
journal, one frozen configuration, and native Pi JSONL per conversation. No
storage migration is required. The chat read path requires storage v3 **and**
`refainery-tools-v14`; it rejects older two-role and agent-tree runs with HTTP 422.
Old pre-production runs may be deleted, including v13 runs whose outer storage
schema is also v3. Operator configuration should receive best-effort migration
instead. Separate legacy execution/inspection APIs are outside this viewer
cleanup; v1 personality configuration and two-role execution are retired. Boot and intake
require an `agents.json` catalog; missing catalogs never fall back to implicit
roles. Both v2 and v3 JSON catalogs use the same generic runtime. V2 shared
guidance lives in `config/catalog-v2.json`; v3 guidance comes solely from its
resolved definitions. Generic prompt assembly lives in
`source/backend/agent-prompts.ts`, not a second set of TypeScript agent configs.
The existing [supervised milestone](docs/supervised-milestone.md) and
[storage v2](schemas/storage/v2/README.md) documents describe that older protocol.
