# Indexed saved job timelines

Open a request title on `/` to visit `/jobs/<run-id>`. Viewing, filtering,
refreshing, downloading, or opening details never executes/resumes a run or calls
an inference provider. The request list and submission flow are unchanged.

## Source of truth and disposable cache

The authoritative records remain text in the storage repository:

- `requests/<id>.json`: the original human request.
- `runs/<id>/workflow.jsonl`: hash-chained, committed workflow events.
- `runs/<id>/config/frozen.json`: the frozen configuration.
- Native Pi session JSONL: only journal-published prefixes.
- Optional archive metadata bound to its journal revision.

One SQLite index serves the storage layer, partitioned by run ID. It is created
lazily for runs actually viewed. It lives at `/cache/timeline.sqlite` in the
Compose `viewer-cache` volume, **outside `/storage-repo`**. SQLite WAL/SHM files
also stay there. No index, database, generated HTML, or cache migration is added
to the storage Git repository. The cache directory is rejected if it resolves
inside storage, including through a symlink.

The app uses Node's built-in SQLite support; there is no database daemon, ORM,
browser SQLite/WASM dependency, or new package dependency. A worker thread in the
existing app service owns ingestion and synchronous SQL, keeping that work off
the HTTP event loop. This is a viewer performance boundary, not an agent sandbox.
HTTP queries use a separate read-only/query-only SQLite connection. Only the
indexer's connection writes. Cache failures affect the viewer, never the raw
record writer or model execution.

The cache contains stable ordering/identity, groups, bounded previews, normalized
search text, source byte ranges/hashes, scoped call/result links, and accounting.
It does not retain whole raw payloads or copies of every historical snapshot.
Search text and message previews intentionally duplicate some source text; the
index can be larger than the original JSONL. There is no FTS/trigram index yet.
Ingestion checkpoints/truncates the WAL instead of retaining a second large copy
of the database. Unchanged reads do not rewrite cache pages; appends update only
changed branch flags and accounting. Adjacent tool pairs stop at their matching
parent rather than repeatedly walking the entire preceding conversation.

At viewer-worker startup, a missing, corrupt, incompatible, or differently rooted
cache is reinitialized; requested runs are then rebuilt from source. A runtime
cache error fails the viewer closed; restarting recreates its cache connections.
Bump the version in `source/backend/timeline-index.ts` when changing the
schema **or projection/classification rules**. Rebuilds have no source migration.
`test stop` removes Compose volumes, including this cache; the next visit simply
rebuilds it. Application tests use temporary source/cache directories under
`/tmp`, never the shared cache or interactive history.

## Validation, indexing and consistency

Each list/detail request validates the authoritative source:

1. Hash the journal, frozen configuration, original request and archive marker.
2. Read/hash the exact published session prefixes. Even same-size edits with
   restored modification times fail validation.
3. If unchanged, query the existing index without reparsing native JSONL.
4. If changed, validate the journal/configuration/checkpoint chain. Validate all
   newly encountered publication hashes in forward order, including historical
   byte boundaries, entry counts and active leaves. Parse/index only new native
   lines when the previous history is still a prefix. Reuse byte offsets only
   after also verifying the exact committed journal byte prefix: canonical event
   hashes alone cannot detect harmless whitespace/encoding changes. Such a
   rewrite gets rebuilt source pointers and a new revision.
5. Commit the projection, links, branch flags, metadata and revision in one SQLite
   transaction. A replaced history is fully revalidated/rebuilt. Corruption is
   not repaired, and incomplete/uncommitted tails are never displayed.

Thus a warm read is **not zero source I/O**: strict integrity verification still
costs linear byte reading/hashing. It avoids repeated JSON parsing, overlapping
historical-prefix reconstruction, full timeline serialization, and full browser
processing. Only search performs a full readable-text scan of candidate records;
empty search uses the ordinary indexes. Cache state is not trusted as an
alternative source of history.

