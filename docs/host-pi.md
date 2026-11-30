# Running refAInery with Pi

Use Node 22.19+ and the installed Pi CLI 1.7.x. The Node coordinator owns
intake, provider capacity, depth-first delegation and Git-backed storage. Each
agent instance runs in its own native `pi --mode rpc` process in the request
workspace; a parent resumes its original session when a child returns.

## Configuration

- Pi provides model transport, authentication, tools, compaction and local
  session history. The coordinator uses the service user's Pi profile. It loads
  that profile's skills and extensions, but does not approve trust-gated workspace
  resources or enable MCP, prompt templates or themes. Extensions are trusted
  code and may alter tools or provider requests. Native skills appear in Pi's
  prompt when the worker has `read` or `bash`.
- `../config/host.json` is optional. Set `defaultModel` to an exact Pi
  `{provider, model}` pair, and `capacity` to concurrent prompted phases per
  provider (omitted = 1, 0 = unlimited). Without a default, Pi's startup model
  is used. Agent model bindings override that default. No credentials or provider
  endpoints belong in this file. See [`examples/host.json`](../examples/host.json).
- Agent definitions set the initial `availableTools` and can separately expose
  frozen workflow skills through `skill_list`/`skill_read`. Named tools declared
  in `tools.json` resolve through `~/.config/refainery/host-tools.json`, or
  `REFAINERY_HOST_TOOL_ALLOWLIST`. For example: `{ "pw": "/home/me/.local/bin/pw" }`.
  The worker calls approved executables directly as the service user, with argv.
  Missing or non-executable mappings fail before inference starts.
- The Pi binary is `~/.pi/agent/bin/pi` if present, otherwise `pi` on `PATH`.
  `REFAINERY_PI_BIN` overrides it. Verify upgrades with `npm run test:host`.
- Config, storage and workspace default to `../config`, `../storage` and
  `../workspace`. Override them with `REFAINERY_CONFIG_DIR`,
  `REFAINERY_STORAGE_DIR` and `REFAINERY_WORKSPACE_DIR`. Storage needs a Git repo
  with an initial commit on an attached branch. The SQLite cache is under XDG
  cache unless `REFAINERY_CACHE_DIR` overrides it. The CLI control socket is
  private under `$XDG_RUNTIME_DIR/refainery-native/` (XDG state fallback).

## Start and submit

```sh
npm ci
npm start
npm run submit -- --prompt-file request.md
```

Start and submit in separate terminals. The server accepts work at startup and
may run previously queued requests. `REFAINERY_PORT` defaults to `8000`. Use
`REFAINERY_BIND=0.0.0.0` only on a trusted network: anyone who can reach the
chosen address and port can view desktop and managed Pi sessions and submit
or cancel jobs without a login. The same UI is served on either bind. Host and
same-origin checks still apply. The machine's hostname, `.local`
name and IPv4 address work; use `REFAINERY_NETWORK_HOSTNAMES` for additional names.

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
and skill selections are not a sandbox. Tool results can enter model context,
local Pi history and Git-backed storage. Keep unattended inputs and grants scoped.
Nothing pushes by default.

Pi sessions are named `refAInery · …` in `pi --resume`. Wait for the worker to
exit before opening a session for writes. Interactive continuation does not
resume the saved workflow or change refAInery's verified session snapshot. A
crash can leave additional work in live Pi history; inspect effects before
retrying. The coordinator never replays requests already claimed by a stopped
process. The viewer does not import older on-disk formats or modify saved runs.
