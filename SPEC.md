# refAInery application contract

refAInery is a local coordinator for configured Pi agents. The installed Pi CLI
runs each agent through `pi --mode rpc`; the Node service owns intake, provider
capacity, the agent tree, and durable run publication. There is one runtime.

## Intake and execution

- The web UI and local submission CLI use the same coordinator. An accepted
  request preserves the goal text, selected root, priority and source identity.
  Reusing the same source key with identical input returns the same request;
  reusing it with different input fails. Intake is Git-published before acknowledgment.
- The service accepts work at startup. It binds to `127.0.0.1` by default, or
  `0.0.0.0` by explicit choice. There is no login. Reachable clients can view
  saved goals, submit and cancel. HTTP mutations require a matching Host/Origin and the
  submission header. Local CLI control uses a private Unix socket.
- Providers and credentials come from the user's Pi profile. `host.json` can
  set a default provider/model and capacities. One seat covers a prompted phase,
  including tool calls and compaction. Admission is priority-ordered and FIFO
  within a priority. Prompt deadlines exclude time spent waiting for capacity.

## Agent workflow

- A request owns one workspace and one root. Each delegated instance gets its
  own Pi session. The parent suspends while its child works; the child uses the
  same workspace, then returns its saved report to the parent's original session.
- `spawn_agent({kind, title, goal})` delegates only to an allowed definition.
  `update_goal({status, report})` ends the caller's assignment with `complete`,
  `failed`, or `blocked`. Terminal tools must be alone in their batch. Neither
  prose nor an unacknowledged terminal tool action can settle a run.
- Configured workflow tool/skill grants and lifecycle inputs are frozen per run.
  User Pi profile resources load separately; tool and skill grants are not OS
  isolation. Shell-capable agents run with the service user's permissions.

## Publication and inspection

- A single storage writer owns the intake queue and Git-publishes the workflow
  journal and verified prefixes of native Pi session files. Interruption does
  not replay tools or claimed jobs. Work still queued can start at the next
  boot; a stopped Pi conversation can be opened manually without resuming
  refAInery's workflow.
- The run viewer displays current Pi RPC records. Its SQLite cache is disposable
  and outside authoritative storage. It uses validated revisions, bounded pages,
  lazy record details and exact JSONL downloads. Viewer requests do not run an
  agent, and saved values are rendered as text, not executable content.
- A separate, loopback-only session browser reads the service user's Pi session
  files directly, without rewriting them. It displays the last persisted branch
  by default and exposes native entries and alternate branches. A namespaced
  Pi custom entry matching the session header identifies sessions created by
  refAInery; it does not confer control or signal job status. A separate,
  disposable SQLite index caches list metadata, not transcripts.

See [agent trees](docs/agent-trees.md), [host operation](docs/host-pi.md), and
[the timeline](docs/job-timeline.md) for implementation and operational detail.
