# Goal protocol validation

## Scope

Goal protocol `refainery-tools-v7` replaces model-called finish tools with an
orchestrator-owned goal and ordinary final-response worker handovers. Intake
creates the objective; there is no model-facing create_goal or audit tool.
Default tools and lifecycle are documented in README.md and supervised-milestone.md.

## Offline checks

Ran `python3 refinery.py test check --port 8091` in the shared test app container:

- TypeScript passed against the image-installed Pi SDK.
- 226 Node tests passed; 12 launcher and 9 schema Python tests passed.
- Native tools, mount layout, scripted workflow integrations and Chromium checks
  passed. No host Node/npm/browser tooling was used.
- Git integration independently reconstructed all 17 control checkpoints from
  the scripted run and preserved unrelated staged work and failure locks.

Focused coverage includes:

- Goal reads are role/session-bound, immutable, non-mutating and rereadable.
- Only orchestrators update goals/plans or delegate. Old tool names are rejected
  for new execution; update_goal accepts only complete/blocked/paused.
- Structured plans reject malformed steps and multiple in-progress steps.
- Initial get_goal is a paired assistant/tool exchange before the first actual
  inference, with the real objective, matching IDs and explicit harness provenance.
  It survives native reload/HTML export, is not counted as an inference, and is
  not repeated on later review turns. Blank optional firstReply still seeds it.
- The real OpenRouter serialization adapter preserves that call/result pair in
  mocked HTTP payloads. No request reaches OpenRouter in this test.
- Nonempty worker final responses become handovers without finish_task or extra
  completion reminders. Empty responses get one reminder; provider errors,
  truncation and cancellation never become fabricated handovers.
- Pi-triggered context handoff disables local and provider-native web tools,
  persists the instruction once and records the stop reason in the harness.
  An already finished handover does not trigger another handoff.
- Active goals continue after text-only stops under existing budgets/deadlines.
  update_goal is followed by a final customer response with tools disabled.
- Goal updates followed by missing/failed final summaries remain interrupted
  runs. Blocked/paused states are not success and retain the unfinished-run gate.
- Browser views distinguish original goals, status and unfinished summaries;
  historical UI fixtures and native-session protections remain covered.

## Historical production readability

Used the new reader from the test container to load the existing production
storage, read-only. All three catalog-v5 runs loaded: two interrupted runs and
one completed run. No goal was fabricated for those historical states, and no
production run, snapshot, journal, workspace, or Git history was migrated.

## Not established

No paid model run, live provider-native web call, GitHub publication, or Apple
cross-build was performed. These checks establish harness mechanics, not model
quality or independent proof of goal completion. Evidence-based completion and
pausing only at the user's request remain prompt guidance. Resume/answer ingestion
is not implemented; blocked/paused runs need explicit recovery or archive.
