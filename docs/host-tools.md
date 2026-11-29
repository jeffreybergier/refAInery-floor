# Opt-in host tools (legacy Compose bridge)

The native runner invokes these named executables directly with the same machine
allowlist, without a daemon. See [host Pi operation](host-pi.md).

A v3 config repo can declare named host tools in `tools.json` and grant them by
name in an agent's `availableTools`. A single Pi extension exposes each grant as
`{ "args": ["argument", "another argument"] }`. For example:

```json
{
  "pw": { "description": "Run the host browser CLI. Each argv element is a separate string." }
}
```

Running `pw` with `{"args":["search","Seattle coffee roasters"]}` sends two
arguments exactly as written. Nothing parses a shell command line. Output is a
JSON object with `stdout`, `stderr`, `exitCode` (negative for a signal), and
`truncated`. The tool name and description are frozen with the run. Executable
paths are **not** config repo settings and are not frozen.

## Enable on the desktop host

1. As your normal desktop user, create
   `~/.config/refainery/host-tools.json` (or under `$XDG_CONFIG_HOME`), containing
   the host tools you approve. For example, adjust the absolute path to match
   the installed launcher:

   ```json
   { "pw": "/home/me/.local/bin/pw" }
   ```

   Keep the file and any referenced wrappers under your control, outside all
   container mounts. The bridge reloads this file for each call. Remove an entry
   to revoke future calls; that does not undo a call already started.
2. On the refAInery workstation, the Quickshell/systemd launcher starts
   `refainery-host-tools.service` automatically when the local allowlist is
   present. The launcher waits for the listening socket before starting Podman.
   The bridge runs separately from the launcher and does not receive its
   encrypted 1Password credential. On other hosts, run
   `python3 scripts/host-tools.py` from a graphical desktop terminal and leave
   it running. Either way, approved commands inherit the bridge's desktop
   environment, run in your home directory, and receive no stdin. Do not run
   the bridge as root or with secrets you don't want approved tools to inherit.
3. Start the refAInery app in production normally. If the app is already
   running without the mount, deliberately restart it once active jobs can be
   interrupted. The host launcher only adds the Compose mount when the socket
   exists at start time, and only in `prod`. It mounts the dedicated socket
   directory read-only, so a bridge restart in that same runtime directory
   can replace the socket without another container restart. `test` doesn't
   mount the bridge and scripted model runs never call it.

Stop the bridge with `systemctl --user stop refainery-host-tools.service` (or
Ctrl-C if running it in a terminal) to disable further execution. The
container still has the now-inert directory mount until its next start without
that socket. A missing bridge or unapproved name returns a tool error; there's
no fallback. Tool results are saved like other agent tool results. Don't return
credentials or private output you wouldn't want stored with a run.

## Personal information (PIM) on refAInery

`pim` uses this same socket. The wrapper runs the installed `himalaya`,
`cardamum`, `calendula`, and Pi `pim.py` helper as the host user. It fixes the CLI
config paths (`~/.config/<cli>/config.toml`), selects the local `pimdir` backend,
and pins the helper's store to `~/.local/state/neverest`. The existing host
configs point at the same store. `pim-sync.timer` continues to manage iCloud
sync. No PIM database, object files, credentials, or systemd sockets are mounted
into the container.

On a host that already has this PIM setup, install the wrapper from the app
checkout into a host-only directory:

```sh
install -Dm755 scripts/pim-host.py "$HOME/.local/bin/refainery-pim"
```

Add `"pim": "/home/me/.local/bin/refainery-pim"` to the host allowlist above,
keeping any existing entries and adjusting the absolute path if needed. The
bridge reads the allowlist per call. The config checkout grants `pim` and
`skills/pim.md` only to `assistant`. The skill documents the commands and
flags. A web coordinator already authorized for production must be restarted
to load the updated config; wait until active jobs can be interrupted. No image
rebuild or new mount is required when the bridge socket is already mounted.

For a smoke check, call `pim` with `{"args":["status"]}` from `assistant`.
The wrapper permits read operations including search, lookup, lists and agenda.
It rejects raw CLI passthrough, config/backend overrides, file paths as command
options, and state changes (including marking mail read or starting sync).
Removing `pim` from the host allowlist revokes future calls. Read-only still
means private content can reach the model, transcripts and Git checkpoints.

## Trust boundary

Every allowlisted executable runs as **your host user**, with unrestricted argv.
A shell, interpreter, or command with a shell escape effectively grants host
shell access. `pw` can interact with the existing `pw` tabs and logins and use
the host's network. This is a trust grant, not a sandbox. Any container process
that can reach the socket can invoke a host-approved name directly; Pi's
`availableTools` only controls what the model is offered. Granting a name in
`tools.json` alone does not approve anything on the host.

The bridge truncates each captured output stream at 64 KiB and stops waiting
for a call after 120 seconds. On timeout or client disconnect it kills the
child process group it started, but deliberately detached programs (including
`pw`'s browser daemon) and side effects can survive cancellation.