Detail reads also verify the selected source byte range after opening it, so a
concurrent source change cannot silently substitute a different payload. List
pages, cursors and detail reads are revision-pinned. A changed revision returns
409 and asks the reader to refresh; the viewer does not combine new details with
an older page. Already fetched details remain a captured value until navigation.

The cheap revision probe is different: it uses canonical file identity/size/
mtime/ctime signatures only to signal possible change. It makes no validity or
liveness claim and performs no indexing. A subsequent data read still verifies
hashes. Signatures are captured before validation, so a writer racing a read is
not accidentally acknowledged without ingesting its new revision. An unpublished
native append can cause an advisory refresh with unchanged visible activity.

The legacy full-snapshot reader also hashes historical prefixes in one forward
pass and parses each native session once per request, rather than once for every
overlapping publication. It remains a separate compatibility API.

## Browsing and information levels

The default URL is equivalent to:

```text
/jobs/<run-id>?level=2&order=asc&limit=100&toolErrors=1
```

The **Apply filters** form uses ordinary same-origin GET navigation. URLs retain
level, search, order, page size and the tool-error override; Back/Forward and
bookmarks work normally.
Changing filters does not need an endpoint per operation or a client-side router.
The UI offers 25/50/100/200 records per page. Previous/Next links use keyset
cursors, not increasingly large offsets or infinite scrolling. Groups may span
pages; a page repeats their stable header without renumbering them.

Levels are cumulative:

1. **Workflow:** submitted goal reports, delegation, returns and run lifecycle
   markers.
2. **Conversation:** harness/input and agent text/image notices, exact assignments,
   goal context, submission attempts/acknowledgments, and delivered child reports.
3. **Activity:** compact calls, results (including failures) and other technical/session events.
4. **Details:** recorded reasoning and supporting block previews, with complete
   records available on demand. This does not expand/download every payload.

Successful `update_goal` results carrying a submitted report render as readable
report cards at level 1, not ordinary collapsed tool JSON. The exact report is
plain text, subject to the same bounded preview/full-detail rules; source links
retain the complete native acknowledgment and submitted outcome. Malformed or
failed acknowledgments are labeled submission responses, not accepted reports.

Conversation includes the handoff protocol even when it travels through tools:

- `spawn_agent`: target agent, title, and exact assignment, followed by the
  recorded child-identity acknowledgment. The enclosing section identifies the
  assigning parent; tool call/result links remain available.
- `get_goal`: the call and actual result, including assigned objective, instance
  and parent IDs, status, completion destination, original request, and the
  returned page of direct-child reports. Harness-injected and model-requested
  results have the same presentation. Original requests and historical child
  reports use explicit disclosures to avoid repeating long context by default.
- `update_goal`: requested status and exact report, labeled **acceptance pending**.
  Only a successful saved-report acknowledgment receives the level-1 submitted
  report presentation. Failed or unrecognized acknowledgments are labeled as
  such; a call alone is not evidence of successful submission.
- The harness's `refainery-child-result` event: child identity, objective,
  outcome and exact report, labeled agent-supplied evidence rather than operator
  instructions. Parent review guidance remains a separate Harness Message.

Assignment, Context, and Result cards have distinct accents and explicit text
labels. Long projected fields have **Show full …** disclosures that lazily fetch
and reuse the exact record. These are source-field projections, not generated
summaries or additional messages. Raw tool/event text and complete JSON payloads
remain inspectable. Source content indexes, record IDs, and call links are
preserved; derived handoff blocks may share their source call's content index.
The disposable index version changes when these projections change, so saved
runs gain the presentation without migrations or edits to their records.
Ordinary shell/file tools and skill/catalog lookups remain Activity-level.

