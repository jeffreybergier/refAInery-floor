# Provider-aware request scheduling (legacy SDK backend)

The native backend shares the durable queue but uses Pi for model discovery
and credentials. See [host Pi operation](host-pi.md) for its configuration
and prompt-boundary capacity policy.

## Ownership and intake

```text
web form / existing CLI / future intake adapter
                  |
         coordinator.submit()
                  |
   immutable request + durable queue journal
                  |
       priority / provider admission
                  |
       request's sequential agent tree
                  |
    provider-scoped native Pi transports/tools
```

One explicitly authorized coordinator in the existing Compose app service owns
storage's `.writer-lock`, the queue, every provider pool, and publication. It does
not create an execution container or subprocess per request. Multiple requests
may execute concurrently; delegation stays depth-first/sequential inside each
request. Native `read`, `write`, `edit`, and `bash` implementations are unchanged.

`RequestSubmission` in `source/backend/request-queue.ts` is the intake contract:
`prompt`, resolved `rootAgent`, `source`, `priority`, and optional
`sourceRequestId`. Web and CLI are clients of the same submission service. A
future adapter supplies its own source identity, not an execution bypass. There
are no additional external inbox integrations in this change.

Acknowledgment means **durably accepted**, not started or completed. Acceptance
includes `requestId`, nullable `runId`, and queue status. Queued requests do not
allocate workspaces or Pi sessions until admitted. Reusing a source/retry key
with the same prompt, root and priority returns the same request; changing those
values conflicts. Keys are scoped by source (`web` and `cli` do not collide).

The web form defaults to **user initiated**, remains enabled while providers are
busy, and saves an unconfirmed submission/key in the current tab's session
storage. An explicit unchanged retry reuses the key, including after reload. If
browser storage is disabled, identity survives only within the current page;
inspect history before retrying after losing that page. Refresh never submits.

The CLI now returns after durable acceptance, not after task completion:

```sh
python3 refinery.py prod run --prompt-file request.md \
  --root-agent orchestrator --priority user-interactive --request-key my-request-1
```

It prints an automatically generated non-secret key if none is supplied. Use the
same key/prompt/root/priority for a deliberate retry after an uncertain response.
Interrupting this intake client does not stop unrelated requests or revoke the
coordinator. Repeated launcher commands reuse the same service: the anonymous
dependency volume is renewed only when the image ID changes, not on each intake.
Stop active work deliberately before changing the image or execution mode. The private Unix control socket also supports read-only status and
explicit request cancellation. The web history exposes cancellation; a queued
cancellation runs no tools, while an active cancellation uses native Pi abort.
Cancellation cannot undo completed external effects.

## Provider configuration and migration

Put `providers.json` in the sibling configuration repository. Its schema is
`schemas/config/v1/providers.schema.json`. `examples/providers.json` is a
multi-provider illustration, **not a discovery result**: replace its example
endpoint/model IDs and verify each explicit capacity/capability before use. Remove
providers you do not intend to configure. No extra Compose services are needed.

Required provider fields:

- Stable `id` and human-readable `name`.
- Native `adapter` and its protocol-appropriate `baseUrl`.
- `auth` metadata containing references, never values.
- Explicit non-negative integer `allowedSimultaneousSessions`.
- `models` with explicit metadata, unless using OpenRouter catalog discovery.

Supported native adapters are `openrouter`, `openai-completions`,
`openai-responses`, `anthropic-messages`, and `google-generative-ai`. The first
uses Pi's OpenAI Completions transport with OpenRouter capability handling; the
other protocols are not translated into OpenAI requests. Static offerings need
verified `tools: true`, a positive `contextWindow`, optional actual
`maxOutputTokens`, reasoning/input capabilities, and nullable pricing. Anthropic
Messages requires explicit output capacity. Host tools such as `pw` do not
depend on provider-specific web tool support.

refAInery requests `medium` thinking for every model by default, including models
from OpenRouter catalog discovery. In an explicit `providers[].models[]` entry,
set `thinkingLevel` to override it (for example, `"reasoning": true,
"thinkingLevel": "high"`). `reasoning` describes model capability; `thinkingLevel`
selects the requested effort. Valid levels are `off`, `minimal`, `low`, `medium`,
`high`, `xhigh`, and `max`. Use `off` to opt out explicitly. Pi adjusts the
request to the model's supported levels; models without reasoning support still
run without thinking. The requested level is frozen with the model for each run.
To override a discovery model's level, use an explicit model list for that provider
instead of catalog discovery.

Pi 1.5's Google Generative AI adapter does not support a scoped custom fetch.
Google therefore requires `auth.type: api-key`; `none` and custom-header Google
configurations are rejected before execution. It uses native API-key transport
without replacing global fetch or modifying process credentials. Payload/stream
accounting remains available, but HTTP-body/status diagnostics are unavailable
for that transport. Other adapters support:

```json
{"type":"none"}
{"type":"api-key","credentialRef":"PROVIDER_KEY"}
{"type":"header","credentialRef":"ENDPOINT_KEY","headerName":"X-Endpoint-Token","prefix":"Token "}
```

