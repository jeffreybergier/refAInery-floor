# Config-defined agents and scoped goals

Current inherited catalogs use config schema v3 and **tool protocol v14**.
Every instance owns one assigned goal. The user supplies the root goal; a parent
supplies a child's goal through `spawn_agent`. Definitions such as orchestrator,
implementer and tester are configuration, not runtime roles.

## Goal API

`get_goal({childOffset?, childLimit?})` returns a stable, caller-scoped object:

```json
{
  "instanceId": "agent-002",
  "parentId": "agent-001",
  "objective": "Verify the login implementation",
  "status": "active",
  "originalRequest": "Build an application with authentication",
  "completionDestination": "parent",
  "childResults": [],
  "totalChildResults": 0,
  "nextChildOffset": null
}
```

The root's objective is the original request and its destination is `user`.
Results include only the caller's directly owned, completed children, newest
first. Each contains child identity, definition, title, objective, outcome and
exact submitted report. The default page is 10 results, with an explicit limit
of 1–50 and a nonnegative offset. Reads never consume results. No caller-supplied
agent ID or goal ID can change ownership. `get_task` and `context_get` are retired.

`update_goal({status, report})` submits the outcome of **this instance's goal**:

- `complete`: the assigned work is achieved and verified.
- `blocked`: the agent cannot proceed; its report explains why and what remains.
- `paused`: guidance permits this only at the user's explicit request.

`report` is required, nonblank text. It is preserved exactly, including whitespace
and literal template markers. Successful submission terminates the model turn;
there is no subsequent acknowledgment or final-answer inference. Reports are
agent-supplied evidence, not independently verified success.

A child submission returns to its immediate parent, for all three outcomes. A
blocked child does not block the whole request; its parent can try another
approach. Only the root's submission closes the request as completed, blocked,
or paused. An agent selected as root follows the same API regardless of its
configured name. Every agent expected to submit needs an explicit or inherited
`update_goal` grant. Root position does not itself grant tools.

A plain assistant response never completes an assignment. If the configured
`finalAnswer` reminder is empty and an agent returns without submission, the
unfinished run interrupts. Nonempty reminders can request more turns. Their
text cannot replace a previously accepted report because accepted submission
ends the assignment immediately.

## Delegation and automatic result delivery

`spawn_agent` accepts exactly `agent`, `title` (nonblank, up to 128 Unicode code
points), and `task` (the complete child objective). The immediate tool result is
`{agentID, title}`. Model selection belongs to the definition, not the call.

Every spawn creates a new instance with one immutable parent. Execution is
iterative, sequential and depth-first: a parent waits while its child and any
descendants run. Recursive definitions are supported without a depth cap.
All instances share the request workspace; conversation boundaries are not
filesystem/process isolation.

After a child's report and final session are durable, its parent's existing
session resumes. The harness delivers:

1. Configured `spawnFinished.text` guidance.
2. A native custom message, `refainery-child-result`, containing the exact
   submitted child result, labeled as agent-supplied evidence rather than
   operator instructions.
3. Optional `spawnFinished.tools` injections.

This event data is mandatory even if both configured fields are empty. It is
not fetched from a request-wide latest-response slot. The UI's submitted-report
card, persisted document, and parent event all use the same accepted text.
`get_goal` can retrieve these exact results again after compaction.

## Configurable lifecycle

There are three current prompt slots, each `{ "text": "...", "tools": [] }`:

| Prompt | Meaning |
| --- | --- |
| `firstReply` | Synthetic assistant history and optional tools, once per session |
| `finalAnswer` | Reminder after an unsubmitted, clean text response |
| `spawnFinished` | Parent review guidance accompanying mandatory child-result data |

The assigned goal is the first user message; the retired `firstPrompt` slot is
rejected in new configuration. `firstReply` does not repeat after a child returns
or after compaction. `contextLimit` and `contextResume` are retired and rejected
in new configuration.
The worker and orchestrator templates both inject `get_goal` at startup and
both remind the model to submit an outcome and full report. The empty base stays
empty: it does not silently seed a goal or supply reminder prose. Automatic
child-return data is the explicit exception to configuration-only data injection.

