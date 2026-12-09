# refAInery application contract

refAInery is a local coordinator for configured Pi agents. The installed Pi CLI
runs each agent through `pi --mode rpc`; the Node service owns intake, provider
capacity, the agent tree, and durable coordination. There is one runtime.

## Intake and execution

- The web UI and local submission CLI use the same coordinator. An accepted
  request preserves the goal text, selected root, priority and source identity.
  Reusing the same source key with identical input returns the same request;
  reusing it with different input fails. Intake is committed to SQLite before acknowledgment.
- The service accepts work at startup. It binds to `127.0.0.1` by default, or
  `0.0.0.0` by explicit choice. There is no login or client-address visibility
  policy. Reachable clients can view Pi sessions, submit and cancel. HTTP
  mutations require a matching Host/Origin and the
  submission header. Local CLI control uses a private Unix socket.
- Providers and credentials come from the user's Pi profile. `host.json` can
  set a default provider/model and capacities. One seat covers a prompted phase,
  including tool calls and compaction. Admission is priority-ordered and FIFO
  within a priority. Prompt deadlines exclude time spent waiting for capacity.

## Agent workflow

- A request owns one root. Each delegated instance gets its own Pi session;
  all managed sessions start in the configured working directory. At a delegation handoff, the parent
  gives up its provider seat and waits until all children in that round have
  submitted reports. Children queue through the same provider pools as other
  goals. The original parent resumes once with the saved reports.
- `spawn_agent({kind, title, goal})` stages an allowed child and can share a
  round with other spawns or ordinary tools. Children become runnable only
  after the entire round settles durably and the parent yields.
  `update_goal({status, report})` must be called alone; it ends the caller's
  assignment with `complete`, `failed`, or `blocked`. Neither prose nor an
  unacknowledged tool action can settle an assignment.
- Configured tool grants and lifecycle inputs are frozen per run. Skills come
  from the service user's Pi profile; refAInery does not supply skill tools or
  host executable wrappers. Tool grants are not OS isolation. Shell-capable
  agents run with the service user's permissions.

## Durable state and inspection

- A single coordinator owns the SQLite queue, workflow checkpoints, and tool
  receipts. Cancellation is committed before aborting execution. No children
  start until the parent's round and all matching spawn results are synced. At
  startup, unstarted work is eligible and compatible running workflows continue
  in their bound Pi sessions without replaying saved tool calls. Cancellation
  and unverified handoffs prevent continuation. Opening a stopped Pi conversation
  manually does not resume refAInery's workflow.
- The home page lists the service user's native Pi sessions and offers goal
  intake and active-goal cancellation. Goals without persisted Pi sessions
  appear only as coordinator records.
- Session detail reads the last persisted branch by default and exposes alternate
  branches without rewriting a Pi file. The server projects native records into
  cumulative goal/report, conversation, activity, and thinking tiers, with
  independent overrides for saved failures and usage. Usage appears once per
  usage-bearing record at the activity tier, or at the thinking tier for a
  thinking-only response, at the trailing edge of its visible group (leading
  edge in reverse order). Filtering and order apply before pagination;
  a source record stays together. Only selected parts of mixed records are sent
  to the browser.
  A namespaced Pi custom entry matching the session header identifies
  refAInery-created sessions; it does not confer control or signal job status.
  A disposable SQLite index caches list metadata, not transcripts.
- The coordinator does not copy Pi transcripts or access the legacy Git archive.

See [agent trees](docs/agent-trees.md) and [host operation](docs/host-pi.md)
for implementation and operational detail.
