# Configuration schemas: runtime and providers

These two schemas are authored with `schemaVersion: 1` and remain current;
agent catalogs and guidance use the [v3](../v3/README.md) schemas.

## `runtime.schema.json`

`runtime.json` is optional. When absent the loader freezes
`{ schemaVersion: 1, maxInferenceCalls: 0, promptTimeoutMs: 0 }` (both limits
mean unlimited).

| Field | Contract |
| --- | --- |
| `schemaVersion` | Integer `1` |
| `maxInferenceCalls` | Run-wide inference budget; `0` means unlimited |
| `promptTimeoutMs` | Per-phase prompt deadline; `0` means no deadline |

The values are frozen into each run's configuration; later edits affect only
future runs.

## `providers.schema.json`

`providers.json` declares the provider definitions (adapter, base URL, auth)
and the default model binding, all at `schemaVersion: 1`. `source/backend/providers.ts`
validates and normalizes it; frozen model records in run configurations
reference these definitions through the storage v3 state schema.