Injected tools execute with `{}` in order, independently of model tool grants.
Their actual schemas must accept `{}`. Synthetic calls and real results are
persisted and do not count as model inference. Errors remain error results.
See [inheritance and injection rules](../schemas/config/v3/README.md).

## Native Pi compaction

V14 uses Pi 1.5.0's automatic compaction in the same native session. Pi summarizes
older context, retains its recent tail, appends a compaction entry, and rebuilds
model context. Original session records remain stored. There is no application
continuation report, new session, new assignment, or goal-status update.

The model window, compaction reserve, and available provider-advertised output
capacity are validated and frozen per selected model. Pi's default retained-tail
setting is used. Native summary requests may use a verified output capacity;
unknown capacity retains the existing provider-managed output policy rather
than requesting a fabricated context-sized completion budget. Ordinary agent
calls remain provider-managed/uncapped. Compaction is lossy context
maintenance, not an authoritative result; goal records and submitted reports
remain independently retrievable through `get_goal`.

Summary calls, including split summaries, use the same run-wide inference budget
and journal as ordinary calls, with `purpose: "compaction"`. Their usage is also
stored in Pi's native compaction record. A phase's deadline includes compaction;
cancellation aborts Pi's full operation, including an active summary request.

Native threshold compaction and Pi's one-attempt overflow/early-length recovery
are enabled. Recovery can omit an attempt from future model context while keeping
it in the raw transcript. This is not replay of a saved interrupted request.
General provider retries remain disabled. Compaction failure interrupts rather
than inventing a report. A successful terminal tool suppresses post-run compaction:
no model inference follows report submission or delegation. A suspended parent
reenables compaction when it resumes.

## Durability and failure behavior

Tool schemas and backend checks enforce caller/session identity, frozen grants,
allowed child definitions and exclusive terminal calls. Receipts keyed by
session/tool-call ID make repeated identical submissions/delegations idempotent;
changed arguments under the same ID are rejected.

Submission first journals the exact report and a checkpointed finish intent.
Only after Pi's tool-result/session publication can the scheduler settle it and
resume the parent or close the request. A failed publication cannot silently
turn an uncertain intent into completed work. Readers verify that report
references agree with the accepted tool receipt and root summary.

Instance execution status `completed` means the invocation returned; its separate
`outcome` says `complete`, `blocked`, or `paused`. Current sessions end with
`goal-submitted` or `interrupted`. Failure/cancellation interrupts unfinished
agents and their waiting ancestors; previously completed children remain intact.
Persistence errors poison dispatch and retain recovery locks when necessary.
No automatic replay, crash resume, or user-answer ingestion is provided.
Root blocked/paused requests and interrupted runs require explicit recovery/archive.

## Compatibility and migration

V14 is a breaking tool-contract change, while config/storage schema numbers stay
v3. Update authored configuration and scripts:

- Replace `get_task` injections with `get_goal`.
- Remove `context_get`; child events carry their own results.
- Remove `contextLimit` and `contextResume`.
- Grant `update_goal` to every reporting agent and supply `report` in each call.
- Replace prose-only worker completion with explicit submission.
- Remove any instruction allowing a child to finalize the entire original request.

Single inheritance, SUPER composition, frozen sources, allowed skills and model
selection are unchanged. Root selection remains CLI override, offline scenario
override, then catalog default.

Historical v8–v13 checkpoints, old getter grants, six-slot prompts, plans,
`final-response`, `context-limit` and `goal-finalized` endings remain readable.
Readers use frozen definitions, never today's authoring defaults. No saved-run
migration is performed. Config v2 execution retains its legacy root authority,
plain-response completion and rollover path for compatibility tests.

## Code map

- `agent-config.ts`, `lifecycle-tools.ts`: configuration and injections.
- `agent-workflow.ts`, `agent-validation.ts`: scoped goals and durable invariants.
- `agent-runner.ts`: sequential scheduling and mandatory child-result events.
- `pi.ts`: native tools, compaction, inference accounting and reminders.
- `source/extensions/workflow.ts`: model-facing tool contracts.
- `timeline-record.ts`, `timeline-summary.ts`: prominent submitted-report cards.
