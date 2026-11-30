# Host Pi operation

## Ownership

The Node service owns intake, provider capacity, the depth-first assignment
workflow, and the Git-published journal. Each agent instance gets a native
`pi --mode rpc` process in the run's workspace. The parent waits in its same Pi
session while a child works; `spawnFinished` delivers the exact saved child
report. `spawn_agent` and `update_goal` must be alone in a tool batch. The
coordinator requires the saved tool result to match its durable receipt before
dispatching or settling. A plain answer is not a receipt.

Pi owns model transport, auth, tools, compaction, and local history. The host
runner uses the same Pi settings, model catalog, credentials, and session root as
your terminal did **if** both see the same home, Pi config environment, and
provider inputs. Native jobs also load the user's Pi skills and extensions.
MCP and prompt templates stay disabled, and trust-gated workspace resources are
not approved. Agent instructions append to Pi's normal prompt, including normal
context files. The worker's initial active tool list is `availableTools`; Pi
extensions run as trusted code and can change the loadout or provider requests.
Pi shows native skills in the prompt when the worker has `read` or `bash`. These
skills come from the live profile, not the run snapshot. The workflow separately
serves frozen `allowedSkills` through `skill_list`/`skill_read`, including for
agents without shell or file tools. Configured injections still execute once at
their designated lifecycle phase;
the host records their content and first-reply seed as visibly labeled workflow
context, not as a fabricated model response. The configured final-answer
reaction still asks for a structured submission after plain prose.

## Configure

- Pi 1.7.x is the supported CLI protocol range. The runner uses the managed
  launcher at `~/.pi/agent/bin/pi` if present, otherwise `pi` on `PATH`.
  `REFAINERY_PI_BIN` can select another installed executable. Verify a Pi upgrade
  with `npm run test:host` before expanding the supported range.
- Optional `../config/host.json` controls scheduling, **not credentials**. Copy
  `examples/host.json` and set `defaultModel` to an exact Pi `{provider, model}`
  pair if you want it different from your usual Pi startup selection. Use
  `capacity` to set concurrent prompted phases per provider (`0` = unlimited,
  omitted = `1`). Agent-specific `model` bindings override the default. If
  `host.json` is absent, the legacy `providers.json` supplies only the default
  model pair and pool capacities; endpoints, transport settings, credential refs,
  and model metadata aren't copied into the host runtime. Without either file,
  the default is Pi's startup model. Sign in or configure endpoints in Pi as you
  normally do; the native server needs no separate activation or credential hand-off.
- Native `bash`, `read`, `write`, and `edit` use the host directly. Where an
  existing agent grants a named tool such as `pw` from `tools.json`, the
  server reuses the machine's `~/.config/refainery/host-tools.json` mapping from
  tool name to absolute executable. Use `REFAINERY_HOST_TOOL_ALLOWLIST` to
  override it. Pi invokes the mapped executable directly as the desktop user,
  with argv, not through Podman, a bridge daemon, or an agent-supplied shell.
  A missing mapping or non-executable path stops that worker before inference.
  PIM lookups use the service user's Pi profile skill and ordinary host CLIs,
  not a separate executable mapping.
- The defaults are the sibling config, storage, and workspace directories.
  Override with `REFAINERY_CONFIG_DIR`, `REFAINERY_STORAGE_DIR`, and
  `REFAINERY_WORKSPACE_DIR`. The SQLite cache lives in the XDG cache directory
  unless `REFAINERY_CACHE_DIR` overrides it. The private control socket is under
  `$XDG_RUNTIME_DIR/refainery-native/` with an XDG-state fallback; clients need
  the same runtime directory. `REFAINERY_PORT` defaults to `8000`; native HTTP
  defaults to `127.0.0.1`. With `REFAINERY_BIND=0.0.0.0`, the full UI and API
  listen on all IPv4 interfaces. There is no browser login: anyone who can
  reach the port can view saved runs, submit jobs, or cancel them. The server
  keeps its same-origin checks. Use the machine's IPv4 address, hostname, or
  `.local` name; set `REFAINERY_NETWORK_HOSTNAMES` to a comma-separated list
  of additional names (such as a full Tailscale DNS name) if needed.