Ordinary tool failures are classified as level 3, not level 1. The separate **Always Show
Tool Errors** checkbox is enabled by default, preserving their visibility at
levels 1–2. Switching it off hides them at those levels; levels 3–4 still show
them. This includes failed tool results, failed tool-only assistant records and
failed/cancelled direct shell execution. Non-tool message/provider failures and
run lifecycle errors retain their attention treatment independently. Handoff
failures (such as rejected goal submissions) remain Conversation-level even
with the override off, because they are essential to interpreting the handoff.

The checkbox applies immediately using the same GET form and resets the page
cursor/source anchor. Its `toolErrors=0` or `toolErrors=1` setting survives paging,
search/order changes, refresh, source navigation and browser history. Clearing
filters restores the default. An overridden error includes bounded activity
diagnostics, not hidden reasoning/full payloads. Search still filters nonmatching
errors; the override does not bypass search, run scope or page limits. Counts,
anchors and cursor validation use that same server-side predicate.

A mixed assistant record remains one outer record; blocks have their own
visibility levels and original content indexes. Hiding tools cannot hide the
text in that same assistant message. Unknown entry families remain inspectable
rather than being discarded.

Initial record previews share a 1,600-Unicode-character text budget and expose at
most 16 block summaries. Tool/configuration rows contain compact summaries, not
unused copies of their bodies. Initial list rendering does not parse tool JSON,
extract summaries, load images, measure preview heights, or construct full
payload DOM. It renders the server's bounded projection. Extremely large source
records offer a direct download before any full-detail fetch.

## Groups, ordering and navigation

Native records retain journal publication order, not independently sorted wall
clocks. Parent speech, delegation, a complete child subtree, and the parent's
resumption stay in causal order. Reverse-Chronological reverses the records and
groups, not content blocks within a record. Ordering is now a URL/server query;
applying it navigates and starts with closed disclosures, rather than moving an
entire in-memory transcript's DOM.

Agent instances retain stable display numbers, assignment, parent and conversation
identity. Child indentation is capped visually (64px desktop / 24px phone), not
semantically. Sticky group headers establish ownership. The roster highlights the
section being read, not which worker is alive. Its targets come from a compact
whole-run outline, so navigation does not require loading every intervening row.

Existing `#group-N`, `#item-N` and `#item-N-block-N` links remain supported. They
seek to a page containing the target. Following a source link lifts the level to
4 and clears search so the target is not hidden. A local target opens in place;
an off-page target navigates. Record IDs, group IDs and T01/T02 tool references
are assigned in canonical order, never renumbered by filtering, paging or reverse
order. Source identity keys distinguish session entries, headers and annotations.

Call/result relationships are scoped to the original session and branch ancestry,
not a tool name or a globally assumed call ID. Unmatched results stay unpaired.
Only adjacent original standalone pairs get connecting brackets; filtering cannot
create false adjacency. All branches remain visible, with off-branch records
explicitly marked. Compaction/context edits never replace raw history here.

The chat reader accepts only storage v3 with `refainery-tools-v14`. Storage v3
alone is not sufficient: v12/v13 agent-tree runs also predate scoped reports and
native compaction. Unsupported runs receive HTTP 422 from indexed, full-snapshot,
offset-page, and record-detail reads; they are not adapted or migrated. There is
no two-role adapter, legacy warning, or multi-session rollover presentation.
The cache format was bumped so older projections cannot bypass this boundary.

refAInery is pre-production: old runs may be deleted, while operator configuration
should receive best-effort migration to newer schemas. This viewer restriction
does not remove the separate legacy execution/inspection APIs.

## Full details and rendering safety

Opening a record fetches that record once. Reopening reuses its response and DOM;
failed fetches have an explicit Retry action, not automatic retries. A deep link
to a block materializes only its owning record and necessary disclosure.
Frozen instructions and long original requests use the same on-demand read path.
Every original request has an expansion control, including short requests that
wrap beyond the phone's preview height; those reuse already received text.
There is no global Expand All operation that downloads an entire run.

