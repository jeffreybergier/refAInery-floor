# Maintaining refAInery

## Development

- Work from the application checkout. `refinery.py` and `compose.yaml` define
  the supported launcher and mounts. Run `python3 refinery.py test check` in
  Compose (build first with `python3 refinery.py test build`); fixtures use
  disposable storage. If the shared service is live, do not switch it to test
  without approval. Never authorize live or paid execution to validate changes.
- Agent definitions, lifecycle prompts, and shared `guidance.json` live in
  `../config`. Use the runtime schemas and tests as the source of truth. Keep
  best-effort operator config migration; do not add compatibility for obsolete
  run records. The native Pi sessions and workflow journal are authoritative;
  the SQLite viewer index is disposable and stays out of Git.

## Runtime invariants

- Keep one Compose app service for the server, controller, Pi, and toolchain.
  Use Pi's native `read`, `write`, `edit`, and `bash`; no nested tool containers,
  custom sandbox, or new resource caps. Fresh sessions do not isolate files
  or processes. Keep outbound networking and the container filesystem writable.
- Keep `/app`, `/config-repo`, and SDK archives read-only; `/workspace` and
  `/storage-repo` are writable. Do not mount the host container-engine socket,
  SSH directory, general home directory, or unrelated repos. No privileged
  mode. Use the opt-in [host tools bridge](docs/host-tools.md) for host
  executables. Default the UI to localhost and preserve Host and same-origin
  checks, rendered-content sandboxing, and scoped local Git commits.
- Credentials are for explicit production execution only. Never put them in
  persistent service configuration, prompts, snapshots, logs, or remote URLs.
- `update_goal({status, report})` submits the caller's own assignment. It accepts
  only `complete`, `failed`, or `blocked` and a nonblank report saved verbatim.
  It must be called alone. The receipt contains `saved`, `instanceId`, `status`,
  `report`, and `completionDestination` (`parent` or `user`). A successful,
  persisted acknowledgment ends the session without another model turn. A
  child reports back via `spawnFinished`; only the root ends run execution
  (`blocked` waits for the user). Never finalize from prose or automatically
  replay interrupted work. See [tool schema](source/extensions/workflow.ts),
  [workflow](source/backend/agent-workflow.ts), and [runner](source/backend/agent-runner.ts).

## Live restart (only when requested)

From the refAInery host, use the installed user unit; it loads the encrypted
1Password credential without exposing it. Check the current bind first:

```sh
~/.config/quickshell/quick-settings/start-refainery status
systemctl --user start refainery-start@restart-127.0.0.1.service
curl --noproxy '*' -fsS -o /dev/null http://localhost:8000/
```

Use `restart-0.0.0.0` to preserve an explicitly requested Network bind; omit
`restart-` for a fresh start. A successful one-shot can become inactive, so check
HTTP readiness. On failure, inspect `journalctl --user -u <unit>` and
`podman logs --tail 50 refainery_app_1`. Restart interrupts active jobs and may
start queued work.
