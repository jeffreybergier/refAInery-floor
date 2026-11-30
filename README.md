# refAInery

A local coordinator for Pi agents. Submit a goal to a configured root agent,
watch its delegated work, and inspect the saved report and native Pi transcript.
Node owns the queue and Git journal; the installed `pi --mode rpc` process
handles model and tool execution for each agent.

## Run locally

1. Install Node 22.19+ and Pi 1.7.x. Configure and authenticate your models in Pi.
2. Put the agent configuration in `../config`. Use `../storage` for a Git repo
   with an initial commit on an attached branch; `../workspace` holds each
   request's working directory. See [host setup](docs/host-pi.md) for overrides.
3. Run `npm ci` and `npm start`. Open `http://127.0.0.1:8000/` to browse Pi
   sessions or use **Submit Goal** at the top. The service can start previously
   queued work at boot.

From another terminal, submit with `npm run submit -- --prompt-file goal.md`.
Use `--root-agent`, `--priority`, and `--request-key` to choose the root, set
priority, or retry a lost acknowledgment without duplicating a submission.
Archive a stopped run with `npm run archive -- --run-id <run-id>` when the
storage writer is not running. Archiving does not resume or replay work.

The session browser reads `~/.pi/agent/sessions` without changing it. It honors
`PI_CODING_AGENT_DIR` or `PI_CODING_AGENT_SESSION_DIR`; it does not discover
per-project or one-off Pi session locations. The viewer shows saved branches
and the native JSON for every entry. **Managed** marks sessions created by
refAInery after this feature was added, not their current job status. Old
sessions are not rewritten or backfilled. Only list metadata is cached in
`pi-sessions-v1.sqlite` under the refAInery cache directory; it can be deleted
while the service is stopped. The UI does not read the Git-backed run archive.

**Trust boundary:** The default bind is loopback. The UI and session data are
identical on either bind. A network bind lets reachable clients read desktop
and managed Pi transcripts and submit or cancel work without a login. Use it
only on a trusted network. Shell-capable agents and user Pi extensions run
with the service user's permissions. Tool grants are not a sandbox.

## Development

```sh
npm run check
npm test
npm run test:host
```

The host tests use Pi with a disposable profile and a fake loopback provider.
For browser checks, point `REFAINERY_TEST_CHROMIUM` at an installed Chromium and
run `node tests/browser-sessions.mjs`.

See [agent trees](docs/agent-trees.md), [saved-run inspection APIs](docs/job-timeline.md),
and [the application contract](SPEC.md). Only the current native record format
is supported; older records are not migrated.
