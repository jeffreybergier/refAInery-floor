# Native JSONL storage validation — October 28, 2026

Implemented storage v2, the native session viewer, saved-progress polling, and
trusted-controller local Git checkpoint publication. No migration was required.

## Checks

`python3 refinery.py test check` runs in the existing app Docker image with the
checkout's source/schemas/tests mounted read-only. Pi is pinned to 1.4.0.

- TypeScript checking passed.
- 170 Node unit/contract tests passed.
- Eight Python launcher tests and nine configuration-schema checks passed.
- Real Pi/faux-provider integration passed with actual sandbox write/read/edit/bash
  tools, plan revisions, sequential implementer/tester sessions, handovers and
  review, no-plan/direct completion, questions, failures, context handback,
  personality prompts, inference limits, and interrupted later workers.
- Git integration made 17 checkpoint commits for a real scripted worker run.
  Each commit was materialized into an independent temporary directory and read
  through the production validator. All reconstructed successfully.
- A final-checkpoint Git failure was injected after a terminal-looking event had
  reached disk. Teardown retained the writer lock, and a subsequent process was
  refused before dispatch. Unrelated operator-staged work remained intact.
- Chromium passed the shared workflow viewer, new live native-session viewer,
  retained Pi HTML security harness, and historical v1/v2 design regression checks.

No non-deprecation compiler warnings or unhandled rejections were observed.

## New failure/security coverage

- Awaited Pi lifecycle ordering: public `message_end` precedes native persistence;
  the application's awaited turn boundary includes the tool result before the
  overall prompt finishes.
- Inference intent persistence failure prevents any model call. Result failure
  prevents the proposed workflow tool and model continuation.
- Concurrent journal appends, immutable captured data, LF framing with Unicode
  separators, hash/sequence/commit-marker checks, unmarked and torn tails, poisoned
  writes, and explicit recovery instead of silent rollback.
- Configuration binding; stable session/task/attempt, receipt and decision history.
- Native active/all-branch history, opaque custom entries, hidden thinking/system
  content, published-prefix checksums, missing/truncated/changed files, symlink
  escapes and rejection of pending assistant messages.
- Bounded entry pages, revision conflicts, incremental live updates, and invisible
  unpublished native appends. Corruption clears stale browser content/downloads.
- Safe structured Markdown, inert raw HTML and unsafe links, no Markdown image
  network fetches, safe static HTML download, and narrow referenced JSONL routes.
- Git path allowlists, private-index isolation, unrelated staged/unstaged changes,
  ignored generated artifacts, source mismatch, symlink rejection, detached HEAD,
  uncertain locks, no hook execution and no signing-credential dependency.

## Storage reset and smoke run

With operator approval and after confirming no refAInery containers or writer
locks were active, generated v1 production requests/runs/registry/workspaces and
archives were removed. `test reset` removed old generated test records. Git
metadata, configuration, tracked design fixtures and app `build/` history were
not deleted or imported.

`python3 refinery.py test run` then completed a fresh happy-path run:

- Run: `run-2afcdf36-54e7-4e0b-9275-200acb73544e`
- Request: `request-afd88a27-513e`
- Seven run files: one journal, one frozen JSON configuration, three extension
  snapshots, and two native session JSONL files.
- No checkpoint/inference directories, separate Markdown files, sandbox JSON or
  required HTML exports.
- Production remains empty; the fresh scripted sample remains ignored by Git.

## Boundaries

These are offline Docker/faux-provider tests, not OpenRouter transport or model
quality verification. No 1Password access or paid API calls were made. Publication
faults/torn tails were injected; actual host power-loss/filesystem durability was
not experimentally established. Recovery remains explicit, with no automatic
replay or stale-lock deletion. Live display polls completed saved messages/turns;
per-token streaming and independent worker heartbeat detection are not provided.
The backend validates full published prefixes; large-history indexing/caching and
browser virtualization remain future performance work. No commits were pushed.
