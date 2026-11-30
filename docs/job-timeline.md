# Saved-run inspection APIs

The UI reads native Pi files through `/api/pi-sessions`. It does not use the
Git-backed saved-run APIs below. Reading either source does not run an agent.

## Authoritative records and index

The coordinator publishes the original request, hash-chained workflow events,
frozen configuration, verified native Pi session prefixes, and optional archive
metadata in the storage repository. The saved-run APIs project those records
into a separate SQLite index under the app's cache directory (override with
`REFAINERY_CACHE_DIR`), never inside the storage repository.

The index is built on demand in a worker thread. Queries verify the request,
frozen configuration, journal, archive marker and exact published session
prefixes before returning data. Uncommitted tails are not shown. Detail reads
also verify the selected byte range. Revisions and cursors pin details to the
same source state. Cache rebuilds do not migrate or change authoritative data.

## HTTP contract

```text
GET /api/requests
GET /api/jobs/<run>/timeline?level=2&q=...&order=asc&limit=100&toolErrors=1&cursor=...
GET /api/jobs/<run>/timeline?level=4&anchor=group-7
GET /api/jobs/<run>/records/item-12?revision=<revision>&download=1
GET /api/jobs/<run>/records/agent-001?revision=<revision>
GET /api/jobs/<run>/records/request?revision=<revision>
GET /api/jobs/<run>/revision?revision=<revision>
GET /api/v2/sessions/<run>/<session>
GET /api/v2/sessions/<run>/<session>/download
```

The timeline returns metadata, compact outline, grouped rows, counts, the
revision and cursors. The limit is 1–200. `toolErrors` is `0` or `1` and defaults
to `1`. `anchor` and `cursor` are exclusive. Invalid parameters return `400`;
missing targets return `404`; a revision conflict returns `409`; unavailable or
invalid source records return `503`.

`npm test` covers source validation, indexed/canonical timeline parity, search,
revisions, pagination, downloads and cache recovery.
