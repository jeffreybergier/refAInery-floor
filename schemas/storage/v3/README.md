# Agent tree storage v3

Current runs use workflow v3, tool protocol `refainery-tools-v14`, and a frozen
`piVersion` from the supported Pi RPC CLI. Intake uses request schema v2.

```text
requests/<request-id>.json   # Immutable prompt, root, priority, source key
queue/workflow.jsonl        # Durable intake and transitions
runs/<run-id>/
  config/frozen.json        # Definitions, lifecycle, skills, selected models
  config/extensions/*.ts    # Frozen workflow extension sources
  workflow.jsonl            # Hash-chained deltas and documents
  sessions/agent-001-001.jsonl
  sessions/agent-002-001.jsonl
  metadata.json             # Optional archive metadata
```

Each instance has an immutable assignment and parent ID, an execution status,
and a separate `complete`/`failed`/`blocked` outcome upon accepted submission.
Only the root may publish the run's final outcome. The active path may have
waiting ancestors and a pending child at the dispatch boundary. A terminal
receipt captures the exact report and destination. The report is immutable
inside the journal, and readers verify agreement between the receipt, document,
and root summary.

Session publications contain synced, checksummed prefixes of native Pi JSONL.
A parent must publish its delegation before a child starts; a child's report
and tool result must be durable before the parent resumes. The parent receives
a `refainery-child-result` custom message. Compaction and tool-loop prompts are
recorded in the same native session; they do not create a new assignment.

Model snapshots record identity and capabilities, not credentials or transport
URLs. Pi's saved statistics are the source of viewer usage estimates. The run
viewer validates current records and does not load Pi or execute extensions.
Older records are not migrated. Workspaces and the disposable viewer cache live
outside the authoritative repository.
