# Running refAInery with Pi

Use Node 22.19+ and the installed Pi CLI; no Pi version is pinned, the reported
version is only shown in status. The Node coordinator owns
intake, shared provider capacity, grouped delegation and SQLite coordinator state. Each
agent instance runs in its own native `pi --mode rpc` process in the configured
working directory; a parent resumes its original session when a child returns.

## Configuration

- Pi provides model transport, authentication, tools, compaction and local
  session history. The coordinator uses the service user's Pi profile. It loads
  that profile's skills and extensions, but does not approve trust-gated workspace
  resources or enable MCP, prompt templates or themes. Extensions are trusted
  code and may alter tools or provider requests. Native skills appear in Pi's
  prompt when the worker has `read` or `bash`.
- `host.json` in the deployed configuration is optional. Set `defaultModel` to an exact Pi
  `{provider, model}` pair, and `capacity` to concurrent prompted phases per
  provider (omitted = 1, 0 = unlimited). Without a default, Pi's startup model
  is used. Agent model bindings override that default. No credentials or provider
  endpoints belong in this file. See [`examples/host.json`](../examples/host.json).
- To follow Gufo, set `"defaultModel": {"provider": "gufo"}` and/or
  `"capacity": {"gufo": "auto"}`. Either choice works independently of the other.
  FLOOR reads `model` and `total_slots` from `/props` beside the Pi profile's
  Gufo `/v1` endpoint, not from the order of aliases or side models. Keep Pi's
  Gufo discovery extension enabled: the selected ID must also be available in Pi.
  Automatic capacity requires a positive integer; zero never means unlimited here.
- A provider-only binding also works in agent YAML. For providers other than Gufo,
  Pi must offer exactly one usable text model. Only Gufo supports automatic capacity.
  Startup validates local policy, the Pi installation, working directory, agents
  and skill grants without requiring a live provider. Model metadata is loaded
  on demand for the thinking-level catalog. Each new goal or managed reply
  resolves its root and reachable delegates before durable intake. If discovery
  fails, retry that submission after restoring the provider; no restart is needed.
  Other roots can still run. Only pending recovery work retries automatically
  (1–30 second backoff); saved bindings, cancellation and deadlines still apply.
  Already dispatched goals keep their model; reducing capacity lets current phases
  finish. Let running goals finish before unloading their model in Gufo.
- Set `defaultWorkingDirectory` in `host.json` to an existing absolute directory
  or a `$HOME`-relative path such as `$HOME/Developer`. If omitted, it defaults to
  the service user's home directory. Every managed root and child starts there;
  the coordinator no longer creates per-request directories. Files written there
  are shared across requests, not isolated. Ordinary Pi session follow-ups still
  use the working directory saved in their own transcript.
- Agent definitions select the native file/shell and refAInery workflow tools
  exposed to the model. refAInery does not load a separate skill directory or
  register host executable tools. Use Pi's profile skills; for example, use
  `browser-use` with `bash` for browsing, or delegate to an agent with that grant.
- The Pi binary is `~/.pi/agent/bin/pi` if present, otherwise `pi` on `PATH`.
  `REFAINERY_PI_BIN` overrides it. Verify upgrades with `npm run test:host`.
- Deploy only `agents.json`, its referenced `agents/*.yaml` files, `guidance.json`,
  and optional `host.json` and `runtime.json` into
  `${XDG_CONFIG_HOME:-$HOME/.config}/refainery` (override: `REFAINERY_CONFIG_DIR`).
  Keep the source configuration in its tracked checkout.
