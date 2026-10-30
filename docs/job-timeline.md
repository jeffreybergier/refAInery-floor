# Saved job timeline

Open a request title on `/` to navigate to `/jobs/<run-id>`. There is no inline
request-details expansion on the list page. Both pages are read-only snapshots
apart from the list page's explicit Submit action. Opening, paging or reloading
a job never executes or resumes it.

## Layout

One list follows serial execution. A contiguous stretch from an agent instance
is one group, with a neutral vertical grouping line, alternating dark backgrounds,
its frozen definition name, instance ID, conversation and ancestry. Root groups
start flush left; each child adds 16px. Visual indentation stops at 64px on desktop
and 24px on phones; the full ancestry label remains. This does not limit agent
nesting. Returning parents get a new group labeled **resumed**. Context rollover
starts a new conversation group on the same instance. Agent identity never depends
on a finite palette of colors. Error/attention and job-status colors retain their
normal meaning.

Messages are escaped plain text, not executable HTML or extension-rendered UI.
Long messages get a short preview and expandable full text. Tool payloads,
reasoning, instructions and administrative entries start collapsed. Each item
has journal/session provenance and an inspector for stored metadata. Tool calls
and results have session-scoped cross-links when their matching item is saved;
links to a page not yet loaded are explicitly unavailable. No missing result or
unrecorded reasoning is invented.

## Data and ordering

`source/backend/timeline.ts` uses the existing validated readers:

- `requests/<id>.json`: original request, distinct from controller-generated
  user-role messages inside Pi sessions.
- `runs/<id>/workflow.jsonl`: the committed journal snapshot, checkpoint deltas,
  session publication order and causal delegation/return boundaries.
- `config/frozen.json`: actual definition names, ancestry and instruction context.
- Native session JSONL: exact validated, published prefixes; unpublished file
  tails are invisible. Historical publication hashes are checked as well.

New entries are emitted when their prefix is first published in the workflow
journal, preserving their native order and content-block order. Parent sessions
are **not** concatenated wholesale and independent wall clocks are **not** used
to order sessions. Original event timestamps are shown for reference. A parent
can therefore speak, delegate, wait through an entire child subtree, and resume
in the same session at a later position in the list.

All native branches are shown in file/publication order. Entries outside the
current Pi leaf's ancestry are marked as preserved off-branch history. Compaction
and context edits are displayed as events; neither erases or rewrites the original
messages in this view. This is an audit history, not a reconstruction of the
model's compacted context.

Historical v2 runs retain an explicit adapter: the orchestrator is the root and
each worker attempt is its child. The UI states that deeper ancestry was not
recorded. No migration or source-record rewrite is performed.

## Item coverage

The presentation borrows the idea of typed items, but uses **Pi's saved types**,
not a lossy conversion to another provider's API schema. Checked against the
installed Pi 1.4.0 session/message declarations.

| Saved content | Presentation |
| --- | --- |
| User-role text / image blocks | User-role input; controller origin caveat |
| System text, prompt-section patches, tool additions/removals | System instructions / prompt-loadout change |
| Explicit developer role from an augmented/imported session | Developer instructions (recorded role) |
| Assistant text | Agent message, preserving block order |
| Thinking blocks | Recorded reasoning, expandable |
| Redacted thinking | Explicit unavailable notice; encrypted signatures omitted |
| Tool calls | Name, namespace, arguments, call ID, result link |
| Tool results | Text/images, error state, structured details, usage metadata |
| Nested tool-call records | Separate recorded-metadata item; not fabricated full transcripts |
| Direct bash execution | Command/output with exit/cancellation/truncation metadata |
| Custom messages, including `display: false` | Extension messages, with terminal-hidden notice |
| Custom extension state | Inspectable data; extension renderers are never executed |
| Model/thinking-level changes, session info, labels | Session events |
| Usage (including unknown operation kinds) | Recorded usage event |
| Compaction, branch summaries, context edits | Context events preserving original history |
| Error, abort, length and deferred stop reasons | Explicit notices; diagnostic/deferred metadata retained |
| Unknown roles, blocks or entry types | Labeled fallback and escaped stored data |

Assistant usage/model/stop reason and tool-result details are in their metadata
inspectors. Reasoning tokens are not added to output tokens again; the viewer
currently displays stored usage rather than computing a new bill or token total.
Opaque provider signatures are omitted from inspectors. Inline raster image
previews allow PNG/JPEG/GIF/WebP only, never remote URLs or SVG. Source JSONL
downloads preserve the original bytes, including opaque metadata.

Pi normally has a **system** role, not a separate developer role. Frozen
instructions appear in their own labeled directory and are never fabricated as
developer messages. Transient streaming deltas, tool progress and other runtime
notifications absent from saved JSONL cannot be reconstructed and are not shown.
`pending` assistant records are rejected by the existing session validator.

## Snapshot paging

`GET /api/jobs/<run-id>?offset=0&limit=100` returns metadata and a page of grouped
items. Limits are 1–200 items. Subsequent pages must supply the returned journal
`revision`; a changed revision returns 409 rather than silently combining two
snapshots. **Load more saved items** is a manual action, not polling. Groups that
span a page boundary retain their IDs, stripe and instance identity. JSONL
download links also pin the session publication hash.

Corrupt records fail closed with an explicit unavailable message. A valid journal
with an incomplete tail can show its committed prefix with a warning. No route
repairs files, clears locks or dispatches work.

## Offline visual fixtures

```sh
python3 refinery.py test seed-demo
```

This explicit, test-only command adds two saved jobs without clearing existing
test data or contacting any model/provider. Re-running it reuses matching demos;
it does not replace or repair them. Nothing seeds at server startup. The normal
writer lock excludes active execution while demo records are being created.

- **Timeline showcase — synthetic offline data**: seven instances, repeated
  definitions, depth five, parent resumption, context rollover, all item styles,
  inline and rejected image previews, visible/redacted reasoning, successful and
  failed tools, unpaired results, long messages, branches and context events.
- **Timeline showcase — interrupted synthetic job**: archived interruption,
  partial response and a tool call without a recorded result. It does not block
  subsequent test intake.

`tests/helpers/timeline-fixture.mjs` generates validated workflow checkpoints and
native Pi JSONL via `SessionManager`; these are not mock HTTP responses. Some
records deliberately represent imported/extended Pi sessions (developer role,
compaction and unknown content), not behavior the normal refAInery runner claims
to emit. The main runner still cancels compaction. No production history or
credentials are copied into demo data.

Unit tests cover causal order, all entry families, legacy records, branch history,
rollover, page boundaries, call/result scoping, unpublished tails and corruption.
The browser test reads the same actual fixture files through the HTTP routes and
checks every item style, responsive indentation, keyboard interaction, escaped
content, image restrictions, no polling and stale-page handling.
