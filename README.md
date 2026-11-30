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
3. Run `npm ci` and `npm start`. Open `http://127.0.0.1:8000` to submit, cancel,
   and inspect requests. The service can start previously queued work at boot.

From another terminal, submit with `npm run submit -- --prompt-file goal.md`.
Use `--root-agent`, `--priority`, and `--request-key` to choose the root, set
priority, or retry a lost acknowledgment without duplicating a submission.
Archive a stopped run with `npm run archive -- --run-id <run-id>` when the
storage writer is not running. Archiving does not resume or replay work.

**Trust boundary:** The default bind is loopback. Anyone who can reach the
service can view, submit or cancel without a login; use a network bind only on
a trusted network. Shell-capable agents and user Pi extensions run with the
service user's permissions. Tool grants are not a sandbox. Records can contain
model and tool content; publication is local, not a push.

## Development

```sh
npm run check
npm test
npm run test:host
```

The host tests use Pi with a disposable profile and a fake loopback provider.
For browser checks, point `REFAINERY_TEST_CHROMIUM` at an installed Chromium and
run `node tests/browser-launch.mjs`, `node tests/browser-timeline.mjs`, and
`node tests/performance-timeline.mjs`.

See [agent trees](docs/agent-trees.md), [the indexed run viewer](docs/job-timeline.md),
and [the application contract](SPEC.md). Only the current native record format
is supported; older records are not migrated.
