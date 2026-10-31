# Config-defined agents and sequential delegation

## Definitions are configuration; instances are execution

Current catalogs use `schemas/config/v2/catalog.schema.json` (`agents.json`) and
`schemas/config/v2/agent.schema.json` (`agents/<id>.json`). There are no reserved
IDs or role fields. A catalog selects a default root and explicitly lists all
available definitions. Extra files do not grant capabilities.

Each definition supplies:

- `id`, `name`, and nonblank `instructions`.
- `availableTools`: native Pi tools and known application tools.
- `allowedAgents`: exact IDs it may spawn. Nonempty exactly when it has
  `spawn_agent`. References must exist in the frozen catalog. Self-recursion and
  mutually recursive definitions are allowed.
- `allowedSkills`: skill filenames; omission means none.
- Optional `model`: an operator-selected model ID; omission inherits `model.json`.
- Optional `prompts`: `firstPrompt`, `firstReply`, `finalAnswer`, `childReview`.

Instructions are complete specialization text, not additions to an orchestrator
or worker template. Shared container/skill guidance and instance-position
protocol are supplied by the harness. Prompt strings are literal—there is no
recursive placeholder language or v1 personality marker composition. Context
is appended as labelled JSON, so a blank prompt never drops an assignment.
The working-directory marker in instructions is resolved before freezing.

`firstReply` is optional assistant-role history, not a model inference.
`finalAnswer` is continuation guidance for an active root, or one reminder after
an empty child result. Omission/blank uses the generic protocol reminder; it
does not disable the root's requirement to update the goal before completion.
Provider errors, truncations and aborts are never retried as empty results.
`childReview` is followed by the child's result and current instance context.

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
The chosen definition must exist and have `update_goal`; this is checked before
intake. The resolved ID is stored in `request.rootAgent`. The default remains in
the frozen config independently of that request override.

A root is a position, not a definition type. An implementer or tester may be a
root. A definition's `update_goal` capability is removed from child tool sets,
and the backend independently checks root identity. Root conversations seed a
real `get_goal` exchange when that tool is available; all instances receive the
original goal in their assignment context.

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

Children receive the original goal and delegated assignment. A parent receives
its direct children's results; context does not implicitly copy every descendant
conversation. There is no `update_plan` tool, plan revision history, or inherited
parent-plan field. Continuation handovers and task/result context preserve progress.

Only the root can update the request goal. A child final response completes only
its assignment. Root goal updates (`complete`, `blocked`, `paused`) are followed
by a final summary with tools disabled.

## Sessions are not child instances

An instance owns an ordered list of native Pi conversations. At context pressure,
Pi's compaction hook is cancelled and tools are disabled. A clean continuation
handover is persisted with `context-limit`; only then may the harness open the
next conversation for the **same** instance. Original objective, assignment, parent,
completed children, and accounting are preserved. The previous handover is
supplied as untrusted notes alongside authoritative control state.

The run-wide inference budget does not reset for a child or rollover. A configured
phase deadline spans rollover setup and prompting. After a child returns, its
parent starts a new prompted phase. There are no new application shell deadlines.

## Authorization and durability

Tool schemas expose only allowed delegation IDs. Backend checks use the bound
instance/session identity, never a caller-supplied parent ID. They validate the
active instance, current conversation, frozen tool grants, allowed target and
root-only goal authority. Receipts keyed by session/tool-call ID prevent a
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
- `source/agents/agent.ts`: generic instance-position protocol.
- `source/backend/agent-workflow.ts`: tree state, identity, actions and persistence.
- `source/backend/agent-validation.ts`: tree/session/checkpoint invariants.
- `source/backend/agent-runner.ts`: iterative sequential scheduling.
- `source/backend/pi.ts`: shared native Pi integration, with an instance binding.
- `source/extensions/workflow.ts`: schemas and Pi-facing workflow tools.

New catalog execution uses tool protocol v11 and storage v3. Historical v8–v10
checkpoints remain readable, including their plans and retired tool grants;
their frozen tool schemas and records are unchanged. New execution has no plan
fields or tool. Configurations without `agents.json` retain the v1 personality
execution path with tool protocol v11; plan exposure and bookkeeping are removed
there too. Their legacy `personality` delegation argument remains unchanged. Historical readers are retained, but no existing run
migration or retention is required for rollout. Current test and production
catalogs are v2; legacy integration fixtures are checked in separately so future
config edits cannot silently redefine regression tests.

The UI remains an unwired request-form placeholder. Root selection is exposed in
the CLI and request records, not through a newly invented web dispatch route.
