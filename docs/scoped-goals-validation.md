# Scoped goals / native compaction validation

This change uses tool protocol `refainery-tools-v14`; configuration and storage
remain schema v3. This is an **offline validation record**, not evidence that a
live model will follow the new submission contract or produce adequate reports.

## Reproduce

From the application checkout, with the development image already built:

```sh
python3 refinery.py test check
```

The Python launcher runs all Node/npm, schema, integration and browser checks
inside the existing development container. Scenarios use Pi's faux provider or
mocked provider responses, real native tools, and disposable storage/cache.
No production agents, service credentials or paid inference are required.

## Coverage and results

The complete check passed:

- TypeScript type checking; 291 Node tests; 16 Python launcher tests.
- Independent authoring-schema checks of shared configuration and offline
  fixtures (9 checks each).
- Container layout, catalog/workflow integrations, browser export isolation,
  request UI, indexed timeline UI, and timeline performance budgets.
- All three effective shared agents resolve exactly the four current lifecycle
  slots, inherit `get_goal` / `update_goal`, inject goal data at startup, and have
  an explicit submission reminder. Child return needs no configured getter.
- Five existing saved runs loaded read-only: three v5, one v7 and one v13. No
  saved configuration, checkpoint, session or report was migrated.

Key regressions are exercised in `tests/meta-tools.test.mjs` and
`tests/goal-compaction.test.mjs`:

- Root/child ownership and immediate-parent delivery, including complete,
  blocked and paused outcomes, empty `spawnFinished` guidance/injections, and
  nested delegation.
- Exact report preservation and paginated direct-child retrieval; plain prose
  and subsequent acknowledgments cannot replace the submitted report.
- Accepted submission requires the matching tool acknowledgment and durable
  session publication. Failures cannot resume a parent or manufacture success.
  Pending accepted intent remains inspectable after interruption.
- No extra final-answer or compaction inference after terminal submission,
  including under context pressure. Empty `finalAnswer` never permits
  prose-only completion.
- Native compaction preserves one agent/session and original entries, accounts
  summary inferences against the run-wide budget, and respects advertised output
  capacity without inventing a completion budget when capacity is unknown.
- Summary errors, blank/partial/aborted summaries, and cancellation interrupt
  rather than replacing context with invalid summaries or submitting a report.
- Native overflow recovery retains the failed attempt in raw history without
  replaying earlier workflow tools. Legacy configurations/endings remain readable.

The browser suite verifies that authoritative submitted reports appear at the
highest timeline level and render safely as text, including script-like content.
The performance fixture contains 9,002 native records and 3,000 tool pairs;
existing index, transfer-size and bounded-DOM budgets passed.

## Production follow-up — not performed

With explicit authorization, validate the configured live model on a small,
reviewable request before a large job:

1. Check that root and child agents call `update_goal({status, report})` with
   substantive evidence, rather than repeatedly returning ordinary prose.
2. Inspect an implementer/tester handoff: assigned objective, child outcome and
   exact report should match the parent's `spawnFinished` payload and UI card.
   A submitted report still needs independent review; it is not proof of success.
3. Exercise a blocked child and confirm the parent assesses it rather than the
   child terminating the request.
4. Observe a real native compaction: one session continues, summary usage is
   accounted, cancellation works, and exact durable results remain recoverable
   through `get_goal`. Review summarization quality and real provider routing,
   output limits, overflow behavior and billing separately from offline results.
5. Inspect the root's final report and verify that no extra acknowledgment turn
   runs after successful submission.

Do not treat the scripted scenarios as model-quality, billing or live-provider
validation. Existing interruption/recovery rules still apply; no automatic run
replay or shared-data reset was added.
