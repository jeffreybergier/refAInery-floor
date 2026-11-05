# Shared layout and execution permission

## Layout

```text
refAInery/                 # Plain organizational directory, not a Git repo
  config/                 # Existing configuration Git repo
  storage/                # Existing records Git repo
  workspace/              # Per-request directories, possibly with project repos
  refAInery/              # Existing application Git repo
```

The host launcher lives in the inner application checkout. Compose mounts that
checkout read-only at `/app`, sibling config read-only at `/config-repo`, sibling
storage read/write at `/storage-repo`, and sibling workspace read/write at
`/workspace`. SDK archives retain their narrow read-only mount. The three existing
repositories keep their histories and remotes; the enclosing directory is not a
monorepo or submodule project.

`test` and `prod` remain CLI permission labels for compatibility, not datasets.
Both use the single `refainery` Compose project and the same roots. Starting with
a different mode recreates the service and clears its in-memory authorization.
Stop active work intentionally before switching; no request is automatically
resumed. Attaching to an already-authorized prod server does not revoke its keys.

## Test/view mode

`python3 refinery.py test serve --detach` reads the real saved history and shared
configuration, without credentials. Submission and direct run/archive entry
points reject mutation even if environment variables contain keys. Startup never
refreshes the registry, acquires a writer lock, or creates requests/workspaces.
Readers use existing saved registry information. `gh` is installed for the shared
toolchain but has no supplied credentials; this is not an executable sandbox.

There is no `reset` or `seed-demo` launcher action. Scripted agents and browser
fixtures belong to automated tests, not interactive shared history. Configuration
fixtures live under `tests/fixtures/config/`; `test check` creates temporary
storage under `/tmp`, cleans only its owned directory, and never contacts paid
providers. Low-level fixture runners may create their own temporary workspaces;
normal execution always supplies the independent `/workspace` root.

## Live execution

`prod run --prompt-file request.md` and `prod serve --enable-submit` explicitly
request 1Password credentials. No secrets are placed in persistent Compose
configuration. A fresh prod viewer is also unauthorized until explicitly enabled.
The launcher resolves provider credential references plus the GitHub key before
authorizing the common coordinator. Web and CLI both durably queue requests;
there is no independent execution child or CLI writer. The coordinator owns the
existing writer lock, immutable per-run configuration, independent numeric
provider pools, and serialized scoped local Git publication. Execution remains
sequential within each request, not across all requests. See
[provider scheduling](provider-scheduling.md) for priority, yielding, and restart
semantics. Fresh prod viewers do not refresh registries or perform Git writes. Checkpoints publish root-relative storage
paths, without a `prod/` prefix. `prod archive --run-id ...` remains an explicit
local metadata operation without paid/GitHub credentials.

## Migration performed November 1, 2026

- Stopped and removed the old `refainery-test` and `refainery-prod` services and
  their disposable dependency volumes before moving bind mounts.
- Moved the application, config, and storage Git repositories intact into the
  enclosing directory. Production config and records moved to repository roots.
- Moved production workspaces to sibling `workspace/`, including nested `.git`
  directories. Workspace contents are not storage checkpoint publications.
- Moved offline scenario configuration into application test fixtures. Deleted
  old interactive test storage and legacy design fixtures with operator approval;
  they were not merged or backed up as an interactive dataset. Existing Git
  history was not rewritten.
- Preserved all 619 inventoried production files byte-for-byte, including ignored
  workspace/runtime files and untracked registry snapshots. Existing journals,
  native sessions, frozen configuration and historical absolute paths were not
  rewritten. Historical readers do not need those old workspace paths to exist.
- Preserved unrelated local application/config changes; migration commits stage
  only task-owned changes. Untracked registry snapshots remain untracked.

The old production README is retained unchanged in
`../storage/docs/legacy-production.md`. Older validation reports and the historical
specification describe retired paths/commands, not the current setup.

## Validation

Docker build and TypeScript checks passed on Linux/arm64. Migration-specific
Node tests cover fixed roots, direct-entry rejection with ambient credentials,
viewer startup without registry refresh/activation, and removal of destructive
scripts. Scoped Git tests and integration reconstruct 14 independent checkpoints
from root-level records. Python launcher tests (16), JSON Schema checks (9 per
catalog), container mounts, native tools, and all three Chromium suites passed.

The full working-tree Node suite reports 245 passing and 4 failing tests. The same
four inheritance/meta-tool failures were reproduced against source/tests saved
before this task; they reflect pre-existing local template/test changes, which
were left untouched. Logs are under `build/layout-*.log`.

An index-only validation also exposed an existing committed mismatch: the base
agent grants `get_task`, but the committed schema/runtime still use `task_get`.
The operator's pre-existing local edits reconcile that mismatch. They remain
uncommitted rather than being absorbed into the layout change; an index-only
checkout therefore cannot boot independently of those edits yet.

After the move, the actual credential-free viewer served all five saved requests
and five job timelines, returned HTTP 503 for same-origin submission, had no model
or GitHub credentials, and reported unauthenticated `gh`. Production file hashes
and registry snapshot counts remained unchanged after startup and checks.
No 1Password access, paid model execution, authenticated GitHub operation, or push
was performed. Cross-platform native app/device coverage is not relevant here.
