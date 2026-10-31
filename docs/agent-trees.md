# Config-defined agents and sequential delegation

## Definitions are configuration; instances are execution

Current catalogs use [config v3](../schemas/config/v3/README.md). The catalog
selects a default root and lists concrete definitions. IDs do not imply roles.
Extra files can be inheritance parents but are not automatically runnable agents.

`config/agents/agent.json` is the empty base in the application repository.
`orchestrator.json` and `worker.json` extend it with reusable guidance. Environment
files extend `builtin:orchestrator`, `builtin:worker`, or `config:<id>` explicitly.
Single inheritance resolves before validation/intake. Omitted fields inherit;
strings and arrays replace (including empty values). `{{ SUPER }}` inserts the
resolved parent's same field, inline in text or as a standalone array element.
Permission lists deduplicate overlaps; lifecycle tools preserve duplicates and
order. Message `text` and `tools` compose independently. Identity/name are local,
not inherited. Cycles and missing
parents fail preflight. Resolved definitions and ordered source hashes are frozen.

Concrete definitions have a name and resolved tools, delegation IDs, skills,
optional model, instructions and lifecycle messages. `spawn_agent` requires a
nonempty `allowedAgents`; targets must be listed in the catalog. Recursive
execution definitions are allowed even though inheritance cycles are forbidden.
`model` inherits from the parent or ultimately `model.json`.

No shared personality, skill instructions, role prose or task/context JSON is
silently appended for v3, even when instructions are empty. SUPER resolves only
at config load. The working-directory marker in instructions remains supported.
Task data is delivered through explicit tools/injections. Environment guidance
belongs in explicit configuration or skills.

Each lifecycle message is `{ "text": "...", "tools": ["get_goal"] }`:

- `firstPrompt`: initial user guidance.
- `firstReply`: optional synthetic assistant history, once per conversation, not inference.
- `finalAnswer`: requests another turn after a clean final response, at any depth.
- `spawnFinished`: parent review guidance after a child finishes.
- `contextLimit`: system guidance requesting a handover with model tools disabled.
- `contextResume`: user guidance replacing `firstPrompt` in a successor conversation.

`firstReply` runs again in a successor but not on a child's return. A configured
`finalAnswer` keeps requesting work until delegation, goal update, context pressure
or interruption. Empty reminders let assignments return; they do not finalize
the goal. The worker template deliberately has an empty reminder.

Empty text does not disable configured tools. Empty text and tools together disable
that message's guidance/injections; no fallback is substituted. A goal still
cannot complete without an explicit goal update. A missing context-limit message
stops explicitly rather than silently compacting. Provider errors, truncations
and aborts are not retried as empty responses.

Configured tools execute with `{}` in array order and produce paired synthetic
assistant calls and actual results. Boot and intake check that an executable tool
exists and its real schema accepts `{}`. There is no separate approval list,
agent-permission check or lifecycle restriction; duplicates execute repeatedly.
These host calls never activate the tool for the model. Errors become real error
results, not invented successes. Pi's native executors are used directly.
Injection metadata records the event/call ID, and exchanges are persisted before
inference. An uncertain interrupted run is never automatically replayed.
Context-limit injections consume handover reserve; large results can cause overflow.

Model selection belongs to definitions, not tool calls. `allowedAgents` controls
which model-backed definitions a caller can spawn. Every configured model is
validated for catalog availability, tool support and context capacity before
intake, and its resolved limits are frozen. `model.json` context/reserve overrides
apply to every selected model; without a context override each model uses its
own catalog capacity. Root selection, nested calls, parent resumption and context
rollover all retain the selected definition's model. Inference records identify
the actual requested model per call.

## Request root

Selection precedence is CLI `--root-agent`, scenario `rootAgent`, catalog default.
The chosen definition must exist; this is checked before intake. Goal-update
permission may instead be granted to a delegated agent. The resolved ID is stored in `request.rootAgent`. The default remains in
the frozen config independently of that request override.

A root is only a scheduling position. Tool grants do not depend on tree depth.
The backend checks the active instance/session and its configured permissions,
not whether it is the initial caller. V2 execution retains its legacy root rules.

Both v3 specializations explicitly inject `get_goal`, `assignment_get`, and
`agent_type_list` through `firstReply.tools`. These return the original goal,
`{task}` for the current assignment, and the frozen allowed agent IDs/names.
They grant model access to `agent_type_list`; explicit permission overrides must
include SUPER or that tool name to retain it.

`context_get` returns only the latest successful model final-response text for
this request, or null before any response. It updates after the model response
and inference record are durable, including text followed by a final-answer
reminder. Synthetic assistant history, text with tool calls, provider failures,
truncation, cancellation and failed publication do not overwrite it. Reads do not
consume it. Built-in templates inject it at `spawnFinished` and `contextResume`.
Those configured texts explain the meaning; there is no extra handoff-type field.
The same getter can be model-callable if configured. The value is request-local,
not an independent per-agent mailbox; depth-first execution ensures the intended
response is latest at these continuation boundaries. Old messages remain in
native history, not in a growing context snapshot.

## Tree and scheduler