`none` removes SDK credential placeholders at the final HTTP boundary. Custom
headers replace native authentication headers; they do not supplement a second
SDK credential. Configured credential-bearing URLs, queries, fragments, raw key
fields, and malformed headers are rejected. Non-Google scoped transports reject
redirects rather than forwarding custom credentials to another endpoint.

When `providers.json` is absent, the supported legacy OpenRouter `model.json` is
adapted **in memory, read-only**. It preserves the model/context/reserve settings
and adds capacity `1`, a 2,000-ms tool-wait threshold, interactive yielding
`true`, and the existing `OPENROUTER_API_KEY` reference. Nothing rewrites mounted
configuration or authored agent instructions. Invalid `providers.json` fails
closed instead of falling back to old settings. Unsupported legacy sources need
an explicit provider definition. No saved-run migration is performed.

A minimal replacement for the current single-provider format is:

```json
{
  "schemaVersion": 1,
  "defaultModel": {"provider": "openrouter", "model": "qwen/qwen3.8-27b"},
  "contextWindow": 262144,
  "compactionReserveTokens": 16384,
  "scheduler": {"toolWaitYieldMs": 2000, "userInteractiveAllowsYielding": true},
  "providers": [{
    "id": "openrouter", "name": "OpenRouter", "adapter": "openrouter",
    "baseUrl": "https://openrouter.ai/api/v1",
    "auth": {"type": "api-key", "credentialRef": "OPENROUTER_API_KEY"},
    "allowedSimultaneousSessions": 1
  }]
}
```

This preserves the existing operator selection; availability is checked against
a fresh catalog on authorization. Remove the shared `contextWindow` override
when adding smaller models unless every selected model really supports it.
Otherwise each model uses its own advertised/configured context capacity.

Configuration, credentials, and scheduler settings load on authorization, not
by hot reload. Restart deliberately before changing them. Existing authorization
with identical credentials is idempotent; replacing credentials requires restart.
Queued requests retain their recorded root and priority across restart, but
resolve against the newly authorized configuration when a new run starts. A root
that no longer exists fails that request; it is not silently replaced.

## 1Password item schema

The launcher reads item **refAInery** in the **Development** vault only for explicit
`prod run` or `prod serve --enable-submit`. Add one text/password field whose
**label exactly matches each configured `credentialRef`**, plus `GITHUB_TOKEN`.
For the multi-provider example those labels are:

```text
GITHUB_TOKEN
OPENROUTER_API_KEY
ANTHROPIC_API_KEY
```

The unauthenticated endpoint needs no model-key field. Shared references are
requested once; unrelated item fields are ignored. There is no JSON blob to
paste into the item, no provider key in `providers.json`, and no requirement to
export model keys into the service environment. Missing required fields fail
authorization. The existing single-provider configuration needs no item change.

Values travel over Compose exec stdin to `/tmp/refainery-submission.sock`
(mode `0600`) and remain in coordinator/provider-runtime memory. GitHub
credentials intentionally enter the native tool environment for `git`/`gh`.
Model credentials do not change when another agent/provider starts. This is not
secret isolation from trusted shell-capable agents sharing the container.

## Capacity, priorities and yielding

There is **no local/remote provider classification**. For every provider:

| `allowedSimultaneousSessions` | Meaning |
| --- | --- |
| `0` | No application-imposed limit |
| `1` | One scheduled execution slot |
| `N > 1` | At most N scheduled execution slots |

A bounded provider is busy when `occupiedSlots >= limit`. The pool spans all its
models and requests. Another provider's pool is independent. Open or suspended
Pi conversations do not themselves consume a slot; scheduled execution
ownership does. Capacity says nothing about prices or billing.

Priorities, highest first:

1. `user-interactive`
2. `user-initiated`
3. `background`

Every descendant inherits request priority. Ready work uses strict priority,
FIFO admission, and rotation among equal-priority requests at subsequent model
boundaries. There is no aging; sustained higher-priority traffic can starve
background work. A running response is never aborted for scheduling. Its boundary
is the end of response streaming, **not** the completion of emitted tool calls.

Ready interactive work takes free capacity or the next eligible slot on its
provider. With capacity N it waits for one response to finish, not all N. It does
not wait for a displaced request's tool grace period. Displaced work gates both
its next model call and its next tool dispatch; already-started tools may finish.

Tool waits use native Pi execution events and monotonic elapsed time, not shell
text, stdout silence, or command names. After `toolWaitYieldMs` (default 2000),
another eligible request can borrow the slot. The original Pi session, original
tool invocation, and its results remain intact. Finishing a yielded tool makes
its agent ready; the next tool/model call still requires scheduler admission.
Native compaction, overflow recovery, and summary calls use the same gate.
Scheduler waiting is excluded from configured prompt timeout accounting.

`userInteractiveAllowsYielding: true` lets lower-priority work borrow a waiting
interactive slot after the threshold. `false` reserves it against lower-priority
work, but another interactive request may use it. This does not freeze other
slots/providers. Returning interactive work wins the next applicable boundary,
without cancelling an already-streaming borrowed response.

