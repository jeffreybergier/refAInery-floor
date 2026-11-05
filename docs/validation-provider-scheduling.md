# Provider-aware scheduling validation — November 5, 2026

## Result

Implemented the provider-aware scheduling package in the existing single
`refainery` Compose app service. No host Node/npm requirement, additional
execution containers, native-tool replacement, model-key environment switching,
provider locality classification, or authored prompt/tool-description changes
were introduced. No 1Password access, live model inference, authenticated GitHub
operation, or remote push was performed.

The sibling operator configuration was not edited. Its existing OpenRouter
`model.json` passes the read-only compatibility loader and resolves to capacity
1 with the approved scheduling defaults. The new schema, multi-provider example,
and exact 1Password field-label instructions are documented in
[provider scheduling](provider-scheduling.md).

The actual service is left healthy in credential-free **test/viewer mode**.
A direct check returned six saved requests, execution disabled, zero active
provider pools, and HTTP 503 for a same-origin submission; the request count
remained unchanged. Storage and config Git working trees are clean. Storage HEAD
remains `ea57b09bce0f2c18bc3dce38574293e45063feb6`.

## Commands and environment

```sh
python3 refinery.py test check
# Additional repetition inside the same app service:
docker compose -p refainery exec -T app node --test \
  tests/scheduler.test.mjs tests/scheduled-pi.test.mjs tests/web-dispatch.test.mjs
```

Environment: Linux/arm64, Node v24.19.0, pinned Pi 1.5.0. Dependencies did not
change; checks use the existing image and bind-mounted source. All executable
Node, SDK, browser and test work ran in that container. Disposable test storage,
Git repositories, workspaces and HTTP model endpoints remained separate from
shared saved runs. Loopback inference fixtures assert against unintended remote
fetches; this is a test assertion, not a production network restriction.

Final full check:

| Check | Result |
| --- | --- |
| TypeScript | Passed; no compiler warnings emitted |
| Node unit/contract/native-Pi tests | 413 passed, 0 failed/skipped |
| Python launcher tests | 23 passed |
| JSON Schema tests | 9 passed |
| Built-in, shared and fixture YAML configurations | Passed |
| Shared provider configuration and multi-provider example | Passed without discovery |
| Container layout and credential absence | Passed |
| Catalog integration | Passed |
| Agent integration / Git reconstruction | Passed: 14 independent checkpoints plus registry publication |
| Pi export Chromium suite | Passed |
| Launch/queue Chromium suite | Passed |
| Indexed timeline Chromium suite | Passed |
| Timeline performance budgets | Passed |

The 38-test scheduling/native-Pi/coordinator subset also passed three additional
consecutive runs. Logs are in ignored `build/scheduler-final-check.log`
and `build/scheduler-repeat-{1,2,3}.log`. Expected argparse rejection messages in
the Python negative tests are not test failures.

Final performance fixture: 9,002 native records, 3,000 tool pairs, 1,733-ms cold
indexing, 31-ms warm read, 283,910-byte initial JSON / 9,461-byte gzip, 1,155 initial
DOM nodes, and 91-ms warm navigation. These are local observations, not
cross-machine guarantees. The viewer cache format increments to 7 so updated
scheduling/accounting projections rebuild rather than retain old derived rows.

## Coverage

- Explicit capacities 0/1/N, shared capacity across models, independent provider
  pools, FIFO admission, equal-priority rotation and strict priority ordering.
- End-of-stream admission, including streaming tool-call deltas and delayed
  response bookkeeping. A competing request can run after streaming ends while
  the original response's awaited persistence still prevents its own tools.
- Interactive priority with capacity two needs only one response to finish.
- Monotonic tool-wait threshold, late arrivals, reservations enabled/disabled,
  another interactive borrowing a reserved slot, and ready-return races.
- Live native bash execution surviving a yield, original tool results staying
  attached, and subsequent native write dispatch in a batch staying gated.
- Explicit cancellation of queued work and yielded native work without leaking
  capacity, aborting unrelated borrowers, or prematurely freeing streaming slots.
- Same-provider capacity-one delegation, cross-provider Fixer delegation, inherited
  priority, parent resumption and exact child-report delivery.
- Native compaction and overflow-recovery model calls competing through the same
  gate; legacy root rollover gets a new lease instead of reusing a closed one.
- Real Pi decoding of loopback OpenRouter-compatible Completions, OpenAI
  Responses, Anthropic Messages and Google Generative AI streams. No replacement
  wire implementation is used in application code.
- No-auth/API-key/custom-header paths, distinct per-provider credentials, no
  process-wide model-key changes, no credentials in saved fixture records, model
  identities scoped by provider, frozen metadata and unknown versus zero pricing.
- Reported charge precedence; missing/ambiguous response IDs do not turn native
  numeric pricing placeholders into free responses in the accounting projection.
