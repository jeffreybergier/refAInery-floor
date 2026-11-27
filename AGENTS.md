# refAInery architecture: one development container

This is a personal, trusted-agent workshop. The Docker container is the intended
host boundary, not the starting point for another agent sandbox. The user has
explicitly chosen agent freedom inside this container and accepted writable
storage as a trust boundary to strengthen later if needed.

## Non-negotiable direction

- Run the server, controller, Pi sessions, Node/npm, tests, and Altivec toolchain
  in one development container. `run` executes inside the existing Compose app
  service. There is one Compose project, `refainery`, and one shared config,
  storage, and workspace layout. Test/prod select permission, not datasets.
  Test startup is viewer-only; offline checks use disposable fixtures.
- Use Pi's built-in `read`, `write`, `edit`, and `bash` tools directly. Do not
  replace their execution operations, proxy individual tools through Docker,
  translate paths to another container, or invent filesystem/tool sandboxes.
  Application-specific workflow, skill, and web extensions remain appropriate.
- Do not require Node, npm, Pi, or browser tooling on the host for the default
  deployment. The host launcher uses Python, Docker Compose, and (only for
  production runs) 1Password CLI. Install application dependencies and browsers
  in the image. The opt-in production host-tools bridge is an explicit exception:
  the operator approves host executable paths; only its dedicated socket
  directory is mounted, and approved programs run with the host user's access. A Docker-managed
  dependency volume masks any host `node_modules` under the source
  checkout. Rebuild the image when dependencies change.
- Keep normal outbound networking and a writable container filesystem. Do not
  reintroduce no-network workers, artificial CPU/RAM/process/tmp/output caps,
  application shell deadlines, or rootless/read-only-root restrictions without
  an explicit user request. Preserve Pi's native timeouts, cancellation,
  output handling, and image-reading behavior rather than reimplementing them.
- Fresh agent sessions are conversation boundaries, not process/filesystem
  isolation boundaries. Container state can survive between assignments and
  runs. Put deliverables in the request workspace; do not promise that worker
  handoff deletes temporary files or terminates background services.

## Host mounts and credentials

- Core checkout: `/app`, read-only.
- Entire config repository: `/config-repo`, read-only.
- Request workspaces: `/workspace`, read/write, outside the storage repository.
- Viewer cache: Docker-managed `/cache`, outside all Git repositories. SQLite
  indexes/WAL/SHM files are disposable derivatives, never authoritative records.
  Tests use temporary caches under `/tmp`, never the shared viewer cache.
- Entire storage repository: `/storage-repo`, read/write. Agents can modify or
  delete storage, including run records and Git history. This is an accepted
  limitation, not a security guarantee; checkpoints are not an external backup.
- SDK archives only: `~/.altivec/altivec-sdk`, read-only at `/sdk-archives`.
  For existing setups, `~/.altivec/.altivec-sdk` is the fallback if the preferred
  directory is absent. Never broaden this to the home directory or ~/.altivec.
- Never mount the host Docker socket, SSH directory, general home folder, or
  unrelated repositories. Do not enable privileged mode. Bind the UI to
  localhost by default, or to all IPv4 interfaces when the operator explicitly
  selects Network. Do not require browser authentication: after explicit
  production authorization, clients that can reach the UI can write. Keep
  same-origin and Host checks. Send external prompt files over stdin, not extra
  host mounts.
- GitHub credentials are intentionally available to production agent tools.
  Read-only mounts protect against writes, not disclosure. Do not print tokens,
  commit credentials, or store them in prompts/snapshots/remote URLs.
- Supply secrets only to explicit production execution, not the service's
  persistent configuration or test/view/archive actions. No paid/live tests
  without authorization.

## Restarting the live service on the refAInery host

When the user asks you to restart the live service, run the installed systemd
**user** unit from the host's shell, not from an agent inside the app container.
It is the same launcher Quickshell uses and loads the provisioned encrypted
1Password service-account credential. No desktop approval is needed. Do not
read, print, or manually pass the token.

```sh
~/.config/quickshell/quick-settings/start-refainery status
systemctl --user start refainery-start@restart-127.0.0.1.service
curl --noproxy '*' -fsS -o /dev/null http://localhost:8000/
```

If status says `network` and the user wants to keep that bind, use
`refainery-start@restart-0.0.0.0.service` instead. For a fresh start from stopped,
omit `restart-` from the instance name. These are one-shot units: a successful
unit can return to `inactive` while Podman keeps serving. Check HTTP readiness,
not just the unit state. For failures, check `journalctl --user -u <unit>` and
`podman logs --tail 50 refainery_app_1`.

Restart ends active jobs, and production authorization may dispatch queued work.
Do not use these units merely to validate config or code.

## Development and validation

Start with README.md, Dockerfile, compose.yaml, and refinery.py. Use:

```sh
python3 refinery.py test build
python3 refinery.py test check
python3 refinery.py test serve
python3 refinery.py test stop
```

Run these commands from the inner `refAInery/` application checkout. Its sibling
folders are `config/`, `storage/`, and `workspace/`; no active test/prod subfolders.
Test mode never dispatches, archives, refreshes the registry, or receives keys.
There is no shared-data reset/demo command. Offline scenarios live under
`tests/fixtures/config/` and checks use temporary storage under `/tmp`.
Switching execution modes recreates the same service and clears authorization;
stop active work deliberately before switching. Do not run both old projects.

refAInery is currently pre-production. Do not preserve historical run data or
legacy data structures for backward compatibility. Database migrations are not
needed, and historical runs may be discarded. Configuration files, on the other
hand, should receive best-effort migration to newer schemas.

Keep scoped local Git publication, browser-content sandboxing, and HTTP route
protection. The latter two protect viewers from rendered content and are
unrelated to agent execution restrictions.

This project-specific architecture supersedes generic workspace/home-mount
recipes in parent guidance. If another instruction conflicts with this file,
identify the conflict and follow the governing instruction; do not silently
restore the rejected multi-container sandbox architecture.