Complete records use the existing read-only renderer:

- Native content blocks retain source order; tool results stay separate records.
- Structured JSON uses five-item/field table previews, capped by CSS at
  `min(240px, 30vh)` with no vertical editor viewport. Nested values expand locally.
- Plain text has a five-line/1,600-character preview. Overflow observation occurs
  only in explicitly opened detail bodies, not across the initial saved history.
- Malformed or lossy JSON round trips fall back to plain source text.
- Safe inline PNG/JPEG/GIF/WebP attachments load only in opened details. SVG and
  remote image URLs are never executed or fetched.
- Redacted reasoning stays unavailable in readable previews; opaque signatures
  are not decoded. No reasoning absent from saved JSONL is invented.
- **JSON Payload** lazily pretty-prints the complete unfiltered parsed source
  record, including unknown fields/signatures. A source download retains exact
  original JSONL bytes, including the line terminator.
- Provenance identifies source path/line, entry ID and publication sequence.
  Workflow annotations are explicitly not Pi messages.

All saved values/keys are text nodes, never HTML, links or extension renderers.
CSP permits local scripts/styles and same-origin filter forms, not inline scripts,
inline styles, eval, external resources or framing. Pi export sandboxing and
submission's same-origin/custom-header protection are unchanged.

Large detail expansion and full raw JSON formatting still have a user-initiated
cost. Paging and lazy fetching prevent that cost being paid for unopened history.

## Per-response processing statistics

The viewer uses already saved Pi messages and refAInery inference journal records:
model, normalized input/output/cache/reasoning usage, response duration and cost.
Inference rows join by exact provider response ID **within the same session**.
Ambiguous/missing IDs are left unattributed; injected `provider: refainery`
assistant history never becomes a billable round. Historical records without
inference data can still show explicitly labeled native estimates.

Round numbering follows inference intent order. Provider-reported USD cost is
preferred and labeled `provider-reported`; otherwise native values are labeled
`pi-estimate` or `faux-estimate`. The run total sums reported inference cost once,
with explicit coverage. It does not also add native estimates or nested-tool
usage. Reasoning tokens are shown as a subset of output, never added again.

`durationMs` is Pi's saved elapsed time when available; a fallback start/end
interval is labeled harness elapsed. Neither is presented as provider-specific
latency or tool execution time. No generation/request-metadata endpoint is called
on a page visit, refresh, or after a model response for this feature. Optional
provider enrichment remains a future, separately authorized feature.

## Literal search

Search uses a bound `instr(search_text, ?)` predicate scoped to the run and level.
Both sides use Unicode NFC plus lowercase normalization; this is literal
case-insensitive substring matching, not regex, word search, or SQL wildcards.
`%`, `_`, quotes and SQL-looking text have no special query meaning. This is not
full Unicode case folding (for example, it does not equate every `ß` with `ss`).

Search covers complete readable message/tool text and displayed metadata, not
only truncated previews. It excludes opaque provider replay signatures, base64
image data and redacted thinking. A match can be inside unopened details. Submit
with Enter/Apply; there are no requests on each keystroke. Search is bounded to
512 UTF-16 code units. FTS/trigram indexing can be added later if measurements
justify its extra disk and maintenance cost.

## Optional completed-activity refresh

Manual refresh is the default. Checking **Auto-refresh newest activity** navigates
to the first reverse-order page and enables a five-second revision probe. Only a
saved `running` run is polled, only while the tab is visible, with one in-flight
request. There is no SSE, WebSocket, token stream or tool-progress stream.

On change, the newest page reloads. If the reader has a record or instruction
directory open, is editing filters, or is on an older cursor page, refresh instead
pauses with a **Show latest activity** link. This avoids discarding their reading
position. Unchecking stops checks. Terminal runs stop polling; errors stop checks
and request manual intervention. Refresh never resumes an interrupted run or
claims the saved worker is alive.

## HTTP contract

