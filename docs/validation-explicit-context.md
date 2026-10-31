# Explicit context tools and SUPER validation

Validated on October 31, 2026 in the shared Compose test container. No paid model,
GitHub, or production execution calls were made. No storage migration or reset
was needed.

```sh
python3 refinery.py test check
```

Results:

- TypeScript checking passed. The full checks also passed against an isolated
  checkout of the staged commit (using image-installed dependencies), verifying
  the stock templates independently of existing uncommitted prompt wording.
- 241 Node tests passed, including the new meta-tool tests and SUPER coverage.
- 16 Python launcher tests and 9 JSON Schema tests passed.
- Container layout, native Pi tools, current test/prod catalog loading, nested
  delegation, rollover, HTTP readers and independent Git checkpoint reconstruction
  passed. The Git integration reconstructed 14 checkpoints independently.
- Chromium checks for Pi exports, request submission/history and job timelines
  passed, including browser sandboxing and route protections.

New coverage includes:

- Plain-text/null `context_get`, request isolation, repeated non-consuming reads,
  empty successful responses, nested and sibling results, and continuation handovers.
- Model final text is captured before configured final-answer reminders; synthetic
  assistant seeds, text accompanying tool calls and failed model output do not
  overwrite it. Inference-publication failure prevents updating the cache.
- Scoped `assignment_get` and `agent_type_list`; read schemas reject caller-supplied
  IDs/arguments. Injection remains independent of model tool permission.
- Startup, child return and rollover have no implicit task/context JSON fallback.
- Any granted nested agent can finalize a complete/blocked/paused goal. Waiting
  callers become stopped, keep saved transcripts, do not fabricate results and
  do not resume. These states survive the reader, timeline and archive paths.
- A starting agent need not have update_goal, but text alone never finalizes the
  goal. Configured final-answer reminders work at any depth.
- Multi-level SUPER resolution, in-place text/list composition, independent
  text/tools inheritance, clearing/replacement, permission deduplication, repeated
  ordered injections, invalid marker placement and frozen source provenance.
- Existing legacy execution and historical-reader checks remain passing.

New runs freeze tool protocol v13. Existing v3 environment overrides still replace
inherited arrays unless they include SUPER. Test/prod permission lists in the
configuration repo now use SUPER to retain the discovery tool; integration checks
verify the actual discovery grants and startup/context injections in both catalogs. The built-in base
remains empty. No model-facing metadata snapshot or handoff-type object was added.

The provider transport regression remains offline: serialization of injected
calls/results is tested, but acceptance by live providers and real-model behavior
under the revised prompt configuration were not exercised. Context rollover is
not crash recovery, and the latest-response slot assumes sequential execution.