Every spawn creates a new `AgentInstance` with an immutable instance ID,
definition ID, parent ID, title and assignment.
The stored tree cannot contain cycles: a parent always predates its child.
Recursive *definitions* are not cyclic *instances*.

There is one active branch. Parents wait while children run, and only the deepest
active instance is prompted. This is an iterative depth-first scheduler, not
recursive JavaScript execution or parallel agents. There is no arbitrary depth
limit. Delegation loops can still consume unlimited inference when runtime
budgets are disabled; configuration and instructions should avoid pointless work.

`spawn_agent` takes exactly `agent`, `title` (nonblank, at most 128 Unicode
characters), and `task` (nonblank full instructions). It has no model override or
separate rationale. The backend stores `task` as the instance's `assignment` to
preserve the existing storage/context representation. The immediate result is
`{agentID, title}`: the new instance ID and the exact supplied title. The child's
final response arrives later; internal handoff signaling is not part of this payload.

A successful `spawn_agent` call yields to the harness. Its intent and parent
session are durable before child dispatch. After the child returns a nonempty
final response, its result and native session are published before its immediate
parent resumes. The parent reviews that evidence and may continue, delegate
again, or finish its own assignment. Workspace files and processes remain shared.

Configured startup getters supply the goal and delegated assignment; configured
continuation getters supply child results or handovers. No descendant
conversation is implicitly copied. There is no `update_plan` tool, plan revision history, or inherited
parent-plan field. Continuation handovers and task/result context preserve progress.

Any granted `update_goal` call changes the entire request goal (`complete`,
`blocked`, `paused`), then requires the caller's final summary with tools disabled.
Waiting ancestors do not resume: their assignments become `stopped`, with
`goal-finalized` session endings and no fabricated results. Ordinary child final
responses complete only their assignments. If the initial assignment returns
without updating the goal, execution interrupts rather than claiming success.

## Sessions are not child instances

An instance owns an ordered list of native Pi conversations. At context pressure,
Pi's compaction hook is cancelled and tools are disabled. A clean continuation
handover is persisted with `context-limit`; only then may the harness open the
next conversation for the **same** instance. Original objective, assignment, parent,
completed children, and accounting are preserved in workflow state. The latest
handover is supplied only through configured `context_get` injection. Fresh
startup getters can re-supply the immutable task and goal independently of the
lossy handover. This is compaction via conversation rollover, not a new assignment.

The run-wide inference budget does not reset for a child or rollover. A configured
phase deadline spans rollover setup and prompting. After a child returns, its
parent starts a new prompted phase. There are no new application shell deadlines.

## Authorization and durability

Tool schemas expose only allowed delegation IDs. Backend checks use the bound
instance/session identity, never a caller-supplied parent ID. They validate the
active instance, current conversation, frozen tool grants and allowed target. Receipts keyed by session/tool-call ID prevent a
repeated delegation call from creating duplicate instances; changed arguments
under the same ID are rejected.

Capabilities govern application workflow, **not filesystem security**. Native
shell access in the trusted container is intentionally unrestricted by these
allowlists. No separate agent sandbox is introduced.

Provider failures, cancellation, missing final responses and exhausted budgets
interrupt the tree. Waiting ancestors are marked interrupted, not completed.
There is no synthesized success, automatic retry, or automatic replay. A child
reporting an ordinary blocker can still return a final handover for its parent
to assess; a transport/persistence failure is an interruption, not such a report.
Persistence/publication failures poison dispatch and retain recovery locks when
state is uncertain. Blocked/paused requests require explicit recovery/archive;
a live context rollover is not a crash-resume feature.

## Code map and compatibility

- `source/backend/agent-config.ts`: catalog validation and frozen definitions.
- `config/agents/*.json`: inherited built-in guidance.
- `source/backend/lifecycle-tools.ts`: real tool definitions and injection validation.
- `source/backend/agent-prompts.ts`: task-data/workspace helpers, tool-boundary
  protocol and v2 catalog instance-position protocol.
- `source/backend/agent-workflow.ts`: tree state, identity, actions and persistence.
- `source/backend/agent-validation.ts`: tree/session/checkpoint invariants.
- `source/backend/agent-runner.ts`: iterative sequential scheduling.
- `source/backend/pi.ts`: shared native Pi integration, with an instance binding.
- `source/extensions/workflow.ts`: schemas and Pi-facing workflow tools.

Config v3 execution uses tool protocol v13 and storage v3. The protocol version
records the switch to explicit context and capability-based goal finalization;
existing v3 overrides must explicitly configure desired data injections.
Historical v8–v12 checkpoints remain readable, including plans and retired tool grants. Readers
use frozen definitions, never today's inheritance sources. No run migration is
required. Both v2 and v3 JSON catalogs execute through the generic tree runtime.
V2's shared guidance is data in `config/catalog-v2.json`; v3 does not append it.
The v1 personality loader, implicit default roles and two-role runner are removed.
Boot and intake require `agents.json`. Historical two-role storage remains
readable without loading agent defaults or executing frozen code.

Root selection is exposed in the CLI. Web submissions use the catalog default.
