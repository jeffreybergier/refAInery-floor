# Storage schemas: intake requests

`request.schema.json` defines the production intake record. Numbered
checkpoint files and HTML-export gates from the retired supervised layout were
removed; the current run state is the [v3 agent-tree checkpoint](../v3/README.md).

A request records intake only:

| Field | Contract |
| --- | --- |
| `schemaVersion` | `1` (manual intake) or `2` (queued intake with priority/retry identity) |
| `id` | Stable application-assigned identity, unique within storage |
| `prompt` | Original prompt, with at least one non-whitespace character |
| `receivedAt` | Application-recorded UTC receipt time, ending in `Z` |
| `source` | `manual` or a coordinator intake source |

IDs are 1–128 ASCII letters, digits, underscores, or hyphens, beginning with a
letter or digit. This allows several ID-generation strategies without allowing
path separators.

Use a JSON Schema Draft 2020-12 validator with `date-time` format assertions
explicitly enabled. The timestamp pattern enforces UTC spelling; format
validation checks the date/time itself. Schema validation does not enforce ID
uniqueness, record immutability, or the absence of secrets in free-form text;
those remain application responsibilities.

Once accepted, the request remains unchanged. Queue position, execution status,
run identity, provider/model selection, and results do not belong in this
record. Intake lives at `requests/<request-id>.json`; queue transitions are a
separate journal at `queue/workflow.jsonl` validated by
`source/backend/request-queue.ts`. Runtime validation of requests is in
`source/backend/validation.ts`.
