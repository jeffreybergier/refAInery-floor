# refAInery FLOOR

A local coordinator for Pi agents. Submit a goal to a configured root agent,
cancel active work, and inspect native Pi sessions. Node owns the durable SQLite
queue and workflow receipts; the installed `pi --mode rpc` process
handles model and tool execution for each agent.

## Run locally

1. Install Node 22.19+ and the Pi CLI (any version). Configure and authenticate your models in Pi.
2. Deploy the agent configuration to `${XDG_CONFIG_HOME:-$HOME/.config}/refainery`.
   See [host setup](docs/host-pi.md) for the file list, state paths, and overrides.
3. Run `npm ci` and `npm start`. Open `http://127.0.0.1:8000/` to browse Pi
   sessions or use **Submit Goal** at the top. The service can start previously
   queued work at boot.

From another terminal, submit with `npm run submit -- --prompt-file goal.md`.
Use `--root-agent`, `--priority`, and `--request-key` to choose the root, set
priority, or retry a lost acknowledgment without duplicating a submission.
Use **Active Goals** on the same page to cancel queued or running work. Queued
goals are not Pi sessions. Work claimed before an interruption is not replayed.

Browsing is read-only. The separate retention worker can **permanently delete**
expired history under `~/.pi/agent/sessions`. Both honor
`PI_CODING_AGENT_DIR` or `PI_CODING_AGENT_SESSION_DIR`; it does not discover
per-project or one-off Pi session locations. The home page lists session titles,
working directories, last-modified times, and whether Pi saved anything since you
last opened them. Opening a session, or using **Mark read** on its row, records
that you have caught up. **Mark all read** and an **Unread only** filter help you
clear the list.

In HELM, **Mark as Unread** on a fully read managed goal marks only its root
receipt unread. It preserves the last read time and transcript position. This
brings the goal back to In Progress without reopening the job or extending
retention. **Mark as Read** acknowledges all unread participants together.
HELM's **Mark All Read** skips already acknowledged transcripts and commits
the remaining receipts together, preserving existing positions and timestamps
for sessions that were already read.

### Automatic history retention

At startup and hourly, FLOOR marks ordinary Pi sessions and whole managed goals
(including blocked goals) after 20 days of inactivity. The 10-day warning starts
when FLOOR sees the inactivity, not when it first became eligible. Downtime counts
after marking. A newer transcript write or workflow update cancels the warning
for the whole goal. Reading and syncing don't count. In HELM, select **Keep
Forever** in the conversation actions to protect the session or goal. Releasing
protection never restores an old deadline.

The coordinator keeps the warning and protection outside the rebuildable index.
Only the retention worker may remove verified expired transcripts. It never edits
transcript content. It rechecks current files and coordinator state, defers active
or ambiguous units, and uses a durable removal intent to recover after a crash.
On Linux an interactive Pi with no identifiable session may defer deletion in its
working directory. Deletion removes local history, not backups or offline archives.
Use temporary state **and a temporary Pi session root** for testing.

Session rows and the active queue update live. An open session adds newly saved
messages without reloading the page; while reading older entries, use **New
messages** to jump to the live edge. Updates come from Pi's saved history, not
from partial responses as the model generates them. A pinned branch stays pinned.

The session page follows the latest saved branch by default. Branch, tier, order,
and the error and usage overrides are bookmarkable. Tiers are cumulative:

1. **Goal & reports** — the submitted goal, each successful agent spawn and its delegated goal, reports returned by delegated agents, and saved `update_goal` reports in managed sessions.
2. **Conversation** (default) — adds Pi's user prompts and agent replies.
3. **Activity** — tool calls and results, developer and harness messages, and Pi session events.
4. **Thinking** — readable agent thinking, not opaque provider signatures.

Long transcript cards start with a compact preview at every tier. Use **Show more** to expand a card inline and **Show less** to collapse it again.

**Always show errors** includes failures recorded in Pi even at tiers 1 and 2.
Model usage is Tier 3 information: it appears once per usage-bearing record at
Tier 3, beside tool usage and other recorded usage such as compaction and cache
warming. Only a thinking-only response keeps its usage back, at Tier 4 with the
thinking it belongs to. **Always show usage** brings usage into lower tiers
without including hidden content. A separate usage strip is linked by a rail to
each visible card from the same Pi record. The counts reflect the whole model
response, not just those cards. Input, cache reads, and cache writes are shown
separately; the reasoning and image counts in the breakdown are already included
in output.

**Session statistics** summarizes all saved branches, regardless of transcript
filters, for both managed and unmanaged sessions. The dashboard above the filters
shows total recorded cost, the mix of recorded token categories, and activity over
time. Response and tool-request counts are bars; saved tool errors and compactions
are event markers. A strip below the chart links accepted subagent spawns to reports
received by the parent, stacking overlaps and showing lone endpoints when only one
is saved. The spawn timestamp is the saved acceptance, not the child's start time.
Batched returns are counted per report. Recorded span uses the Pi session header
and saved entry timestamps; it is not active execution time. Tool requests
include calls that never executed. Recorded tokens include assistant responses
and other saved usage such as compaction. The token mix shows uncached input and
splits separately recorded reasoning out of output. Total input tokens below the
chart include cache reads and writes. Input Token Cache Rate is the share of input
served from cache, using only records with all three input counts. The breakdown shows coverage for partially recorded fields,
attributes totals only to recorded
providers and models, and groups tool requests by name. Recorded costs are not
confirmed charges.

