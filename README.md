# refAInery

A personal AI workshop. Submit a goal, let configured agents work and delegate,
and inspect their reports and saved timeline. The native server schedules your
installed Pi; it does not maintain a second store of tool or model credentials.

## Run on the host

Use Node 22.19+ and Pi 1.7.x. Run from the application checkout, next to `../config`
(agent definitions), `../storage` (a Git repo for saved requests and runs), and
`../workspace` (working files).

```sh
npm ci
npm start                       # read-only viewer, http://127.0.0.1:8000
```

For execution, stop the read-only instance first and start a production server.
Production still starts with submission disabled:

```sh
REFAINERY_MODE=prod npm start    # server, in a separate terminal
npm run authorize               # explicit opt-in; may start previously queued work
npm run submit -- --prompt-file request.md
```

Use your normal Pi credentials, model configuration, and host CLIs. A model can
incur charges and a shell-capable agent runs with your user's host access. There
is no browser login. The native server binds to loopback by default; an
explicit network bind shares saved runs read-only with other devices. An
interrupted run is not replayed. Use Pi's resume picker to continue a stopped conversation
without changing the saved workflow. See [host operation](docs/host-pi.md) for
configuration, user service setup, and cutover/rollback.

## Offline checks

```sh
npm run check
npm test
npm run test:host                # real Pi, temporary profile, loopback provider
```

The [legacy Compose backend](docs/host-pi.md#legacy-rollback) is retained for
rollback and historical SDK testing. It is not needed to start the native server.
