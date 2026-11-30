# Submitting goals

Choose a root agent, enter a goal and select **Submit Goal**. The service saves
its exact text, root, priority and source key before acknowledging intake.
Queued jobs can be submitted while providers are busy. The history shows saved
requests and runs; its cancel action uses the same coordinator as intake.

`GET /api/agents` returns eligible `{id, name}` entries and a default `rootAgent`.
Eligible roots are selected by the catalog, have `get_goal` and `update_goal`,
and can delegate only to valid children. Intake rechecks eligibility. Loading
the catalog or viewing a saved run does not prompt a model.

`POST /api/requests` accepts a `prompt`, optional `rootAgent`, `priority`, and
`sourceRequestId`. Mutations require a matching Host/Origin and the submission
header. Retrying with the same source key and input returns the accepted
request rather than queuing another one. Interrupted execution is not retried.

The local CLI has the same durable intake semantics; see the [README](../README.md).
Offline coverage is in `tests/web-requests.test.mjs`, `tests/host-pi.mjs` and
`tests/browser-launch.mjs`.