## Agent bindings and delegation

Set a provider/model together in an agent definition:

```yaml
model:
  provider: specialist-provider
  model: replace-with-specialist-model-id
```

Omission inherits the complete pair. A legacy model string selects that model
on the configured default provider. Inheritance replaces an explicit pair as a
whole, not field by field. Models are identified by **provider plus model ID**;
two providers may expose the same model ID with different prices/capabilities.
Resolved bindings, endpoint/auth references, limits and pricing are frozen per
run. Provider capacities are owned centrally and are not frozen per-run limits.

Agents select permitted definitions through `allowedAgents`, not arbitrary
credentialed providers. “The Fixer” is an ordinary configured specialist with a
binding and allowed delegation relationships. No automatic escalation, model
switching, fallback policy, or special Fixer runtime role is added.

A delegating parent always releases its slot, even when interactive yielding is
disabled. Its child acquires capacity on its own bound provider. Parent and child
do not execute concurrently inside the request. The parent keeps its session and
reacquires capacity after the exact child report is delivered. Same-provider
capacity-one delegation therefore cannot deadlock on the parent's reservation.

## Durable state, publication and recovery

- Immutable request records use request schema version 2 and include priority,
  source, optional retry key, timestamp, prompt and root.
- `queue/workflow.jsonl` has hash-chained, fsynced intake/state records and commit
  markers. Queue writes are serialized and Git-published before acknowledgment.
- States are `queued`, `starting`, `running`, `completed`, `failed`, `blocked`,
  `interrupted`, and `cancelled`. Terminal entries do not reenter the queue.
- Run records retain their existing v3/native Pi format. Scheduling diagnostics
  are `refainery-scheduling` native custom entries, outside model context. Timer
  callbacks buffer these until awaited persistence boundaries, so they cannot
  mutate a session file during checkpoint/Git publication.
- Provider discovery snapshots live under `registry/providers/<provider-id>/`.
  Static metadata needs no catalog network access. Scoped Git publication is
  serialized across queue, registry and runs, preserves unrelated staging, and
  keeps the existing cross-process lock. Nothing pushes automatically.

A clean shutdown cancels active execution through Pi, records interruption,
leaves unstarted requests queued, and releases ownership after settling writes.
Boot is always unauthorized and never drains work. Explicit reauthorization may
start queued requests; previously claimed `starting`/`running` entries become
interrupted instead of replaying tools. A complete durable queue journal is
reconciled into Git before admission after restart, covering a crash between
fsync and acknowledgment/publication.

A hard crash may leave `.writer-lock` or publication locks. They are **not
removed automatically**. Prove the previous owner is gone and inspect/backup
storage before deliberate lock recovery. Incomplete journal tails, changed
request hashes, and invalid transitions fail closed; this change supplies no
automatic journal repair or interrupted-session replay. Resubmit follow-up work
only after inspecting earlier effects. A task-local failure/blocked result does
not stop unrelated requests; uncertain shared-storage publication halts admission
and retains ownership for review.

Standalone archival still requires exclusive ownership. Stop/restart an
authorized coordinator as a viewer before `prod archive`; it owns the writer
lock even when idle. Archives do not replay work or claim success.

## Accounting and presentation

Static prices explicitly name `currency: USD`, `unit: per-million-tokens`, and
input/output/cache-read/cache-write rates. Rates may be null; a zero rate is
explicitly free for that token category, not an unknown price. OpenRouter's
per-token catalog rates are normalized and tied to the saved snapshot. Other
currencies, fixed-request fees and arbitrary billing formulas are not supported.

Each inference records provider/requested/observed model identity, available
provider usage, normalized Pi usage, and a nullable estimate from **frozen**
prices. An unknown rate for used tokens makes that estimate unknown. Reported
charges take precedence and are labeled separately. Estimates are not audited
invoices and do not assert that unreported tool/service charges are zero. Native
Pi's required numeric cost metadata may contain zero placeholders; the refAInery
accounting projection overrides these with unknown, not a fabricated free run.

The request page shows saved priority/source, current agent/provider/model,
queued/ready/model/tool/reservation state and provider utilization. It is a
manual snapshot, not polling or proof of worker liveness. Scheduling entries
appear in the job timeline without changing authored workflow tool names,
descriptions, prompts, or instructions.

## Validation scope and deliberate limits

Offline checks use disposable repositories/workspaces and loopback HTTP model
fixtures, exercising real Pi transport decoding and native tools. The scheduler
also has deterministic virtual-clock tests. Live model quality, real provider
billing, authentication and rate limits require separate explicit authorization.
No 1Password lookup or paid inference is part of validation.

There is one coordinator/service, no distributed leases or fairness across other
applications sharing a provider account, no priority aging, no configuration hot
reload, and no automatic replay/recovery of interrupted side effects. A provider
ID defines the application pool: representing the same external account under
multiple IDs intentionally creates multiple independent pools, so configure
shared limits under one ID when they must be enforced together.
