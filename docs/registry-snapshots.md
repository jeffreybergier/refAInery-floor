# Registry snapshot publication

## Durable observations, not an untracked cache

Explicit production authorization and its hourly registry service fetch the
public model catalog. Merely starting a viewer never fetches or publishes it.
Each successful observation retains model capabilities, context sizes and pricing,
with a snapshot ID and timestamp. Unchanged catalogs still produce distinct
observations; this change does not add deduplication or automatic deletion.

The coordinator supplies each discovery-backed provider with a `GitPublisher`
for the storage repository. The managed runner does not start another refresher.
New snapshots/status live under `registry/providers/<provider-id>/`; static model
metadata requires no discovery. Offline fixtures may omit publication or use
disposable repositories. Test/view startup never starts refreshes or publication.

Under the registry refresh lock:

1. Check that storage is an initialized Git repository with an attached branch.
2. Load the latest saved snapshot and ensure it is committed before adopting it.
   This recovers a saved snapshot whose previous publication failed or was
   interrupted. Already committed, unchanged files produce no extra commit.
3. Fetch and validate the catalog, then save a new immutable snapshot.
4. Publish only that snapshot in a local `chore(registry): save <catalog-id>` commit.
5. Make it current and update its mutable `<registry-prefix>/status.json`.

A fresh production viewer is read-only and unauthorized. Publication starts only
after explicit authorization. Git publication itself requires no remote push;
mutable status is never included in checkpoint commits.

## Failures and concurrency

Git preflight/publication failures produce `registry-publication-failed` in the
status file. Fetch, validation and snapshot-write failures produce
`registry-refresh-failed`. The last successfully published in-memory catalog is
retained on failure. No failed snapshot is presented as the new current catalog.

A saved-but-uncommitted snapshot is retained for recovery, never silently deleted.
Before the next fetch (also after restart), the latest saved snapshot must publish
successfully. Repeated publication failures therefore do not keep creating new
snapshots. A failure writing mutable status is surfaced to the caller; a snapshot
already committed remains durable and can be recovered on restart.

Queue mutations, registry refreshes, run checkpoints, and archive publication
all use the same `.git/refainery-publisher-lock`. In-process publication is also
serialized, so concurrent requests do not spin against each other's Git locks. Publishers wait up to 60 seconds for ordinary
cross-process contention; expiration fails explicitly without removing another
publisher's lock. Unknown/stale locks are never reclaimed automatically. Publication
uses a private index, preserves unrelated operator staging, bypasses hooks/signing,
and never pushes. Operator-staged managed paths continue to block publication.
The refresh lock remains held through snapshot recovery/save/commit, preventing a
second registry process from adopting a new file before its commit finishes.

Run checkpoints continue to include referenced snapshots as a defensive consistency
check. They are no longer responsible for the first commit of a newly fetched
snapshot. Registry-only commits before the first request are valid storage history.

## Existing-data cleanup

On November 1, 2026, the 60 previously untracked snapshots were inspected against
structured snapshot references in saved run records. None was a run dependency.
Filenames in captured shell output were incidental text, not references.

The 59 older unused snapshots were deleted with operator approval. The newest
snapshot, also referenced by `registry/status.json`, was retained and committed.
All five previously committed, run-referenced snapshots were preserved. No run
journals, frozen configurations, native sessions, or workspaces were rewritten.
The cleanup inventory is in `build/registry-cleanup.json`.

## Offline verification

`tests/registry-publication.test.mjs` exercises immediate scoped commits without
runs, publication-before-current ordering, unrelated staging, failed commits,
restart recovery, Git preflight failure and status-write failure. Publisher tests
exercise real cross-process contention and preservation of uncertain locks.
Server wiring is checked without network calls. Scripted agent integration verifies
a registry-only commit before intake, followed by independently reconstructable
run checkpoints. No live model/GitHub calls are needed for these checks.

Validation on November 1, 2026: Docker build, TypeScript, registry/publication
regressions, Python launcher tests, schema checks, both scripted integrations and
all three Chromium suites passed. Full Node results: 252 passed, with the same
four pre-existing inheritance/meta-tool failures. Logs are in
`build/registry-full-check.log` and `build/registry-integration.log`. No paid calls,
GitHub operations, or remote pushes were performed.
