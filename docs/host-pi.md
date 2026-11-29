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
provider inputs. The service deliberately suppresses discovered extensions,
MCP, skills, and prompt templates; a provider available only through a desktop
extension won't appear for unattended jobs. Agent instructions append to Pi's
normal prompt, including normal context files. The workflow exposes exactly the
listed tools and serves frozen `allowedSkills` through `skill_list`/`skill_read`.
Configured injections still execute once at their designated lifecycle phase;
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
  normally do; `npm run authorize` accepts no credential values.
- Native `bash`, `read`, `write`, and `edit` use the host directly. Where an
  existing agent grants a named tool such as `pw` or `pim` from `tools.json`, the
  server reuses the machine's `~/.config/refainery/host-tools.json` mapping from
  tool name to absolute executable. Use `REFAINERY_HOST_TOOL_ALLOWLIST` to
  override it. Pi invokes the mapped executable directly as the desktop user,
  with argv, not through Podman, a bridge daemon, or an agent-supplied shell.
  Keep `pim` mapped to the existing read-only wrapper for that grant. A missing
  mapping or non-executable path stops that worker before inference.
- The defaults are the sibling config, storage, and workspace directories.
  Override with `REFAINERY_CONFIG_DIR`, `REFAINERY_STORAGE_DIR`, and
  `REFAINERY_WORKSPACE_DIR`. The SQLite cache lives in the XDG cache directory
  unless `REFAINERY_CACHE_DIR` overrides it. The private control socket is under
  `$XDG_RUNTIME_DIR/refainery-native/` with an XDG-state fallback; clients need
  the same runtime directory. `REFAINERY_PORT` defaults to `8000`; native HTTP
  defaults to `127.0.0.1`. An explicit `REFAINERY_BIND=0.0.0.0` shares the viewer
  on IPv4. There is no browser login: anyone who can reach that port can read
  saved requests and transcripts. Native HTTP writes always require an actual
  loopback connection and a local Host, even in Writer + This Network mode.
  Use `127.0.0.1` for submissions or cancellations; do not publish the local
  writer through an unauthenticated reverse proxy.
- A provider's seat is held through the whole prompt phase, including tools,
  compaction, and a configured final-answer reaction. Admission remains
  priority-aware; a delegated parent releases its seat before starting its
  child. The host backend does not yet support mid-turn tool-wait yielding or
  the SDK's raw provider diagnostics. The timeline uses Pi's native usage and
  timing. Prompt deadlines and cancellation work; a nonzero `maxInferenceCalls`
  is rejected at authorization rather than silently ignored.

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
Tool and skill selections are not containment. Keep unattended prompts and
inputs appropriately scoped. Data returned by tools can appear in the live Pi
history, local storage Git history and the provider conversation. Nothing pushes
by default. The host only accepts an explicit local authorization, not tokens
from the web API. Losing the coordinator never causes tool or request replay.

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
2. Link and start the native unit (no jobs run yet):

   ```sh
   systemctl --user link "$PWD/examples/systemd/refainery-native.service"
   systemctl --user start refainery-native.service
   curl --noproxy '*' -fsS -o /dev/null http://127.0.0.1:8000/
   ```

3. Only when ready for any queued work to start, run `npm run authorize`. Jobs
   previously claimed by a stopped coordinator are marked interrupted, not
   resumed. On restart the native unit always needs explicit reauthorization.
   Logs: `journalctl --user -u refainery-native.service`.

On machines with the native Quickshell panel, choose **Viewer** or **Writer**
and **This Computer** or **This Network** before starting. The unit itself
always boots as a viewer; the launcher authorizes only when you explicitly
choose Writer and start it. An existing viewer can switch to Writer without
restarting if the bind is unchanged. The old
`refainery-start@`/1Password unit is only for legacy Compose rollback. Timers or
other intake clients can call `npm run submit -- --prompt-file ... --request-key ...`
while the native service is authorized. A timer does not itself authorize or
start the service.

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
