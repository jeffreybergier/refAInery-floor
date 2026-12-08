# Maintaining refAInery

## Development

- Work from the application checkout. The primary runtime is the host Node
  server and the user's installed Pi CLI. Run `npm run check`, `npm test`, and
  `npm run test:host` (any installed Pi version). The host integration tests
  use a temporary Pi profile, temporary coordinator state and a loopback model
  fixture. Never authorize live or paid execution to validate changes.
- After committing a change to the running FLOOR application, restart
  `refainery-native.service` and verify service readiness and the changed
  surface. Both units pin `WorkingDirectory` to the main checkout, so this
  describes restarting *that* code: a restart issued from a worktree runs the
  main checkout, not your change, and interrupts whatever the service belongs
  to. Verify worktree changes with the test suites instead (see `../AGENTS.md`).
  Check for active work first; defer until idle rather than interrupting
  jobs or follow-ups without explicit permission. From a managed worker
  (`REFAINERY_FLOOR=1`), use `systemctl --user --no-block restart refainery-native.service`,
  never `stop` or `kill` (see `../AGENTS.md`). Skip the restart for
  documentation-only and read-only work.
- Agent definitions, lifecycle prompts, `host.json`, and shared `guidance.json`
  live in the XDG config directory (`~/.config/refainery` on the production
  host) and are version-controlled by the user's chezmoi repo
  (`~/.local/share/chezmoi`, source `dot_config/private_refainery/`). Edit
  them with `chezmoi edit --apply` (or `chezmoi add` after editing live) so
  the drift columns stay honest; this config is applied only on the
  `amd-workstation` profile, never on the laptop. Pi history is the transcript
  source; a private SQLite database owns the queue and workflow receipts. The
  separate session index is disposable. Do not rewrite Pi history or modify
  the offline `../storage` archive.
  Pi history is the transcript source; a private SQLite database owns the queue
  and workflow receipts. The separate session index is disposable. Do not
  rewrite Pi history or modify the offline `../storage` archive.

## Runtime invariants

- The native service and its Pi subprocesses run as the desktop user, without
  sandboxing. Use the user's normal Pi model/auth configuration and default
  session storage. Agent tool grants select model capabilities, not OS
  permissions. Native jobs load the service user's Pi skills and extensions;
  review that profile for unattended use. Do not approve trust-gated workspace
  resources or enable MCP. Do not add `bash` to restricted agents implicitly.
- Headless NOC mode (`npm run start:headless`) is the only FLOOR process allowed on
  the NOC module channel. It owns the coordinator and answers status, root catalog,
  submission, and active-request RPCs. Keep the module key file private (owner-only,
  no symlink); never log it. The normal entry point still owns the production HTTP
  and control listeners in standalone mode. Use separate state for any preview FLOOR.
- Default host HTTP to `127.0.0.1`. A network bind makes the same unauthenticated
  API available on IPv4. Native production accepts submissions at startup;
  do not add a separate write mode or client-location rules. Keep the control
  socket private. Preserve Host and same-origin checks, rendered-content
  sandboxing. One coordinator owns the state writer lock. Continue compatible
  active jobs from durable checkpoints; never replay old tool calls, revive
  cancelled jobs, or continue across an unverified workflow handoff.
- Do not copy credentials into service configuration, prompts, snapshots, logs
  or remote URLs.
- `update_goal({status, report})` accepts only `complete`, `failed`, or `blocked`
  and a nonblank report saved verbatim. It must be called alone. A persisted
  receipt ends the prompted phase without another inference. Stage spawns until
  the whole parent tool round has finished and its successful `spawn_agent`
  results are durable. Release the parent's seat before making the batch
  runnable. Resume the parent through the scheduler via `agent_returned`,
  using the configured `spawnFinished` guidance. Only the root ends the run;
  every root outcome retires unfinished descendants (`blocked` waits for the
  user, not for a worker). Plain prose is never a submission. See
  `source/backend/agent-workflow.ts` and `source/backend/agent-runner.ts`.

## Deployment

See [host operation](docs/host-pi.md) for the systemd unit. Use temporary state
and a fake provider for service checks. The Quickshell panel (where installed)
manages the native unit.