**OpenRouter Baseline** reprices saved usage at the public OpenRouter model catalog's
list rates, assuming the same cache behavior. It follows the statistics scope and
marks partial estimates when usage, matching models, or required rates are missing.
Local models without an exact catalog match are not priced. This is a comparison,
not a quote for a particular route or a bill. FLOOR fetches only the public catalog,
never sending session data or making inference calls. The server caches prices for
an hour, refreshes them on demand, and labels older cached rates as such.
To price unmatched models against a benchmark, set `proxies` in the optional
`~/.config/refainery/openrouter-baseline.json`, mapping saved `provider/model`
keys to exact OpenRouter catalog IDs. Restart FLOOR after changing the file.
The card names the proxies it used; they never affect request routing.

`GET /api/pi-sessions/:key/statistics` returns the summary and breakdowns;
`GET /api/pi-sessions/:key/statistics/responses?offset=0` pages through the
response-level usage in saved order without returning transcript text or tool
arguments. Both return an opaque `revision` so clients can detect a change
between reads. Statistics are reconstructed from JSONL, not written back to it.

The server filters and orders each page before sending it and renders Markdown
without raw HTML or embedded remote images. Pasted Unicode terminal tables also
render as tables; fenced code stays literal. The viewer does not consult coordinator
state for transcript content or errors that Pi did not save.

**Managed** marks sessions created by refAInery, not their current job status.
When a session is linked to a coordinator request, its detail page shows that
request's current status separately. Old sessions are not rewritten or backfilled. Only list metadata is cached on disk in
`pi-sessions-v5.sqlite` under the refAInery cache directory; it can be deleted
while the service is stopped. Upgrades create a fresh cache from Pi history;
older cache versions are not read by the current service. Read receipts are your data, not cache: they are a
table in `coordinator.sqlite` under `${XDG_STATE_HOME:-$HOME/.local/state}/refainery`
(override: `REFAINERY_STATE_DIR`), holding only a timestamp and an opaque transcript
revision per session. Deleting that table marks every session unread again. Receipts
written by earlier releases (`session-read-state.sqlite`) are copied into the
coordinator database once, on first start, and the old file is retired. The legacy `../storage` Git repository is an
offline archive; the app does not read, modify, or migrate it.

**Trust boundary:** The default bind is loopback. The UI and session data are
identical on either bind. A network bind lets reachable clients read desktop
and managed Pi transcripts and submit or cancel work without a login. Use it
only on a trusted network. Shell-capable agents and user Pi extensions run
with the service user's permissions. Tool grants are not a sandbox.

## Headless mode for NOC (in progress)

refAInery is being split: [refAInery-NOC](https://github.com/jeffreybergier/refAInery-noc)
will host the web server, HTTP API, and CLI endpoint, and FLOOR will keep the
queue, scheduler, and Pi execution behind an internal module connection. The
existing listeners above are unchanged until that migration is finished.

`npm run start:headless` starts the coordinator with no HTTP listener and no
control socket. It opens one JSON-RPC 2.0 connection to NOC over
`ws://127.0.0.1:$REFAINERY_NOC_MODULE_PORT/modules/floor`, versioned by the
`refainery.module.v2` subprotocol. Upgrade headless FLOOR and NOC together;
version 1 cannot provide the new durable receipts. FLOOR serves readiness,
eligible roots, active request summaries and authoritative per-request state
(including terminal states). Headless FLOOR also owns native session indexing,
transcript filtering and statistics, read receipts, read-only Pi settings, and
web follow-up execution. NOC requests this data through the module interface;
it does not read FLOOR storage. A NOC restart only drops the connection:
accepted work keeps running and the next status read is authoritative.

For a preview alongside the legacy server, use separate coordinator state,
cache, and Pi profile/session directories. Do not run two coordinators against
the production database or let a preview write production transcripts.

```sh
install -m 600 /dev/null ~/.config/secrets/refainery/floor-module.key   # then paste 64 hex chars
REFAINERY_FLOOR_MODULE_KEY_FILE=~/.config/secrets/refainery/floor-module.key npm run start:headless
```

The key file must be a regular file owned by the service user with no group or
other access; a symlink is refused. The same file is NOC's copy of the secret. It
lives under `~/.config/secrets/` rather than `~/.config/refainery/` so no dotfile
sync can ever carry it.
Headless submission and cancellation write their original acceptance receipts in
the same transaction as the command. Retry with an unchanged operation ID and
payload to recover the original receipt without applying the command again. See
NOC's module contract for the retry window and client commands. The coordinator
migrates existing databases to schema 3 on startup, preserving the queue and read
receipts. Older FLOOR builds cannot open schema 3; do not roll the executable
back against an upgraded database.

## Development

```sh
npm run check
npm test
npm run test:host
```

The host tests use Pi with a disposable profile and a fake loopback provider.
[Document-read conformance tests](docs/document-read.md) use the sibling SPEC
fixtures and the doc-v1-enabled NOC relay.
For browser checks, point `REFAINERY_TEST_CHROMIUM` at an installed Chromium and
run `node tests/browser-sessions.mjs`.

See [agent trees](docs/agent-trees.md) and [the application contract](SPEC.md).