- Durable acknowledgment/deduplication/conflicting retries, incomplete/tampered
  journals, transition validation and recovery of fsynced-but-unpublished intake.
- Concurrent native checkpoints and queue publication with real scoped Git
  commits; unrelated staged work survives. Storage publication failure halts
  admission and retains uncertain ownership. Provider failure remains task-local.
- Graceful restart, explicit reauthorization, durable backlog survival, no replay
  of claimed/interrupted requests, and idempotent concurrent activation.
- CLI use of common intake, nullable run ID, explicit priority/retry key and
  rejection of empty/truncated acknowledgments as success.
- HTTP origin/Host/header checks for intake and cancellation; chooser metadata
  excludes secrets/instructions. The authorized catalog remains consistent with
  the coordinator's configuration snapshot.
- Browser submission while busy, priority control, utilization, cancellation,
  reload-safe explicit retries, escaping, keyboard/mobile behavior and no polling
  or automatic resubmission.

## Issues found and decisions

1. **Pre-existing baseline failures.** Baseline had 361 passing and two failing
   Node tests. Both assumed the loop reminder was still `TODO:`. The tests now
   use the authored source text and genuinely replace the frozen extension text
   when testing its provenance. The user-authored reminder was not changed.

2. **Obsolete dispatcher tests touched the public registry.** An intermediate
   broad run exercised old subprocess-URL constructors against the replacement
   dispatcher. Those obsolete tests fell back to shared paths, fetched the
   public catalog and created four local provider-registry checkpoint commits.
   They did not dispatch inference or invoke 1Password. The four task-created
   snapshots/status and only those unpublished commits were removed, restoring
   the original storage HEAD and clean working tree. An audit copy is retained
   under ignored `build/scheduler-registry-audit/`. Tests now supply explicit
   disposable paths; obsolete URL constructors fail immediately, and test-mode
   code cannot authorize the shared store. Subsequent complete checks left both
   sibling repositories clean.

3. **Publication versus scheduling callbacks.** Native custom entries cannot be
   appended from yield timers while a checkpoint/Git publication assumes a
   quiescent session file. Scheduling callbacks now buffer diagnostics and flush
   them at awaited persistence boundaries. Model ownership transfers at actual
   stream completion, not after tools or response bookkeeping.

4. **Native protocol capability differences.** Pi 1.5's Google adapter rejects
   custom fetch. Its API-key path stays native; unsupported no-auth/header Google
   combinations fail preflight. Google retains payload/stream accounting but not
   HTTP-body/status diagnostics. Other supported adapters use scoped transport
   authentication. This avoids a global credential/fetch swap or custom protocol
   implementation and is covered by the native-protocol loopback tests.

5. **One writer, not no writer protection.** The coordinator owns the existing
   writer lock throughout authorization, including idle time. Publication is
   serialized, not unlocked. Standalone archival consequently requires first
   stopping/restarting as a viewer. A complete queued backlog may execute only
   after explicit authorization; interrupted work is never automatically replayed.

6. **CLI acceptance is not completion.** `prod run` now authorizes/submits to the
   existing coordinator and returns a durable intake acknowledgment. Cancelling
   the client must not terminate unrelated work. This behavior change is explicit
   in documentation and the feature commit's breaking-change note.

7. **Launcher service lifetime.** A final real-container reuse check exposed
   an existing launcher problem: unconditional `--renew-anon-volumes` recreated
   an otherwise unchanged service on each command. That would discard live
   sessions and authorization when a second CLI request arrived. The launcher
   now compares running/desired image IDs and renews dependencies only on an image
   change. Same-image commands reuse the coordinator; image/mode changes remain
   deliberate restarts. Unit tests cover both paths, and repeated credential-free
   attachments verify identical container IDs.

8. **Migration without rewriting authored configuration.** Existing supported
   `model.json` remains usable through a read-only adapter. New provider settings
   and agent provider/model bindings are explicit. No speculative endpoint,
   credential value, specialist model selection, or automatic Fixer escalation
   was installed in the operator's configuration.

## Remaining limitations / intentionally untested behavior

- No real-provider authentication, model quality, service quotas, billing, or live
  web-tool verification. These need a separately authorized live check.
- No priority aging; background starvation is an accepted initial policy.
- No configuration/credential hot reload, distributed coordinators, or account
  quotas shared with other applications. Capacity is per configured provider ID.
- Static non-OpenRouter model metadata remains operator-maintained. Google
  supports API-key authentication only under the pinned native SDK.
- Pricing supports USD token-rate estimates, not arbitrary currencies, fixed
  service fees or invoice reconciliation. Native raw Pi exports may retain SDK
  numeric placeholders; the refAInery accounting projection distinguishes them.
- Hard-crash stale locks and incomplete journals require deliberate inspection
  and recovery. There is no automatic repair or interrupted side-effect replay.
- Native iOS/macOS app/device validation is not applicable to this TypeScript/
  browser scheduling change; the container/toolchain layout checks still pass.
