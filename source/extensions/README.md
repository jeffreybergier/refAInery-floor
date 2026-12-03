# Pi RPC workflow extension

`host-pi.ts` is explicitly loaded in each Pi RPC worker. Its application sources
are frozen with the run. The service user's normal Pi extensions and skills
also load, but are not frozen by refAInery. Extensions are trusted code. See
[host setup](../../docs/host-pi.md) for the trust boundary.

`workflow.ts` defines the scoped goal and delegation tools. Backend calls bind
requests to one run, agent and session. The backend validates grants, schemas,
terminal-call exclusivity and idempotency, then persists accepted mutations.
A terminal tool ends the phase; a child only starts after its parent's call and
result are durable. See [agent trees](../../docs/agent-trees.md).

Configured lifecycle injections use the same workflow handlers without granting
the corresponding tool to the model.

`pi-catalog-probe.ts` is loaded only by the read-only catalog probe behind the
settings view. It registers the workflow tools against a host that rejects every
call, then reports the tools, parameter schemas and skills Pi loaded and stops.
It never prompts a model, and Pi's absolute resource paths stay in that process.

`host-pi.ts` records lifecycle injections and the
visible `refainery-tool-loop-check` reminder in Pi's native session. The reminder
is configured by `guidance.toolOnlyLoopPrompt` and can intervene after 20
consecutive tool-only rounds without changing assignment state.

Run `npm run check`, `npm test` and `npm run test:host` from the app checkout.
The host test suite exercises the installed Pi CLI in a temporary profile with a
loopback model fixture, never a live provider.
