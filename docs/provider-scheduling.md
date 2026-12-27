# Provider capacity and request scheduling

The native coordinator persists intake before acknowledging it. Web and local
CLI submissions share one SQLite queue. A source key makes
retrying an uncertain acknowledgment idempotent; a different payload under the
same key is rejected. Startup admits queued work and compatible running jobs
at their original priority. A resumed job uses its saved Pi sessions; previous
tool calls are not replayed.

Each agent uses its configured Pi provider/model or inherits the default from
`host.json` or Pi. `host.json` also sets concurrent prompted phases by provider.
The default capacity is one; numeric zero means unlimited. For Gufo, `"auto"`
uses the positive slot count discovered at startup and on new submissions (see
[host policy](host-pi.md)). An increase admits waiting phases in priority order;
a decrease does not interrupt existing holders. A phase holds its seat from
prompt start through settlement, including tools and native compaction. Waiting
for a seat does not spend the prompt deadline. Higher priorities are admitted
first; admission is FIFO within a priority class. A parent releases its seat
before its child is prompted and competes for capacity again on resumption.

Cancellation removes queued jobs or aborts the active Pi operation. Existing
persisted Pi history remains inspectable. A cancelled or interrupted request does
not silently become a new request. The viewer shows provider capacity and uses
saved Pi message statistics; it does not query providers for billing metadata.