- One durable database, `coordinator.sqlite`, under
  `${XDG_STATE_HOME:-$HOME/.local/state}/refainery` (override: `REFAINERY_STATE_DIR`)
  holds the queue, workflow receipts, and per-session read receipts (timestamp plus
  opaque transcript revision) that drive the unread badges. NOC session marks
  also store a chat card reference and saved prefix fingerprint where available.
  The marker is only resolved on a matching branch; earlier revision-only
  marks remain valid without a divider. Clearing `session_reads`
  marks every session unread again. Do not delete the file as a cache. One
  coordinator may own this private directory at a time; the claim is `owner.pid`,
  a plain PID file held open for the process lifetime and reclaimed if that PID is
  gone. Read receipts written by earlier releases (`session-read-state.sqlite`) are
  copied in on first start and that file is removed.
  The disposable SQLite session index,
  `pi-sessions-v5.sqlite`, is under XDG cache unless `REFAINERY_CACHE_DIR`
  overrides it; deleting it only forces a rescan. The CLI control socket is
  private under `$XDG_RUNTIME_DIR/refainery-native/` (XDG state fallback),
  overridden by `REFAINERY_CONTROL_DIR`. Two checkouts running at once need
  separate control *and* state directories: a second coordinator finding a live
  `owner.pid` in the state directory fails with "Another coordinator owns the
  state directory".

## Start and submit

```sh
npm ci
npm start
npm run submit -- --prompt-file request.md
```

Start and submit in separate terminals. The server accepts work at startup and
may run previously queued requests. `REFAINERY_PORT` defaults to `8000`. Use
`REFAINERY_BIND=0.0.0.0` only on a trusted network: anyone who can reach the
chosen address and port can view desktop and managed Pi sessions, send
follow-ups that can use Pi tools as the desktop user, and submit or cancel jobs
without a login. The same UI is served on either bind. Host and same-origin
checks still apply. The machine's hostname, `.local` name and IPv4 address work;
use `REFAINERY_NETWORK_HOSTNAMES` for additional names.

On an ordinary Pi session's detail page, **Send a follow-up** resumes the latest
branch in the session's original working directory. Exit terminal Pi before
sending to avoid concurrent writers. Web follow-ups run `pi --print --session`
with normal Pi settings, resources, and trust checks, outside the goal queue.
They do not use the managed goal workers' resource restrictions. The transcript
updates from saved Pi history; the page does not need to stay open. Interrupted
follow-ups are not replayed.

The [systemd user unit](../examples/systemd/refainery-native.service) is an
example for the standard checkout. Verify paths and any service-specific `PATH`,
`SSH_AUTH_SOCK` or desktop environment values before linking it:

```sh
systemctl --user link "$PWD/examples/systemd/refainery-native.service"
systemctl --user start refainery-native.service
curl --noproxy '*' -fsS http://127.0.0.1:8000/api/status
journalctl --user -u refainery-native.service
```

The Quickshell panel, where installed, offers **This Computer** or **This
Network**, then **Start** (or **Restart** to change the bind). Local timer clients
can submit while the coordinator is running; submitting does not start it.

## Records and privacy

Shell-capable agents and user extensions have the user's OS permissions. Tool
and skill selections are not a sandbox. Tool results can enter model context
and local Pi history. Keep unattended inputs and grants scoped. The old Git
repository is an offline archive and is not imported or accessed.

Pi sessions are named `refAInery · …` in `pi --resume`. Do not open a session for
writes while its managed run is active or can recover. Interactive continuation
appends to Pi history but does not resume the managed workflow.

On startup, FLOOR resumes compatible running jobs from their saved workflow
checkpoint and Pi transcripts. Provider seats are reacquired and completed child
work is reused. The Linux `flock` utility (util-linux) prevents a new coordinator
from opening a transcript still owned by a previous worker. Committed cancellation,
legacy checkpoints, and unverifiable handoffs are not resumed. A restart does not
replay old tool calls; an in-flight call can nonetheless have changed external
state before its output was saved. Inspect side effects before retrying. Keep the
same state and Pi session directories across restarts.

For an unexpected Pi abort during a job, FLOOR stops the affected worker,
verifies the saved session, and settles any pending workflow action only if its
receipt and Pi result match. When no action is pending, FLOOR may reopen that
branch once per run and send `Please continue`, without replaying tool calls.
Cancellation, prompt timeout, and an expired goal time bound do not trigger a
retry. The NOC Goal Desk shows active or unfinished abort recovery.

Managed RPC workers and their tools have `REFAINERY_FLOOR=1`. An authorized
self-restart should use `systemctl --user --no-block restart refainery-native.service`;
that worker will exit and a new one will continue. Do not use `stop` or `kill`
from a managed worker. A NOC-only restart does not stop FLOOR jobs.