```text
GET /api/jobs/<run>/timeline?level=2&q=...&order=asc&limit=100&toolErrors=1&cursor=...
GET /api/jobs/<run>/timeline?level=4&anchor=group-7
GET /api/jobs/<run>/records/item-12?revision=<revision>
GET /api/jobs/<run>/records/item-12?revision=<revision>&download=1
GET /api/jobs/<run>/records/agent-001?revision=<revision>
GET /api/jobs/<run>/records/request?revision=<revision>
GET /api/jobs/<run>/revision?revision=<revision>
```

Timeline schema version 3 returns metadata, compact outline, bounded grouped rows,
filter/count information, revision and Previous/Next cursors. Limits are 1–200.
`toolErrors` accepts only `0` or `1` (default `1`); `query.toolErrors` returns the
applied numeric value. Records expose their intrinsic `level` and `toolError`
classification, even when the override makes level-3 errors visible at level 1.
Cursors bind revision, filters (including `toolErrors`), direction, page size and position. `anchor` and
`cursor` are exclusive. Duplicate/unknown parameters and invalid inputs return
400; missing targets return 404; revision conflicts return 409; unavailable or
invalid source records return 503. HEAD is supported; mutation methods return
405. Errors do not leak local paths or SQL diagnostics.

There is no SQL/query-language parameter. All SQL structure is server-owned;
values are bound, with allowlisted sort directions and bounded IDs/limits.
Read-only SQL is defense in depth, not an injection prevention substitute.

Compatibility routes remain schema version 2:

- `/api/jobs/<run>/snapshot`: full validated snapshot for older clients.
- `/api/jobs/<run>?offset=0&limit=100`: old revision-pinned bounded page interface.
- Existing accepted-document and native-session read/download routes.

Saved data and HTML use `Cache-Control: no-store`. Static assets have content-hash
versions, immutable caching for matching versions, ETag revalidation otherwise,
and cached Brotli/gzip encodings. API/HTML compression is asynchronous. No external
fonts, frontend framework, database file download, or browser SQL engine is added.

## Validation

`python3 refinery.py test check` runs all existing checks plus:

- Indexed/canonical v14 timeline parity, pre-v14 rejection, all tiers and mixed blocks,
  the independent tool-error override (including query scope, diagnostics, counts
  and old-cache rebuilding), branch-safe tool links, keyset forward/back/reverse
  pages and target seeking.
- Cold/warm/restarted/incremental indexing, exact payload/raw downloads, corruption,
  historical prefix boundaries, same-size edits, byte-preserving source hashes,
  valid journal rewrites, unpublished tails, archive/config/request invalidation,
  concurrent append detection, worker recovery and outside-storage caches.
- Read-only SQL/HTTP, injection-shaped search, query/cursor validation, accounting
  attribution/ambiguity, static cache headers/compression and no dispatch.
- Chromium URL filters/history/BFCache, tool-error checkbox defaults/toggling and
  persistence through navigation/refresh, bounded DOM, keyboard/mobile layouts, on-demand
  disclosure reuse, safe structured tables/images/CSP, source links, accounting,
  hidden-tab refresh pause, automatic latest-page reload and reading protection.
- A 6,000-response / 3,000-tool-result offline performance fixture. It asserts structural budgets
  (100 rows, fewer than 3,500 initial timeline DOM nodes, under 400 KB uncompressed
  list JSON, zero initial detail requests, and one parse per new native line).
  It also checks linear adjacent tool pairing and reclaimed WAL space.
  Timings/transfer/cache sizes are reported, not brittle machine-specific gates.

Fixtures stay under `/tmp`, never seed shared history and never make model calls.
See [the validation report](validation-indexed-timeline.md) for measured results
and coverage limits. The compact whole-run agent/group outline still scales with
agent/group count; the row/DOM budgets apply to the paginated timeline, not an
arbitrarily large navigation roster.
