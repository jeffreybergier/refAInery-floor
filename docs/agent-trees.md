# Config-defined agents and scoped goals

Current inherited catalogs use config schema v3 and **tool protocol v17**.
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
- `failed`: the agent cannot complete the assigned work.

`report` is required, nonblank text. It is preserved exactly, including whitespace
and literal template markers. Successful submission terminates the model turn;
there is no subsequent acknowledgment or final-answer inference. Reports are
agent-supplied evidence, not independently verified success.

A child submission returns to its immediate parent, for all three outcomes. A
blocked child does not block the whole request; its parent can try another
approach. Only the root's submission closes the request as completed, blocked,
or failed. All three outcomes stop unfinished descendants and free their
provider seats. Saved reports are preserved; started descendants are marked
interrupted and work that never began inference is marked skipped. A restart
does not resume those agents. An agent selected as root follows the same API regardless of its
configured name. Every agent expected to submit needs an explicit or inherited
`update_goal` grant. Root position does not itself grant tools.

A plain assistant response never completes an assignment. A parent with an
outstanding report can end its turn without submitting; it parks until another
report is ready. Otherwise, if the configured `finalAnswer` reminder is empty,
a root that returns without submitting is interrupted. A child that ends
without a report returns an `interrupted` outcome to its parent. Nonempty reminders can request more turns. Their
text cannot replace a previously accepted report because accepted submission
ends the assignment immediately.

## Delegation and automatic result delivery

`spawn_agent` accepts exactly `kind`, `title` (nonblank, up to 128 Unicode code
points), `goal` (the complete child objective), and optional `budgetMs` (a
per-branch wall-clock budget, 1_000–86_400_000 ms). The immediate result is a
receipt containing `agentID`, `title`, `status: "staged"` and
`notify: "agent_returned"`, not the child's report. `list_agents` is an
argument-free, read-only roster of the caller's direct children, including
their current status and whether their report was delivered. Model selection belongs to the definition, not the call.
A branch budget clock starts when the child is admitted to its conversation,
so queue waits never extend it. Near expiry the worker receives a wrap-up
notice and delegation is disabled; at expiry only that branch ends with a
`timed_out` result and an honest unfinished-work report, while siblings keep
running. The root time bound remains a hard ceiling over all branches.

A parent can make multiple `spawn_agent` calls in one assistant tool round,
including alongside ordinary tools. Those calls are independent, not an
ordered script. No child starts until the whole round finishes, the matching
results are durable, and the parent has released its provider seat. The
coordinator then parks the parent and queues the children through the same
per-provider limits and priority ordering as other goals. Waiting parents
make no model requests and hold no seat. `update_goal` must still be called
alone. The legacy `terminalCallRequired` configuration field is accepted for
schema compatibility; the worker supplies the update-only diagnostic.

Every child has one immutable parent; recursive delegation is supported. All
instances start in the same configured directory, so give siblings independent read-only
work or disjoint write scopes. Conversation boundaries are not filesystem or
process isolation.

The first ready report queues the parent through the shared provider scheduler.
On admission, its existing session resumes via `agent_returned` with all reports
that became ready while it waited. The harness delivers:

1. Configured `spawnFinished.text` guidance.
2. A native custom message, `refainery-child-result`, containing the exact
   submitted results, labeled as agent-supplied evidence rather than operator
   instructions. A single child keeps the flat result shape; multiple children
   appear under `children` in spawn order, regardless of completion order.
3. Optional `spawnFinished.tools` injections.

This event data is mandatory even if both configured fields are empty. It is
not fetched from a request-wide latest-response slot. The UI's submitted-report
card, persisted document, and parent event all use the same accepted text.
`get_goal` can retrieve these exact results again after compaction.

## Configurable lifecycle

There are three current prompt slots, each `{ "text": "...", "tools": [] }`:

| Prompt | Meaning |
| --- | --- |
| `firstReply` | Harness guidance and optional tools, once per session |
| `finalAnswer` | Reminder after an unsubmitted, clean text response |
| `spawnFinished` | Parent review guidance accompanying mandatory child-result data |

The assigned goal is the first user message; the retired `firstPrompt` slot is
rejected in new configuration. `firstReply` does not repeat after a child returns
or after compaction. `contextLimit` and `contextResume` are retired and rejected
in new configuration.
The built-in base does not seed additional text or tools. Automatic child-return
data is the explicit exception to configured lifecycle injections.

Injected tools execute with `{}` in order, independently of model tool grants.
Their actual schemas must accept `{}`. Calls and real results are recorded in a
native harness message; they do not count as model inference. Errors remain error results.
See [inheritance and injection rules](../schemas/config/v3/README.md).

## Native Pi compaction

The installed Pi CLI compacts context within the same native session. Original
session records remain stored, and exact reports remain available via `get_goal`.
Compaction is not an assignment result and does not start a new conversation.
The prompt deadline and provider seat cover compaction; cancellation aborts the
Pi operation. A successful goal submission or the end of a round with staged spawns yields
without further compaction or model inference.

## Durability and failure behavior

Tool schemas and backend checks enforce caller/session identity, frozen grants,
allowed child definitions and standalone goal submission. Receipts keyed by
session/tool-call ID make repeated identical submissions/delegations idempotent;
changed arguments under the same ID are rejected.

Spawns and goal submissions commit their exact receipts and intent to SQLite
before returning success to Pi. The coordinator checks the matching tool
results in the synced native Pi session before atomically making a batch
runnable or accepting a report. It never dispatches a partly acknowledged
batch. Cancellation is committed before aborting workers and queued children;
a cancelled or interrupted parent round does not launch staged work.
Previously completed children and Pi history remain intact.

Coordinator write failures halt dispatch. On restart, claims that had not
started are eligible and compatible running workflows continue using their frozen
agent definitions and bound Pi sessions. Completed child results are reused. A
pending spawn requires the saved handoff and all matching native results; a
pending goal submission requires its matching result. An unverifiable handoff
interrupts the run. Cancelled and blocked goals are not automatically resumed.

## Code map

- `agent-config.ts`, `lifecycle-tools.ts`: configuration and injections.
- `agent-workflow.ts`, `coordinator-state.ts`: scoped goals and durable state.
- `agent-runner.ts`: branch dispatch and grouped child-result events.
- `host-runner.ts`, `pi-rpc.ts`: native Pi process, tool grants and RPC.
- `source/extensions/workflow.ts`: model-facing tool contracts.
- `pi-persistence.ts`: verification and syncing of native Pi tool results.
