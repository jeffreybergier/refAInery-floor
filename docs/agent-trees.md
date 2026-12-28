# Managed Pi tasks and goals

Only the root owns a persistent goal. FLOOR adds a non-interactive notice to Pi. No automatic discovery, planning, tool-count or child-return instructions. An explicit operator time limit remains available; omitted limits are unbound.

`spawn_agent({agent_type, task_name, message})` describes the caller's allowed roles in its schema. Each message starts an independent Pi conversation in the shared workspace. As before, the whole spawn round settles before the parent releases its seat. The parent resumes with structured `agent_returned` evidence in spawn order. `list_agents({})` shows direct children. No mailbox or independent parent scheduling.

A child's nonblank final assistant text is the report, not proof its task succeeded. If children are outstanding, prose instead parks the parent. Aborts, tool calls, thinking and partial responses are not reports.

Root prose without a status continues the active objective unless waiting. `get_goal({})` returns the objective and status. `update_goal({status})` alone records complete, blocked or failed. After the verified status receipt a normal final answer supplies the report. Recovery must not repeat a settled status or accept an unverified receipt. A missing answer after an acknowledged status resumes only the answer. Historical receipts with embedded reports remain readable.

## Agent discovery and skills

Give each role a short `description` in the YAML catalog. The runtime generates
the `agent_type` description from the caller's allowlist, falling back to display
names. This is not an instruction to the child. Omit `skills` throughout the
inheritance chain for native Pi discovery; `skills: []` disables skills instead.
Tool grants remain independent. Historical v3 prompt slots are parsed but not run.

## Opt-in local Gufo acceptance (RF-SYST-046)

Never part of automated validation. With explicit operator permission on an
idle Gufo installation, `node scripts/gufo-goal.mjs --submit-live <unique-id>`
submits one visible NOC goal, then checks both native worker transcripts,
receipt ordering, computed answers and the HELM session projection. To inspect
the same goal again without submission use `--verify <request-id>`. The observer
timeout does not stop work. Do not retry with a new key after a lost response.

## Native Pi compaction

Pi compacts in the same native session. Compaction is not a report; the provider
seat covers compaction and cancellation aborts the Pi operation.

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

- `agent-config.ts`, `lifecycle-tools.ts`: configuration and event types.
- `agent-workflow.ts`, `coordinator-state.ts`: scoped goals and durable state.
- `agent-runner.ts`: branch dispatch and grouped child-result events.
- `host-runner.ts`, `pi-rpc.ts`: native Pi process, tool grants and RPC.
- `source/extensions/workflow.ts`: model-facing tool contracts.
- `pi-persistence.ts`: verification and syncing of native Pi tool results.
