# refAInery

A personal AI workshop. Submit a goal from the web UI or CLI, let configured
agents work and delegate, then inspect the final report and saved job timeline.

## Setup and local checks

Run from the application checkout, next to `../config` (agent and provider
settings), `../storage` (a Git repo for saved requests and runs), and
`../workspace` (working files). Both modes use these same folders.

The host needs Python 3 and Docker Compose. With Podman Compose, set
`REFAINERY_CONTAINER_ENGINE=podman`. Container startup also needs
`MacOSX10.5.sdk.tar.xz`, `MacOSX11.3.sdk.tar.xz`, and `iPhoneOS8.4.sdk.tar.gz` in
`~/.altivec/altivec-sdk` (legacy fallback: `~/.altivec/.altivec-sdk`).

```sh
python3 refinery.py test build
python3 refinery.py test check
python3 refinery.py test serve --detach
```

Open `http://127.0.0.1:8000`. Test mode is a read-only viewer; checks use offline
fixtures. Rebuild when dependencies change. Stop with `python3 refinery.py test stop`.

## Live use

Production execution requires the 1Password CLI, the `refAInery` item in the
`Development` vault (`GITHUB_TOKEN` and configured provider credentials), and
an attached branch in the storage repo. It can incur model charges.

```sh
python3 refinery.py prod serve --enable-submit --detach  # Enable web submission
python3 refinery.py prod run --prompt-file request.md    # Submit from the CLI
```

Either command can start previously queued work. Restarting or switching modes
interrupts active jobs; interrupted jobs are not replayed automatically. There
is no browser login, so keep the default localhost bind unless you trust everyone
who can reach the UI. Agents are trusted with writable storage and workspaces;
the container does not isolate agents from one another.