- A provider's seat is held through the whole prompt phase, including tools,
  compaction, and a configured final-answer reaction. Admission remains
  priority-aware; a delegated parent releases its seat before starting its
  child. The host backend does not yet support mid-turn tool-wait yielding or
  the SDK's raw provider diagnostics. The timeline uses Pi's native usage and
  timing. Prompt deadlines and cancellation work; a nonzero `maxInferenceCalls`
  is rejected at startup rather than silently ignored.

## Sessions and privacy

Look for named `refAInery · …` entries in `pi --resume` (Tab to show sessions
from all directories), or run Pi in the job's workspace with `--session-id`.
Wait for the worker to exit before opening its live file for writes. You can
continue the conversation with normal Pi resources, but it is not a workflow
resume: there is no active goal dispatcher in that shell, and post-handoff
turns do not change the saved run. On a hard crash, the live session may contain
more work than refAInery's last committed snapshot. Inspect effects before retry.

The storage repo gets validated snapshots of the exact native JSONL prefix,
linked by hash and leaf to the journal. The timeline and session download consume
that snapshot, never the live file. Native HTML export is not used: older HTML
continues through its original pinned renderer, not through a looser policy.

Host execution grants every shell-capable agent the access of the user account.
Tool and skill selections are not containment. Review the service user's Pi
extensions before running unattended jobs: they execute with that account's
permissions even if their tools are not in the initial loadout. Keep unattended
prompts and inputs appropriately scoped. Data returned by tools can appear in the live Pi
history, local storage Git history and the provider conversation. Nothing pushes
by default. The web API does not take Pi credential values. Losing the
coordinator never causes interrupted tool or request replay.

## User service and cutover

`examples/systemd/refainery-native.service` is a user service for the standard
checkout on this machine. `REFAINERY_TEST_SYSTEMD=1 npm run test:host` runs the
same offline cases under disposable user-manager units. Verify paths and set any
needed environment in a user service drop-in. The systemd user manager's environment is not necessarily the
same as a terminal's; check `PATH`, `SSH_AUTH_SOCK`, and desktop session variables
if a CLI depends on them. Avoid copying auth tokens into the unit.

1. Run the offline checks. Inspect the current queue. Stop the old coordinator
   cleanly using its existing launcher if it is running; never share a writer
   checkout or start two servers on port 8000. Do not remove an uncertain lock.
2. When ready for queued work to start, link and start the native unit:

   ```sh
   systemctl --user link "$PWD/examples/systemd/refainery-native.service"
   systemctl --user start refainery-native.service
   curl --noproxy '*' -fsS http://127.0.0.1:8000/api/status
   ```

3. Check that the status reports `enabled: true`. Jobs previously claimed by a
   stopped coordinator are marked interrupted, not resumed. Logs:
   `journalctl --user -u refainery-native.service`.

In the native Quickshell panel, choose **This Computer** or **This Network**,
then **Start** (or **Restart** to change the bind on a running instance). The
old `refainery-start@`/1Password unit is only for legacy Compose rollback.
Timers or other local intake clients can call
`npm run submit -- --prompt-file ... --request-key ...` while the native service
is running. A timer does not itself start the service.

## Legacy rollback

Stop the native service before going back. The legacy host needs Python 3,
Docker Compose or `REFAINERY_CONTAINER_ENGINE=podman`, the existing SDK
archives and (for production) the existing 1Password item. It still launches
through `refinery.py`; `compose.yaml` selects the legacy SDK explicitly.

```sh
python3 refinery.py test build
python3 refinery.py test check
python3 refinery.py test serve --detach
```

Review the queue before explicitly starting the old production coordinator.
Rollbacks built from this checkout can read both host and legacy run records.
Do not roll the viewer back to an older checkout that lacks host record support.
