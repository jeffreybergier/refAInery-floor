# Agent tree storage v3

Catalog-based runs use v3 checkpoints in the existing append-only workflow
journal. Current frozen configuration records `sdkVersion: "1.5.0"`, matching
the pinned Pi packages. The v3 validator requires that version; older SDK v3
snapshots are not migrated under the pre-production compatibility policy.
Physical layout remains:

```text
requests/<request-id>.json             # Immutable prompt/root/priority/source
queue/workflow.jsonl                  # Durable intake/state journal (request v2)
registry/providers/<id>/snapshots/     # Discovery-backed provider observations
# /workspace/<request-id>/ is a separate mount, not inside production storage.
runs/<run-id>/
  config/frozen.json                   # Catalog, prompts, skills, model, limits
  config/extensions/*.ts               # Frozen extension sources
  workflow.jsonl                      # Hash-chained control deltas/documents
  sessions/agent-001-001.jsonl         # First instance, first conversation
  sessions/agent-001-002.jsonl         # Historical context rollover only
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

Each current instance is `pending`, `running`, `waiting`, `completed`, or
`interrupted`. V14 adds `outcome` (initially null; `complete`, `blocked`, or
`paused` on submission). Execution status `completed` means the invocation
returned, not that its outcome was successful. Children always return to their
parents; only the root's report becomes the run summary. Historical `stopped`
ancestors and `goal-finalized` endings remain readable.
At most one branch is unfinished while running: waiting ancestors and one active
instance, plus its pending child at the dispatch boundary. Definitions may recurse,
but immutable parent links always point to earlier instances, forming a tree.

Accepted results/handoffs are immutable Markdown documents inside the journal,
not independently mutable files. `handovers/agent-002-001.md` is the second
instance's submitted report (or a historical context handover). A v14 finish
intent references the report before final settlement; this accepted intent remains
inspectable after interruption. Receipts include the exact report, outcome and
destination. Readers verify agreement between the document, receipt and root
summary. Only referenced documents are exposed by the read API. Historical plan documents remain readable;
new instances omit `plan`, `plans`, and `parentPlan` entirely.

Session publications describe synced, checksummed native JSONL prefixes. A child
cannot start before the parent's dispatch is published, and a parent cannot
resume before its child's submitted report/tool-result/session/checkpoint is
durable. Successful v14 sessions end with `goal-submitted`. Plain responses do
not close sessions. Native compaction records remain within the same session;
there is no v14 context-rollover conversation or handover document.

New frozen catalogs use config schema v3 and tool protocol v14, with four fully
resolved message objects, expanded SUPER composition, and ordered inheritance
source hashes. V14 records scoped goal submission and native compaction. Tool
grants remain configured, but goal ownership determines whether submission returns
to a parent or closes the request. There is no latest-response cache. Mandatory
`refainery-child-result` custom messages preserve exact child identity/outcome/report
independently of configured `spawnFinished` text and tools. Historical config v2/v3
and tool protocols v8–v13 remain readable through their legacy inspection paths
without resolving current files. Definitions may select provider/model pairs;
`models` contains the default plus each distinct pair, with frozen limits,
capabilities, nullable pricing, endpoint/auth references (never credential values),
and optional registry snapshot identity/path. Legacy string selections remain
readable. Provider concurrency limits are central, not per-run frozen settings.
Optional `maxOutputTokens` freezes a valid provider-advertised output capacity
for native summarization; omission means unknown, not a configured output cap.
The tool's `task` input remains stored as `assignment`. Every checkpoint
references the same configuration hash. Validation enforces immutable instance
identity/assignment/parent, append-only conversations, unique session
IDs and paths, terminal boundaries and frozen delegation grants. Inference
records use schema v2 with `agentId` (definition) and `agentInstanceId` (invocation),
not `personalityId`, and must reference a conversation owned by that instance.
V14 also records `purpose: agent | compaction`; every native summary request has
an inference intent and result, consumes the run-wide budget, and records usage.
Summary text is never an assignment result. Pi's own compaction entries retain
summary usage and the context boundary. The reader does not load Pi or execute
extensions.

New provider-bound inference records also include nullable `estimatedCost` from
frozen USD/per-million-token prices. Unknown pricing stays unknown even when
Pi's numeric cost metadata uses zero placeholders; separately recorded provider
charges take precedence in the accounting projection. Scheduling is observable
through native `custom` entries named `refainery-scheduling`, outside model
context. They record request priority, agent/provider/model, phase, slot and
reservation state. See [provider scheduling](../../../docs/provider-scheduling.md)
for queue transitions, deduplication, restart authorization and ownership.

Inference records may include `diagnostics` (schema v1): context/reserve sizes,
final wire request byte/message/tool counts and numeric output limits, observed
HTTP status/recognized request ID, and content-free failure classification.
Error codes and parameter names are allowlisted; token-limit details are numeric.
No arbitrary provider prose, request content, credentials or raw response bodies
are copied into this field. HTTP body inspection is bounded and labeled as JSON,
non-JSON, truncated or unavailable. Classifications are inferred, not verbatim
provider assertions. On error/abort, a native `custom` entry with
`customType: refainery.model-failure` saves the same diagnostics plus `inferenceId`.
It is published with the session and shown as a failure card, even if no provider
response ID exists. Custom entries do not participate in model context. The
original Pi message and its error remain unchanged. No extra model calls or
retries are introduced. Successful calls need no diagnostic session entry.

Tool-only streak interventions are distinct native `custom_message` entries
with `customType: refainery-tool-loop-check`, exact prompt text in `content`,
`display: true`, and `details: {source: "harness-event", agentInstanceId, rounds: 20}`.
Unlike the diagnostic `custom` entries above, these messages enter model context
through Pi's user-role conversion. They are published before the next inference
intent, do not fabricate model output, and do not alter assignment state. Their
text comes from `workflowText.toolOnlyLoopPrompt` in the frozen `workflow.ts` extension.

Run-checkpoint Git publication includes request records, journal, frozen
configuration/extensions, referenced registry snapshots and published sessions.
After coordinator authorization, registry refreshes independently commit every
new catalog snapshot before making it current, even without a run. Queue/run/
registry publication is serialized and uses the same repository publication lock.
Workspace/private files and mutable registry status are excluded. Failed run
publication retains the writer lock even if a terminal checkpoint reached the
journal; failed registry publication retains its snapshot for recovery and
records a registry status error. See [registry publication](../../../docs/registry-snapshots.md).

No migration of existing runs is required. The saved-record API can still read
v2 records through the existing validator; new v3 records never synthesize a
legacy orchestrator/task projection. See [agent trees](../../../docs/agent-trees.md)
for execution semantics and [v2 storage](../v2/README.md) for the shared journal,
session-publication and HTTP reader contracts.
