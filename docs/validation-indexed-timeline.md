# Indexed timeline validation — November 2, 2026

## Environment and result

All application, Node, SDK, test and browser execution used the existing
`refainery-app-1` development container. No second application container, host
Node/browser installation, provider credentials or paid/live model calls were
used. Runtime: Node v24.19.0, SQLite 3.53.3, Chromium 156.0.8078.4.

The complete check passed:

```sh
python3 refinery.py test check --port 8090
```

- TypeScript checks and 275 Node tests: all passed, none skipped.
- Python suites: 16 + 9 + 9 tests passed.
- Container layout and credential isolation checks passed.
- Catalog and agent integration passed, including independently reconstructed
  Git checkpoints and failed-publication behavior.
- Pi export, request UI and indexed timeline Chromium suites passed.
- Large-history structural performance checks passed.
- `git diff --check` passed. Shared storage and configuration repositories were
  unchanged; test data and temporary indexes stayed outside those repositories.

The first full run exposed four existing prompt-dependent failures in inheritance
and meta-tool tests. The same failures were reproduced from an unmodified
`34ab252` archive inside the container. The affected fixtures now explicitly
configure the injections their scenarios exercise, and inheritance compares the
actual parent prompt rather than stale wording. Production agent templates and
execution behavior were not changed.

Local, ignored diagnostics are retained under `build/`:
`indexed-timeline-check.log`, `indexed-timeline-baseline.log`,
`indexed-timeline-measurements.json`, and desktop/mobile/group screenshots.

## Coverage

Tests exercise canonical v2/v3 history parity, stable IDs, causal ordering,
branches and scoped tool pairing; cumulative mixed-content tiers; literal Unicode
search and injection-shaped queries; forward/back/reverse keyset paging; deep
links; on-demand details and exact original JSONL downloads; accounting joins,
missing/ambiguous response IDs, cost labels and non-duplicated totals.

Index checks cover cold/warm/restarted/incremental reads, corruption, historical
publication hashes and boundaries, unpublished tails, same-size edits with
restored mtime, valid journal whitespace rewrites, request/config/archive changes,
concurrent publication, cache placement/permissions, query-only SQL, reclaimed
WAL space, and old-worker exit/replacement races. Unchanged reads make no SQLite
changes and do not parse native records again.

Browser checks cover URL forms/history, mobile/keyboard behavior, bounded initial
DOM, zero initial detail requests, disclosure/data reuse, structured nested JSON,
images and CSP, source navigation, static asset caching, revision conflicts,
manual refresh, optional completed-activity polling, hidden-tab pause, and
protection of open details/older pages from automatic navigation.

## Larger offline fixture

The fixture contains 6,000 assistant responses, 3,000 paired tool results and
initial session/context records: **9,002 native JSONL records**. Messages and
results contain deliberately long readable text. These are observations from one
successful run, not machine-independent latency requirements:

| Measurement | Result |
| --- | ---: |
| Native session source | 25,503,054 bytes |
| Cold indexing and first query | 1,640 ms |
| Warm integrity verification and query | 45 ms |
| Initial page | 100 records |
| Initial page JSON | 282,275 bytes |
| Gzip of that JSON | 9,420 bytes |
| Initial timeline DOM after append exercise | 1,155 nodes |
| Initial detail fetches | 0 |
| Warm browser navigation after append exercise | about 104 ms |
| SQLite main file after initial ingestion | 55,013,376 bytes |
| WAL after ingestion | 0 bytes |
| Shared-memory auxiliary file | 131,072 bytes |

Ten subsequent publications parse exactly ten new native records, not ten whole
histories. Pairing 3,000 adjacent tool results takes 3,000 ancestor steps rather
than repeatedly walking the full preceding transcript. Warm browser reloads
transfer zero bytes for the versioned CSS/JavaScript assets.

The browser measurement occurs after the ten short appends, so its JSON/transfer
size differs from the initial-index measurement above. The repetitive fixture
also compresses unusually well. The index deliberately duplicates searchable
text and previews, so its disk size can exceed its source; it is not a compressed
archive. The WAL is reclaimed rather than leaving another full database-sized
file behind.

## Read-only review of existing saved history

The supplied saved run was opened in the running viewer, including a fresh visit
to its original `#group-7` URL. No saved data was modified.

| Measurement | Result |
| --- | ---: |
| Total saved records/annotations | 606 |
| Default Conversation-level records displayed | 89 |
| Responses linked by exact provider/session ID | 244 of 244 |
| Reported-cost coverage | 244 of 244 calls |
| Compatibility full-snapshot JSON | 2,061,454 bytes |
| Default indexed-page JSON | 127,567 bytes |
| Warm compressed timeline transfer, including response headers | 21,484 bytes |
| Initial timeline DOM | 1,066 nodes |
| Initial full-detail bodies | 0 |
| First navigation with rebuilt index | 436 ms |
| Warm browser navigation | about 58 ms |
| Cache including main/WAL/SHM files | 2,379,776 bytes |

The original deep link landed on its group with 96 records, within the 100-record
page budget. At 375px width there was no horizontal overflow, and the full
original request could be expanded even though it was shorter than the character
limit. Desktop/mobile screenshots were inspected. There were no page errors.

The snapshot comparison is **uncompressed JSON versus uncompressed JSON**; the
compressed transfer is reported separately. No before-change browser latency was
measured. "Cold" here means an unbuilt index, not a cold OS filesystem cache.

## Deliberately untested or remaining costs

- Browser execution was Chromium only. Mobile viewport checks are not native
  Safari/iOS or Firefox validation.
- Live providers, new paid runs and optional provider-side metadata enrichment
  were not exercised or introduced.
- Warm list/detail reads still hash all published source bytes. They are not
  constant-time or zero-I/O reads.
- Literal search scans readable indexed text; there is no FTS/trigram index.
- Timeline row/preview budgets do not impose a fixed bound on the separate
  whole-run agent/group navigation outline.
- Explicitly opening a huge record or formatting its full JSON still costs
  memory and rendering time. Direct source download avoids that DOM expansion.
