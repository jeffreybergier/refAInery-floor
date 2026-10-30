# Agent tree validation

Validated through the Docker launcher:

```sh
python3 refinery.py test build
python3 refinery.py test check
```

Both passed. The check included 217 Node tests, 13 Python launcher tests,
9 Python schema tests, the container-layout check, legacy integration/Git checks,
new agent integration, and Chromium launch-page/Pi-export checks.

New coverage includes:

- Catalog-defined IDs with no reserved roles; tool/skill/delegation validation.
- Request root override, scenario default, and direct tester-root execution.
- Nested and recursive definitions creating distinct instances.
- Sequential immediate-parent review and independent per-instance plans.
- Root-only goal authority and backend rejection of inactive/wrong identities.
- Idempotent delegation receipts and frozen catalogs despite source edits.
- Child context rollover preserving instance identity; root rollover in the
  current config's native-tool/Git integration.
- Run-wide inference limits and cancellation unwinding waiting ancestors.
- Provider errors, native publication failure and checkpoint publication failure
  preventing false completion or child dispatch.
- A publication-failure regression: the shared Pi adapter now halts inference
  immediately when workflow persistence becomes degraded.
- Current test and production catalog preflight (no production execution).
- Current `happy-path` and `nested-agents` scenarios executing real native tools.
- Seventeen new-runtime Git checkpoints independently reconstructed, with
  unrelated staging preserved and final-publication failure retaining the lock.
- Saved-record/document HTTP reading and archive support for v3 tree runs.

No paid model calls, production agent execution, native Apple device tests,
parallel agent execution, or crash-resume behavior were tested or introduced.
No existing storage migration was performed. With operator permission, generated
test records were cleared using `test reset` after stopping the test service.
The normal `test run --scenario nested-agents` launcher then completed successfully
with request `request-8311dc6d-d887` and run
`run-7070bb31-7eae-4b85-be5a-6160f59b189d`. Production storage was not changed by
this reset. Existing storage Git history was not deleted or rewritten.
