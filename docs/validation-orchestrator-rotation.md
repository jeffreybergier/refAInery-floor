# Orchestrator context-handoff validation

## Scope

Pi threshold notifications now retire an orchestrator conversation through a
nonempty, tool-free final handover, then start a fresh conversation in the same
run. This is not compaction, crash recovery, a goal-status update, or a customer
summary. Existing pending delegation/finalization takes precedence.

## Offline checks

Ran `python3 refinery.py test check --port 8091` in the shared test app container:

- TypeScript and all 240 Node tests passed.
- All 12 launcher and 9 schema Python tests passed.
- Container layout and scripted native-tool/workflow integrations passed.
- Git integration independently reconstructed all 21 checkpoints of a real
  runner workflow containing an orchestrator rotation. Retired/current session
  publications, scoped local commits, unrelated staging and failure locks passed.
- All Chromium checks passed, including a new real-rotation viewer test for both
  native conversations, per-turn links, and the retired orchestrator handover.
- `git diff --check` passed. No host Node/npm/browser tooling was used.

Focused regressions establish:

- Multiple rotations preserve the original objective, plan revisions, task and
  attempt identities, pending review, decisions, workspace and frozen settings.
- Each conversation receives exactly one paired seeded get_goal exchange before
  inference; ordinary worker-review turns do not reseed. The seed is not charged
  as a model inference.
- Continuation receives saved workflow state and separately labelled untrusted
  handover notes, including the latest worker handover needed for review.
- Local tools are disabled for the final orchestrator handover; the real provider
  adapter receives the application instruction as system/developer content.
  Existing provider-native web gating remains covered by the shared extension tests.
- Inference ceilings and the logical planning phase's optional deadline survive
  replacement. Unlimited remains the default; no rotation-count cap was added.
- Pending delegation runs exactly once before rotation at subsequent review.
  Pending goal finalization never rotates or substitutes handover text for the
  customer summary.
- Empty handovers, provider errors, native-publication failure, handover-document
  failure, checkpoint/journal publication failure, replacement-creation failure,
  and cancellation never start an uncertain successor or manufacture success.
- A publication failure after journal commit retains the recovery lock. A cleanly
  persisted interruption retains the unfinished-run gate. Neither replays work.
- Closed conversation records and turn linkage cannot be rewritten; tampering
  with a retired native session fails published-prefix validation.

## Historical readability and service boundaries

The new reader loaded all three existing production runs read-only: two
interrupted and one completed. They retain their original single-session root
representation, without synthesized history or migration. No production service
restart, production execution, paid provider call, or live GitHub operation was
performed. The configuration repository was not changed.

## Limits

Reserved headroom is not a capacity guarantee: a large turn or continuation
snapshot can still exceed the provider's context window and interrupt. Handover
quality and actual goal completion remain model responsibilities, with existing
verification guidance. This work does not add resume/answer ingestion for blocked
or paused runs, process isolation, or automatic recovery from uncertain state.
