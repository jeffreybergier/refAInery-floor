# Maintaining refAInery

## Development

- Work from the application checkout. The primary runtime is the host Node
  server and the user's installed Pi CLI. Run `npm run check`, `npm test`, and
  `npm run test:host` (Pi 1.7.x). The host integration tests use a temporary Pi
  profile, disposable Git repositories and a loopback model fixture. Never
  authorize live or paid execution to validate changes.
- `refinery.py` and `compose.yaml` still define the legacy SDK fallback. Its
  full check is `python3 refinery.py test check` after `test build`. Do not
  switch or restart a live service without an explicit request.
- Agent definitions, lifecycle prompts, and shared `guidance.json` live in
  `../config`. Keep best-effort operator migration; do not rewrite saved runs.
  Live Pi history is for local continuation. The workflow journal and its
  published native-session prefixes are the authoritative saved run; the
  SQLite viewer index is disposable and stays out of Git.

## Runtime invariants

- The native service and its Pi subprocesses run as the desktop user, without
  sandboxing. Use the user's normal Pi model/auth configuration and default
  session storage. Agent tool/skill grants select model capabilities, not OS
  permissions. Native jobs load the service user's Pi skills and extensions;
  review that profile for unattended use. Do not approve trust-gated workspace
  resources or enable MCP. Do not add `bash` to restricted agents implicitly.
- Default host HTTP to `127.0.0.1`. A network bind makes the same unauthenticated
  API available on IPv4. Native production accepts submissions at startup;
  do not add a separate write mode or client-location rules. Keep the control
  socket private. Preserve Host and same-origin checks, rendered-content
  sandboxing, and scoped local Git commits. One coordinator owns the storage
  writer lock. Never auto-replay interrupted work, including during a cutover.
- In the legacy Compose backend, keep one service; do not mount the engine
  socket, SSH directory, general home, or unrelated repos. Keep `/app`,
  `/config-repo`, and SDK archives read-only. Preserve the opt-in bridge for
  legacy execution only. Do not copy credentials into service configuration,
  prompts, snapshots, logs or remote URLs.
- `update_goal({status, report})` accepts only `complete`, `failed`, or `blocked`
  and a nonblank report saved verbatim. It must be called alone. A persisted
  receipt ends the prompted phase without another inference. Dispatch a child
  only after saving its parent's successful `spawn_agent` tool result. A child
  reports back via `spawnFinished`; only the root ends the run (`blocked` waits
  for the user). Plain prose is never a submission. See
  `source/backend/agent-workflow.ts` and `source/backend/agent-runner.ts`.

## Deployment

See [native operation and cutover](docs/host-pi.md) for the systemd unit.
Use temporary storage and a fake provider for
service checks. The native Quickshell panel (where installed) manages the
native unit; the old 1Password unit is for legacy rollback. Do not silently run
both against the same storage checkout.
