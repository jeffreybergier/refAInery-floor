# Agent tree storage v3

Catalog-based runs use v3 checkpoints in the existing append-only workflow
journal. Physical layout remains:

```text
requests/<request-id>.json             # Immutable prompt and resolved rootAgent
workspaces/<request-id>/               # Shared deliverables; not web-served
runs/<run-id>/
  config/frozen.json                   # Catalog, prompts, skills, model, limits
  config/extensions/*.ts               # Frozen extension sources
  workflow.jsonl                      # Hash-chained control deltas/documents
  sessions/agent-001-001.jsonl         # First instance, first conversation
  sessions/agent-001-002.jsonl         # Same instance after context rollover
  sessions/agent-002-001.jsonl         # A child instance
  metadata.json                       # Optional archive metadata
```

`schemaVersion: 3` replaces the v2 `orchestrator`/`tasks` split with:

- `rootAgentId`: immutable root instance identity.
- `activeAgentId`: instance currently executing/dispatching, or null when stopped.
- `agents`: ordered instances, each referencing a config definition via `agent`
  and its immediate parent via `parentId`.
- Per-instance assignment, result document and ordered sessions.
- A single pending dispatch/finalization action and durable tool-call receipts.

Each instance is `pending`, `running`, `waiting`, `completed`, `interrupted`, or
`stopped`. A nested goal finalizer completes its own assignment; suspended callers
become `stopped`, with `goal-finalized` session endings, saved transcripts, and no
fabricated result documents. The finalizer's response is the run summary.
At most one branch is unfinished while running: waiting ancestors and one active
instance, plus its pending child at the dispatch boundary. Definitions may recurse,
but immutable parent links always point to earlier instances, forming a tree.

Accepted results/handoffs are immutable Markdown documents inside the journal,
not independently mutable files. `handovers/agent-002-001.md` is the second
instance's first conversation result or context handover. Only referenced
documents are exposed by the read API. Historical plan documents remain readable;
new instances omit `plan`, `plans`, and `parentPlan` entirely.

Session publications describe synced, checksummed native JSONL prefixes. A child
cannot start before the parent's dispatch is published, and a parent cannot
resume before its child's final response/session/checkpoint is durable. Context
rollover publishes the old conversation before starting its successor; rollover
never changes instance identity or completes the assignment.

New frozen catalogs use config schema v3 and tool protocol v13, with fully
resolved message objects, expanded SUPER composition, and ordered inheritance
source hashes. V13 records explicit context injection and capability-based goal
finalization; tree position does not grant or remove tools. The request-local
latest-response cache is derived during execution only after native response
and inference publication; saved messages remain the durable history. Historical
config v2/v3 and tool protocols v8–v12 remain readable without resolving current files. Definitions may select model IDs; `models` contains the frozen
default plus any distinct definition-selected models and their resolved limits.
The tool's `task` input remains stored as `assignment`. Every checkpoint
references the same configuration hash. Validation enforces immutable instance
identity/assignment/parent, append-only conversations, unique session
IDs and paths, terminal boundaries and frozen delegation grants. Inference
records use schema v2 with `agentId` (definition) and `agentInstanceId` (invocation),
not `personalityId`, and must reference a conversation owned by that instance. The reader does not load Pi or execute extensions.

Run-checkpoint Git publication includes request records, journal, frozen
configuration/extensions, referenced registry snapshots and published sessions.
Registry refreshes independently commit every new catalog snapshot before making
it current, even without a run. Both use the same repository publication lock.
Workspace/private files and mutable registry status are excluded. Failed run
publication retains the writer lock even if a terminal checkpoint reached the
journal; failed registry publication retains its snapshot for recovery and
records a registry status error. See [registry publication](../../../docs/registry-snapshots.md).

No migration of existing runs is required. The saved-record API can still read
v2 records through the existing validator; new v3 records never synthesize a
legacy orchestrator/task projection. See [agent trees](../../../docs/agent-trees.md)
for execution semantics and [v2 storage](../v2/README.md) for the shared journal,
session-publication and HTTP reader contracts.
