# Saved job timeline

Open a request title on `/` to navigate to `/jobs/<run-id>`. There is no inline
request-details expansion on the list page. Both pages are read-only snapshots
apart from the list page's explicit Submit action. Opening, expanding or reloading
a job never executes or resumes it.

## Layout

The page is a message-first saved conversation, with a run overview and a sticky
agent roster on desktop (a two-column roster above the conversation on phones).
Each agent instance has a stable display number, frozen definition name, instance
ID, task, parent and saved status. Repeated definitions remain distinguishable.
Roster links jump to the first activity in the selected view order for that
instance: earliest in chronological order, latest in reverse order. All published
records arrive in one snapshot request, so every published agent is immediately
navigable. Agents without published activity are explicitly labeled. The roster
marks the section being read with **Reading this section** and `aria-current`.
This is local scroll position, not worker liveness: passive scroll/resize events
schedule a frame to locate the section, with no polling or storage reads.

One list follows serial execution, oldest first by default. A contiguous stretch
from an agent instance is one group, with alternating dark backgrounds and a
sticky header showing its
number, name, assigned task, parent and conversation number. Root groups start
flush left; each child adds 16px. Visual indentation stops at 64px on desktop and
24px on phones; the full ancestry label remains. This does not limit nesting.
Returning parents get a new group labeled **resumed**. Context rollover starts a
new conversation group on the same instance. Identity never depends on a finite
palette of colors. Warm message cards identify agent speech, teal identifies
harness/input messages, dashed markers identify workflow events, and red identifies
errors. Explicit labels accompany these visual distinctions. The section header
and continuous grouping line establish ownership, so individual messages, tools
and setup rows do not repeat the agent name. Agent names remain at meaningful
boundaries such as delegation and return. Sections have accessible agent labels.

Each native JSONL record is one outer card. An assistant message containing text,
reasoning and several tool calls remains one card, with labeled sub-blocks in the
original `content[0]`, `content[1]`, … order. Tool-result records are separate
cards; they are never merged into calls. Record fields such as prompt sections,
diagnostics and nested-call metadata are labeled separately from content-array
blocks. An assistant message is not necessarily an entire agent turn.

### View order

The sidebar's keyboard-accessible **View order** dropdown offers **Chronological**
and **Reverse-Chronological**. Reverse order shows newest activity first by
reversing both the agent sections and the records inside each section, including
workflow annotations. This is the exact reverse of recorded journal order, not a
new timestamp sort. The agent roster also reverses, without renumbering instances.

Changing direction moves existing DOM nodes in actual reading/tab order and shows
the beginning of the selected conversation order. Section headers remain above
their records. Reading-position highlighting and roster links follow the new
order. Each message's internal content blocks, original payloads, source IDs,
agent numbers and tool references stay unchanged. Built previews, expanded JSON,
and open disclosures are retained; unbuilt details remain lazy. Pair brackets
flip to surround result/call rows in reverse order, and reciprocal links work in
both directions.

This is a page-local view choice, with no additional requests or storage changes.
Each new visit or manual reload starts in chronological order.

### Tool rows and references

Calls and results use the same compact surface, padding, typography, summary,
timestamp and disclosure behavior, including calls inside mixed messages. **↗ Call**
and **↙ Result** distinguish direction with text as well as an icon, not different
visual weight or success colors. Errors on either kind remain open and marked
**Needs attention**. A row does not imply live execution or successful completion.

Display references **T01**, **T02**, etc. are assigned in recorded call order.
Results inherit their call's reference through the backend's exact block link,
never by matching raw call IDs or tool names. Reused IDs in different sessions or
branches cannot form false pairs; unmatched results say **Unpaired**. Original
call IDs remain available in expanded details and the unmodified JSON payload.

Adjacent standalone call/result records in the same agent stretch get a subtle
connecting bracket. No records are moved or merged to form a pair. Separated
pairs, multiple-call messages, handoffs and resumed groups follow the selected
view order and use the same reference plus **Jump to Call / Result** links. A
tool-only message with several calls exposes lightweight per-call rows and interleaved
reasoning disclosures, with one source payload for the whole native record.

### Information levels

There are four information levels:

1. **Conversation:** actual agent text and harness/input messages are prominent,
   with ownership established by their agent section. Delegation, returns,
   rollover and job lifecycle markers remain visible. Errors are never collapsed by default.
   Tool calls, results, setup, usage and session metadata use compact disclosure
   rows with useful command/path/output summaries. Reasoning,
   tool calls and configuration fields inside prominent mixed messages have their
   own smaller disclosures, in original content order. Empty/whitespace assistant
   text does not turn a tool-only record into a prominent message. Each tool row
   needs only one click to expose its previews, not nested clicks.
