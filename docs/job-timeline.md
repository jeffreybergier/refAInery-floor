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

Each native JSONL record is one outer card. An assistant message containing text,
reasoning and several tool calls remains one card, with labeled sub-blocks in the
original `content[0]`, `content[1]`, … order. Tool-result records are separate
cards; they are never merged into calls. Record fields such as prompt sections,
diagnostics and nested-call metadata are labeled separately from content-array
blocks. An assistant message is not necessarily an entire agent turn.

There are three information levels:

1. **Preview:** every sub-block shows useful readable content immediately,
   including tool arguments and result output. Plain text is limited to five
   visible lines or 1,600 Unicode characters, whichever comes first. Structured
   JSON shows the first five root items/fields in read-only tables, clipped by
   CSS to `min(240px, 30vh)` without an internal vertical scrollbar.
   Safe raster images appear as thumbnails. All sub-blocks remain visible so
   long reasoning cannot hide a subsequent tool call.
2. **Show more / Show less:** for plain text, appears only when truncated;
   wrapped lines are remeasured locally on resize. Structured samples always
   have a button outside the clipped area, with no JavaScript height measurement.
   Show More removes the height cap and reveals all top-level rows in the page.
   Nested collections and long values then have their own local disclosures.
   Collapsed samples contain no hidden interactive controls.
   These are local layout/data operations, never live storage refreshes.
3. **JSON payload:** one disclosure per outer card, containing the complete,
   unfiltered parsed source record, pretty-printed as text only when opened.
   It includes content, IDs, usage, signatures, image data and unknown fields.
   It is not the previous filtered metadata inspector. Source downloads retain
   original byte formatting.

Structured samples and expanded samples use a small DOM renderer inspired by
Strappy-Cocoa's generic tool tables. Objects use Field / Value tables; arrays of
objects use the union of visible rows' keys as columns; arrays of arrays use
numbered columns; mixed arrays use Index / Value tables. Missing cells are marked
with an em dash, distinct from null and empty values. Keys retain their spelling.
Nested values appear inline, with lazy disclosures after three nesting levels.
Each collection initially shows five rows; strings initially show 1,600 Unicode
code points. Show More / Show Less operates locally without reading storage.

Tables use the timeline's typography, neutral colors and borders. Expanded tables
grow with the page rather than occupying fixed-height editor viewports; wide
tables can scroll horizontally. CSS automatically adjusts the collapsed height
cap as the viewport changes. All values and keys are assigned as text nodes, never HTML
or links. There are no editors, dialogs, external rendering dependencies or
injected styles. Ordinary text, reasoning, shell output and **JSON Payload**
remain source text. Malformed JSON, primitive values, or JSON whose parse/stringify
round trip would change numbers, duplicate keys, escapes or key order fall back
to the existing plain-text preview.

Scripts and styles are served locally through explicit asset routes. The viewer
allows neither inline styles/scripts nor eval; Pi export sandboxing is unchanged.
Browser checks cover nested values, malicious saved content, CSP, mobile layout,
and complete payload preservation.

Every card has a source JSONL path/line and publication sequence. Workflow-derived
handoff/return/lifecycle annotations use dashed cards explicitly marked as not
being Pi messages; their JSON payload is the source journal checkpoint. Session
headers are native records too. Tool results link to the exact content block of
their call, scoped to the same session and branch. Cross-links to pages not yet
loaded are explicitly unavailable. No missing result or reasoning is invented.
All displayed content is escaped text, not executable HTML or extension-rendered UI.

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
| Assistant text | Text sub-block inside the assistant-message card |
| Thinking blocks | Reasoning sub-block inside that same card, visible preview |
| Redacted thinking | Unavailable notice in preview; source fields retained in JSON |
| Tool calls | Ordered sub-blocks with name, namespace, arguments, call ID and result link |
| Tool results | Separate cards with text/images and error state; full details in JSON |
| Nested tool-call metadata | Labeled record-field block inside the result card, not fabricated transcripts |
| Direct bash execution | Command/output with exit/cancellation/truncation metadata |
| Custom messages, including `display: false` | Extension messages, with terminal-hidden notice |
| Custom extension state | Inspectable data; extension renderers are never executed |
| Model/thinking-level changes, session info, labels | Session events |
| Usage (including unknown operation kinds) | Recorded usage event |
| Compaction, branch summaries, context edits | Context events preserving original history |
| Error, abort, length and deferred stop reasons | Record-field notices within the owning card; full metadata retained |
| Unknown roles, blocks or entry types | Labeled fallback and escaped stored data |

Assistant usage/model/stop reason and tool-result details remain in the complete
JSON payload. Reasoning tokens are not added to output tokens again; the viewer
displays stored usage rather than computing a new bill or token total. Human-readable
previews omit opaque signatures and suppress redacted thinking; JSON payloads are
unfiltered and no provider replay data is decoded. Inline raster previews allow
PNG/JPEG/GIF/WebP only, never remote URLs or SVG. Unknown fields and unsafe image
formats remain inspectable as JSON text.

Pi normally has a **system** role, not a separate developer role. Frozen
instructions appear in their own labeled directory and are never fabricated as
developer messages. Transient streaming deltas, tool progress and other runtime
notifications absent from saved JSONL cannot be reconstructed and are not shown.
`pending` assistant records are rejected by the existing session validator.

## Snapshot paging

`GET /api/jobs/<run-id>?offset=0&limit=100` returns schema version 2 with metadata
and a page of grouped records/annotations. Limits are 1–200 outer cards. A native
record is never split across pages. Subsequent pages must supply the returned
`revision`, which pins the journal hash and representation version; a mismatch
returns 409 rather than combining snapshots or old block-level offsets with new
record-level offsets. **Load more saved records** is a manual action, not polling.
Groups spanning pages retain their IDs, stripe and instance identity. JSONL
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

- **Structured JSON Showcase — Synthetic Offline Data**: seven instances, repeated
  definitions, depth five, parent resumption, context rollover, all item styles,
  a mixed assistant record with two tool calls and separate results, a seven-row
  tools table with nested schemas and an optional column, escaped HTML/URLs,
  inline and rejected images, visible/redacted reasoning, failed/unpaired tools,
  long text, exact-five-line and wrapped-line previews, branches and context
  events. Older showcases are preserved if previously seeded; this demo is added
  separately rather than rewriting saved records.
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
checks every item style, atomic mixed-message cards, exact JSON equality,
conditional preview expansion, responsive indentation, keyboard interaction,
escaped content, image restrictions, no polling and stale-page handling.