2. **Supporting details:** opening a disclosure constructs its readable block
   previews on demand. Collapsed record bodies and technical blocks do not build
   hidden previews, tables, images, or observers during initial rendering.
   Plain text is limited to five visible lines or 1,600 Unicode characters,
   whichever comes first. Narrative previews omit trailing whitespace so saved
   padding does not create empty message space; formatted tool output and source
   payloads retain it exactly. Structured JSON shows the first five root
   items/fields in read-only tables, clipped by CSS to `min(240px, 30vh)` without an internal
   vertical scrollbar. Safe raster images appear as thumbnails. The keyboard-
   accessible **Expand Supporting Details** toggle builds and opens these
   disclosures locally, but never opens source payloads. Collapse retains error
   diagnostics. Built content is reused on reopening, not duplicated or discarded.
   Call/result links and direct fragments materialize only their required record
   and block using an index of targets from the captured snapshot, not the DOM.
3. **Show more / Show less:** for plain text, appears only when truncated;
   wrapped lines are remeasured locally on resize. Structured samples always
   have a button outside the clipped area, with no JavaScript height measurement.
   Show More removes the height cap and reveals all top-level rows in the page.
   Nested collections and long values then have their own local disclosures.
   Collapsed samples contain no hidden interactive controls.
   These are local layout/data operations, never live storage refreshes.
4. **JSON payload:** one disclosure per outer card, containing source provenance
   and the complete, unfiltered parsed source record, pretty-printed as text only
   when opened. Frozen instruction text is also constructed only on disclosure.
   Payloads include content, IDs, usage, signatures, image data and unknown fields.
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

Every card retains its source JSONL path/line and publication sequence inside
its payload disclosure, rather than repeating long paths in the conversation.
Workflow-derived handoff/return/lifecycle annotations use dashed cards explicitly
marked as not being Pi messages; their JSON payload is the source journal
checkpoint. Session headers are native records too. Tool results link to the
exact content block of their call, scoped to the same session and branch.
Cross-links work throughout the complete snapshot, including inside unbuilt
supporting details. No missing result or reasoning is invented.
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
| Thinking blocks | Collapsed reasoning disclosure inside that same card |
| Redacted thinking | Unavailable notice in preview; source fields retained in JSON |
| Tool calls | Compact Call rows, matching result styling, with scoped display references and lazy arguments |
| Tool results | Equal-weight Result rows with matching references; errors stay open; full details in JSON |
| Nested tool-call metadata | Labeled record-field block inside the result card, not fabricated transcripts |
| Direct bash execution | Command/output with exit/cancellation/truncation metadata |
| Custom messages, including `display: false` | Extension messages, with terminal-hidden notice |
| Custom extension state | Inspectable data; extension renderers are never executed |
| Model/thinking-level changes, session info, labels | Compact expandable session events |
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

## Complete snapshots and compatibility paging

The viewer calls `GET /api/jobs/<run-id>/snapshot` exactly once per visit. It
returns schema version 2 with metadata and **all** grouped records/annotations,
including their complete payloads and a snapshot `revision`. There is no Load
More button, continuation request, detail fetch, polling or automatic retry.
Changing view order, navigating between agents, expanding details, and following
call/result links operate entirely on that captured data. Only a manual reload
reads a new snapshot.

The server reconstructs and validates history once for this response, rather than
once per page. All record shells, tool-row summaries and prominent messages are
rendered initially; supporting previews and tables are deferred until opened.
The full response still occupies memory, and expanding all details eventually
incurs their rendering cost. This
is lazy detail construction, not record virtualization or a new data retention
limit. It does not change which saved data is available.

The snapshot route rejects paging/unknown parameters with 400. An optional
`revision` must match the current snapshot or returns 409. JSONL download links
continue to pin each session publication hash. All source/provenance, branch
history, ordering and publication-prefix validation are unchanged.

For existing saved-record consumers, `GET /api/jobs/<run-id>?offset=0&limit=100`
still returns a page of schema-version-2 records with limits of 1–200 outer cards.
Subsequent pages must supply the returned `revision`; mismatches return 409.
Records are never split across pages, and groups retain their IDs, stripe and
instance identity. The web viewer no longer uses this bounded page API.

Corrupt records fail closed with an explicit unavailable message. A valid journal
with an incomplete tail can show its committed prefix with a warning. No route
repairs files, clears locks or dispatches work.

## Offline visual fixtures

`python3 refinery.py test check` creates these examples only in disposable
browser-test storage. There is no interactive `seed-demo` command: test mode
reads shared real history, so synthetic jobs must not be added there. Nothing
seeds at server startup and no fixture makes model calls.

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
rollover, complete snapshots beyond the old page limit, compatibility paging,
call/result scoping, unpublished tails, corruption and read-only route behavior.
The browser test reads the same actual fixture files through the HTTP routes and
checks every item style, atomic mixed-message cards, exact JSON equality,
message prominence, section ownership and accessible labels, reading-position
highlighting in both view orders, exact full-sequence reversal and restoration,
stable identities and retained DOM/disclosure state, keyboard order selection,
equal call/result styles at desktop and phone widths, adjacent-pair
brackets, session/branch-safe references, multiple-call record order and lazy bodies,
one-time construction and reuse, bulk expansion,
deep links into unbuilt blocks, conditional preview expansion, responsive
indentation, keyboard interaction, escaped content, image restrictions and CSP.
It also verifies one snapshot request per visit, no detail fetches or polling,
no automatic retry, and a new revision only after an explicit reload.
